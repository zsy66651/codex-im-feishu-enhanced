const { normalizeWorkspacePath } = require("../../shared/workspace-paths");
const { repairPotentialMojibake } = require("../../shared/text-repair");

const APPROVAL_COMMAND_KEYS = [
  "proposedExecpolicyAmendment",
  "argv",
  "args",
  "command",
  "cmd",
  "exec",
  "shellCommand",
  "script",
];

function buildBindingMetadata(normalized) {
  return {
    workspaceId: normalized.workspaceId,
    chatId: normalized.chatId,
    threadKey: normalized.threadKey,
    senderId: normalized.senderId,
  };
}

function extractThreadId(response) {
  return response?.result?.thread?.id || null;
}

function mapCodexMessageToImEvent(message) {
  const method = message?.method;
  const params = message?.params || {};
  const threadId = extractThreadIdentifier(params);
  const turnId = extractTurnIdentifier(params);

  if (isAssistantMessageMethod(method, params)) {
    const text = extractAssistantText(params);
    if (!text) {
      return null;
    }
    return {
      type: "im.agent_reply",
      payload: {
        threadId,
        turnId,
        text,
      },
    };
  }

  if (method === "turn/started" || method === "turn/start") {
    return {
      type: "im.run_state",
      payload: {
        threadId,
        turnId,
        state: "streaming",
      },
    };
  }

  if (method === "turn/completed") {
    const turnStatus = normalizeIdentifier(params?.turn?.status).toLowerCase();
    const isFailed = turnStatus === "failed" || !!params?.turn?.error || !!params?.error;
    if (isFailed) {
      return {
        type: "im.run_state",
        payload: {
          threadId,
          turnId,
          state: "failed",
          text: extractTurnFailureText(params),
        },
      };
    }
    if (turnStatus === "interrupted" || turnStatus === "cancelled") {
      return {
        type: "im.run_state",
        payload: {
          threadId,
          turnId,
          state: "cancelled",
          text: "已停止",
        },
      };
    }
    return {
      type: "im.run_state",
      payload: {
        threadId,
        turnId,
        state: "completed",
      },
    };
  }

  if (method === "turn/failed") {
    return {
      type: "im.run_state",
      payload: {
        threadId,
        turnId,
        state: "failed",
        text: extractTurnFailureText(params),
      },
    };
  }

  if (method === "turn/cancelled") {
    return {
      type: "im.run_state",
      payload: {
        threadId,
        turnId,
        state: "cancelled",
        text: "已停止",
      },
    };
  }

  if (isApprovalRequestMethod(method)) {
    return {
      type: "im.approval_request",
      payload: {
        threadId,
        reason: params.reason || "",
        command: params.command || "",
      },
    };
  }

  return null;
}

function trackRunningTurn(activeTurnIdByThreadId, message) {
  const method = message?.method;
  const params = message?.params || {};
  const threadId = extractTrackThreadId(params);
  const turnId = extractTrackTurnId(params);

  if (!threadId) {
    return;
  }

  if ((method === "turn/started" || method === "turn/start") && turnId) {
    activeTurnIdByThreadId.set(threadId, turnId);
    return;
  }

  if (method === "turn/completed" || method === "turn/failed" || method === "turn/cancelled") {
    activeTurnIdByThreadId.delete(threadId);
  }
}

function buildApprovalRequestKey(threadId, requestId) {
  const normalizedThreadId = normalizeIdentifier(threadId);
  const normalizedRequestId = requestId == null ? "" : String(requestId).trim();
  if (!normalizedThreadId || !normalizedRequestId) {
    return "";
  }
  return `${normalizedThreadId}:${normalizedRequestId}`;
}

function clearPendingApprovalsForThread(pendingApprovalByThreadId, pendingApprovalByRequestKey, threadId) {
  const normalizedThreadId = normalizeIdentifier(threadId);
  if (!normalizedThreadId) {
    return;
  }

  pendingApprovalByThreadId.delete(normalizedThreadId);
  if (!(pendingApprovalByRequestKey instanceof Map) || pendingApprovalByRequestKey.size === 0) {
    return;
  }

  for (const [requestKey, approval] of pendingApprovalByRequestKey.entries()) {
    if (approval?.threadId === normalizedThreadId || requestKey.startsWith(`${normalizedThreadId}:`)) {
      pendingApprovalByRequestKey.delete(requestKey);
    }
  }
}

