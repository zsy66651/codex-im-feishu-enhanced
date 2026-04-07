const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const eventService = require("../src/app/codex-event-service");
const bindingContext = require("../src/domain/session/binding-context");
const messageUtils = require("../src/infra/codex/message-utils");
const { SessionStore } = require("../src/infra/storage/session-store");

const CP1252_MAP = new Map([
  [0x80, "\u20AC"],
  [0x82, "\u201A"],
  [0x83, "\u0192"],
  [0x84, "\u201E"],
  [0x85, "\u2026"],
  [0x86, "\u2020"],
  [0x87, "\u2021"],
  [0x88, "\u02C6"],
  [0x89, "\u2030"],
  [0x8A, "\u0160"],
  [0x8B, "\u2039"],
  [0x8C, "\u0152"],
  [0x8E, "\u017D"],
  [0x91, "\u2018"],
  [0x92, "\u2019"],
  [0x93, "\u201C"],
  [0x94, "\u201D"],
  [0x95, "\u2022"],
  [0x96, "\u2013"],
  [0x97, "\u2014"],
  [0x98, "\u02DC"],
  [0x99, "\u2122"],
  [0x9A, "\u0161"],
  [0x9B, "\u203A"],
  [0x9C, "\u0153"],
  [0x9E, "\u017E"],
  [0x9F, "\u0178"],
]);

function encodeUtf8AsCp1252Mojibake(value) {
  return Array.from(
    Buffer.from(value, "utf8"),
    (byte) => CP1252_MAP.get(byte) || String.fromCodePoint(byte)
  ).join("");
}

test("handleCodexMessage tracks assistant preview and schedules workspace panel refresh", async () => {
  const scheduledWorkspaceRoots = [];
  const deliveredEvents = [];
  const finalReply = "\u6700\u7ec8\u7b54\u590d\u5185\u5bb9";
  const summaryUpdates = [];
  const runtime = {
    activeTurnIdByThreadId: new Map(),
    pendingApprovalByThreadId: new Map(),
    pendingApprovalByRequestKey: new Map(),
    currentRunKeyByThreadId: new Map(),
    lastTurnStateByThreadId: new Map(),
    lastAssistantPreviewByThreadId: new Map(),
    pruneRuntimeMapSizes() {},
    resolveWorkspaceRootForThread(threadId) {
      return threadId === "thread-1" ? "/repo/demo" : "";
    },
    scheduleWorkspacePanelRefresh(workspaceRoot) {
      scheduledWorkspaceRoots.push(workspaceRoot);
    },
    resolveLastChatContext() {
      return null;
    },
    deliverToFeishu(event) {
      deliveredEvents.push(event);
      return Promise.resolve();
    },
    setThreadTaskSummary(threadId, summary) {
      summaryUpdates.push({ threadId, summary });
    },
    clearPendingReactionForThread() {
      return Promise.resolve();
    },
    cleanupThreadRuntimeState() {},
  };

  eventService.handleCodexMessage(runtime, {
    method: "item/completed",
    params: {
      item: {
        type: "agentMessage",
        threadId: "thread-1",
        text: encodeUtf8AsCp1252Mojibake(`# \u7ed3\u679c\n${finalReply}`),
      },
    },
  });

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(runtime.lastAssistantPreviewByThreadId.get("thread-1"), finalReply);
  assert.deepEqual(summaryUpdates, [{ threadId: "thread-1", summary: finalReply }]);
  assert.deepEqual(scheduledWorkspaceRoots, ["/repo/demo"]);
  assert.equal(deliveredEvents.length, 1);
  assert.equal(deliveredEvents[0].type, "im.agent_reply");
});

