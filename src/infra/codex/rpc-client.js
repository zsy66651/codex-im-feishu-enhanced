const { spawn } = require("child_process");
const os = require("os");
const WebSocket = require("ws");

const IS_WINDOWS = os.platform() === "win32";
const DEFAULT_CODEX_COMMAND = "codex";
const WINDOWS_EXECUTABLE_SUFFIX_RE = /\.(cmd|exe|bat)$/i;
const CODEX_CLIENT_INFO = {
  name: "codex_im_agent",
  title: "Codex IM Agent",
  version: "0.2.0",
};

class CodexRpcClient {
  constructor({ endpoint = "", env = process.env, codexCommand = "" }) {
    this.endpoint = endpoint;
    this.env = env;
    this.codexCommand = codexCommand || resolveDefaultCodexCommand(env);
    this.mode = endpoint ? "websocket" : "spawn";
    this.socket = null;
    this.child = null;
    this.stdoutBuffer = "";
    this.pending = new Map();
    this.isReady = false;
    this.messageListeners = new Set();
    this.connectPromise = null;
    this.initializePromise = null;
  }

  async connect() {
    await this.ensureTransportConnected();
  }

  async ensureReady() {
    if (this.isReady && this.hasUsableTransport()) {
      return;
    }
    await this.initialize();
  }

  hasUsableTransport() {
    if (this.mode === "websocket") {
      return Boolean(this.socket && this.socket.readyState === WebSocket.OPEN);
    }
    return Boolean(this.child && this.child.stdin && this.child.stdin.writable);
  }

  async ensureTransportConnected() {
    if (this.hasUsableTransport()) {
      return;
    }
    if (this.connectPromise) {
      await this.connectPromise;
      return;
    }

    this.connectPromise = (async () => {
      this.cleanupTransport();
      if (this.mode === "websocket") {
        await this.connectWebSocket();
        return;
      }
      await this.connectSpawn();
    })().finally(() => {
      this.connectPromise = null;
    });

    await this.connectPromise;
  }

  cleanupTransport() {
    this.stdoutBuffer = "";

    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.removeAllListeners();
      try {
        socket.close();
      } catch {
        // ignore close failures while cleaning up a stale socket
      }
    }

