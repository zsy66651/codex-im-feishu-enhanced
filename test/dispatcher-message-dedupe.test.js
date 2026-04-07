const test = require("node:test");
const assert = require("node:assert/strict");

const dispatcher = require("../src/app/dispatcher");

function createTextEvent({ messageId = "msg-1", text = "你好" } = {}) {
  return {
    message: {
      message_type: "text",
      content: JSON.stringify({ text }),
      chat_id: "chat-1",
      message_id: messageId,
      root_id: "",
    },
    sender: {
      sender_id: {
        open_id: "user-1",
      },
    },
  };
}

function createRuntime(overrides = {}) {
  const claimed = new Set();
  return {
    config: {
      defaultWorkspaceId: "default",
    },
    claimFeishuMessage(messageId) {
      if (claimed.has(messageId)) {
        return false;
      }
      claimed.add(messageId);
      return true;
    },
    releaseFeishuMessage(messageId) {
      claimed.delete(messageId);
    },
    dispatchTextCommand() {
      return Promise.resolve(false);
    },
    resolveWorkspaceContext() {
      return Promise.resolve({
        bindingKey: "binding-1",
        workspaceRoot: "/repo/demo",
      });
    },
    resolveIdeaWorkspaceContext() {
      return Promise.resolve({
        bindingKey: "binding-1",
        workspaceRoot: "/repo/demo",
      });
    },
    resolveWorkspaceThreadState() {
      return Promise.resolve({
        threadId: "thread-1",
      });
    },
    prepareIdeaTurnInput({ normalized }) {
      return normalized;
    },
    persistIdeaCaptureDraft() {},
    setPendingBindingContext() {},
    setPendingThreadContext() {},
    addPendingReaction() {
      return Promise.resolve();
    },
    ensureThreadAndSendMessage() {
      return Promise.resolve("thread-1");
    },
    movePendingReactionToThread() {},
    clearPendingReactionForBinding() {
      return Promise.resolve();
    },
    sendInfoCardMessage() {
      return Promise.resolve();
    },
    ...overrides,
  };
}

test("onFeishuTextEvent ignores duplicate Feishu message ids", async () => {
  let sendCount = 0;
  const runtime = createRuntime({
    ensureThreadAndSendMessage() {
      sendCount += 1;
      return Promise.resolve("thread-1");
    },
  });
  const event = createTextEvent();

  await dispatcher.onFeishuTextEvent(runtime, event);
  await dispatcher.onFeishuTextEvent(runtime, event);

  assert.equal(sendCount, 1);
});

test("onFeishuTextEvent releases message claim after failure so retry can continue", async () => {
  let attempt = 0;
  const runtime = createRuntime({
    ensureThreadAndSendMessage() {
      attempt += 1;
      if (attempt === 1) {
        return Promise.reject(new Error("temporary failure"));
      }
      return Promise.resolve("thread-1");
    },
  });
  const event = createTextEvent();

  await assert.rejects(() => dispatcher.onFeishuTextEvent(runtime, event), /temporary failure/);
  await dispatcher.onFeishuTextEvent(runtime, event);

  assert.equal(attempt, 2);
});

test("onFeishuTextEvent starts a fresh thread for direct idea capture", async () => {
  let resolveWorkspaceThreadStateCount = 0;
  let receivedThreadId = "__unset__";
  const runtime = createRuntime({
    resolveWorkspaceThreadState() {
      resolveWorkspaceThreadStateCount += 1;
      return Promise.resolve({
        threadId: "thread-existing",
      });
    },
    prepareIdeaTurnInput({ normalized }) {
      return {
        ...normalized,
        originalText: "测试 idea",
        ideaCapture: {
          enabled: true,
          captureMode: "direct",
          inboxPath: "/repo/demo/idea-inbox.md",
        },
      };
    },
    ensureThreadAndSendMessage({ threadId }) {
      receivedThreadId = threadId;
      return Promise.resolve("thread-new");
    },
  });
  const event = createTextEvent({ messageId: "msg-idea-1", text: "idea: 测试 idea" });

  await dispatcher.onFeishuTextEvent(runtime, event);

  assert.equal(resolveWorkspaceThreadStateCount, 0);
  assert.equal(receivedThreadId, "");
});
