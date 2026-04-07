const test = require("node:test");
const assert = require("node:assert/strict");

const builders = require("../src/presentation/card/builders");
const cardService = require("../src/presentation/card/card-service");
const normalizers = require("../src/presentation/message/normalizers");

function collectActionValues(node, values = []) {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectActionValues(item, values);
    }
    return values;
  }
  if (!node || typeof node !== "object") {
    return values;
  }
  if (node.value && typeof node.value === "object" && typeof node.value.kind === "string") {
    values.push(node.value);
  }
  for (const value of Object.values(node)) {
    collectActionValues(value, values);
  }
  return values;
}

test("threaded cards keep threadKey on every callback action", () => {
  const threadKey = "root-thread-1";
  const actionContext = { threadKey };
  const statusCard = builders.buildStatusPanelCard({
    workspaceRoot: "/repo/demo",
    codexParams: {
      model: "gpt-5.2",
      effort: "medium",
    },
    modelOptions: [
      { label: "gpt-5.2", value: "gpt-5.2" },
    ],
    effortOptions: [
      { label: "medium", value: "medium" },
    ],
    threadId: "thread-1",
    threadRows: [
      {
        thread: {
          id: "thread-1",
          title: "Current thread",
          updatedAt: Math.floor(Date.now() / 1000),
        },
        isCurrent: true,
        status: {
          code: "running",
          label: "Running",
          detail: "busy",
        },
      },
      {
        thread: {
          id: "thread-2",
          title: "Older thread",
          updatedAt: Math.floor(Date.now() / 1000) - 60,
        },
        isCurrent: false,
        status: {
          code: "completed",
          label: "Completed",
          detail: "done",
        },
      },
    ],
    totalThreadCount: 4,
    currentThreadStatus: {
      code: "running",
      label: "Running",
      detail: "busy",
    },
    actionContext,
  });
  const threadPickerCard = builders.buildThreadPickerCard({
    workspaceRoot: "/repo/demo",
    threads: [
      { id: "thread-1", title: "Current thread", updatedAt: Math.floor(Date.now() / 1000) },
      { id: "thread-2", title: "Older thread", updatedAt: Math.floor(Date.now() / 1000) - 60 },
    ],
    currentThreadId: "thread-1",
    statusByThreadId: {
      "thread-1": { code: "running", label: "Running", detail: "busy" },
      "thread-2": { code: "completed", label: "Completed", detail: "done" },
    },
    actionContext,
  });
  const workspaceCard = builders.buildWorkspaceBindingsCard([
    {
      workspaceRoot: "/repo/demo",
      isActive: true,
      threadId: "thread-1",
    },
    {
      workspaceRoot: "/repo/other",
      isActive: false,
      threadId: "thread-2",
    },
  ], actionContext);
  const completionNoticeCard = builders.buildCompletionNoticeCard({
    threadId: "thread-1",
    threadTitle: "Current thread",
    summary: "Done",
    actionContext,
  });

  for (const card of [statusCard, threadPickerCard, workspaceCard, completionNoticeCard]) {
    const actionValues = collectActionValues(card);
    assert(actionValues.length > 0);
    assert(actionValues.every((value) => value.threadKey === threadKey));
  }
});

test("normalizeCardActionContext reads threadKey from card callback payload", () => {
  const threadKey = "root-thread-1";
  const threadPickerCard = builders.buildThreadPickerCard({
    workspaceRoot: "/repo/demo",
    threads: [
      { id: "thread-1", title: "Current thread", updatedAt: Math.floor(Date.now() / 1000) },
      { id: "thread-2", title: "Older thread", updatedAt: Math.floor(Date.now() / 1000) - 60 },
    ],
    currentThreadId: "thread-1",
    statusByThreadId: {
      "thread-1": { code: "running", label: "Running", detail: "busy" },
      "thread-2": { code: "completed", label: "Completed", detail: "done" },
    },
    actionContext: { threadKey },
  });
  const switchActionValue = collectActionValues(threadPickerCard).find((value) => (
    value.kind === "thread" && value.action === "switch"
  ));
  assert(switchActionValue);

  const normalized = normalizers.normalizeCardActionContext({
    context: {
      open_message_id: "card-1",
      open_chat_id: "chat-1",
    },
    operator: {
      open_id: "user-1",
    },
    action: {
      value: switchActionValue,
    },
  }, { defaultWorkspaceId: "default" });

  assert(normalized);
  assert.equal(normalized.threadKey, threadKey);
});

test("handleCardAction restores missing threadKey from registered workspace card context", async () => {
  let receivedNormalized = null;
  const runtime = {
    config: {
      defaultWorkspaceId: "default",
    },
    workspacePanelCardSubscriptionsByMessageId: new Map([
      ["card-1", {
        actionContext: {
          threadKey: "root-thread-1",
        },
      }],
    ]),
    dispatchCardAction(_action, normalized) {
      receivedNormalized = normalized;
      return { ok: true };
    },
  };

  const result = await cardService.handleCardAction(runtime, {
    context: {
      open_message_id: "card-1",
      open_chat_id: "chat-1",
    },
    operator: {
      open_id: "user-1",
    },
    action: {
      value: {
        kind: "panel",
        action: "open_threads",
      },
    },
  });

  assert.deepEqual(result, { ok: true });
  assert(receivedNormalized);
  assert.equal(receivedNormalized.threadKey, "root-thread-1");
});
