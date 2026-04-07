const test = require("node:test");
const assert = require("node:assert/strict");

const builders = require("../src/presentation/card/builders");

test("status panel highlights background running threads", () => {
  const card = builders.buildStatusPanelCard({
    workspaceRoot: "/repo/demo",
    codexParams: {
      model: "gpt-5.4",
      effort: "high",
    },
    modelOptions: [],
    effortOptions: [],
    threadId: "thread-current",
    threadRows: [
      {
        isCurrent: true,
        thread: { id: "thread-current", title: "Current thread", updatedAt: 30 },
        status: { code: "idle", label: "Idle" },
      },
      {
        isCurrent: false,
        thread: { id: "thread-bg", title: "Background thread", updatedAt: 20 },
        status: { code: "running", label: "Running" },
      },
    ],
    totalThreadCount: 2,
    currentThreadStatus: { code: "idle", label: "Idle" },
    backgroundActiveThreadCount: 1,
    noticeText: "",
    actionContext: null,
  });

  const rendered = JSON.stringify(card);
  assert.match(rendered, /后台运行 1/);
  assert.match(rendered, /🟡 后台/);
});
