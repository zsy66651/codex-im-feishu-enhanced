const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");

const workspaceService = require("../src/domain/workspace/workspace-service");

function createWorkspaceRuntime() {
  let sentCardCount = 0;
  const patchCalls = [];
  const sentCards = [];
  const runtime = {
    workspacePanelCardSubscriptionsByMessageId: new Map(),
    workspacePanelMessageIdsByWorkspaceRoot: new Map(),
    workspacePanelRefreshTimersByWorkspaceRoot: new Map(),
    workspacePanelRefreshInFlightByWorkspaceRoot: new Set(),
    workspacePanelRefreshPendingByWorkspaceRoot: new Set(),
    patchCalls,
    sentCards,
    bindingKeyByThreadId: new Map([
      ["thread-1", "binding-1"],
      ["thread-2", "binding-1"],
    ]),
    activeTurnIdByThreadId: new Map(),
    pendingApprovalByThreadId: new Map(),
    resolveReplyToMessageId(normalized, replyToMessageId = "") {
      return replyToMessageId || normalized.messageId || "";
    },
    getBindingContext() {
      return {
        bindingKey: "binding-1",
        workspaceRoot: "/repo/demo",
      };
    },
    resolveWorkspaceThreadState({ bindingKey, workspaceRoot, normalized, autoSelectThread }) {
      runtime.resolveWorkspaceThreadStateCalls.push({
        bindingKey,
        workspaceRoot,
        normalized: normalized || null,
        autoSelectThread,
      });
      return Promise.resolve({
        threads: [
          { id: "thread-1", title: "当前线程", updatedAt: 20 },
          { id: "thread-2", title: "历史线程", updatedAt: 10 },
        ],
        threadId: "thread-1",
      });
    },
    refreshWorkspaceThreads(bindingKey, workspaceRoot, normalized) {
      runtime.refreshWorkspaceThreadsCalls.push({
        bindingKey,
        workspaceRoot,
        normalized: normalized || null,
      });
      return Promise.resolve([
        { id: "thread-1", title: "当前线程", updatedAt: 20 },
        { id: "thread-2", title: "历史线程", updatedAt: 10 },
      ]);
    },
    resolveThreadTitle(threadId) {
      return `标题:${threadId}`;
    },
    resolveWorkspaceRootForThread() {
      return "/repo/demo";
    },
    resolveThreadIdForBinding() {
      return "thread-1";
    },
    describeWorkspaceStatus(threadId) {
      return {
        code: threadId === "thread-1" ? "running" : "completed",
        label: threadId === "thread-1" ? "执行中" : "已完成",
        detail: `状态:${threadId}`,
      };
    },
    getCodexParamsForWorkspace() {
      return {
        model: "gpt-5.2",
        effort: "medium",
      };
    },
    sessionStore: {
      getAvailableModelCatalog() {
        return {
          models: [
            {
              id: "gpt-5.2",
              reasoningEfforts: ["low", "medium", "high"],
            },
          ],
        };
      },
    },
    buildStatusPanelCard(payload) {
      return {
        kind: "status_panel",
        payload,
      };
    },
    buildThreadPickerCard(payload) {
      return {
        kind: "thread_picker",
        payload,
      };
    },
    sendInteractiveCard({ card }) {
      sentCardCount += 1;
      sentCards.push(card);
      return Promise.resolve({
        data: {
          message_id: `${card.kind}-${sentCardCount}`,
        },
      });
    },
    patchInteractiveCard(args) {
      patchCalls.push(args);
      return Promise.resolve();
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
    resolveWorkspaceThreadStateCalls: [],
    refreshWorkspaceThreadsCalls: [],
  };

  runtime.registerWorkspacePanelCard = (payload) => workspaceService.registerWorkspacePanelCard(runtime, payload);
  runtime.scheduleWorkspacePanelRefresh = (workspaceRoot, options) => (
    workspaceService.scheduleWorkspacePanelRefresh(runtime, workspaceRoot, options)
  );

  return runtime;
}

test("status panel and thread picker cards register and auto-refresh once per debounce window", async () => {
  const runtime = createWorkspaceRuntime();
  const normalized = {
    chatId: "chat-1",
    messageId: "origin-1",
    threadKey: "root-1",
  };

  await workspaceService.showStatusPanel(runtime, normalized, {
    replyToMessageId: "origin-1",
    autoSelectThread: false,
  });
  await workspaceService.showThreadPicker(runtime, normalized, {
    replyToMessageId: "origin-1",
  });

  assert.deepEqual(
    [...runtime.workspacePanelCardSubscriptionsByMessageId.keys()],
    ["status_panel-1", "thread_picker-2"]
  );
  assert.equal(
    runtime.workspacePanelCardSubscriptionsByMessageId.get("status_panel-1")?.actionContext?.threadKey,
    "root-1"
  );
  assert.equal(
    runtime.workspacePanelCardSubscriptionsByMessageId.get("thread_picker-2")?.actionContext?.threadKey,
    "root-1"
  );

  workspaceService.scheduleWorkspacePanelRefresh(runtime, "/repo/demo", {
    delayMs: 200,
  });
  workspaceService.scheduleWorkspacePanelRefresh(runtime, "/repo/demo", {
    delayMs: 200,
  });

  await delay(260);

  assert.equal(runtime.workspacePanelRefreshTimersByWorkspaceRoot.size, 0);
  assert.equal(runtime.patchCalls.length, 2);
  assert.deepEqual(
    runtime.patchCalls.map((entry) => entry.messageId).sort(),
    ["status_panel-1", "thread_picker-2"]
  );
  assert(runtime.patchCalls.every((entry) => entry.card?.payload?.actionContext?.threadKey === "root-1"));
  assert.equal(runtime.resolveWorkspaceThreadStateCalls.length, 2);
  assert.equal(runtime.refreshWorkspaceThreadsCalls.length, 2);
});

test("refreshWorkspacePanelByMessageId patches the clicked status panel with fresh notice text", async () => {
  const runtime = createWorkspaceRuntime();
  const normalized = {
    chatId: "chat-1",
    messageId: "origin-2",
    threadKey: "root-2",
  };

  await workspaceService.showStatusPanel(runtime, normalized, {
    replyToMessageId: "origin-2",
    autoSelectThread: false,
  });

  const refreshed = await workspaceService.refreshWorkspacePanelByMessageId(
    runtime,
    "status_panel-1",
    { noticeText: "已创建新线程并切换到它：thread-9" }
  );

  assert.equal(refreshed, true);
  assert.equal(runtime.patchCalls.length, 1);
  assert.equal(runtime.patchCalls[0].messageId, "status_panel-1");
  assert.equal(
    runtime.patchCalls[0].card?.payload?.noticeText,
    "已创建新线程并切换到它：thread-9"
  );
});