function trackPendingApproval(pendingApprovalByThreadId, pendingApprovalByRequestKey, message) {
  const method = message?.method;
  const params = message?.params || {};
  const threadId = extractTrackThreadId(params);
  const commandTokens = extractApprovalCommandTokens(params);

  if (isApprovalRequestMethod(method) && threadId && message?.id != null) {
    const requestKey = buildApprovalRequestKey(threadId, message.id);
    const approval = {
      requestId: message.id,
      requestKey,
      createdAt: Date.now(),
      method,
      threadId,
      reason: params.reason || "",
      command: extractApprovalDisplayCommand(params, commandTokens),
      commandTokens,
      chatId: "",
      replyToMessageId: "",
      resolution: "",
      cardMessageId: "",
    };
    pendingApprovalByThreadId.set(threadId, approval);
    if (requestKey && pendingApprovalByRequestKey instanceof Map) {
      pendingApprovalByRequestKey.set(requestKey, approval);
    }
    return;
  }

  if (method === "turn/completed" || method === "turn/failed" || method === "turn/cancelled") {
    clearPendingApprovalsForThread(pendingApprovalByThreadId, pendingApprovalByRequestKey, threadId);
  }
}

function trackRunKeyState(currentRunKeyByThreadId, activeTurnIdByThreadId, message) {
  const method = message?.method;
  const params = message?.params || {};
  const threadId = extractTrackThreadId(params);
  const turnId = extractTrackTurnId(params) || activeTurnIdByThreadId.get(threadId) || "";
  if (!threadId) {
    return;
  }

  if ((method === "turn/started" || method === "turn/start") && turnId) {
    currentRunKeyByThreadId.set(threadId, buildRunKey(threadId, turnId));
    return;
  }

  if (method === "turn/completed" || method === "turn/failed" || method === "turn/cancelled") {
    if (turnId) {
      currentRunKeyByThreadId.set(threadId, buildRunKey(threadId, turnId));
    }
  }
}

function isApprovalRequestMethod(method) {
  return typeof method === "string" && method.endsWith("requestApproval");
}

function buildApprovalResponsePayload(decision) {
  return { decision };
}

function buildRunKey(threadId, turnId) {
  return `${threadId}:${turnId || "pending"}`;
}

function extractTurnIdFromRunKey(runKey) {
  if (!runKey || !runKey.includes(":")) {
    return "";
  }
  return runKey.slice(runKey.indexOf(":") + 1);
}

function extractCreatedMessageId(response) {
  return response?.data?.message_id || "";
}

function extractThreadsFromListResponse(response) {
  const threads = response?.result?.data;
  if (!Array.isArray(threads)) {
    return [];
  }

  return threads
    .map((thread) => ({
      id: normalizeIdentifier(thread?.id),
      cwd: normalizeWorkspacePath(normalizeDisplayText(thread?.cwd)),
      title: normalizeDisplayText(thread?.name) || normalizeDisplayText(thread?.preview),
      updatedAt: Number(thread?.updatedAt || 0),
      sourceKind: extractThreadSourceKind(thread),
    }))
    .filter((thread) => thread.id);
}

function extractThreadListCursor(response) {
  return typeof response?.result?.nextCursor === "string" ? response.result.nextCursor : "";
}

function extractRecentConversationFromResumeResponse(response, turnLimit = 3) {
  const turns = response?.result?.thread?.turns;
  if (!Array.isArray(turns) || !turns.length) {
    return [];
  }

  const recentTurns = turns.slice(-turnLimit);
  const messages = [];

  for (const turn of recentTurns) {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    for (const item of items) {
      const normalized = normalizeResumedConversationItem(item);
      if (normalized) {
        messages.push(normalized);
      }
    }
  }

  return dedupeRecentConversationMessages(messages).slice(-6);
}

function extractLatestAssistantMessageFromResumeResponse(response) {
  const turns = response?.result?.thread?.turns;
  if (!Array.isArray(turns) || !turns.length) {
    return "";
  }

  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const items = Array.isArray(turns[turnIndex]?.items) ? turns[turnIndex].items : [];
    for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const normalized = normalizeResumedConversationItem(items[itemIndex]);
      if (normalized?.role === "assistant" && normalized.text) {
        return normalized.text;
      }
    }
  }

  return "";
}

function extractLatestUserMessageFromResumeResponse(response) {
  const turns = response?.result?.thread?.turns;
  if (!Array.isArray(turns) || !turns.length) {
    return "";
  }

  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const items = Array.isArray(turns[turnIndex]?.items) ? turns[turnIndex].items : [];
    for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const normalized = normalizeResumedConversationItem(items[itemIndex]);
      if (normalized?.role === "user" && normalized.text) {
        return normalized.text;
      }
    }
  }

  return "";
}

function eventShouldClearPendingReaction(event) {
  if (!event || typeof event !== "object") {
    return false;
  }

  if (event.type === "im.run_state") {
    const state = String(event.payload?.state || "").toLowerCase();
    return state === "completed" || state === "failed" || state === "cancelled";
  }

  if (event.type === "im.approval_request") {
    return true;
  }

  return false;
}