test("handleCodexMessage caches workspace root and title from thread metadata events", async () => {
  const workspaceRoots = [];
  const titles = [];
  const runtime = {
    activeTurnIdByThreadId: new Map(),
    pendingApprovalByThreadId: new Map(),
    pendingApprovalByRequestKey: new Map(),
    currentRunKeyByThreadId: new Map(),
    lastTurnStateByThreadId: new Map(),
    lastAssistantPreviewByThreadId: new Map(),
    pruneRuntimeMapSizes() {},
    resolveWorkspaceRootForThread() {
      return "";
    },
    scheduleWorkspacePanelRefresh() {},
    resolveLastChatContext() {
      return null;
    },
    deliverToFeishu() {
      return Promise.resolve();
    },
    setThreadWorkspaceRoot(threadId, workspaceRoot) {
      workspaceRoots.push({ threadId, workspaceRoot });
    },
    setThreadTitle(threadId, title) {
      titles.push({ threadId, title });
    },
    clearPendingReactionForThread() {
      return Promise.resolve();
    },
    cleanupThreadRuntimeState() {},
  };

  eventService.handleCodexMessage(runtime, {
    method: "thread/started",
    params: {
      thread: {
        id: "thread-meta",
        cwd: "/repo/demo",
        preview: "\u5916\u90e8\u65b0\u7ebf\u7a0b",
      },
    },
  });

  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(workspaceRoots, [{ threadId: "thread-meta", workspaceRoot: "/repo/demo" }]);
  assert.deepEqual(titles, [{ threadId: "thread-meta", title: "\u5916\u90e8\u65b0\u7ebf\u7a0b" }]);
});

test("handleCodexMessage caches parent thread id from thread metadata events", async () => {
  const parentThreadIds = [];
  const runtime = {
    activeTurnIdByThreadId: new Map(),
    pendingApprovalByThreadId: new Map(),
    pendingApprovalByRequestKey: new Map(),
    currentRunKeyByThreadId: new Map(),
    lastTurnStateByThreadId: new Map(),
    lastAssistantPreviewByThreadId: new Map(),
    pruneRuntimeMapSizes() {},
    resolveWorkspaceRootForThread() {
      return "";
    },
    scheduleWorkspacePanelRefresh() {},
    resolveLastChatContext() {
      return null;
    },
    deliverToFeishu() {
      return Promise.resolve();
    },
    setThreadParentThreadId(threadId, parentThreadId) {
      parentThreadIds.push({ threadId, parentThreadId });
    },
    clearPendingReactionForThread() {
      return Promise.resolve();
    },
    cleanupThreadRuntimeState() {},
  };

  eventService.handleCodexMessage(runtime, {
    method: "thread/started",
    params: {
      thread: {
        id: "thread-child",
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: "thread-parent",
            },
          },
        },
      },
    },
  });

  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(parentThreadIds, [{ threadId: "thread-child", parentThreadId: "thread-parent" }]);
});

test("deliverToFeishu uses assistant result summary instead of original prompt", async () => {
  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
    },
    lastAssistantMessageIdByThreadId: new Map(),
    lastAssistantPreviewByThreadId: new Map([["thread-1", "\u5df2\u5b8c\u6210\u771f\u6b63\u7ed3\u679c\u6982\u89c8"]]),
    upsertAssistantReplyCard() {
      return Promise.reject(new Error("reply card patch failed"));
    },
    resolveLastChatContext() {
      return {
        chatId: "chat-1",
        messageId: "message-1",
        threadKey: "",
        text: "这是本次真正的问题",
      };
    },
    resolveThreadTitle() {
      return "\u7ebf\u7a0b\u6807\u9898";
    },
    resolveThreadTaskSummary() {
      return "\u8fd9\u662f\u539f\u59cb\u63d0\u793a\u8bcd";
    },
    setThreadTaskSummary(threadId, summary) {
      sentCards.push({ summarySync: { threadId, summary } });
    },
    buildCompletionNoticeCard(payload) {
      return {
        kind: "completion_notice",
        payload,
      };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "completion-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  await eventService.deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: {
      threadId: "thread-1",
      turnId: "turn-1",
      state: "completed",
    },
  });

  const completionCard = sentCards.find((entry) => entry.chatId === "chat-1");
  assert.ok(completionCard);
  assert.equal(completionCard.replyToMessageId, "message-1");
  assert.equal(completionCard.card.kind, "completion_notice");
  assert.equal(completionCard.card.payload.prompt, "这是本次真正的问题");
  assert.equal(completionCard.card.payload.summary, "\u5df2\u5b8c\u6210\u771f\u6b63\u7ed3\u679c\u6982\u89c8");
  assert.deepEqual(
    sentCards.find((entry) => entry.summarySync)?.summarySync,
    { threadId: "thread-1", summary: "\u5df2\u5b8c\u6210\u771f\u6b63\u7ed3\u679c\u6982\u89c8" }
  );
});

