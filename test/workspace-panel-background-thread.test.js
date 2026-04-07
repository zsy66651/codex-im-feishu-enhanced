const test = require("node:test");
const assert = require("node:assert/strict");

const workspaceService = require("../src/domain/workspace/workspace-service");

function createRuntime() {
  const sentCards = [];
  return {
    sentCards,
    bindingKeyByThreadId: new Map([
      ["thread-current", "binding-1"],
      ["thread-old", "binding-1"],
      ["thread-bg", "binding-1"],
    ]),
    activeTurnIdByThreadId: new Map([["thread-bg", "turn-1"]]),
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
        threads: [
          { id: "thread-current", title: "Current thread", updatedAt: 30 },
          { id: "thread-old", title: "Old thread", updatedAt: 10 },
        ],
        threadId: "thread-current",
      });
    },
    resolveWorkspaceRootForThread() {
      return "/repo/demo";
    },
    resolveThreadTitle(threadId) {
      return `Title:${threadId}`;
    },
    describeWorkspaceStatus(threadId) {
      if (threadId === "thread-bg") {
        return { code: "running", label: "Running", detail: "Background task is still running" };
      }
      return { code: "idle", label: "Idle", detail: "" };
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
    },
    buildStatusPanelCard(payload) {
      return {
        kind: "status_panel",
        payload,
      };
    },
    sendInteractiveCard({ card }) {
      sentCards.push(card);
      return Promise.resolve({
        data: {
          message_id: `status-panel-${sentCards.length}`,
        },
      });
    },
    registerWorkspacePanelCard(payload) {
      return workspaceService.registerWorkspacePanelCard(this, payload);
    },
  };
}

test("status panel pins a background running thread even when it is missing from thread/list", async () => {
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
  assert.equal(payload.backgroundActiveThreadCount, 1);
  assert.deepEqual(
    payload.threadRows.map((row) => row.thread.id),
    ["thread-current", "thread-bg", "thread-old"]
  );
  assert.equal(payload.threadRows[1].status.code, "running");
});
