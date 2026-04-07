const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { FeishuBotRuntime } = require("../src/app/feishu-bot-runtime");
const ideaService = require("../src/domain/idea/idea-service");
const normalizers = require("../src/presentation/message/normalizers");
const { SessionStore } = require("../src/infra/storage/session-store");

function buildFeishuTextEvent(text) {
  return {
    message: {
      message_type: "text",
      content: JSON.stringify({ text }),
      chat_id: "chat-1",
      message_id: "message-1",
      root_id: "",
    },
    sender: {
      sender_id: {
        open_id: "user-1",
      },
    },
  };
}

function createSessionStore(tempDir) {
  return new SessionStore({
    filePath: path.join(tempDir, "sessions.json"),
  });
}

test("normalizeFeishuTextEvent recognizes /codex idea commands", () => {
  const normalized = normalizers.normalizeFeishuTextEvent(buildFeishuTextEvent("/codex idea on"), {
    defaultWorkspaceId: "default",
  });

  assert.equal(normalized.command, "idea");
  assert.equal(normalized.text, "/codex idea on");
  assert.equal(normalized.ideaCaptureRequested, false);
  assert.equal(normalized.ideaCaptureText, "");
});

test("normalizeFeishuTextEvent extracts idea prefix capture", () => {
  const normalized = normalizers.normalizeFeishuTextEvent(buildFeishuTextEvent("idea：把文献筛选做成服务"), {
    defaultWorkspaceId: "default",
  });

  assert.equal(normalized.command, "message");
  assert.equal(normalized.ideaCaptureRequested, true);
  assert.equal(normalized.ideaCaptureText, "把文献筛选做成服务");
});

test("normalizeFeishuTextEvent extracts idea delete prefix", () => {
  const normalized = normalizers.normalizeFeishuTextEvent(buildFeishuTextEvent("idea delete：脑电耳机产品构想"), {
    defaultWorkspaceId: "default",
  });

  assert.equal(normalized.ideaCaptureRequested, false);
  assert.equal(normalized.ideaCaptureText, "");
  assert.equal(normalized.ideaDeleteRequested, true);
  assert.equal(normalized.ideaDeleteTitle, "脑电耳机产品构想");
});

test("normalizeFeishuTextEvent extracts idea restore prefix", () => {
  const normalized = normalizers.normalizeFeishuTextEvent(buildFeishuTextEvent("idea restore：脑电耳机产品构想"), {
    defaultWorkspaceId: "default",
  });

  assert.equal(normalized.ideaCaptureRequested, false);
  assert.equal(normalized.ideaDeleteRequested, false);
  assert.equal(normalized.ideaRestoreRequested, true);
  assert.equal(normalized.ideaRestoreTitle, "脑电耳机产品构想");
});