function extractAssistantText(params) {
  const directText = [
    params?.delta,
    params?.item?.text,
  ];
  for (const value of directText) {
    const normalized = normalizeDisplayText(value);
    if (normalized) {
      return normalized;
    }
  }

  const contentObjects = [
    params?.item?.content,
    params?.content,
  ];
  for (const content of contentObjects) {
    const extracted = extractTextFromContent(content);
    if (extracted) {
      return extracted;
    }
  }

  return "";
}

function extractTurnFailureText(params) {
  const errorObj = params?.turn?.error || params?.error || {};
  const rawMessage = normalizeDisplayText(errorObj?.message);
  const parsed = parseEmbeddedErrorMessage(rawMessage);
  const detail = normalizeDisplayText(parsed?.detail || parsed?.message || parsed?.error);
  if (detail) {
    return `执行失败：${detail}`;
  }
  if (rawMessage) {
    return `执行失败：${rawMessage}`;
  }
  return "执行失败";
}

function parseEmbeddedErrorMessage(raw) {
  const message = normalizeIdentifier(raw);
  if (!message) {
    return null;
  }
  if (!(message.startsWith("{") && message.endsWith("}"))) {
    return null;
  }
  try {
    const parsed = JSON.parse(message);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function extractTrackThreadId(params) {
  return normalizeIdentifier(params?.threadId);
}

function extractTrackTurnId(params) {
  return normalizeIdentifier(params?.turnId || params?.turn?.id);
}

function isAssistantMessageMethod(method, params) {
  if (method === "item/agentMessage/delta") {
    return true;
  }

  if (method === "item/completed") {
    return looksLikeAssistantPayload(params);
  }

  return false;
}

function looksLikeAssistantPayload(params) {
  const itemType = typeof params?.item?.type === "string"
    ? params.item.type.trim().toLowerCase()
    : "";
  return itemType === "agentmessage";
}

function isCommandApprovalMethod(method) {
  const normalizedMethod = String(method || "").trim().toLowerCase();
  if (!normalizedMethod) {
    return false;
  }

  const compact = normalizedMethod.replace(/[^a-z]/g, "");
  return (
    compact.includes("commandexecutionrequestapproval")
    || compact.includes("commandrequestapproval")
  );
}

function isWorkspaceApprovalCommand(rawText) {
  const normalizedText = typeof rawText === "string" ? rawText.trim().toLowerCase() : "";
  return (
    normalizedText === "/codex approve workspace"
    || normalizedText.endsWith(" approve workspace")
  );
}

function extractApprovalCommandTokens(params) {
  return normalizeCommandTokens(extractTokens(params));
}

function matchesCommandPrefix(command, allowlist) {
  const normalizedCommand = normalizeCommandTokens(command);
  if (!normalizedCommand.length || !Array.isArray(allowlist)) {
    return false;
  }

  return allowlist.some((prefix) => {
    const normalizedPrefix = normalizeCommandTokens(prefix);
    if (!normalizedPrefix.length || normalizedPrefix.length > normalizedCommand.length) {
      return false;
    }

    for (let index = 0; index < normalizedPrefix.length; index += 1) {
      if (normalizedPrefix[index] !== normalizedCommand[index]) {
        return false;
      }
    }
    return true;
  });
}

function normalizeCommandTokens(tokens) {
  if (!Array.isArray(tokens)) {
    return [];
  }
  return tokens
    .map((token) => (typeof token === "string" ? token.trim() : ""))
    .filter(Boolean);
}

function buildApprovalCommandPreview(tokens) {
  const normalized = normalizeCommandTokens(tokens);
  if (!normalized.length) {
    return "";
  }
  return normalized.map((token) => (token.includes(" ") ? JSON.stringify(token) : token)).join(" ");
}

function extractApprovalDisplayCommand(params, commandTokens) {
  const rawCommand = params?.command;
  if (typeof rawCommand === "string" && rawCommand.trim()) {
    return rawCommand.trim();
  }
  if (Array.isArray(rawCommand)) {
    const normalized = normalizeCommandTokens(rawCommand);
    if (normalized.length) {
      return normalized.map((token) => (token.includes(" ") ? JSON.stringify(token) : token)).join(" ");
    }
  }
  return buildApprovalCommandPreview(commandTokens);
}

function extractTokens(value) {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.every((entry) => typeof entry === "string")
      ? value.map((entry) => entry.trim()).filter(Boolean)
      : [];
  }
  if (typeof value === "string") {
    return splitCommandLine(value);
  }
  if (typeof value !== "object") {
    return [];
  }

  const objectValue = value;
  for (const key of APPROVAL_COMMAND_KEYS) {
    const tokens = extractTokens(objectValue[key]);
    if (tokens.length) {
      return tokens;
    }
  }

  for (const [key, nested] of Object.entries(objectValue)) {
    const normalized = key.toLowerCase();
    if (normalized.includes("execpolicy") || normalized.includes("exec_policy")) {
      const tokens = extractTokens(nested);
      if (tokens.length) {
        return tokens;
      }
    }
  }

  return [];
}

function splitCommandLine(input) {
  const tokens = [];
  let current = "";
  let quote = null;
  let escaped = false;

  for (const char of String(input || "")) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }

  if (current) {
    tokens.push(current);
  }
  return tokens;
}