test("deliverToFeishu skips completion notice for child threads", async () => {
  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
    },
    lastAssistantMessageIdByThreadId: new Map(),
    parentThreadIdByThreadId: new Map([["thread-child", "thread-parent"]]),
    upsertAssistantReplyCard() {
      return Promise.resolve();
    },
    resolveLastChatContext() {
      return {
        chatId: "chat-1",
        messageId: "message-1",
        threadKey: "",
      };
    },
    resolveThreadTitle() {
      return "\u5b50\u7ebf\u7a0b";
    },
    resolveThreadTaskSummary() {
      return "\u4e0d\u5e94\u8be5\u53d1\u63d0\u9192";
    },
    buildCompletionNoticeCard(payload) {
      return {
        kind: "completion_notice",
        payload,
      };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "completion-child-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  await eventService.deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: {
      threadId: "thread-child",
      turnId: "turn-1",
      state: "completed",
    },
  });

  assert.equal(sentCards.length, 0);
});

test("deliverToFeishu still skips child completion after runtime cleanup", async () => {
  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
    },
    activeTurnIdByThreadId: new Map(),
    pendingApprovalByThreadId: new Map(),
    pendingApprovalByRequestKey: new Map(),
    pendingChatContextByThreadId: new Map(),
    bindingKeyByThreadId: new Map(),
    workspaceRootByThreadId: new Map(),
    parentThreadIdByThreadId: new Map([["thread-child", "thread-parent"]]),
    lastAssistantPreviewByThreadId: new Map(),
    replyCardByRunKey: new Map(),
    lastAssistantMessageIdByThreadId: new Map(),
    disposeReplyRunState() {},
    upsertAssistantReplyCard() {
      return Promise.resolve();
    },
    resolveLastChatContext() {
      return {
        chatId: "chat-1",
        messageId: "message-1",
        threadKey: "",
      };
    },
    resolveThreadTitle() {
      return "\u5b50\u7ebf\u7a0b";
    },
    resolveThreadTaskSummary() {
      return "\u4e0d\u5e94\u8be5\u53d1\u63d0\u9192";
    },
    buildCompletionNoticeCard(payload) {
      return {
        kind: "completion_notice",
        payload,
      };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "completion-child-replay-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  bindingContext.cleanupThreadRuntimeState(runtime, "thread-child");

  await eventService.deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: {
      threadId: "thread-child",
      turnId: "turn-1",
      state: "completed",
    },
  });

  assert.equal(runtime.parentThreadIdByThreadId.get("thread-child"), "thread-parent");
  assert.equal(sentCards.length, 0);
});

test("extractThreadsFromListResponse repairs mojibake thread metadata from Codex app-server", () => {
  const title = "\u65b0API\u652f\u6301\u98de\u4e66\u8bbf\u95eecodex";
  const cwd = "D:/OneDrive/OneDrive/library/\u738b\u96ea\u677e\u7684\u77e5\u8bc6\u5e93/\u738b\u96ea\u677e\u7684\u77e5\u8bc6\u5e93";
  const preview = "\u6211\u7528\u5176\u4ed6\u7684API\u505acodex\u548c\u98de\u4e66\u7684\u8fde\u63a5";
  const threads = messageUtils.extractThreadsFromListResponse({
    result: {
      data: [
        {
          id: "thread-1",
          cwd: encodeUtf8AsCp1252Mojibake(cwd),
          name: encodeUtf8AsCp1252Mojibake(title),
          preview: encodeUtf8AsCp1252Mojibake(preview),
          updatedAt: 123,
          source: "vscode",
        },
      ],
    },
  });

  assert.equal(threads.length, 1);
  assert.equal(threads[0].title, title);
  assert.equal(threads[0].cwd, cwd);
  assert.doesNotMatch(threads[0].title, /Ã¦|Ã§/);
  assert.doesNotMatch(threads[0].cwd, /Ã§Å½â€¹|Ã©â€ºÂª/);
});