    const child = this.child;
    this.child = null;
    if (child) {
      child.removeAllListeners();
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      try {
        child.kill();
      } catch {
        // ignore kill failures while cleaning up a stale child
      }
    }
  }

  invalidateConnection(error) {
    this.isReady = false;
    this.stdoutBuffer = "";
    this.socket = null;
    this.child = null;
    this.rejectPending(error || new Error("Codex transport disconnected"));
  }

  rejectPending(error) {
    if (!(this.pending instanceof Map) || this.pending.size === 0) {
      return;
    }

    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }

  async connectSpawn() {
    const commandCandidates = buildCodexCommandCandidates(this.codexCommand);
    let child = null;
    let lastError = null;
    let selectedCommand = "";

    for (const command of commandCandidates) {
      try {
        const spawnSpec = buildSpawnSpec(command);
        child = spawn(spawnSpec.command, spawnSpec.args, {
          env: { ...this.env },
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
        });
        selectedCommand = command;
        child.once("spawn", () => {
          console.log(`[codex-im] spawned Codex app-server via ${spawnSpec.command} ${spawnSpec.args.join(" ")}`);
        });
        break;
      } catch (error) {
        lastError = error;
        if (error?.code !== "ENOENT" && error?.code !== "EINVAL") {
          throw error;
        }
      }
    }

    if (!child) {
      const attempted = commandCandidates.join(", ");
      const detail = lastError?.message ? `: ${lastError.message}` : "";
      throw new Error(`Unable to spawn Codex app-server. Tried ${attempted}${detail}. You can override with CODEX_IM_CODEX_COMMAND.`);
    }

    this.child = child;
    child.on("error", (error) => {
      if (this.child !== child) {
        return;
      }
      console.error(`[codex-im] failed to spawn Codex app-server via ${selectedCommand || this.codexCommand}: ${error.message}`);
      this.invalidateConnection(new Error(`Codex app-server spawn failed: ${error.message}`));
    });

    child.stdout.on("data", (chunk) => {
      if (this.child !== child) {
        return;
      }
      this.stdoutBuffer += chunk.toString("utf8");
      const lines = this.stdoutBuffer.split("\n");
      this.stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        this.handleIncoming(trimmed);
      }
    });

    child.stderr.on("data", (chunk) => {
      if (this.child !== child) {
        return;
      }
      const text = chunk.toString("utf8").trim();
      if (text) {
        console.error(`[codex-im] codex stderr: ${text}`);
      }
    });

    child.on("close", (code) => {
      if (this.child !== child) {
        return;
      }
      console.error(`[codex-im] codex app-server exited with code ${code}`);
      this.invalidateConnection(new Error(`Codex app-server exited with code ${code}`));
    });
  }

  async connectWebSocket() {
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(this.endpoint);
      let settled = false;
      this.socket = socket;

      socket.on("open", () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve();
      });

      socket.on("error", (error) => {
        if (!settled) {
          settled = true;
          reject(error);
          return;
        }
        if (this.socket !== socket) {
          return;
        }
        console.error(`[codex-im] codex websocket error: ${error.message}`);
        this.invalidateConnection(new Error(`Codex websocket error: ${error.message}`));
      });

      socket.on("message", (chunk) => {
        if (this.socket !== socket) {
          return;
        }
        const message = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (message.trim()) {
          this.handleIncoming(message);
        }
      });

      socket.on("close", () => {
        if (!settled) {
          settled = true;
          reject(new Error("Codex websocket closed before it became ready"));
          return;
        }
        if (this.socket !== socket) {
          return;
        }
        this.invalidateConnection(new Error("Codex websocket closed"));
      });
    });
  }

  onMessage(listener) {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  async initialize() {
    if (this.isReady && this.hasUsableTransport()) {
      return;
    }
    if (this.initializePromise) {
      await this.initializePromise;
      return;
    }

    this.initializePromise = (async () => {
      await this.ensureTransportConnected();
      await this.sendRequestInternal("initialize", {
        clientInfo: CODEX_CLIENT_INFO,
        capabilities: {
          experimentalApi: true,
        },
      });
      await this.sendNotificationInternal("initialized", null);
      this.isReady = true;
    })().catch((error) => {
      this.isReady = false;
      throw error;
    }).finally(() => {
      this.initializePromise = null;
    });

    await this.initializePromise;
  }

  async sendUserMessage({
    threadId,
    text,
    model = null,
    effort = null,
    accessMode = null,
    workspaceRoot = "",
  }) {
    const input = buildTurnInputPayload(text);
    return threadId
      ? this.sendRequest(
        "turn/start",
        buildTurnStartParams({
          threadId,
          input,
          model,
          effort,
          accessMode,
          workspaceRoot,
        })
      )
      : this.sendRequest("thread/start", { input });
  }

  async startThread({ cwd }) {
    return this.sendRequest("thread/start", buildStartThreadParams(cwd));
  }

  async resumeThread({ threadId }) {
    const normalizedThreadId = normalizeNonEmptyString(threadId);
    if (!normalizedThreadId) {
      throw new Error("thread/resume requires a non-empty threadId");
    }
    return this.sendRequest("thread/resume", { threadId: normalizedThreadId });
  }

  async listThreads({ cursor = null, limit = 100, sortKey = "updated_at" } = {}) {
    return this.sendRequest("thread/list", buildListThreadsParams({
      cursor,
      limit,
      sortKey,
    }));
  }

  async listModels() {
    return this.sendRequest("model/list", {});
  }

  async sendRequest(method, params) {
    await this.ensureReady();
    return this.sendRequestInternal(method, params);
  }

  async sendNotification(method, params) {
    await this.ensureReady();
    this.sendNotificationInternal(method, params);
  }

  async sendResponse(id, result) {
    await this.ensureReady();
    const payload = JSON.stringify({ id, result });
    logCodexOutboundMessage("response", payload);
    this.sendRaw(payload);
  }

  sendRequestInternal(method, params) {
    const id = createRequestId();
    const payload = JSON.stringify({ id, method, params });

    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        resolve,
        reject,
        method,
        startedAt: Date.now(),
      });
      logCodexOutboundMessage(`request:${method}`, payload);
      try {
        this.sendRaw(payload);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  sendNotificationInternal(method, params) {
    const payload = JSON.stringify({ method, params });
    logCodexOutboundMessage(`notification:${method}`, payload);
    this.sendRaw(payload);
  }

  sendRaw(payload) {
    if (this.mode === "websocket") {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        throw new Error("Codex websocket is not connected");
      }
      this.socket.send(payload);
      return;
    }

    if (!this.child || !this.child.stdin || !this.child.stdin.writable) {
      throw new Error("Codex process stdin is not writable");
    }
    this.child.stdin.write(`${payload}\n`);
  }

  handleIncoming(rawMessage) {
    const parsed = tryParseJson(rawMessage);
    if (!parsed) {
      logCodexParseFailure(rawMessage);
      return;
    }
    const pendingRequest = parsed && parsed.id != null
      ? this.pending.get(String(parsed.id)) || null
      : null;
    logCodexInboundMessage(parsed, pendingRequest);

    if (parsed && parsed.id != null && this.pending.has(String(parsed.id))) {
      const { resolve, reject } = this.pending.get(String(parsed.id));
      this.pending.delete(String(parsed.id));
      if (parsed.error) {
        reject(new Error(parsed.error.message || "Codex RPC request failed"));
        return;
      }
      resolve(parsed);
      return;
    }

    for (const listener of this.messageListeners) {
      listener(parsed);
    }
  }
}

