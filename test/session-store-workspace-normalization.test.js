const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { SessionStore } = require("../src/infra/storage/session-store");

test("session store merges duplicate workspace keys caused by mojibake", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-session-store-"));
  const filePath = path.join(tempDir, "sessions.json");
  const properWorkspaceRoot = "D:/OneDrive/OneDrive/library/王雪松的知识库/王雪松的知识库";
  const mojibakeWorkspaceRoot = "D:/OneDrive/OneDrive/library/çŽ‹é›ªæ¾çš„çŸ¥è¯†åº“/çŽ‹é›ªæ¾çš„çŸ¥è¯†åº“";
  const bindingKey = "default:test-chat:sender:test-user";

  fs.writeFileSync(filePath, JSON.stringify({
    bindings: {
      [bindingKey]: {
        activeWorkspaceRoot: mojibakeWorkspaceRoot,
        threadIdByWorkspaceRoot: {
          [properWorkspaceRoot]: "thread-proper",
          [mojibakeWorkspaceRoot]: "",
        },
        codexParamsByWorkspaceRoot: {
          [properWorkspaceRoot]: {
            model: "gpt-5.3-codex",
            effort: "high",
          },
          [mojibakeWorkspaceRoot]: {
            model: "gpt-5.4",
            effort: "xhigh",
          },
        },
        threadVisibilityByWorkspaceRoot: {
          [properWorkspaceRoot]: {
            sinceTimestamp: 10,
            includeThreadIds: ["thread-proper"],
          },
          [mojibakeWorkspaceRoot]: {
            sinceTimestamp: 20,
            includeThreadIds: ["thread-mojibake"],
          },
        },
      },
    },
  }, null, 2));

  const store = new SessionStore({ filePath });
  const binding = store.getBinding(bindingKey);
  assert(binding, "binding should load");
  assert.equal(store.getActiveWorkspaceRoot(bindingKey), properWorkspaceRoot);
  assert.deepEqual(Object.keys(binding.threadIdByWorkspaceRoot), [properWorkspaceRoot]);
  assert.equal(store.getThreadIdForWorkspace(bindingKey, properWorkspaceRoot), "thread-proper");
  assert.deepEqual(
    store.getCodexParamsForWorkspace(bindingKey, properWorkspaceRoot),
    { model: "gpt-5.4", effort: "xhigh" }
  );
  assert.deepEqual(
    store.getThreadVisibilityScopeForWorkspace(bindingKey, properWorkspaceRoot),
    {
      sinceTimestamp: 10,
      includeThreadIds: ["thread-proper", "thread-mojibake"],
    }
  );
});