test("prepareIdeaTurnInput wraps raw idea text when idea mode is enabled", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-prepare-"));
  const sessionStore = createSessionStore(tempDir);
  const bindingKey = sessionStore.buildChatBindingKey({
    workspaceId: "default",
    chatId: "chat-1",
  });
  sessionStore.setActiveWorkspaceRoot(bindingKey, tempDir);
  sessionStore.setIdeaSettingsForWorkspace(bindingKey, tempDir, {
    enabled: true,
    inboxRelativePath: "idea-inbox.md",
  });

  const prepared = ideaService.prepareIdeaTurnInput({
    config: {},
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot: tempDir,
    normalized: {
      provider: "feishu",
      receivedAt: "2026-04-06T12:00:00.000Z",
      text: "把文献筛选做成给实验室卖的服务",
    },
  });

  assert.equal(prepared.originalText, "把文献筛选做成给实验室卖的服务");
  assert.match(prepared.text, /这是一次碎片 idea 分类任务/);
  assert.match(prepared.text, /原始碎片：/);
  assert.equal(prepared.ideaCapture.enabled, true);
  assert.equal(prepared.ideaCapture.captureMode, "project");
  assert(prepared.ideaCapture.inboxPath.endsWith("idea-inbox.md"));

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("prepareIdeaTurnInput wraps prefixed idea text without idea mode", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-prefix-"));
  const sessionStore = createSessionStore(tempDir);
  const bindingKey = sessionStore.buildChatBindingKey({
    workspaceId: "default",
    chatId: "chat-1",
  });

  const prepared = ideaService.prepareIdeaTurnInput({
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot: tempDir,
    normalized: {
      provider: "feishu",
      receivedAt: "2026-04-06T12:00:00.000Z",
      text: "idea: 把论文阅读变成轻内容产品",
      ideaCaptureRequested: true,
      ideaCaptureText: "把论文阅读变成轻内容产品",
    },
  });

  assert.equal(prepared.originalText, "把论文阅读变成轻内容产品");
  assert.equal(prepared.ideaCapture.enabled, true);
  assert.equal(prepared.ideaCapture.captureMode, "direct");
  assert.match(prepared.ideaCapture.captureId, /^idea-[0-9a-f]{8}$/);
  assert.match(prepared.text, /标题：\.\.\./);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("resolveIdeaWorkspaceContext uses the configured default workspace", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-workspace-"));
  const workspaceRoot = path.join(tempDir, "IdeaInbox");
  const sessionStore = createSessionStore(tempDir);
  const bindingKey = sessionStore.buildChatBindingKey({
    workspaceId: "default",
    chatId: "chat-1",
  });
  let infoMessageCount = 0;

  const context = await ideaService.resolveIdeaWorkspaceContext({
    config: {
      defaultIdeaWorkspace: workspaceRoot,
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
    resolveBindingKey() {
      return bindingKey;
    },
    resolveReplyToMessageId(_normalized, replyToMessageId = "") {
      return replyToMessageId || "message-1";
    },
    sendInfoCardMessage() {
      infoMessageCount += 1;
      return Promise.resolve();
    },
    sessionStore,
  }, {
    chatId: "chat-1",
    messageId: "message-1",
    ideaCaptureRequested: true,
  }, {
    replyToMessageId: "message-1",
  });

  const ideaSettings = sessionStore.getIdeaSettingsForWorkspace(bindingKey, workspaceRoot);
  assert.equal(context.bindingKey, bindingKey);
  assert.equal(context.workspaceRoot, workspaceRoot);
  assert.equal(ideaSettings.enabled, true);
  assert.equal(ideaSettings.inboxRelativePath, "idea-inbox.md");
  assert.equal(fs.existsSync(workspaceRoot), true);
  assert.equal(fs.existsSync(path.join(workspaceRoot, "index.md")), true);
  assert.equal(infoMessageCount, 0);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("persistIdeaCaptureDraft appends a pending inbox record", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-draft-"));
  const sessionStore = createSessionStore(tempDir);
  const bindingKey = sessionStore.buildChatBindingKey({
    workspaceId: "default",
    chatId: "chat-1",
  });
  sessionStore.setIdeaSettingsForWorkspace(bindingKey, tempDir, {
    enabled: true,
    inboxRelativePath: "idea-inbox.md",
  });

  const prepared = ideaService.prepareIdeaTurnInput({
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot: tempDir,
    normalized: {
      provider: "feishu",
      receivedAt: "2026-04-06T12:00:00.000Z",
      text: "idea: 给中小学做学习计划执行 agent",
      ideaCaptureRequested: true,
      ideaCaptureText: "给中小学做学习计划执行 agent",
    },
  });

  const persisted = ideaService.persistIdeaCaptureDraft({
    config: {},
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot: tempDir,
    normalized: prepared,
  });

  const inboxText = fs.readFileSync(path.join(tempDir, "idea-inbox.md"), "utf8");
  assert.equal(persisted, true);
  assert.match(inboxText, /状态：待分类/);
  assert.match(inboxText, /<!-- idea-capture: idea-[0-9a-f]{8} -->/);
  assert.match(inboxText, /## 给中小学做学习计划执行 agen/);
  assert.match(inboxText, /- 记录时间：/);
  assert.match(inboxText, /给中小学做学习计划执行 agent/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("persistIdeaCaptureCompletion appends a classified idea entry once and writes category files", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-persist-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const sessionStore = createSessionStore(tempDir);
  const bindingKey = sessionStore.buildChatBindingKey({
    workspaceId: "default",
    chatId: "chat-1",
  });
  sessionStore.setActiveWorkspaceRoot(bindingKey, workspaceRoot);
  sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, "thread-1", {
    workspaceId: "default",
    chatId: "chat-1",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  });
  sessionStore.setIdeaSettingsForWorkspace(bindingKey, workspaceRoot, {
    enabled: true,
    inboxRelativePath: "idea-inbox.md",
  });

  const prepared = ideaService.prepareIdeaTurnInput({
    config: {},
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot,
    normalized: {
      provider: "feishu",
      receivedAt: "2026-04-06T12:00:00.000Z",
      text: "把文献筛选做成给实验室卖的服务",
    },
  });

  const runtime = {
    bindingKeyByThreadId: new Map([["thread-1", bindingKey]]),
    codex: {
      resumeThread() {
        return Promise.resolve({
          result: {
            thread: {
              turns: [
                {
                  items: [
                    {
                      type: "userMessage",
                      content: prepared.text,
                    },
                    {
                      type: "agentMessage",
                      text: [
                        "标题：实验室文献筛选服务",
                        "主题：科研 / 商业",
                        "类型：方案 / 机会",
                        "状态：孵化",
                        "一句话整理：把文献筛选流程产品化，面向实验室提供服务。",
                        "下一步：先找 3 个同类案例。",
                        "是否值得单独建 note：是",
                      ].join("\n"),
                    },
                  ],
                },
              ],
            },
          },
        });
      },
    },
    lastAssistantPreviewByThreadId: new Map(),
    persistedIdeaTurnKeys: new Map(),
    resolveLastChatContext() {
      return prepared;
    },
    resolveThreadTaskSummary() {
      return "";
    },
    resolveWorkspaceRootForThread() {
      return workspaceRoot;
    },
    sessionStore,
  };

  const firstPersist = await ideaService.persistIdeaCaptureCompletion(runtime, {
    threadId: "thread-1",
    turnId: "turn-1",
  });
  const secondPersist = await ideaService.persistIdeaCaptureCompletion(runtime, {
    threadId: "thread-1",
    turnId: "turn-1",
  });

  const inboxText = fs.readFileSync(path.join(workspaceRoot, "idea-inbox.md"), "utf8");
  const researchText = fs.readFileSync(path.join(workspaceRoot, "categories", "科研.md"), "utf8");
  const productText = fs.readFileSync(path.join(workspaceRoot, "categories", "产品.md"), "utf8");
  const businessText = fs.readFileSync(path.join(workspaceRoot, "categories", "商业.md"), "utf8");

  assert.equal(firstPersist, true);
  assert.equal(secondPersist, false);
  assert.match(inboxText, /原始碎片/);
  assert.match(inboxText, /把文献筛选做成给实验室卖的服务/);
  assert.match(inboxText, /## 实验室文献筛选服务/);
  assert.match(inboxText, /- 分类页：\[科研\]\(categories\/科研\.md\) \/ \[商业\]\(categories\/商业\.md\)/);
  assert.match(researchText, /> \[!note\]- 01\. 实验室文献筛选服务/);
  assert.match(businessText, /> \[!note\]- 01\. 实验室文献筛选服务/);
  assert.match(researchText, /> 一句话整理/);
  assert.match(businessText, /> 原始碎片/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("persistIdeaCaptureCompletion replaces a direct idea draft in inbox", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-direct-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const sessionStore = createSessionStore(tempDir);
  const bindingKey = sessionStore.buildChatBindingKey({
    workspaceId: "default",
    chatId: "chat-1",
  });
  sessionStore.setActiveWorkspaceRoot(bindingKey, workspaceRoot);
  sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, "thread-1", {
    workspaceId: "default",
    chatId: "chat-1",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  });
  sessionStore.setIdeaSettingsForWorkspace(bindingKey, workspaceRoot, {
    enabled: true,
    inboxRelativePath: "idea-inbox.md",
  });

  const prepared = ideaService.prepareIdeaTurnInput({
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot,
    normalized: {
      provider: "feishu",
      receivedAt: "2026-04-06T14:48:05.809Z",
      text: "idea: 序列动态破坏后微状态的动态演变，在此过程中热力学、能量等类似概念的演变",
      ideaCaptureRequested: true,
      ideaCaptureText: "序列动态破坏后微状态的动态演变，在此过程中热力学、能量等类似概念的演变",
    },
  });

  ideaService.persistIdeaCaptureDraft({
    config: {},
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot,
    normalized: prepared,
  });

  const runtime = {
    bindingKeyByThreadId: new Map([["thread-1", bindingKey]]),
    codex: {
      resumeThread() {
        return Promise.resolve({
          result: {
            thread: {
              turns: [
                {
                  items: [
                    {
                      type: "userMessage",
                      content: prepared.text,
                    },
                    {
                      type: "agentMessage",
                      text: [
                        "标题：序列动态破坏后的微状态演变与热力学量重定义",
                        "主题：产品",
                        "类型：问题",
                        "状态：收集",
                        "一句话整理：关注某种“序列动态”被破坏后，系统微状态如何随时间演化，以及热力学、能量等概念是否仍适用并应如何表述。",
                        "下一步：先明确“序列动态破坏”对应的具体系统、扰动方式与时间尺度，再列出可跟踪的微状态变量和热力学/能量指标。",
                        "是否值得单独建 note：是",
                      ].join("\n"),
                    },
                  ],
                },
              ],
            },
          },
        });
      },
    },
    lastAssistantPreviewByThreadId: new Map(),
    persistedIdeaTurnKeys: new Map(),
    resolveLastChatContext() {
      return prepared;
    },
    resolveThreadTaskSummary() {
      return "";
    },
    resolveWorkspaceRootForThread() {
      return workspaceRoot;
    },
    sessionStore,
  };

  const persisted = await ideaService.persistIdeaCaptureCompletion(runtime, {
    threadId: "thread-1",
    turnId: "turn-1",
  });

  const inboxText = fs.readFileSync(path.join(workspaceRoot, "idea-inbox.md"), "utf8");
  const entryCount = (inboxText.match(/^## /gm) || []).length;
  assert.equal(persisted, true);
  assert.equal(entryCount, 1);
  assert.ok(!inboxText.includes("状态：待分类"));
  assert.match(inboxText, /## 序列动态破坏后的微状态演变与热力学量重定义/);
  assert.match(inboxText, /- 线程：thread-1/);
  assert.match(inboxText, /- Turn：turn-1/);
  assert.match(inboxText, /## [^\n]+\n\n- 记录时间：/);
  assert.match(inboxText, /### 一句话整理\n\n[\s\S]+?\n\n### 下一步\n\n[\s\S]+?\n\n### 原始碎片\n\n[\s\S]+?\n\n---/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("persistIdeaCaptureCompletion prefers cached structured assistant text without resume", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-cached-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const sessionStore = createSessionStore(tempDir);
  const bindingKey = sessionStore.buildChatBindingKey({
    workspaceId: "default",
    chatId: "chat-1",
  });
  sessionStore.setActiveWorkspaceRoot(bindingKey, workspaceRoot);
  sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, "thread-1", {
    workspaceId: "default",
    chatId: "chat-1",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  });
  sessionStore.setIdeaSettingsForWorkspace(bindingKey, workspaceRoot, {
    enabled: true,
    inboxRelativePath: "idea-inbox.md",
  });

  const prepared = ideaService.prepareIdeaTurnInput({
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot,
    normalized: {
      provider: "feishu",
      receivedAt: "2026-04-07T03:10:00.000Z",
      text: "idea: 整体大论文任务和静息可以按照意识内容和意识状态来规划",
      ideaCaptureRequested: true,
      ideaCaptureText: "整体大论文任务和静息可以按照意识内容和意识状态来规划",
    },
  });

  ideaService.persistIdeaCaptureDraft({
    config: {},
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot,
    normalized: prepared,
  });

  let resumeCount = 0;
  const runtime = {
    bindingKeyByThreadId: new Map([["thread-1", bindingKey]]),
    codex: {
      resumeThread() {
        resumeCount += 1;
        return Promise.resolve(null);
      },
    },
    lastAssistantPreviewByThreadId: new Map(),
    lastAssistantTextByThreadId: new Map([[
      "thread-1",
      [
        "标题：按“意识内容-意识状态”双维度规划大论文",
        "主题：科研",
        "类型：假设 / 方案",
        "状态：孵化",
        "一句话整理：把大论文中任务态与静息态的研究设计，统一放到“意识内容”和“意识状态”两个维度下进行组织和比较。",
        "下一步：先定义这两个维度各自包含什么，再列出任务态和静息态分别对应哪些实验范式、指标和文献依据。",
        "是否值得单独建 note：是",
      ].join("\n"),
    ]]),
    persistedIdeaTurnKeys: new Map(),
    resolveLastChatContext() {
      return prepared;
    },
    resolveThreadTaskSummary() {
      return "";
    },
    resolveWorkspaceRootForThread() {
      return workspaceRoot;
    },
    sessionStore,
  };

  const persisted = await ideaService.persistIdeaCaptureCompletion(runtime, {
    threadId: "thread-1",
    turnId: "turn-1",
  });

  const inboxText = fs.readFileSync(path.join(workspaceRoot, "idea-inbox.md"), "utf8");
  assert.equal(persisted, true);
  assert.equal(resumeCount, 0);
  assert.match(inboxText, /## 按“意识内容-意识状态”双维度规划大论文/);
  assert.ok(!inboxText.includes("状态：待分类"));

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("persistIdeaCaptureCompletion updates an existing category entry instead of duplicating it", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-category-dedupe-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  const sessionStore = createSessionStore(tempDir);
  const bindingKey = sessionStore.buildChatBindingKey({
    workspaceId: "default",
    chatId: "chat-1",
  });
  sessionStore.setActiveWorkspaceRoot(bindingKey, workspaceRoot);
  sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, "thread-1", {
    workspaceId: "default",
    chatId: "chat-1",
    threadKey: "",
    senderId: "user-1",
    messageId: "message-1",
  });
  sessionStore.setIdeaSettingsForWorkspace(bindingKey, workspaceRoot, {
    enabled: true,
    inboxRelativePath: "idea-inbox.md",
  });

  const rawIdea = "序列动态破坏后微状态的动态演变，在此过程中热力学、能量等类似概念的演变";
  const firstPrepared = ideaService.prepareIdeaTurnInput({
    config: {},
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot,
    normalized: {
      provider: "feishu",
      receivedAt: "2026-04-06T14:48:05.809Z",
      text: rawIdea,
    },
  });

  const secondPrepared = ideaService.prepareIdeaTurnInput({
    config: {},
    sessionStore,
  }, {
    bindingKey,
    workspaceRoot,
    normalized: {
      provider: "feishu",
      receivedAt: "2026-04-06T15:23:54.439Z",
      text: rawIdea,
    },
  });

  let resumeCount = 0;
  const runtime = {
    bindingKeyByThreadId: new Map([["thread-1", bindingKey]]),
    codex: {
      resumeThread() {
        resumeCount += 1;
        if (resumeCount === 1) {
          return Promise.resolve({
            result: {
              thread: {
                turns: [
                  {
                    items: [
                      { type: "userMessage", content: firstPrepared.text },
                      {
                        type: "agentMessage",
                        text: [
                          "标题：序列动态破坏后的微状态演变与热力学量重定义",
                          "主题：科研",
                          "类型：问题",
                          "状态：收集",
                          "一句话整理：关注某种“序列动态”被破坏后，系统微状态如何随时间演化，以及热力学、能量等概念是否仍适用并应如何表述。",
                          "下一步：先明确“序列动态破坏”对应的具体系统、扰动方式与时间尺度，再列出可跟踪的微状态变量和热力学/能量指标。",
                          "是否值得单独建 note：是",
                        ].join("\n"),
                      },
                    ],
                  },
                ],
              },
            },
          });
        }
        return Promise.resolve({
          result: {
            thread: {
              turns: [
                {
                  items: [
                    { type: "userMessage", content: secondPrepared.text },
                    {
                      type: "agentMessage",
                      text: [
                        "标题：序列动态破坏后的微状态演化与热力学量变化",
                        "主题：产品",
                        "类型：问题",
                        "状态：收集",
                        "一句话整理：这个碎片关注的是当原有序列动态被破坏后，系统微状态如何重新演化，以及热力学、能量等宏观描述量在过程中如何变化或失效。",
                        "下一步：先定义“序列动态破坏”的具体对象与场景，再明确要跟踪的微状态变量、时间尺度和对应的热力学量。",
                        "是否值得单独建 note：是",
                      ].join("\n"),
                    },
                  ],
                },
              ],
            },
          },
        });
      },
    },
    lastAssistantPreviewByThreadId: new Map(),
    persistedIdeaTurnKeys: new Map(),
    resolveThreadTaskSummary() {
      return "";
    },
    resolveWorkspaceRootForThread() {
      return workspaceRoot;
    },
    sessionStore,
  };

  runtime.resolveLastChatContext = () => firstPrepared;
  await ideaService.persistIdeaCaptureCompletion(runtime, {
    threadId: "thread-1",
    turnId: "turn-1",
  });

  runtime.resolveLastChatContext = () => secondPrepared;
  await ideaService.persistIdeaCaptureCompletion(runtime, {
    threadId: "thread-1",
    turnId: "turn-2",
  });

  const researchText = fs.readFileSync(path.join(workspaceRoot, "categories", "科研.md"), "utf8");
  const productText = fs.readFileSync(path.join(workspaceRoot, "categories", "产品.md"), "utf8");
  const calloutCount = (researchText.match(/> \[!note\]- 01\. 序列动态破坏后的微状态演化与热力学量变化/g) || []).length;
  const deleteControlCount = (researchText.match(/- \[ \] 移入回收站：序列动态破坏后的微状态演化与热力学量变化/g) || []).length;
  assert.equal(calloutCount, 1);
  assert.equal(deleteControlCount, 1);
  assert.match(researchText, /> \[!note\]- 01\. 序列动态破坏后的微状态演化与热力学量变化/);
  assert.match(researchText, /> 下一步/);
  assert.ok(!productText.includes("序列动态破坏后的微状态演化与热力学量变化"));
  assert.ok(!productText.includes("序列动态破坏后的微状态演化与热力学量变化"));

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("deleteIdeaEntry removes matching inbox entries and rebuilds categories", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-delete-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(path.join(workspaceRoot, "categories"), { recursive: true });

  fs.writeFileSync(path.join(workspaceRoot, "idea-inbox.md"), [
    "# Idea Inbox",
    "",
    "这里按时间记录原始捕捉。每条记录都会给出对应的分类页链接，按主题管理请前往 `categories/` 目录。",
    "",
    "## 脑电耳机产品构想",
    "",
    "- 记录时间：2026-04-07 00:25:20",
    "- 来源：feishu",
    "- 主题：产品",
    "- 分类页：[产品](categories/产品.md)",
    "- 类型：方案",
    "- 状态：收集",
    "",
    "### 一句话整理",
    "",
    "做一款脑电耳机。",
    "",
    "### 下一步",
    "",
    "先明确目标场景。",
    "",
    "### 原始碎片",
    "",
    "可以做脑电耳机",
    "",
    "---",
    "",
    "## 按“意识内容-意识状态”双维度规划大论文",
    "",
    "- 记录时间：2026-04-07 00:22:47",
    "- 来源：desktop-codex",
    "- 主题：科研",
    "- 分类页：[科研](categories/科研.md)",
    "- 类型：假设 / 方案",
    "- 状态：孵化",
    "",
    "### 一句话整理",
    "",
    "按双维度规划大论文。",
    "",
    "### 下一步",
    "",
    "先定义两个维度。",
    "",
    "### 原始碎片",
    "",
    "整体大论文任务和静息可以按照意识内容和意识状态来规划",
    "",
    "---",
    "",
  ].join("\n"), "utf8");

  ideaService.rebuildIdeaCategoryIndexes(workspaceRoot, path.join(workspaceRoot, "idea-inbox.md"));
  const result = ideaService.deleteIdeaEntry({
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
  }, {
    workspaceRoot,
    title: "脑电耳机产品构想",
  });

  const inboxText = fs.readFileSync(path.join(workspaceRoot, "idea-inbox.md"), "utf8");
  const productText = fs.readFileSync(path.join(workspaceRoot, "categories", "产品.md"), "utf8");
  const researchText = fs.readFileSync(path.join(workspaceRoot, "categories", "科研.md"), "utf8");

  assert.equal(result.removedEntries, 1);
  assert.ok(!inboxText.includes("脑电耳机产品构想"));
  assert.ok(!productText.includes("脑电耳机产品构想"));
  assert.match(researchText, /> \[!note\]- 01\. 按“意识内容-意识状态”双维度规划大论文/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("parseIdeaCategoryTitles extracts collapsible titles", () => {
  const titles = ideaService.parseIdeaCategoryTitles([
    "# 产品",
    "",
    "- [ ] 删除：脑电耳机产品构想",
    "",
    "> [!note]- 01. 脑电耳机产品构想",
    "> 内容",
    "",
    "- [ ] 删除：头戴式脑电采集与调控一体化产品",
    "",
    "> [!note]- 02. 头戴式脑电采集与调控一体化产品",
    "> 内容",
  ].join("\n"));

  assert.deepEqual(titles, [
    "脑电耳机产品构想",
    "头戴式脑电采集与调控一体化产品",
  ]);
});

test("parseIdeaCategoryDeleteMarkedTitles extracts checked delete items", () => {
  const titles = ideaService.parseIdeaCategoryDeleteMarkedTitles([
    "# 产品",
    "",
    "- [x] 移入回收站：脑电耳机产品构想",
    "",
    "> [!note]- 01. 脑电耳机产品构想",
    "> 内容",
    "",
    "- [ ] 移入回收站：头戴式脑电采集与调控一体化产品",
    "",
    "> [!note]- 02. 头戴式脑电采集与调控一体化产品",
    "> 内容",
    "",
    "- [X] 删除：学习管理 Agent",
    "",
    "> [!note]- 03. 学习管理 Agent",
    "> 内容",
  ].join("\n"));

  assert.deepEqual(titles, [
    "脑电耳机产品构想",
    "学习管理 Agent",
  ]);
});

test("parseIdeaTrashDeleteMarkedTitles extracts checked permanent delete items", () => {
  const titles = ideaService.parseIdeaTrashDeleteMarkedTitles([
    "# Idea Trash",
    "",
    "- [ ] 恢复：脑电耳机产品构想",
    "- [x] 永久删除：脑电耳机产品构想",
    "",
    "> [!note]- 01. 脑电耳机产品构想",
    "> 内容",
    "",
    "- [ ] 恢复：学习管理 Agent",
    "- [ ] 永久删除：学习管理 Agent",
    "",
    "> [!note]- 02. 学习管理 Agent",
    "> 内容",
    "",
    "- [X] 删除：旧条目",
  ].join("\n"));

  assert.deepEqual(titles, [
    "脑电耳机产品构想",
    "旧条目",
  ]);
});

test("rebuildIdeaCategoryIndexes refreshes the managed idea index text", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-index-refresh-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(path.join(workspaceRoot, "categories"), { recursive: true });

  fs.writeFileSync(path.join(workspaceRoot, "idea-inbox.md"), [
    "# Idea Inbox",
    "",
    "测试收件箱",
    "",
  ].join("\n"), "utf8");
  fs.writeFileSync(path.join(workspaceRoot, "index.md"), "# Old Index\n\n- stale\n", "utf8");

  ideaService.rebuildIdeaCategoryIndexes(workspaceRoot, path.join(workspaceRoot, "idea-inbox.md"));

  const indexText = fs.readFileSync(path.join(workspaceRoot, "index.md"), "utf8");
  assert.match(indexText, /类别页默认折叠显示序号和标题；展开后可查看整理内容/);
  assert.match(indexText, /在分类页里直接勾选每条标题上方的“移入回收站”框/);
  assert.match(indexText, /idea restore: 标题/);
  assert.match(indexText, /永久删除/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("restoreIdeaEntriesByTitlesFromTrash moves matching entries back to inbox and categories", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-restore-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  const inboxPath = path.join(workspaceRoot, "idea-inbox.md");
  const trashPath = path.join(workspaceRoot, "trash.md");
  fs.mkdirSync(path.join(workspaceRoot, "categories"), { recursive: true });

  fs.writeFileSync(inboxPath, [
    "# Idea Inbox",
    "",
    "这里按时间记录原始捕捉。每条记录都会给出对应的分类页链接，按主题管理请前往 `categories/` 目录。",
    "",
  ].join("\n"), "utf8");

  fs.writeFileSync(trashPath, [
    "# Idea Trash",
    "",
    "这里保存从分类页移入回收站的 idea。",
    "",
    "## 脑电耳机产品构想",
    "",
    "- 记录时间：2026-04-07 00:25:20",
    "- 来源：feishu",
    "- 主题：产品",
    "",
    "### 一句话整理",
    "",
    "做一款脑电耳机。",
    "",
    "### 下一步",
    "",
    "先明确使用场景。",
    "",
    "### 原始碎片",
    "",
    "可以做脑电耳机",
    "",
    "---",
    "",
  ].join("\n"), "utf8");

  const result = ideaService.restoreIdeaEntriesByTitlesFromTrash({
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
  }, {
    workspaceRoot,
    titles: ["脑电耳机产品构想"],
  });

  const inboxText = fs.readFileSync(inboxPath, "utf8");
  const trashText = fs.readFileSync(trashPath, "utf8");
  const productText = fs.readFileSync(path.join(workspaceRoot, "categories", "产品.md"), "utf8");

  assert.equal(result.restoredEntries, 1);
  assert.match(inboxText, /## 脑电耳机产品构想/);
  assert.ok(!trashText.includes("## 脑电耳机产品构想"));
  assert.match(productText, /> \[!note\]- 01\. 脑电耳机产品构想/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("handleIdeaCategoryFileChange removes inbox entries after deleting a category callout", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-category-delete-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  const inboxPath = path.join(workspaceRoot, "idea-inbox.md");
  const categoryPath = path.join(workspaceRoot, "categories", "产品.md");
  const trashPath = path.join(workspaceRoot, "trash.md");
  fs.mkdirSync(path.join(workspaceRoot, "categories"), { recursive: true });

  fs.writeFileSync(inboxPath, [
    "# Idea Inbox",
    "",
    "这里按时间记录原始捕捉。每条记录都会给出对应的分类页链接，按主题管理请前往 `categories/` 目录。",
    "",
    "## 脑电耳机产品构想",
    "",
    "- 记录时间：2026-04-07 00:25:20",
    "- 主题：产品",
    "",
    "### 一句话整理",
    "",
    "做一款脑电耳机。",
    "",
    "### 下一步",
    "",
    "先明确使用场景。",
    "",
    "### 原始碎片",
    "",
    "可以做脑电耳机",
    "",
    "---",
    "",
    "## 头戴式脑电采集与调控一体化产品",
    "",
    "- 记录时间：2026-04-07 00:54:00",
    "- 主题：产品",
    "",
    "### 一句话整理",
    "",
    "头戴式一体化产品。",
    "",
    "### 下一步",
    "",
    "先定义场景和功能。",
    "",
    "### 原始碎片",
    "",
    "头戴式脑电采集与调控一体化产品",
    "",
    "---",
    "",
  ].join("\n"), "utf8");

  ideaService.rebuildIdeaCategoryIndexes(workspaceRoot, inboxPath);
  const previousText = fs.readFileSync(categoryPath, "utf8");
  const blocks = previousText.split(/\n(?=> \[!note\]- )/);
  assert.equal(blocks.length, 3);

  fs.writeFileSync(categoryPath, [
    blocks[0].trimEnd(),
    "",
    blocks[2].trim(),
    "",
  ].join("\n"), "utf8");

  const runtime = {
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
    ideaCategorySnapshotByPath: new Map([[categoryPath, previousText]]),
    ideaCategorySuppressUntilByPath: new Map(),
    suppressIdeaCategoryWatchers() {},
    listIdeaCategoryPaths(root) {
      return ideaService.KNOWN_IDEA_THEMES.map((theme) => ({
        theme,
        path: ideaService.resolveIdeaCategoryPath(root, theme),
      }));
    },
    refreshIdeaCategorySnapshots(root) {
      for (const item of this.listIdeaCategoryPaths(root)) {
        const text = fs.existsSync(item.path) ? fs.readFileSync(item.path, "utf8") : "";
        this.ideaCategorySnapshotByPath.set(item.path, text);
      }
    },
    syncIdeaCategoriesFromInbox(root, targetInboxPath) {
      ideaService.rebuildIdeaCategoryIndexes(root, targetInboxPath);
      this.refreshIdeaCategorySnapshots(root);
    },
  };

  FeishuBotRuntime.prototype.handleIdeaCategoryFileChange.call(
    runtime,
    workspaceRoot,
    inboxPath,
    "产品",
    categoryPath
  );

  const inboxText = fs.readFileSync(inboxPath, "utf8");
  const productText = fs.readFileSync(categoryPath, "utf8");
  const trashText = fs.readFileSync(trashPath, "utf8");
  assert.ok(!inboxText.includes("脑电耳机产品构想"));
  assert.ok(!productText.includes("脑电耳机产品构想"));
  assert.match(trashText, /- \[ \] 恢复：脑电耳机产品构想/);
  assert.match(trashText, /- \[ \] 永久删除：脑电耳机产品构想/);
  assert.match(trashText, /> \[!note\]- 01\. 脑电耳机产品构想/);
  assert.match(productText, /> \[!note\]- 01\. 头戴式脑电采集与调控一体化产品/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("handleIdeaCategoryFileChange removes inbox entries after checking delete in a category callout", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-category-check-delete-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  const inboxPath = path.join(workspaceRoot, "idea-inbox.md");
  const categoryPath = path.join(workspaceRoot, "categories", "产品.md");
  const trashPath = path.join(workspaceRoot, "trash.md");
  fs.mkdirSync(path.join(workspaceRoot, "categories"), { recursive: true });

  fs.writeFileSync(inboxPath, [
    "# Idea Inbox",
    "",
    "这里按时间记录原始捕捉。每条记录都会给出对应的分类页链接，按主题管理请前往 `categories/` 目录。",
    "",
    "## 脑电耳机产品构想",
    "",
    "- 记录时间：2026-04-07 00:25:20",
    "- 主题：产品",
    "",
    "### 一句话整理",
    "",
    "做一款脑电耳机。",
    "",
    "### 下一步",
    "",
    "先明确使用场景。",
    "",
    "### 原始碎片",
    "",
    "可以做脑电耳机",
    "",
    "---",
    "",
    "## 头戴式脑电采集与调控一体化产品",
    "",
    "- 记录时间：2026-04-07 00:54:00",
    "- 主题：产品",
    "",
    "### 一句话整理",
    "",
    "头戴式一体化产品。",
    "",
    "### 下一步",
    "",
    "先定义场景和功能。",
    "",
    "### 原始碎片",
    "",
    "头戴式脑电采集与调控一体化产品",
    "",
    "---",
    "",
  ].join("\n"), "utf8");

  ideaService.rebuildIdeaCategoryIndexes(workspaceRoot, inboxPath);
  const previousText = fs.readFileSync(categoryPath, "utf8");
  const currentText = previousText.replace("- [ ] 移入回收站：脑电耳机产品构想", "- [x] 移入回收站：脑电耳机产品构想");
  fs.writeFileSync(categoryPath, currentText, "utf8");

  const runtime = {
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
    ideaCategorySnapshotByPath: new Map([[categoryPath, previousText]]),
    ideaCategorySuppressUntilByPath: new Map(),
    suppressIdeaCategoryWatchers() {},
    listIdeaCategoryPaths(root) {
      return ideaService.KNOWN_IDEA_THEMES.map((theme) => ({
        theme,
        path: ideaService.resolveIdeaCategoryPath(root, theme),
      }));
    },
    refreshIdeaCategorySnapshots(root) {
      for (const item of this.listIdeaCategoryPaths(root)) {
        const text = fs.existsSync(item.path) ? fs.readFileSync(item.path, "utf8") : "";
        this.ideaCategorySnapshotByPath.set(item.path, text);
      }
    },
    syncIdeaCategoriesFromInbox(root, targetInboxPath) {
      ideaService.rebuildIdeaCategoryIndexes(root, targetInboxPath);
      this.refreshIdeaCategorySnapshots(root);
    },
  };

  FeishuBotRuntime.prototype.handleIdeaCategoryFileChange.call(
    runtime,
    workspaceRoot,
    inboxPath,
    "产品",
    categoryPath
  );

  const inboxText = fs.readFileSync(inboxPath, "utf8");
  const productText = fs.readFileSync(categoryPath, "utf8");
  const trashText = fs.readFileSync(trashPath, "utf8");
  assert.ok(!inboxText.includes("脑电耳机产品构想"));
  assert.ok(inboxText.includes("头戴式脑电采集与调控一体化产品"));
  assert.ok(!productText.includes("脑电耳机产品构想"));
  assert.match(trashText, /- \[ \] 恢复：脑电耳机产品构想/);
  assert.match(trashText, /- \[ \] 永久删除：脑电耳机产品构想/);
  assert.match(trashText, /> \[!note\]- 01\. 脑电耳机产品构想/);
  assert.match(productText, /> \[!note\]- 01\. 头戴式脑电采集与调控一体化产品/);
  assert.match(productText, /- \[ \] 移入回收站：头戴式脑电采集与调控一体化产品/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("handleIdeaTrashFileChange restores inbox entries after checking restore in trash", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-trash-restore-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  const inboxPath = path.join(workspaceRoot, "idea-inbox.md");
  const trashPath = path.join(workspaceRoot, "trash.md");
  const categoryPath = path.join(workspaceRoot, "categories", "产品.md");
  fs.mkdirSync(path.join(workspaceRoot, "categories"), { recursive: true });

  fs.writeFileSync(inboxPath, [
    "# Idea Inbox",
    "",
    "这里按时间记录原始捕捉。每条记录都会给出对应的分类页链接，按主题管理请前往 `categories/` 目录。",
    "",
  ].join("\n"), "utf8");

  fs.writeFileSync(trashPath, [
    "# Idea Trash",
    "",
    "这里保存从分类页移入回收站的 idea。",
    "",
    "- [ ] 恢复：脑电耳机产品构想",
    "",
    "## 脑电耳机产品构想",
    "",
    "- 记录时间：2026-04-07 00:25:20",
    "- 来源：feishu",
    "- 主题：产品",
    "",
    "### 一句话整理",
    "",
    "做一款脑电耳机。",
    "",
    "### 下一步",
    "",
    "先明确使用场景。",
    "",
    "### 原始碎片",
    "",
    "可以做脑电耳机",
    "",
    "---",
    "",
  ].join("\n"), "utf8");

  const previousText = fs.readFileSync(trashPath, "utf8");
  const currentText = previousText.replace("- [ ] 恢复：脑电耳机产品构想", "- [x] 恢复：脑电耳机产品构想");
  fs.writeFileSync(trashPath, currentText, "utf8");

  const runtime = {
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
    ideaTrashSnapshot: previousText,
    ideaCategorySuppressUntilByPath: new Map(),
    suppressIdeaCategoryWatchers() {},
    listIdeaCategoryPaths(root) {
      return ideaService.KNOWN_IDEA_THEMES.map((theme) => ({
        theme,
        path: ideaService.resolveIdeaCategoryPath(root, theme),
      }));
    },
    refreshIdeaCategorySnapshots() {},
    refreshIdeaTrashSnapshot(targetPath) {
      this.ideaTrashSnapshot = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : "";
    },
  };

  FeishuBotRuntime.prototype.handleIdeaTrashFileChange.call(
    runtime,
    workspaceRoot,
    inboxPath,
    trashPath
  );

  const inboxText = fs.readFileSync(inboxPath, "utf8");
  const updatedTrashText = fs.readFileSync(trashPath, "utf8");
  const productText = fs.readFileSync(categoryPath, "utf8");

  assert.match(inboxText, /## 脑电耳机产品构想/);
  assert.ok(!updatedTrashText.includes("## 脑电耳机产品构想"));
  assert.match(productText, /> \[!note\]- 01\. 脑电耳机产品构想/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("handleIdeaTrashFileChange permanently deletes entries after checking trash delete", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-trash-delete-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  const inboxPath = path.join(workspaceRoot, "idea-inbox.md");
  const trashPath = path.join(workspaceRoot, "trash.md");
  fs.mkdirSync(path.join(workspaceRoot, "categories"), { recursive: true });

  fs.writeFileSync(inboxPath, [
    "# Idea Inbox",
    "",
    "这里按时间记录原始捕捉。每条记录都会给出对应的分类页链接，按主题管理请前往 `categories/` 目录。",
    "",
  ].join("\n"), "utf8");

  fs.writeFileSync(trashPath, [
    "# Idea Trash",
    "",
    "这里保存从分类页移入回收站的 idea。",
    "",
    "- [ ] 恢复：脑电耳机产品构想",
    "- [ ] 永久删除：脑电耳机产品构想",
    "",
    "> [!note]- 01. 脑电耳机产品构想",
    "> - 记录时间：2026-04-07 00:25:20",
    "> - 来源：feishu",
    "> - 主题：产品",
    "> - 类型：方案",
    "> - 状态：收集",
    ">",
    "> 一句话整理",
    "> 做一款脑电耳机。",
    ">",
    "> 下一步",
    "> 先明确使用场景。",
    ">",
    "> 原始碎片",
    "> 可以做脑电耳机",
    "",
    "- [ ] 恢复：学习管理 Agent",
    "- [ ] 永久删除：学习管理 Agent",
    "",
    "> [!note]- 02. 学习管理 Agent",
    "> - 记录时间：2026-04-07 00:35:20",
    "> - 来源：feishu",
    "> - 主题：产品",
    "> - 类型：方案",
    "> - 状态：收集",
    ">",
    "> 一句话整理",
    "> 做学习管理 agent。",
    ">",
    "> 下一步",
    "> 明确用户。",
    ">",
    "> 原始碎片",
    "> 做学习管理 agent",
    "",
  ].join("\n"), "utf8");

  const previousText = fs.readFileSync(trashPath, "utf8");
  const currentText = previousText.replace("- [ ] 永久删除：脑电耳机产品构想", "- [x] 永久删除：脑电耳机产品构想");
  fs.writeFileSync(trashPath, currentText, "utf8");

  const runtime = {
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
    ideaTrashSnapshot: previousText,
    ideaCategorySuppressUntilByPath: new Map(),
    suppressIdeaCategoryWatchers() {},
    listIdeaCategoryPaths(root) {
      return ideaService.KNOWN_IDEA_THEMES.map((theme) => ({
        theme,
        path: ideaService.resolveIdeaCategoryPath(root, theme),
      }));
    },
    refreshIdeaCategorySnapshots() {},
    refreshIdeaTrashSnapshot(targetPath) {
      this.ideaTrashSnapshot = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : "";
    },
  };

  FeishuBotRuntime.prototype.handleIdeaTrashFileChange.call(
    runtime,
    workspaceRoot,
    inboxPath,
    trashPath
  );

  const updatedTrashText = fs.readFileSync(trashPath, "utf8");
  assert.ok(!updatedTrashText.includes("脑电耳机产品构想"));
  assert.ok(updatedTrashText.includes("学习管理 Agent"));

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("deleteIdeaEntriesByTitles can scope deletion to a category theme", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-im-idea-delete-theme-"));
  const workspaceRoot = path.join(tempDir, "workspace");
  fs.mkdirSync(path.join(workspaceRoot, "categories"), { recursive: true });

  fs.writeFileSync(path.join(workspaceRoot, "idea-inbox.md"), [
    "# Idea Inbox",
    "",
    "这里按时间记录原始捕捉。每条记录都会给出对应的分类页链接，按主题管理请前往 `categories/` 目录。",
    "",
    "## 同名想法",
    "",
    "- 记录时间：2026-04-07 00:10:00",
    "- 来源：desktop-codex",
    "- 主题：科研",
    "",
    "### 一句话整理",
    "",
    "科研版本",
    "",
    "### 下一步",
    "",
    "科研下一步",
    "",
    "### 原始碎片",
    "",
    "科研同名",
    "",
    "---",
    "",
    "## 同名想法",
    "",
    "- 记录时间：2026-04-07 00:20:00",
    "- 来源：desktop-codex",
    "- 主题：产品",
    "",
    "### 一句话整理",
    "",
    "产品版本",
    "",
    "### 下一步",
    "",
    "产品下一步",
    "",
    "### 原始碎片",
    "",
    "产品同名",
    "",
    "---",
    "",
  ].join("\n"), "utf8");

  const result = ideaService.deleteIdeaEntriesByTitles({
    config: {
      defaultIdeaInboxRelativePath: "idea-inbox.md",
    },
  }, {
    workspaceRoot,
    titles: ["同名想法"],
    theme: "产品",
  });

  const inboxText = fs.readFileSync(path.join(workspaceRoot, "idea-inbox.md"), "utf8");
  assert.equal(result.removedEntries, 1);
  assert.match(inboxText, /科研版本/);
  assert.ok(!inboxText.includes("产品版本"));

  fs.rmSync(tempDir, { recursive: true, force: true });
});
