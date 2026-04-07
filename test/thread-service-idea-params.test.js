const test = require("node:test");
const assert = require("node:assert/strict");

const threadService = require("../src/domain/thread/thread-service");

test("selectCodexParamsForMessage keeps workspace params for non-idea messages", () => {
  const result = threadService.selectCodexParamsForMessage({
    config: {
      ideaCodexModel: "gpt-5.4",
      ideaCodexEffort: "xhigh",
    },
    getCodexParamsForWorkspace() {
      return {
        model: "gpt-5.4",
        effort: "xhigh",
      };
    },
  }, {
    bindingKey: "binding-1",
    workspaceRoot: "/repo/demo",
    normalized: {
      text: "普通消息",
    },
  });

  assert.deepEqual(result, {
    model: "gpt-5.4",
    effort: "xhigh",
  });
});

test("selectCodexParamsForMessage prefers idea-specific params for idea captures", () => {
  const result = threadService.selectCodexParamsForMessage({
    config: {
      ideaCodexModel: "gpt-5.4",
      ideaCodexEffort: "xhigh",
    },
    getCodexParamsForWorkspace() {
      return {
        model: "gpt-5.4",
        effort: "xhigh",
      };
    },
  }, {
    bindingKey: "binding-1",
    workspaceRoot: "/repo/demo",
    normalized: {
      text: "idea: 测试",
      ideaCapture: {
        enabled: true,
      },
    },
  });

  assert.deepEqual(result, {
    model: "gpt-5.3-codex-spark",
    effort: "low",
  });
});
