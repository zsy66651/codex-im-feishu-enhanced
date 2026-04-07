const test = require("node:test");
const assert = require("node:assert/strict");

const threadService = require("../src/domain/thread/thread-service");

test("selected thread stays pinned even when another thread is newer and active", () => {
  const selectedThreadId = "thread-old";
  const latestThreadId = "thread-new";
  const resolved = threadService.selectPreferredWorkspaceThreadId({
    activeTurnIdByThreadId: new Map([[latestThreadId, "turn-1"]]),
    pendingApprovalByThreadId: new Map(),
  }, {
    threads: [
      { id: latestThreadId, updatedAt: 200 },
      { id: selectedThreadId, updatedAt: 100 },
    ],
    selectedThreadId,
    autoSelectThread: true,
  });

  assert.equal(resolved, selectedThreadId);
});

test("latest thread is still auto-selected when no thread has been selected yet", () => {
  const latestThreadId = "thread-new";
  const resolved = threadService.selectPreferredWorkspaceThreadId({
    activeTurnIdByThreadId: new Map(),
    pendingApprovalByThreadId: new Map(),
  }, {
    threads: [
      { id: latestThreadId, updatedAt: 200 },
      { id: "thread-old", updatedAt: 100 },
    ],
    selectedThreadId: "",
    autoSelectThread: true,
  });

  assert.equal(resolved, latestThreadId);
});

test("latest current-client thread is selected when no thread has been persisted yet", () => {
  const latestCurrentClientThreadId = "thread-client";
  const resolved = threadService.selectPreferredWorkspaceThreadId({
    activeTurnIdByThreadId: new Map(),
    pendingApprovalByThreadId: new Map(),
  }, {
    threads: [
      { id: latestCurrentClientThreadId, updatedAt: 200, visibleInCurrentClient: true },
      { id: "thread-session-only", updatedAt: 300, visibleInCurrentClient: false },
    ],
    selectedThreadId: "",
    autoSelectThread: false,
  });

  assert.equal(resolved, latestCurrentClientThreadId);
});

test("resumed selected thread stays pinned when it is temporarily missing from the refreshed list", () => {
  const selectedThreadId = "thread-newly-created";
  const latestVisibleThreadId = "thread-latest-visible";
  const resolved = threadService.selectPreferredWorkspaceThreadId({
    activeTurnIdByThreadId: new Map(),
    pendingApprovalByThreadId: new Map(),
    resumedThreadIds: new Set([selectedThreadId]),
  }, {
    threads: [
      { id: latestVisibleThreadId, updatedAt: 200 },
      { id: "thread-old", updatedAt: 100 },
    ],
    selectedThreadId,
    autoSelectThread: true,
  });

  assert.equal(resolved, selectedThreadId);
});
