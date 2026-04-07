const test = require("node:test");
const assert = require("node:assert/strict");

const builders = require("../src/presentation/card/builders");
const threadService = require("../src/domain/thread/thread-service");
const messageUtils = require("../src/infra/codex/message-utils");

test("completion notice card uses the full-result action and keeps thread context", () => {
  const card = builders.buildCompletionNoticeCard({
    threadId: "thread-1",
    threadTitle: "Current thread",
    prompt: "最新这次提问",
    summary: "Done",
    actionContext: {
      threadKey: "root-thread-1",
    },
  });

  const button = card.body.elements.find((element) => element?.tag === "button");
  assert(button);
  assert.match(card.body.elements[0].content, /本次问题：最新这次提问/);
  assert.equal(button.text.content, "查看全文");
  assert.equal(button.value.action, "view_full_result");
  assert.equal(button.value.threadKey, "root-thread-1");
});

test("extractLatestAssistantMessageFromResumeResponse returns the latest assistant output", () => {
  const response = {
    result: {
      thread: {
        turns: [
          {
            items: [
              {
                type: "userMessage",
                content: "old user",
              },
              {
                type: "agentMessage",
                text: "old answer",
              },
            ],
          },
          {
            items: [
              {
                type: "agentMessage",
                text: "latest full answer",
              },
            ],
          },
        ],
      },
    },
  };

  assert.equal(
    messageUtils.extractLatestAssistantMessageFromResumeResponse(response),
    "latest full answer"
  );
});

test("extractLatestUserMessageFromResumeResponse returns the latest user prompt", () => {
  const response = {
    result: {
      thread: {
        turns: [
          {
            items: [
              {
                type: "userMessage",
                content: "第一问",
              },
              {
                type: "agentMessage",
                text: "old answer",
              },
            ],
          },
          {
            items: [
              {
                type: "userMessage",
                content: "最后这次提问",
              },
              {
                type: "agentMessage",
                text: "latest full answer",
              },
            ],
          },
        ],
      },
    },
  };

  assert.equal(
    messageUtils.extractLatestUserMessageFromResumeResponse(response),
    "最后这次提问"
  );
});

test("showThreadFullResultById sends the full assistant result in multiple messages when needed", async () => {
  const sentInfo = [];
  const longText = `${"第一段结果内容。\n".repeat(1200)}FINAL_MARKER`;
  const runtime = {
    codex: {
      resumeThread() {
        return Promise.resolve({
          result: {
            thread: {
              id: "thread-1",
              cwd: "/repo/demo",
              name: "Long result thread",
              turns: [
                {
                  items: [
                    {
                      type: "userMessage",
                      content: "最后这次提问",
                    },
                    {
                      type: "agentMessage",
                      text: longText,
                    },
                  ],
                },
              ],
            },
          },
        });
      },
    },
    resumedThreadIds: new Set(),
    resolveReplyToMessageId(_normalized, replyToMessageId = "") {
      return replyToMessageId || "message-1";
    },
    resolveLastChatContext() {
      return { chatId: "chat-1" };
    },
    resolveWorkspaceRootForThread() {
      return "";
    },
    resolveThreadTitle(_threadId, fallbackTitle = "") {
      return fallbackTitle;
    },
    resolveThreadCommandHistory() {
      return [];
    },
    buildThreadMessagesSummary() {
      return "";
    },
    sendInfoCardMessage(payload) {
      sentInfo.push(payload);
      return Promise.resolve();
    },
    setThreadTitle() {},
    setThreadWorkspaceRoot() {},
  };

  await threadService.showThreadFullResultById(runtime, {
    chatId: "chat-1",
    messageId: "message-1",
  }, "thread-1", {
    replyToMessageId: "message-1",
  });

  assert(sentInfo.length > 1);
  assert.match(sentInfo[0].text, /本次问题：最后这次提问/);
  assert(sentInfo[0].text.includes("完整结果"));
  assert(sentInfo[sentInfo.length - 1].text.includes("FINAL_MARKER"));
});