function createRequestId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function tryParseJson(rawMessage) {
  try {
    return JSON.parse(rawMessage);
  } catch {
    return null;
  }
}

function logCodexOutboundMessage(operation, payload) {
  try {
    console.log(`[codex-im] codex=> op=${operation} ${truncateLogText(payload, 1200)}`);
  } catch {
    console.log(`[codex-im] codex=> op=${operation} <unserializable payload>`);
  }
}

function logCodexInboundMessage(message, pendingRequest = null) {
  try {
    const operation = pendingRequest?.method ? `response:${pendingRequest.method}` : "event";
    const durationMs = Number.isFinite(pendingRequest?.startedAt)
      ? Math.max(0, Date.now() - pendingRequest.startedAt)
      : null;

    if (pendingRequest?.method === "thread/list") {
      const count = Array.isArray(message?.result?.data) ? message.result.data.length : 0;
      const nextCursor = typeof message?.result?.nextCursor === "string" && message.result.nextCursor.trim()
        ? message.result.nextCursor.trim()
        : typeof message?.result?.next_cursor === "string" && message.result.next_cursor.trim()
          ? message.result.next_cursor.trim()
          : "-";
      console.log(
        `[codex-im] codex<= op=${operation} durationMs=${durationMs ?? "-"} `
        + `count=${count} nextCursor=${nextCursor}`
      );
      return;
    }

    const serialized = truncateLogText(JSON.stringify(message), 1200);
    const durationText = durationMs != null ? ` durationMs=${durationMs}` : "";
    console.log(`[codex-im] codex<= op=${operation}${durationText} ${serialized}`);
  } catch {
    console.log("[codex-im] codex<= <unserializable message>");
  }
}

function logCodexParseFailure(rawMessage) {
  const sample = String(rawMessage || "").slice(0, 300);
  console.warn(`[codex-im] codex<= [parse_failed] raw=${JSON.stringify(sample)}`);
}

