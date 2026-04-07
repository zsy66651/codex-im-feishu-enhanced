const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const bindingContext = require("../src/domain/session/binding-context");
const { SessionStore } = require("../src/infra/storage/session-store");

test("resolveBindingKey migrates sender binding into thread-scoped binding", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-binding-"));
  const sessionsFile = path.join(tempDir, "sessions.json");
  const sessionStore = new SessionStore({ filePath: sessionsFile });

  const senderContext = {
    workspaceId: "default",
    chatId: "chat-1",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  };
  const senderBindingKey = sessionStore.buildBindingKey(senderContext);
  sessionStore.setActiveWorkspaceRoot(senderBindingKey, "/repo/demo");
  sessionStore.setThreadIdForWorkspace(senderBindingKey, "/repo/demo", "thread-A", senderContext);
  sessionStore.setCodexParamsForWorkspace(senderBindingKey, "/repo/demo", {
    model: "gpt-5.4",
    effort: "xhigh",
  });

  const runtime = {
    sessionStore,
  };
  const threadContext = {
    ...senderContext,
    threadKey: "root-thread-1",
  };

  const resolvedBindingKey = bindingContext.resolveBindingKey(runtime, threadContext);
  const migratedBinding = sessionStore.getBinding(resolvedBindingKey);

  assert.equal(resolvedBindingKey, "default:chat-1:thread:root-thread-1");
  assert.ok(migratedBinding);
  assert.equal(migratedBinding.activeWorkspaceRoot, "/repo/demo");
  assert.equal(migratedBinding.threadIdByWorkspaceRoot["/repo/demo"], "thread-A");
  assert.equal(migratedBinding.codexParamsByWorkspaceRoot["/repo/demo"].model, "gpt-5.4");
  assert.equal(migratedBinding.codexParamsByWorkspaceRoot["/repo/demo"].effort, "xhigh");
  assert.equal(migratedBinding.threadKey, "root-thread-1");
  assert.equal(migratedBinding.senderId, "user-1");
  assert.ok(sessionStore.getBinding(senderBindingKey));

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("resolveBindingKey falls back to an existing chat binding for non-thread messages", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-binding-chat-"));
  const sessionsFile = path.join(tempDir, "sessions.json");
  const sessionStore = new SessionStore({ filePath: sessionsFile });

  const chatContext = {
    workspaceId: "default",
    chatId: "chat-1",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  };
  const chatBindingKey = sessionStore.buildChatBindingKey(chatContext);
  sessionStore.setActiveWorkspaceRoot(chatBindingKey, "/repo/demo");

  const runtime = {
    sessionStore,
  };
  const senderContext = {
    ...chatContext,
    senderId: "different-user",
    messageId: "message-2",
  };

  const resolvedBindingKey = bindingContext.resolveBindingKey(runtime, senderContext);

  assert.equal(resolvedBindingKey, "default:chat-1:chat");
  assert.equal(sessionStore.getActiveWorkspaceRoot(resolvedBindingKey), "/repo/demo");

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("resolveBindingKey migrates chat binding into thread-scoped binding", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-binding-thread-"));
  const sessionsFile = path.join(tempDir, "sessions.json");
  const sessionStore = new SessionStore({ filePath: sessionsFile });

  const chatContext = {
    workspaceId: "default",
    chatId: "chat-1",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  };
  const chatBindingKey = sessionStore.buildChatBindingKey(chatContext);
  sessionStore.setActiveWorkspaceRoot(chatBindingKey, "/repo/demo");
  sessionStore.setThreadIdForWorkspace(chatBindingKey, "/repo/demo", "thread-A", chatContext);

  const runtime = {
    sessionStore,
  };
  const threadContext = {
    ...chatContext,
    threadKey: "root-thread-1",
    messageId: "message-2",
  };

  const resolvedBindingKey = bindingContext.resolveBindingKey(runtime, threadContext);
  const migratedBinding = sessionStore.getBinding(resolvedBindingKey);

  assert.equal(resolvedBindingKey, "default:chat-1:thread:root-thread-1");
  assert.ok(migratedBinding);
  assert.equal(migratedBinding.activeWorkspaceRoot, "/repo/demo");
  assert.equal(migratedBinding.threadIdByWorkspaceRoot["/repo/demo"], "thread-A");
  assert.equal(migratedBinding.chatId, "chat-1");

  fs.rmSync(tempDir, { recursive: true, force: true });
});