function extractThreadSourceKind(thread) {
  return normalizeIdentifier(thread?.source) || "unknown";
}

function dedupeRecentConversationMessages(messages) {
  const deduped = [];
  for (const message of messages) {
    const previous = deduped[deduped.length - 1];
    if (previous && previous.role === message.role && previous.text === message.text) {
      continue;
    }
    deduped.push(message);
  }
  return deduped;
}

function normalizeResumedConversationItem(item) {
  if (!item || typeof item !== "object") {
    return null;
  }

  const itemType = String(item.type || "").toLowerCase();
  if (itemType === "usermessage") {
    const text = extractTextFromContent(item.content);
    return text ? { role: "user", text } : null;
  }

  if (itemType === "agentmessage") {
    const text = extractTextFromContent(item.text);
    return text ? { role: "assistant", text } : null;
  }

  if (itemType === "commandexecution") {
    const text = buildCommandExecutionTranscript(item);
    return text ? { role: "command", text } : null;
  }

  return null;
}

function buildCommandExecutionTranscript(item) {
  if (!item || typeof item !== "object") {
    return "";
  }

  const command = normalizeDisplayText(item.command)
    || normalizeDisplayText(item.commandActions?.[0]?.command);
  const status = normalizeIdentifier(item.status).toLowerCase();
  const exitCode = Number.isInteger(item.exitCode) ? item.exitCode : null;
  const lines = [];

  if (status === "completed" && exitCode === 0) {
    lines.push("状态：已完成");
  } else if (status === "completed" && exitCode !== null) {
    lines.push(`状态：失败（退出码 ${exitCode}）`);
  } else if (status === "inprogress") {
    lines.push("状态：运行中");
  } else if (status) {
    lines.push(`状态：${status}`);
  }

  if (command) {
    lines.push(`命令：${truncateCommandDisplay(command, 160)}`);
  }

  const output = normalizeDisplayText(item.aggregatedOutput);
  if (output) {
    lines.push(`输出：${truncateCommandDisplay(output.replace(/\s+/g, " "), 160)}`);
  }

  return lines.join("\n");
}

function truncateCommandDisplay(text, maxLength) {
  const chars = Array.from(String(text || ""));
  if (!Number.isFinite(maxLength) || maxLength <= 0 || chars.length <= maxLength) {
    return chars.join("");
  }
  return `${chars.slice(0, maxLength).join("")}...`;
}

function extractThreadIdentifier(params) {
  return normalizeIdentifier(params?.threadId);
}

function extractTurnIdentifier(params) {
  return normalizeIdentifier(params?.turnId || params?.turn?.id);
}

function normalizeIdentifier(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function extractTextFromContent(content) {
  const directText = normalizeDisplayText(content);
  if (directText) {
    return directText;
  }

  if (!content) {
    return "";
  }

  if (Array.isArray(content)) {
    const parts = [];
    for (const entry of content) {
      const normalizedEntry = normalizeDisplayText(entry);
      if (normalizedEntry) {
        parts.push(normalizedEntry);
        continue;
      }
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const entryType = String(entry.type || "").toLowerCase();
      if (entryType === "text") {
        const normalizedText = normalizeDisplayText(entry.text);
        if (normalizedText) {
          parts.push(normalizedText);
        }
      }
    }
    return parts.join("\n").trim();
  }

  if (typeof content !== "object") {
    return "";
  }

  const normalizedText = normalizeDisplayText(content.text);
  if (normalizedText) {
    return normalizedText;
  }

  return "";
}

function normalizeDisplayText(value) {
  return normalizeIdentifier(repairPotentialMojibake(value));
}

module.exports = {
  buildApprovalResponsePayload,
  buildApprovalRequestKey,
  buildBindingMetadata,
  clearPendingApprovalsForThread,
  buildRunKey,
  eventShouldClearPendingReaction,
  extractCreatedMessageId,
  extractThreadId,
  extractThreadListCursor,
  extractThreadsFromListResponse,
  extractTurnIdFromRunKey,
  extractLatestAssistantMessageFromResumeResponse,
  extractLatestUserMessageFromResumeResponse,
  extractRecentConversationFromResumeResponse,
  isCommandApprovalMethod,
  isWorkspaceApprovalCommand,
  mapCodexMessageToImEvent,
  matchesCommandPrefix,
  normalizeCommandTokens,
  trackPendingApproval,
  trackRunKeyState,
  trackRunningTurn,
};
