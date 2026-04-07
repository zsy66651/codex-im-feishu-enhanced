const test = require("node:test");
const assert = require("node:assert/strict");

const workspaceService = require("../src/domain/workspace/workspace-service");

function createRuntime() {
  const sentCards = [];
  const threads = [
    { id: "thread-client-latest", title: "Client latest", createdAt: 15, updatedAt: 30, visibleInCurrentClient: true },
    { id: "thread-current", title: "Current thread", createdAt: 10, updatedAt: 10, visibleInCurrentClient: true },
    { id: "thread-new", title: "New thread", createdAt: 30, updatedAt: 30, visibleInCurrentClient: false },
    { id: "thread-old", title: "Old thread", createdAt: 5, updatedAt: 5, visibleInCurrentClient: false },
  ];

  const runtime = {
    sentCards,
    bindingKeyByThreadId: new Map([
      ["thread-client-latest", "binding-1"],
      ["thread-current", "binding-1"],
      ["thread-old", "binding-1"],
      ["thread-new", "binding-1"],
      ["thread-old-bg", "binding-1"],
    ]),
    activeTurnIdByThreadId: new Map([["thread-old-bg", "turn-1"]]),
    pendingApprovalByThreadId: new Map(),
    workspacePanelCardSubscriptionsByMessageId: new Map(),
    workspacePanelMessageIdsByWorkspaceRoot: new Map(),
    workspacePanelRefreshTimersByWorkspaceRoot: new Map(),
    resolveReplyToMessageId(normalized, replyToMessageId = "") {
      return replyToMessageId || normalized.messageId || "";
    },
    getBindingContext() {
      return {
        bindingKey: "binding-1",
        workspaceRoot: "/repo/demo",
      };
    },
    resolveWorkspaceThreadState() {
      return Promise.resolve({
        threads,
        threadId: "thread-current",
      });
    },
    refreshWorkspaceThreads() {
      return Promise.resolve(threads);
    },
    resolveWorkspaceRootForThread() {
      return "/repo/demo";
    },
    resolveThreadIdForBinding() {
      return "thread-current";
    },
    resolveThreadTitle(threadId) {
      return `Title:${threadId}`;
    },
    describeWorkspaceStatus(threadId) {
      if (threadId === "thread-old-bg") {
        return {
          code: "running",
          label: "Running",
          detail: "Old hidden background thread",
        };
      }
      return {
        code: "idle",
        label: "Idle",
        detail: "",
      };
    },
    getCodexParamsForWorkspace() {
      return {
        model: "gpt-5.4",
        effort: "high",
      };
    },
    sessionStore: {
      getAvailableModelCatalog() {
        return {
          models: [
            {
              id: "gpt-5.4",
              model: "gpt-5.4",
              reasoningEfforts: ["medium", "high"],
            },
          ],
        };
      },
      getThreadVisibilityScopeForWorkspace() {
        return {
          sinceTimestamp: 20,
          includeThreadIds: ["thread-current", "thread-new"],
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
      sentCards.push(card);
      return Promise.resolve({
        data: {
          message_id: `card-${sentCards.length}`,
        },
      });
    },
    registerWorkspacePanelCard(payload) {
      return workspaceService.registerWorkspacePanelCard(this, payload);
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
  };

  return runtime;
}

test("status panel keeps current client threads and explicitly remembered new threads", async () => {
  const runtime = createRuntime();

  await workspaceService.showStatusPanel(runtime, {
    chatId: "chat-1",
    messageId: "message-1",
    threadKey: "",
  }, {
    replyToMessageId: "message-1",
    autoSelectThread: false,
  });

  const payload = runtime.sentCards.at(-1)?.payload;
  assert(payload, "status panel payload should be sent");
  assert.deepEqual(
    payload.threadRows.map((row) => row.thread.id),
    ["thread-current", "thread-client-latest", "thread-new"]
  );
  assert.equal(payload.totalThreadCount, 3);
  assert.equal(payload.backgroundActiveThreadCount, 0);
});

test("thread picker keeps current client threads plus later remembered threads", async () => {
  const runtime = createRuntime();

  await workspaceService.showThreadPicker(runtime, {
    chatId: "chat-1",
    messageId: "message-2",
    threadKey: "",
  }, {
    replyToMessageId: "message-2",
  });

  const payload = runtime.sentCards.at(-1)?.payload;
  assert(payload, "thread picker payload should be sent");
  assert.deepEqual(
    payload.threads.map((thread) => thread.id),
    ["thread-current", "thread-client-latest", "thread-new"]
  );
});