test("deliverToFeishu completion fallback text stays readable when notice card fails", async () => {
  const sentInfo = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
    },
    lastAssistantMessageIdByThreadId: new Map(),
    upsertAssistantReplyCard() {
      return Promise.resolve();
    },
    resolveLastChatContext() {
      return {
        chatId: "chat-1",
        messageId: "message-1",
        threadKey: "",
      };
    },
    resolveThreadTitle() {
      return "";
    },
    resolveThreadTaskSummary() {
      return "\u540c\u6b65\u7ebf\u7a0b\u70ed\u5237\u65b0\u4fee\u590d";
    },
    buildCompletionNoticeCard(payload) {
      return {
        kind: "completion_notice",
        payload,
      };
    },
    sendInteractiveCard() {
      return Promise.reject(new Error("completion card failed"));
    },
    sendInfoCardMessage(args) {
      sentInfo.push(args);
      return Promise.resolve();
    },
  };

  await eventService.deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: {
      threadId: "thread-1",
      turnId: "turn-1",
      state: "completed",
    },
  });

  assert.equal(sentInfo.length, 1);
  assert.match(sentInfo[0].text, /\u7ebf\u7a0b\uff1athread-1/);
  assert.match(sentInfo[0].text, /\u4efb\u52a1\u5df2\u5b8c\u6210/);
  assert.match(sentInfo[0].text, /\/codex message \u67e5\u770b\u7ed3\u679c/);
  assert.doesNotMatch(sentInfo[0].text, /\?{3,}/);
});

test("deliverToFeishu completion notice falls back to bound workspace chat for desktop thread", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-completion-fallback-"));
  const filePath = path.join(tempDir, "sessions.json");
  const sessionStore = new SessionStore({ filePath });
  const normalized = {
    workspaceId: "default",
    chatId: "chat-workspace",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  };
  const bindingKey = sessionStore.buildBindingKey(normalized);
  sessionStore.setActiveWorkspaceRoot(bindingKey, "/repo/demo");
  sessionStore.setThreadIdForWorkspace(bindingKey, "/repo/demo", "thread-feishu", normalized);
  sessionStore.setThreadVisibilityScopeForWorkspace(bindingKey, "/repo/demo", {
    sinceTimestamp: 1,
    includeThreadIds: ["thread-desktop"],
  });

  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
    },
    sessionStore,
    lastAssistantMessageIdByThreadId: new Map(),
    bindingKeyByThreadId: new Map(),
    upsertAssistantReplyCard() {
      return Promise.resolve();
    },
    resolveLastChatContext() {
      return null;
    },
    resolveThreadTitle() {
      return "桌面端线程";
    },
    resolveThreadTaskSummary() {
      return "桌面端发起的完成提醒";
    },
    resolveWorkspaceRootForThread(threadId) {
      return threadId === "thread-desktop" ? "/repo/demo" : "";
    },
    ensureThreadResumed() {
      return Promise.resolve();
    },
    buildCompletionNoticeCard(payload) {
      return {
        kind: "completion_notice",
        payload,
      };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "completion-desktop-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  await eventService.deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: {
      threadId: "thread-desktop",
      turnId: "turn-1",
      state: "completed",
    },
  });

  assert.equal(sentCards.length, 1);
  assert.equal(sentCards[0].chatId, "chat-workspace");
  assert.equal(sentCards[0].replyToMessageId, "");
  assert.equal(sentCards[0].card.kind, "completion_notice");

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("deliverToFeishu resolves the latest prompt for desktop completion notices", async () => {
  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
    },
    codex: {
      resumeThread() {
        return Promise.resolve({
          result: {
            thread: {
              turns: [
                {
                  items: [
                    {
                      type: "userMessage",
                      content: "第一条问题",
                    },
                  ],
                },
                {
                  items: [
                    {
                      type: "userMessage",
                      content: "这次输出真正对应的问题",
                    },
                    {
                      type: "agentMessage",
                      text: "最终结果",
                    },
                  ],
                },
              ],
            },
          },
        });
      },
    },
    lastAssistantMessageIdByThreadId: new Map(),
    lastAssistantPreviewByThreadId: new Map([["thread-desktop", "最终结果概览"]]),
    upsertAssistantReplyCard() {
      return Promise.resolve();
    },
    resolveLastChatContext() {
      return {
        chatId: "chat-1",
        messageId: "message-1",
        threadKey: "",
      };
    },
    resolveThreadTitle() {
      return "第一条问题";
    },
    resolveThreadTaskSummary() {
      return "";
    },
    resolveThreadCommandHistory() {
      return [];
    },
    resolveWorkspaceRootForThread() {
      return "";
    },
    buildCompletionNoticeCard(payload) {
      return {
        kind: "completion_notice",
        payload,
      };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "completion-prompt-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  await eventService.deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: {
      threadId: "thread-desktop",
      turnId: "turn-1",
      state: "completed",
    },
  });

  assert.equal(sentCards.length, 1);
  assert.equal(sentCards[0].card.payload.prompt, "这次输出真正对应的问题");
});