function truncateLogText(value, maxLength = 1200) {
  const text = String(value || "");
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength)}...<truncated>`;
}

function resolveDefaultCodexCommand(env = process.env) {
  return normalizeNonEmptyString(env.CODEX_IM_CODEX_COMMAND) || DEFAULT_CODEX_COMMAND;
}

function buildCodexCommandCandidates(configuredCommand) {
  const explicit = normalizeNonEmptyString(configuredCommand);
  if (explicit) {
    if (!IS_WINDOWS) {
      return [explicit];
    }

    const candidates = [explicit];
    if (!WINDOWS_EXECUTABLE_SUFFIX_RE.test(explicit)) {
      candidates.push(`${explicit}.cmd`, `${explicit}.exe`, `${explicit}.bat`);
    }
    return [...new Set(candidates)];
  }

  if (IS_WINDOWS) {
    return [DEFAULT_CODEX_COMMAND, `${DEFAULT_CODEX_COMMAND}.cmd`, `${DEFAULT_CODEX_COMMAND}.exe`, `${DEFAULT_CODEX_COMMAND}.bat`];
  }

  return [DEFAULT_CODEX_COMMAND];
}

function buildSpawnSpec(command) {
  if (IS_WINDOWS) {
    return {
      command: "cmd.exe",
      args: ["/c", command, "app-server"],
    };
  }

  return {
    command,
    args: ["app-server"],
  };
}

function normalizeNonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function buildStartThreadParams(cwd) {
  const normalizedCwd = normalizeNonEmptyString(cwd);
  return normalizedCwd ? { cwd: normalizedCwd } : {};
}

function buildListThreadsParams({ cursor, limit, sortKey }) {
  const params = { limit, sortKey };
  const normalizedCursor = normalizeNonEmptyString(cursor);

  if (normalizedCursor) {
    params.cursor = normalizedCursor;
  } else if (cursor != null) {
    params.cursor = cursor;
  }

  return params;
}

function buildTurnInputPayload(text) {
  const normalizedText = normalizeNonEmptyString(text);
  const items = [];

  if (normalizedText) {
    items.push({
      type: "text",
      text: normalizedText,
    });
  }

  return items;
}

function buildTurnStartParams({ threadId, input, model, effort, accessMode, workspaceRoot }) {
  const params = { threadId, input };
  const normalizedModel = normalizeNonEmptyString(model);
  const normalizedEffort = normalizeNonEmptyString(effort);
  const normalizedAccessMode = normalizeAccessMode(accessMode);
  const executionPolicies = buildExecutionPolicies(normalizedAccessMode, workspaceRoot);
  if (normalizedModel) {
    params.model = normalizedModel;
  }
  if (normalizedEffort) {
    params.effort = normalizedEffort;
  }
  if (normalizedAccessMode) {
    params.accessMode = normalizedAccessMode;
  }
  params.approvalPolicy = executionPolicies.approvalPolicy;
  params.sandboxPolicy = executionPolicies.sandboxPolicy;
  return params;
}

function normalizeAccessMode(value) {
  const normalized = normalizeNonEmptyString(value).toLowerCase();
  if (normalized === "default") {
    return "current";
  }
  return normalized === "full-access" ? normalized : "";
}

function buildExecutionPolicies(accessMode, workspaceRoot) {
  if (accessMode === "full-access") {
    return {
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    };
  }
  const normalizedWorkspaceRoot = normalizeNonEmptyString(workspaceRoot);
  const sandboxPolicy = normalizedWorkspaceRoot
    ? {
      type: "workspaceWrite",
      writableRoots: [normalizedWorkspaceRoot],
      networkAccess: true,
    }
    : {
      type: "workspaceWrite",
      networkAccess: true,
    };
  return {
    approvalPolicy: "on-request",
    sandboxPolicy,
  };
}

module.exports = { CodexRpcClient };
