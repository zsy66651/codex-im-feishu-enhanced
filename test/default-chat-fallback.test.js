const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const eventService = require("../src/app/codex-event-service");
const { SessionStore } = require("../src/infra/storage/session-store");

test("deliverToFeishu falls back to the configured default chat and tracks the workspace", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-default-chat-"));
  const filePath = path.join(tempDir, "sessions.json");
  const sessionStore = new SessionStore({ filePath });
  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
      defaultWorkspaceId: "default",
      defaultCodexModel: "gpt-5.4",
      defaultCodexEffort: "xhigh",
      feishu: {
        defaultChatId: "chat-default",
      },
    },
    sessionStore,
    lastAssistantMessageIdByThreadId: new Map(),
    lastAssistantPreviewByThreadId: new Map([["thread-desktop", "desktop result preview"]]),
    resumedThreadIds: new Set(),
    upsertAssistantReplyCard() {
      return Promise.resolve();
    },
    resolveLastChatContext() {
      return null;
    },
    resolveThreadTitle() {
      return "Desktop thread";
    },
    resolveThreadTaskSummary() {
      return "";
    },
    resolveThreadCommandHistory() {
      return [];
    },
    resolveWorkspaceRootForThread() {
      return "/repo/unbound";
    },
    setThreadBindingKey() {},
    setThreadWorkspaceRoot() {},
    buildCompletionNoticeCard(payload) {
      return {
        kind: "completion_notice",
        payload,
      };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "completion-default-chat-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  try {
    await eventService.deliverToFeishu(runtime, {
      type: "im.run_state",
      payload: {
        threadId: "thread-desktop",
        turnId: "turn-1",
        state: "completed",
      },
    });

    assert.equal(sentCards.length, 1);
    assert.equal(sentCards[0].chatId, "chat-default");

    const bindingKey = sessionStore.buildChatBindingKey({
      workspaceId: "default",
      chatId: "chat-default",
    });
    const binding = sessionStore.getBinding(bindingKey);
    assert(binding);
    assert.equal(binding.activeWorkspaceRoot, "/repo/unbound");
    assert.equal(binding.threadIdByWorkspaceRoot["/repo/unbound"], "thread-desktop");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("scanExternalThreadCompletions watches all workspaces when a default chat is configured", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-default-chat-scan-"));
  const sessionsRoot = path.join(tempDir, "sessions");
  fs.mkdirSync(sessionsRoot, { recursive: true });
  const rolloutPath = path.join(sessionsRoot, "rollout-thread-global.jsonl");
  const sessionsFile = path.join(tempDir, "bindings.json");
  const sessionStore = new SessionStore({ filePath: sessionsFile });
  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
      defaultWorkspaceId: "default",
      defaultCodexModel: "gpt-5.4",
      defaultCodexEffort: "xhigh",
      feishu: {
        defaultChatId: "chat-default",
      },
    },
    sessionStore,
    externalCompletionSignatureByThreadId: new Map(),
    externalChildCompletionSignatureByThreadId: new Map(),
    notifiedCompletionTurnIdByThreadId: new Map(),
    lastAssistantMessageIdByThreadId: new Map(),
    lastAssistantPreviewByThreadId: new Map(),
    threadTaskSummaryByThreadId: new Map(),
    lastTurnStateByThreadId: new Map(),
    workspaceRootByThreadId: new Map(),
    threadTitleByThreadId: new Map(),
    resolveLastChatContext() {
      return null;
    },
    resolveThreadTitle(threadId) {
      return this.threadTitleByThreadId.get(threadId) || threadId;
    },
    resolveThreadTaskSummary(threadId) {
      return this.threadTaskSummaryByThreadId.get(threadId) || "";
    },
    setThreadTaskSummary(threadId, summary) {
      this.threadTaskSummaryByThreadId.set(threadId, summary);
    },
    resolveThreadCommandHistory() {
      return [];
    },
    resolveWorkspaceRootForThread(threadId) {
      return this.workspaceRootByThreadId.get(threadId) || "";
    },
    setThreadWorkspaceRoot(threadId, workspaceRoot) {
      this.workspaceRootByThreadId.set(threadId, workspaceRoot);
    },
    setThreadTitle(threadId, title) {
      this.threadTitleByThreadId.set(threadId, title);
    },
    setThreadBindingKey() {},
    buildCompletionNoticeCard(payload) {
      return { kind: "completion_notice", payload };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "global-card-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  const originalSessionsRoot = process.env.CODEX_IM_CODEX_SESSIONS_ROOT;
  process.env.CODEX_IM_CODEX_SESSIONS_ROOT = sessionsRoot;

  fs.writeFileSync(rolloutPath, [
    JSON.stringify({
      timestamp: "2026-04-05T10:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "thread-global",
        cwd: "/repo/global",
      },
    }),
    JSON.stringify({
      timestamp: "2026-04-05T10:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "task_started",
        turn_id: "turn-old",
      },
    }),
    JSON.stringify({
      timestamp: "2026-04-05T10:00:05.000Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-old",
        last_agent_message: "old result",
      },
    }),
  ].join("\n"), "utf8");

  try {
    await eventService.seedExternalThreadCompletionState(runtime);
    assert.equal(sentCards.length, 0);

    fs.appendFileSync(rolloutPath, `\n${JSON.stringify({
      timestamp: "2026-04-05T10:01:01.000Z",
      type: "event_msg",
      payload: {
        type: "task_started",
        turn_id: "turn-new",
      },
    })}\n${JSON.stringify({
      timestamp: "2026-04-05T10:01:05.000Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-new",
        last_agent_message: "new global result",
      },
    })}`, "utf8");

    await eventService.scanExternalThreadCompletions(runtime);
    assert.equal(sentCards.length, 1);
    assert.equal(sentCards[0].chatId, "chat-default");
    assert.equal(sentCards[0].card.payload.summary, "new global result");

    const bindingKey = sessionStore.buildChatBindingKey({
      workspaceId: "default",
      chatId: "chat-default",
    });
    const binding = sessionStore.getBinding(bindingKey);
    assert(binding);
    assert.equal(binding.activeWorkspaceRoot, "/repo/global");
  } finally {
    if (originalSessionsRoot == null) {
      delete process.env.CODEX_IM_CODEX_SESSIONS_ROOT;
    } else {
      process.env.CODEX_IM_CODEX_SESSIONS_ROOT = originalSessionsRoot;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