test("deliverToFeishu falls back to completed command outcome when no assistant summary exists", async () => {
  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
    },
    lastAssistantMessageIdByThreadId: new Map(),
    lastAssistantPreviewByThreadId: new Map(),
    upsertAssistantReplyCard() {
      return Promise.resolve();
    },
    resolveLastChatContext() {
      return {
        chatId: "chat-1",
        messageId: "message-1",
        threadKey: "",
      };
    },
    resolveThreadTitle() {
      return "\u547d\u4ee4\u7ebf\u7a0b";
    },
    resolveThreadTaskSummary() {
      return "\u539f\u59cb\u63d0\u793a\u8bcd";
    },
    resolveThreadCommandHistory() {
      return [{
        id: "cmd-1",
        status: "completed",
        command: "git status --short",
        output: "",
        exitCode: 0,
        updatedAt: Date.now(),
      }];
    },
    buildCompletionNoticeCard(payload) {
      return {
        kind: "completion_notice",
        payload,
      };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "completion-command-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  await eventService.deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: {
      threadId: "thread-command",
      turnId: "turn-1",
      state: "completed",
    },
  });

  assert.equal(sentCards.length, 1);
  assert.equal(sentCards[0].card.payload.summary, "\u5ba2\u6237\u7aef\u8fdb\u7a0b\u5df2\u5b8c\u6210\uff1agit status --short");
});

test("deliverToFeishu resolves workspace from thread/list for a newly created external thread", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-thread-list-fallback-"));
  const filePath = path.join(tempDir, "sessions.json");
  const sessionStore = new SessionStore({ filePath });
  const normalized = {
    workspaceId: "default",
    chatId: "chat-workspace",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  };
  const bindingKey = sessionStore.buildBindingKey(normalized);
  sessionStore.setActiveWorkspaceRoot(bindingKey, "/repo/demo");
  sessionStore.setThreadIdForWorkspace(bindingKey, "/repo/demo", "thread-feishu", normalized);
  sessionStore.setThreadVisibilityScopeForWorkspace(bindingKey, "/repo/demo", {
    sinceTimestamp: 1,
    includeThreadIds: ["thread-external"],
  });

  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
    },
    sessionStore,
    codex: {
      listThreads() {
        return Promise.resolve({
          result: {
            data: [{
              id: "thread-external",
              cwd: "/repo/demo",
              updatedAt: Date.now(),
            }],
            nextCursor: "",
          },
        });
      },
    },
    lastAssistantMessageIdByThreadId: new Map(),
    lastAssistantPreviewByThreadId: new Map([["thread-external", "\u65b0\u7ebf\u7a0b\u5b8c\u6210\u63d0\u9192\u5df2\u6253\u901a"]]),
    bindingKeyByThreadId: new Map(),
    upsertAssistantReplyCard() {
      return Promise.resolve();
    },
    resolveLastChatContext() {
      return null;
    },
    resolveThreadTitle() {
      return "\u5916\u90e8\u65b0\u7ebf\u7a0b";
    },
    resolveThreadTaskSummary() {
      return "";
    },
    setThreadTaskSummary() {},
    resolveThreadCommandHistory() {
      return [];
    },
    resolveWorkspaceRootForThread() {
      return "";
    },
    ensureThreadResumed() {
      throw new Error("should not need thread/resume when thread/list already provides cwd");
    },
    buildCompletionNoticeCard(payload) {
      return {
        kind: "completion_notice",
        payload,
      };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "completion-thread-list-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  await eventService.deliverToFeishu(runtime, {
    type: "im.run_state",
    payload: {
      threadId: "thread-external",
      turnId: "turn-1",
      state: "completed",
    },
  });

  assert.equal(sentCards.length, 1);
  assert.equal(sentCards[0].chatId, "chat-workspace");
  assert.equal(sentCards[0].card.payload.summary, "\u65b0\u7ebf\u7a0b\u5b8c\u6210\u63d0\u9192\u5df2\u6253\u901a");

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("seedExternalThreadCompletionState suppresses old rollout completions until a new one appears", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-external-seed-"));
  const sessionsRoot = path.join(tempDir, "sessions");
  fs.mkdirSync(sessionsRoot, { recursive: true });
  const sessionsFile = path.join(tempDir, "bindings.json");
  const sessionStore = new SessionStore({ filePath: sessionsFile });
  const normalized = {
    workspaceId: "default",
    chatId: "chat-seed",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  };
  const bindingKey = sessionStore.buildBindingKey(normalized);
  sessionStore.setActiveWorkspaceRoot(bindingKey, "/repo/demo");
  sessionStore.setThreadIdForWorkspace(bindingKey, "/repo/demo", "thread-bound", normalized);
  const rolloutPath = path.join(sessionsRoot, "rollout-thread-seed.jsonl");
  fs.writeFileSync(rolloutPath, [
    JSON.stringify({
      timestamp: "2026-03-30T03:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "thread-seed",
        cwd: "/repo/demo",
      },
    }),
    JSON.stringify({
      timestamp: "2026-03-30T03:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "task_started",
        turn_id: "turn-old",
      },
    }),
    JSON.stringify({
      timestamp: "2026-03-30T03:00:05.000Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-old",
        last_agent_message: "old result",
      },
    }),
  ].join("\n"), "utf8");
  const originalSessionsRoot = process.env.CODEX_IM_CODEX_SESSIONS_ROOT;
  process.env.CODEX_IM_CODEX_SESSIONS_ROOT = sessionsRoot;

  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
      codexCommand: "",
    },
    sessionStore,
    externalCompletionSignatureByThreadId: new Map(),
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
    buildCompletionNoticeCard(payload) {
      return { kind: "completion_notice", payload };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "seed-card-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  try {
    await eventService.seedExternalThreadCompletionState(runtime);
    assert.equal(sentCards.length, 0);

    await eventService.scanExternalThreadCompletions(runtime);
    assert.equal(sentCards.length, 0);

    fs.appendFileSync(rolloutPath, `\n${JSON.stringify({
      timestamp: "2026-03-30T03:01:01.000Z",
      type: "event_msg",
      payload: {
        type: "task_started",
        turn_id: "turn-new",
      },
    })}\n${JSON.stringify({
      timestamp: "2026-03-30T03:01:05.000Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-new",
        last_agent_message: "new result",
      },
    })}`, "utf8");

    await eventService.scanExternalThreadCompletions(runtime);
    assert.equal(sentCards.length, 1);
    assert.equal(sentCards[0].chatId, "chat-seed");
    assert.equal(sentCards[0].card.payload.summary, "new result");

    await eventService.scanExternalThreadCompletions(runtime);
    assert.equal(sentCards.length, 1);
  } finally {
    if (originalSessionsRoot == null) {
      delete process.env.CODEX_IM_CODEX_SESSIONS_ROOT;
    } else {
      process.env.CODEX_IM_CODEX_SESSIONS_ROOT = originalSessionsRoot;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("scanExternalThreadCompletions ignores child rollouts and still notifies top-level threads", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-external-child-skip-"));
  const sessionsRoot = path.join(tempDir, "sessions");
  fs.mkdirSync(sessionsRoot, { recursive: true });
  const sessionsFile = path.join(tempDir, "bindings.json");
  const sessionStore = new SessionStore({ filePath: sessionsFile });
  const normalized = {
    workspaceId: "default",
    chatId: "chat-root",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  };
  const bindingKey = sessionStore.buildBindingKey(normalized);
  sessionStore.setActiveWorkspaceRoot(bindingKey, "/repo/demo");
  sessionStore.setThreadIdForWorkspace(bindingKey, "/repo/demo", "thread-feishu", normalized);

  const childRolloutPath = path.join(sessionsRoot, "rollout-thread-child.jsonl");
  fs.writeFileSync(childRolloutPath, [
    JSON.stringify({
      timestamp: "2026-03-31T01:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "thread-child",
        cwd: "/repo/demo",
        forked_from_id: "thread-root",
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: "thread-root",
            },
          },
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-03-31T01:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "task_started",
        turn_id: "turn-child",
      },
    }),
    JSON.stringify({
      timestamp: "2026-03-31T01:00:05.000Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-child",
        last_agent_message: "child result",
      },
    }),
  ].join("\n"), "utf8");

  const rootRolloutPath = path.join(sessionsRoot, "rollout-thread-root.jsonl");
  fs.writeFileSync(rootRolloutPath, [
    JSON.stringify({
      timestamp: "2026-03-31T01:01:00.000Z",
      type: "session_meta",
      payload: {
        id: "thread-root",
        cwd: "/repo/demo",
      },
    }),
    JSON.stringify({
      timestamp: "2026-03-31T01:01:01.000Z",
      type: "event_msg",
      payload: {
        type: "task_started",
        turn_id: "turn-root",
      },
    }),
    JSON.stringify({
      timestamp: "2026-03-31T01:01:05.000Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-root",
        last_agent_message: "root result",
      },
    }),
  ].join("\n"), "utf8");

  const originalSessionsRoot = process.env.CODEX_IM_CODEX_SESSIONS_ROOT;
  process.env.CODEX_IM_CODEX_SESSIONS_ROOT = sessionsRoot;

  const sentCards = [];
  const runtime = {
    config: {
      feishuCompletionNotify: true,
      feishuStreamingOutput: true,
      codexCommand: "",
    },
    sessionStore,
    externalCompletionSignatureByThreadId: new Map(),
    externalChildCompletionSignatureByThreadId: new Map(),
    notifiedCompletionTurnIdByThreadId: new Map(),
    parentThreadIdByThreadId: new Map(),
    lastAssistantMessageIdByThreadId: new Map(),
    lastAssistantPreviewByThreadId: new Map(),
    threadTaskSummaryByThreadId: new Map(),
    lastTurnStateByThreadId: new Map(),
    workspaceRootByThreadId: new Map(),
    threadTitleByThreadId: new Map(),
    resolveLastChatContext() {
      return null;
    },
    setThreadParentThreadId(threadId, parentThreadId) {
      this.parentThreadIdByThreadId.set(threadId, parentThreadId);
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
    buildCompletionNoticeCard(payload) {
      return { kind: "completion_notice", payload };
    },
    sendInteractiveCard(args) {
      sentCards.push(args);
      return Promise.resolve({ data: { message_id: "child-skip-card-1" } });
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  try {
    await eventService.scanExternalThreadCompletions(runtime);
    assert.equal(sentCards.length, 1);
    assert.equal(sentCards[0].chatId, "chat-root");
    assert.equal(sentCards[0].card.payload.summary, "root result");
    assert.equal(runtime.parentThreadIdByThreadId.get("thread-child"), "thread-root");
    assert.ok(runtime.externalChildCompletionSignatureByThreadId.has("thread-child"));

    await eventService.scanExternalThreadCompletions(runtime);
    assert.equal(sentCards.length, 1);
  } finally {
    if (originalSessionsRoot == null) {
      delete process.env.CODEX_IM_CODEX_SESSIONS_ROOT;
    } else {
      process.env.CODEX_IM_CODEX_SESSIONS_ROOT = originalSessionsRoot;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
