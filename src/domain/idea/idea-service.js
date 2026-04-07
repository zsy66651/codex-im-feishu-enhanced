const fs = require("fs");
const path = require("path");

const codexMessageUtils = require("../../infra/codex/message-utils");
const { extractIdeaValue } = require("../../shared/command-parsing");

const DEFAULT_IDEA_INBOX_RELATIVE_PATH = "idea-inbox.md";
const DEFAULT_IDEA_INDEX_RELATIVE_PATH = "index.md";
const DEFAULT_IDEA_TRASH_RELATIVE_PATH = "trash.md";
const DEFAULT_IDEA_CATEGORIES_DIR = "categories";
const IDEA_PROMPT_MARKER = "原始碎片：";
const IDEA_PERSISTENCE_LIMIT = 1024;
const KNOWN_IDEA_THEMES = ["科研", "商业", "产品", "内容", "个人", "混合", "未定"];

async function handleIdeaCommand(runtime, normalized) {
  const workspaceContext = await runtime.resolveWorkspaceContext(normalized, {
    replyToMessageId: normalized.messageId,
    missingWorkspaceText: "当前会话还未绑定项目。先发送 `/codex bind /绝对路径`。",
  });
  if (!workspaceContext) {
    return;
  }

  const { bindingKey, workspaceRoot } = workspaceContext;
  const current = runtime.sessionStore.getIdeaSettingsForWorkspace(bindingKey, workspaceRoot);
  const directive = parseIdeaDirective(normalized.text);

  ensureIdeaWorkspaceArtifacts(
    workspaceRoot,
    current.inboxRelativePath || resolveConfiguredIdeaInboxRelativePath(runtime)
  );

  if (directive.action === "on") {
    const next = runtime.sessionStore.setIdeaSettingsForWorkspace(bindingKey, workspaceRoot, {
      enabled: true,
      inboxRelativePath: current.inboxRelativePath || resolveConfiguredIdeaInboxRelativePath(runtime),
    });
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: buildIdeaStatusText(workspaceRoot, next, {
        prefix: "已开启当前项目的 idea 高级模式。现在直接发送普通文本，我会把它当作碎片 idea 进行分类。",
      }),
    });
    return;
  }

  if (directive.action === "off") {
    const next = runtime.sessionStore.setIdeaSettingsForWorkspace(bindingKey, workspaceRoot, {
      enabled: false,
      inboxRelativePath: current.inboxRelativePath || resolveConfiguredIdeaInboxRelativePath(runtime),
    });
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: buildIdeaStatusText(workspaceRoot, next, {
        prefix: "已关闭当前项目的 idea 高级模式。普通文本会恢复成标准对话。",
      }),
    });
    return;
  }

  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: buildIdeaStatusText(workspaceRoot, current, {
      prefix: "推荐优先使用 `idea:` / `idea：` 直接捕捉；高级模式只在你希望当前项目里的普通文本都按 idea 处理时开启。",
    }),
  });
}

async function resolveIdeaWorkspaceContext(
  runtime,
  normalized,
  {
    replyToMessageId = "",
    missingWorkspaceText = "当前会话还未绑定项目。先发送 `/codex bind /绝对路径`。",
  } = {}
) {
  if (!normalized?.ideaCaptureRequested && !normalized?.ideaDeleteRequested) {
    return runtime.resolveWorkspaceContext(normalized, {
      replyToMessageId,
      missingWorkspaceText,
    });
  }

  const replyTarget = runtime.resolveReplyToMessageId(normalized, replyToMessageId);
  const bindingKey = normalizeText(runtime.resolveBindingKey(normalized));
  const workspaceRoot = normalizeText(runtime?.config?.defaultIdeaWorkspace);
  if (!bindingKey) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: "无法为当前消息建立 idea 上下文，请稍后重试。",
    });
    return null;
  }

  if (!workspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: "默认 idea 工作区还没有配置，请先设置 `CODEX_IM_DEFAULT_IDEA_WORKSPACE`。",
    });
    return null;
  }

  if (!path.isAbsolute(workspaceRoot)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: `默认 idea 路径不是绝对路径：${workspaceRoot}`,
    });
    return null;
  }

  const inboxRelativePath = resolveConfiguredIdeaInboxRelativePath(runtime);
  ensureIdeaWorkspaceArtifacts(workspaceRoot, inboxRelativePath);
  runtime.sessionStore.setIdeaSettingsForWorkspace(bindingKey, workspaceRoot, {
    enabled: true,
    inboxRelativePath,
  });

  return { bindingKey, workspaceRoot, replyTarget };
}

function prepareIdeaTurnInput(runtime, { bindingKey, workspaceRoot, normalized }) {
  const rawText = resolveIdeaCaptureText(runtime, bindingKey, workspaceRoot, normalized);
  if (!rawText) {
    return normalized;
  }

  const capturedAt = normalizeText(normalized?.receivedAt) || new Date().toISOString();
  const source = normalizeText(normalized?.provider) || "feishu";
  const inboxRelativePath = resolveIdeaInboxRelativePathForMessage(
    runtime,
    bindingKey,
    workspaceRoot
  );
  ensureIdeaWorkspaceArtifacts(workspaceRoot, inboxRelativePath);
  return {
    ...normalized,
    originalText: rawText,
    text: buildIdeaPrompt(rawText),
    ideaCapture: {
      enabled: true,
      captureMode: normalized?.ideaCaptureRequested ? "direct" : "project",
      source,
      capturedAt,
      rawText,
      captureId: buildIdeaCaptureId({ capturedAt, source, rawText }),
      inboxRelativePath,
      inboxPath: resolveIdeaInboxPath(workspaceRoot, inboxRelativePath),
    },
  };
}

function persistIdeaCaptureDraft(runtime, { bindingKey, workspaceRoot, normalized }) {
  if (!normalized?.ideaCaptureRequested) {
    return false;
  }

  const rawText = resolveIdeaCaptureText(runtime, bindingKey, workspaceRoot, normalized);
  if (!rawText) {
    return false;
  }

  const inboxRelativePath = resolveIdeaInboxRelativePathForMessage(runtime, bindingKey, workspaceRoot);
  const inboxPath = resolveIdeaInboxPath(workspaceRoot, inboxRelativePath);
  const capturedAt = normalizeText(normalized?.ideaCapture?.capturedAt)
    || normalizeText(normalized?.receivedAt)
    || new Date().toISOString();
  const source = normalizeText(normalized?.ideaCapture?.source)
    || normalizeText(normalized?.provider)
    || "feishu";
  const captureId = normalizeText(normalized?.ideaCapture?.captureId)
    || buildIdeaCaptureId({ capturedAt, source, rawText });
  ensureIdeaWorkspaceArtifacts(workspaceRoot, inboxRelativePath);
  appendIdeaEntry(inboxPath, {
    assistantText: "状态：待分类\n说明：已收到 idea，正在分类。",
    capturedAt,
    rawIdea: rawText,
    source,
    threadId: "",
    turnId: "",
    captureId,
  });
  return true;
}

function captureIdeaImmediately(runtime, { bindingKey, workspaceRoot, normalized }) {
  const prepared = normalized?.ideaCapture?.enabled
    ? normalized
    : prepareIdeaTurnInput(runtime, { bindingKey, workspaceRoot, normalized });
  const rawIdea = normalizeText(prepared?.ideaCapture?.rawText) || normalizeText(prepared?.originalText);
  if (!rawIdea) {
    return null;
  }

  const capturedAt = normalizeText(prepared?.ideaCapture?.capturedAt)
    || normalizeText(prepared?.receivedAt)
    || new Date().toISOString();
  const source = normalizeText(prepared?.ideaCapture?.source)
    || normalizeText(prepared?.provider)
    || "feishu";
  const inboxRelativePath = normalizeText(prepared?.ideaCapture?.inboxRelativePath)
    || resolveIdeaInboxRelativePathForMessage(runtime, bindingKey, workspaceRoot);
  const inboxPath = normalizeText(prepared?.ideaCapture?.inboxPath)
    || resolveIdeaInboxPath(workspaceRoot, inboxRelativePath);
  const captureId = normalizeText(prepared?.ideaCapture?.captureId)
    || buildIdeaCaptureId({ capturedAt, source, rawText: rawIdea });

  ensureIdeaWorkspaceArtifacts(workspaceRoot, inboxRelativePath);
  const assistantText = buildLocalIdeaClassificationText(inboxPath, rawIdea);
  appendIdeaEntry(inboxPath, {
    assistantText,
    capturedAt,
    rawIdea,
    source,
    threadId: "",
    turnId: "",
    captureId,
  });
  rebuildIdeaCategoryIndexes(workspaceRoot, inboxPath);
  return {
    assistantText,
    inboxPath,
    parsed: parseIdeaClassification(assistantText, rawIdea),
  };
}

async function persistIdeaCaptureCompletion(runtime, { threadId, turnId = "" }) {
  const normalizedThreadId = normalizeText(threadId);
  const normalizedTurnId = normalizeText(turnId);
  if (!normalizedThreadId) {
    return false;
  }

  const persistenceKey = buildIdeaPersistenceKey(normalizedThreadId, normalizedTurnId);
  if (hasIdeaPersistenceKey(runtime, persistenceKey)) {
    return false;
  }

  const workspaceRoot = normalizeText(runtime.resolveWorkspaceRootForThread?.(normalizedThreadId) || "");
  if (!workspaceRoot) {
    return false;
  }

  const liveContext = runtime.resolveLastChatContext?.(normalizedThreadId) || null;
  const liveIdeaCapture = liveContext?.ideaCapture && typeof liveContext.ideaCapture === "object"
    ? liveIdeaCaptureFromContext(liveContext.ideaCapture)
    : null;
  const bindingKey = resolveIdeaBindingKey(runtime, normalizedThreadId, workspaceRoot);
  const settings = bindingKey
    ? runtime.sessionStore.getIdeaSettingsForWorkspace(bindingKey, workspaceRoot)
    : { enabled: false, inboxRelativePath: "" };
  const ideaEnabled = Boolean(liveIdeaCapture?.enabled || settings.enabled);
  if (!ideaEnabled) {
    return false;
  }

  let rawIdea = normalizeText(liveContext?.originalText)
    || normalizeText(liveIdeaCapture?.rawText);
  let assistantText = normalizeText(
    runtime.lastAssistantTextByThreadId?.get?.(normalizedThreadId)
      || runtime.lastAssistantPreviewByThreadId?.get?.(normalizedThreadId)
      || runtime.resolveThreadTaskSummary?.(normalizedThreadId)
      || ""
  );

  if (!rawIdea || !hasStructuredIdeaClassification(assistantText)) {
    const resumeResponse = await tryResumeThread(runtime, normalizedThreadId);
    rawIdea = rawIdea || extractRawIdeaFromPrompt(
      codexMessageUtils.extractLatestUserMessageFromResumeResponse(resumeResponse)
    );
    assistantText = normalizeText(
      codexMessageUtils.extractLatestAssistantMessageFromResumeResponse(resumeResponse)
        || assistantText
    );
  }

  if (!rawIdea && !assistantText) {
    return false;
  }

  const capturedAt = normalizeText(liveIdeaCapture?.capturedAt) || new Date().toISOString();
  const source = normalizeText(liveIdeaCapture?.source) || "feishu";
  const captureId = normalizeText(liveIdeaCapture?.captureId)
    || buildIdeaCaptureId({ capturedAt, source, rawText: rawIdea });
  const inboxPath = normalizeText(liveIdeaCapture?.inboxPath)
    || resolveIdeaInboxPath(
      workspaceRoot,
      settings.inboxRelativePath || resolveConfiguredIdeaInboxRelativePath(runtime)
    );
  ensureIdeaWorkspaceArtifacts(workspaceRoot, settings.inboxRelativePath || resolveConfiguredIdeaInboxRelativePath(runtime));
  const finalizedAssistantText = stabilizeIdeaAssistantText(inboxPath, rawIdea, assistantText);

  if ((liveIdeaCapture?.captureMode || "") === "direct") {
    const replaced = replaceIdeaEntry(inboxPath, {
      assistantText: finalizedAssistantText,
      capturedAt,
      rawIdea,
      source,
      threadId: normalizedThreadId,
      turnId: normalizedTurnId,
      captureId,
    }, {
      captureId,
      legacyPendingMatch: {
        capturedAt,
        rawIdea,
        source,
      },
    });
    if (!replaced) {
      appendIdeaEntry(inboxPath, {
        assistantText: finalizedAssistantText,
        capturedAt,
        rawIdea,
        source,
        threadId: normalizedThreadId,
        turnId: normalizedTurnId,
        captureId,
      });
    }
  } else {
    appendIdeaEntry(inboxPath, {
      assistantText: finalizedAssistantText,
      capturedAt,
      rawIdea,
      source,
      threadId: normalizedThreadId,
      turnId: normalizedTurnId,
      captureId,
    });
  }

  rebuildIdeaCategoryIndexes(workspaceRoot, inboxPath);

  rememberIdeaPersistenceKey(runtime, persistenceKey);
  return true;
}

function parseIdeaDirective(text) {
  const value = normalizeText(extractIdeaValue(text)).toLowerCase();
  if (value === "on") {
    return { action: "on" };
  }
  if (value === "off") {
    return { action: "off" };
  }
  return { action: "status" };
}

function buildIdeaStatusText(workspaceRoot, settings, { prefix = "" } = {}) {
  const enabled = Boolean(settings?.enabled);
  const inboxRelativePath = settings?.inboxRelativePath || DEFAULT_IDEA_INBOX_RELATIVE_PATH;
  return [
    prefix,
    `项目：\`${workspaceRoot}\``,
    `状态：${enabled ? "已开启" : "已关闭"}`,
    `收件箱：\`${resolveIdeaInboxPath(workspaceRoot, inboxRelativePath)}\``,
    `分类目录：\`${resolveIdeaCategoriesDir(workspaceRoot)}\``,
    "",
    "推荐用法：",
    "`idea: 你的想法`",
    "`idea：你的想法`",
    "`idea delete: 标题`",
    "`idea restore: 标题`",
    "收到后会先记入收件箱，再按类别归档。",
    "",
    "高级命令：",
    "`/codex idea` 查看状态",
    "`/codex idea on` 把当前绑定项目的普通文本也按 idea 处理",
    "`/codex idea off` 关闭当前绑定项目的 idea 高级模式",
  ].filter(Boolean).join("\n");
}

function buildIdeaPrompt(rawText) {
  return [
    "这是一次碎片 idea 分类任务。",
    "不要调用工具，不要读取或修改文件，不依赖历史上下文。",
    "只输出下面 7 行，不要解释，不要补充：",
    "标题：...",
    "主题：科研 / 商业 / 产品 / 内容 / 个人 / 混合 / 未定",
    "类型：问题 / 观察 / 假设 / 方案 / 机会 / 线索",
    "状态：收集 / 孵化 / 立项 / 暂搁",
    "一句话整理：...",
    "下一步：...",
    "是否值得单独建 note：是 / 否",
    "",
    "规则：",
    "1. 主题只选一个；只有双核心且无法拆开时才用“混合”，太模糊才用“未定”。",
    "2. 论文实验理论机制模型归科研；客户市场变现归商业；软件硬件 agent 工具系统归产品；文章视频课程表达归内容；个人安排习惯学习生活归个人。",
    "3. 提问归问题；现象判断归观察；猜想归假设；已有做法归方案；市场可能性归机会；待查方向归线索。",
    "4. 默认收集；已有清晰框架或下一步归孵化；已明确执行目标归立项；明确暂不推进归暂搁。",
    "",
    IDEA_PROMPT_MARKER,
    rawText,
  ].join("\n");
}

function buildLocalIdeaClassificationText(inboxPath, rawIdea) {
  const historical = findHistoricalIdeaEntry(inboxPath, { rawIdea });
  const title = normalizeText(historical?.title) || deriveLocalIdeaTitle(rawIdea);
  const theme = normalizeText(historical?.theme) || classifyLocalIdeaTheme(rawIdea);
  const kind = classifyLocalIdeaKind(rawIdea, theme, historical);
  const status = classifyLocalIdeaStatus(rawIdea, kind, historical);
  const summary = buildLocalIdeaSummary(rawIdea, title, theme);
  const nextStep = buildLocalIdeaNextStep(rawIdea, theme, kind);
  const shouldCreateNote = decideLocalIdeaShouldCreateNote(rawIdea, theme, kind, status);
  return buildIdeaClassificationText({
    title,
    theme,
    kind,
    status,
    summary,
    nextStep,
    shouldCreateNote,
  });
}

function deriveLocalIdeaTitle(rawIdea) {
  const normalized = normalizeCompactText(rawIdea)
    .replace(/^(也许|或许|可能|是不是|能否|如何|可以|想法是|想法：|idea[:：]?)\s*/i, "");
  if (!normalized) {
    return deriveIdeaTitle(rawIdea);
  }
  const firstClause = normalized.split(/[。！？；;\n]/)[0].split(/[，,]/)[0].trim() || normalized;
  const chars = Array.from(firstClause);
  return chars.length <= 24 ? firstClause : `${chars.slice(0, 24).join("")}...`;
}

function classifyLocalIdeaTheme(rawIdea) {
  const normalized = normalizeCompactText(rawIdea).toLowerCase();
  const themeKeywords = {
    科研: [
      "论文", "实验", "研究", "课题", "模型", "机制", "变量", "假设", "静息", "任务态", "任务",
      "意识", "文献", "微状态", "热力学", "数据分析", "范式", "脑电", "理论",
    ],
    商业: [
      "市场", "客户", "用户对象", "变现", "商业", "付费", "收费", "渠道", "销售", "营收",
      "学校", "家长", "学生", "卖给", "机会", "咨询", "服务", "定价",
    ],
    产品: [
      "产品", "agent", "软件", "硬件", "系统", "平台", "工具", "功能", "流程", "设备",
      "学习管理", "自动化", "机器人", "app", "应用",
    ],
    内容: [
      "文章", "视频", "课程", "内容", "表达", "传播", "讲解", "写作", "播客", "分享",
    ],
    个人: [
      "个人", "自己", "习惯", "计划", "安排", "生活", "学习", "职业", "效率", "日程",
    ],
  };

  const scores = Object.entries(themeKeywords).map(([theme, keywords]) => ({
    theme,
    score: keywords.reduce((total, keyword) => total + (normalized.includes(keyword) ? 1 : 0), 0),
  })).sort((left, right) => right.score - left.score);

  if (!scores[0] || scores[0].score <= 0) {
    return "未定";
  }
  return scores[0].theme;
}

function classifyLocalIdeaKind(rawIdea, theme, historical) {
  const normalized = normalizeCompactText(rawIdea);
  const lower = normalized.toLowerCase();
  const historicalKind = normalizeText(historical?.kind);
  if (historicalKind) {
    return historicalKind;
  }
  if (/[？?]/.test(normalized) || /(如何|为什么|是否|能否|是什么|哪些|什么原因)/.test(normalized)) {
    return "问题";
  }
  if (/(观察|发现|现象|变化|演变|趋势|表现)/.test(normalized)) {
    return "观察";
  }
  if (/(也许|或许|可能|猜想|假设|是不是|似乎)/.test(normalized)) {
    return "假设";
  }
  if (theme === "商业" && /(市场|机会|付费|卖给|客户|用户)/.test(normalized)) {
    return "机会";
  }
  if (/(做成|做一个|建立|设计|规划|方案|系统|产品|agent|平台|流程)/i.test(lower)) {
    return "方案";
  }
  if (/(线索|查一下|案例|资料|参考|文献)/.test(normalized)) {
    return "线索";
  }
  return theme === "科研" ? "假设" : "方案";
}

function classifyLocalIdeaStatus(rawIdea, kind, historical) {
  const normalized = normalizeCompactText(rawIdea);
  const historicalStatus = normalizeText(historical?.status);
  if (historicalStatus) {
    return historicalStatus;
  }
  if (/(暂时不做|搁置|以后再说|先放着|暂不推进)/.test(normalized)) {
    return "暂搁";
  }
  if (/(立项|上线|执行|开发|推进|启动)/.test(normalized)) {
    return "立项";
  }
  if (/(先|下一步|规划|方案|做成|设计|建立|明确|定义|确定)/.test(normalized) || kind === "方案" || kind === "机会") {
    return "孵化";
  }
  return "收集";
}

function buildLocalIdeaSummary(rawIdea, title, theme) {
  const normalized = normalizeCompactText(rawIdea);
  if (!normalized) {
    return `这个想法围绕“${title}”展开。`;
  }
  const trimmed = normalized.length <= 72 ? normalized : `${normalized.slice(0, 72)}...`;
  if (theme === "科研") {
    return `这个想法聚焦于${trimmed}，核心是把它收敛成可研究、可验证的问题结构。`;
  }
  if (theme === "商业") {
    return `这个想法围绕${trimmed}，核心是明确目标用户、价值点和可行的商业空间。`;
  }
  if (theme === "产品") {
    return `这个想法指向${trimmed}，核心是明确产品形态、使用场景和最小可行能力。`;
  }
  if (theme === "内容") {
    return `这个想法围绕${trimmed}，核心是把它整理成可表达、可传播的内容主题。`;
  }
  if (theme === "个人") {
    return `这个想法关注${trimmed}，核心是把它转成可执行的个人行动或安排。`;
  }
  return `这个想法目前可以概括为：${trimmed}。`;
}

function buildLocalIdeaNextStep(rawIdea, theme, kind) {
  const normalized = normalizeCompactText(rawIdea);
  if (kind === "问题") {
    return "先把问题改写成一句更具体、可验证的核心问题，再决定资料或实验路径。";
  }
  if (theme === "科研") {
    return "先明确研究对象、核心变量和验证路径，再补对应文献或实验范式。";
  }
  if (theme === "商业") {
    return "先确定第一目标用户、核心痛点和愿意付费的具体场景。";
  }
  if (theme === "产品") {
    return "先明确第一目标用户和最小可行功能，再判断是否需要软件或硬件形态。";
  }
  if (theme === "内容") {
    return "先确定受众和表达形式，再列出第一版选题或提纲。";
  }
  if (theme === "个人") {
    return "先把它拆成一个今天就能执行的最小动作，再决定是否长期跟进。";
  }
  if (/(先|下一步|定义|确定|明确)/.test(normalized)) {
    return normalized;
  }
  return "先补一句这条 idea 想解决什么问题，再决定后续是继续孵化还是暂时收集。";
}

function decideLocalIdeaShouldCreateNote(rawIdea, theme, kind, status) {
  if (theme === "未定") {
    return "否";
  }
  if (status === "立项" || status === "孵化") {
    return "是";
  }
  if (["问题", "假设", "方案", "机会"].includes(kind) && Array.from(normalizeCompactText(rawIdea)).length >= 16) {
    return "是";
  }
  return "否";
}

function appendIdeaEntry(filePath, {
  assistantText,
  capturedAt,
  rawIdea,
  source,
  threadId,
  turnId,
  captureId,
}) {
  const normalizedFilePath = normalizeText(filePath);
  if (!normalizedFilePath) {
    throw new Error("idea inbox path is empty");
  }

  fs.mkdirSync(path.dirname(normalizedFilePath), { recursive: true });
  ensureFileWithContent(normalizedFilePath, buildIdeaInboxHeader());
  const body = buildIdeaEntryBody({
    assistantText,
    capturedAt,
    rawIdea,
    source,
    threadId,
    turnId,
    captureId,
  });
  fs.appendFileSync(normalizedFilePath, body, "utf8");
}

function replaceIdeaEntry(filePath, entry, { captureId = "", legacyPendingMatch = null } = {}) {
  const normalizedFilePath = normalizeText(filePath);
  if (!normalizedFilePath || !fs.existsSync(normalizedFilePath)) {
    return false;
  }

  const body = buildIdeaEntryBody(entry);
  const currentText = fs.readFileSync(normalizedFilePath, "utf8");
  const marker = buildIdeaCaptureMarker(captureId);
  if (marker) {
    const markerIndex = currentText.indexOf(marker);
    if (markerIndex >= 0) {
      const entryEnd = findIdeaEntryEnd(currentText, markerIndex);
      const nextText = `${currentText.slice(0, markerIndex)}${body}${currentText.slice(entryEnd)}`;
      fs.writeFileSync(normalizedFilePath, nextText, "utf8");
      return true;
    }
  }

  const legacyEntryStart = findLegacyPendingIdeaEntryStart(currentText, legacyPendingMatch);
  if (legacyEntryStart < 0) {
    return false;
  }
  const entryEnd = findIdeaEntryEnd(currentText, legacyEntryStart);
  const nextText = `${currentText.slice(0, legacyEntryStart)}${body}${currentText.slice(entryEnd)}`;
  fs.writeFileSync(normalizedFilePath, nextText, "utf8");
  return true;
}

function buildIdeaEntryBody({
  assistantText,
  capturedAt,
  rawIdea,
  source,
  threadId,
  turnId,
  captureId,
}) {
  const parsedIdea = hasStructuredIdeaClassification(assistantText)
    ? parseIdeaClassification(assistantText, rawIdea)
    : null;
  const displayTime = formatIdeaTimestamp(capturedAt || new Date().toISOString());
  const themes = parsedIdea ? normalizeIdeaThemes(parsedIdea.theme) : [];
  const sectionLines = parsedIdea
    ? [
      "### 一句话整理",
      "",
      parsedIdea.summary || "_暂无整理_",
      "",
      "### 下一步",
      "",
      parsedIdea.nextStep || "_暂无下一步_",
      "",
      "### 原始碎片",
      "",
      rawIdea || "_未捕获到原始碎片_",
    ]
    : [
      "### 处理进度",
      "",
      assistantText || "_暂无分类结果_",
      "",
      "### 原始碎片",
      "",
      rawIdea || "_未捕获到原始碎片_",
    ];
  return joinMarkdownLines([
    buildIdeaCaptureMarker(captureId) || null,
    `## ${parsedIdea?.title || deriveIdeaTitle(rawIdea)}`,
    "",
    `- 记录时间：${displayTime}`,
    `- 来源：${source || "feishu"}`,
    parsedIdea?.theme ? `- 主题：${parsedIdea.theme}` : null,
    themes.length ? `- 分类页：${buildIdeaThemeLinks(themes)}` : null,
    parsedIdea?.kind ? `- 类型：${parsedIdea.kind}` : null,
    parsedIdea?.status ? `- 状态：${parsedIdea.status}` : "- 状态：待分类",
    parsedIdea?.shouldCreateNote ? `- 单独建 note：${parsedIdea.shouldCreateNote}` : null,
    threadId ? `- 线程：${threadId}` : null,
    turnId ? `- Turn：${turnId}` : null,
    "",
    ...sectionLines,
    "",
    "---",
    "",
  ]);
}

function appendIdeaCategoryEntries(workspaceRoot, parsedIdea, metadata) {
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  if (!normalizedWorkspaceRoot) {
    return;
  }

  ensureIdeaWorkspaceArtifacts(normalizedWorkspaceRoot, DEFAULT_IDEA_INBOX_RELATIVE_PATH);
  const themes = normalizeIdeaThemes(parsedIdea.theme);
  for (const theme of themes) {
    const categoryPath = resolveIdeaCategoryPath(normalizedWorkspaceRoot, theme);
    ensureFileWithContent(categoryPath, buildIdeaCategoryHeader(theme));
    upsertIdeaCategoryEntry(categoryPath, theme, parsedIdea, metadata);
  }
}

function parseIdeaClassification(text, fallbackRawIdea = "") {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n").map((line) => line.trim()).filter(Boolean);
  const parsed = {
    title: "",
    theme: "",
    kind: "",
    status: "",
    summary: "",
    nextStep: "",
    shouldCreateNote: "",
  };

  for (const line of lines) {
    const match = line.match(/^([^：:]+)[：:]\s*(.*)$/);
    if (!match) {
      continue;
    }
    const key = normalizeText(match[1]);
    const value = normalizeText(match[2]);
    if (!value) {
      continue;
    }

    if (key === "标题") {
      parsed.title = value;
    } else if (key === "主题") {
      parsed.theme = value;
    } else if (key === "类型") {
      parsed.kind = value;
    } else if (key === "状态") {
      parsed.status = value;
    } else if (key === "一句话整理") {
      parsed.summary = value;
    } else if (key === "下一步") {
      parsed.nextStep = value;
    } else if (key === "是否值得单独建 note") {
      parsed.shouldCreateNote = value;
    }
  }

  if (!parsed.title) {
    parsed.title = deriveIdeaTitle(fallbackRawIdea);
  }
  if (!parsed.theme) {
    parsed.theme = "未定";
  }
  if (!parsed.kind) {
    parsed.kind = "线索";
  }
  if (!parsed.status) {
    parsed.status = "收集";
  }
  if (!parsed.summary) {
    parsed.summary = normalizeText(fallbackRawIdea);
  }
  if (!parsed.nextStep) {
    parsed.nextStep = "后续再补充。";
  }
  if (!parsed.shouldCreateNote) {
    parsed.shouldCreateNote = "未定";
  }

  return parsed;
}

function normalizeIdeaThemes(value) {
  const themes = String(value || "")
    .split(/[\/／,，、|]+/)
    .map((item) => normalizeText(item))
    .filter(Boolean);
  const filtered = themes.filter((theme) => KNOWN_IDEA_THEMES.includes(theme));
  if (filtered.length) {
    return [...new Set(filtered)];
  }
  return ["未定"];
}

function deriveIdeaTitle(rawIdea) {
  const normalized = normalizeText(rawIdea);
  if (!normalized) {
    return "未命名 idea";
  }
  const chars = Array.from(normalized);
  return chars.length <= 24 ? normalized : `${chars.slice(0, 24).join("")}...`;
}

function stabilizeIdeaAssistantText(inboxPath, rawIdea, assistantText) {
  if (!hasStructuredIdeaClassification(assistantText)) {
    return assistantText;
  }

  const parsed = parseIdeaClassification(assistantText, rawIdea);
  const historical = findHistoricalIdeaEntry(inboxPath, {
    rawIdea,
    title: parsed.title,
  });
  if (!historical) {
    return assistantText;
  }

  if (historical.theme) {
    parsed.theme = historical.theme;
  }

  return buildIdeaClassificationText(parsed);
}

function resolveIdeaBindingKey(runtime, threadId, workspaceRoot) {
  const fromMap = normalizeText(runtime.bindingKeyByThreadId?.get?.(threadId) || "");
  if (fromMap) {
    return fromMap;
  }
  const stored = runtime.sessionStore.resolveWorkspaceBindingByThreadId?.(threadId);
  if (stored?.bindingKey && stored?.workspaceRoot === workspaceRoot) {
    return stored.bindingKey;
  }
  return "";
}

function resolveIdeaCaptureText(runtime, bindingKey, workspaceRoot, normalized) {
  const prefixedText = normalizeText(normalized?.ideaCaptureText);
  if (prefixedText) {
    return prefixedText;
  }

  const settings = runtime.sessionStore.getIdeaSettingsForWorkspace(bindingKey, workspaceRoot);
  if (!settings.enabled) {
    return "";
  }

  return normalizeText(normalized?.text);
}

function resolveIdeaInboxRelativePathForMessage(runtime, bindingKey, workspaceRoot) {
  const settings = runtime.sessionStore.getIdeaSettingsForWorkspace(bindingKey, workspaceRoot);
  return settings.inboxRelativePath || resolveConfiguredIdeaInboxRelativePath(runtime);
}

function resolveConfiguredIdeaInboxRelativePath(runtime) {
  return normalizeIdeaInboxRelativePath(
    normalizeText(runtime?.config?.defaultIdeaInboxRelativePath) || DEFAULT_IDEA_INBOX_RELATIVE_PATH
  );
}

function resolveIdeaInboxPath(workspaceRoot, inboxRelativePath) {
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  const safeRelativePath = normalizeIdeaInboxRelativePath(inboxRelativePath);
  return normalizedWorkspaceRoot
    ? path.join(normalizedWorkspaceRoot, safeRelativePath)
    : "";
}

function resolveIdeaCategoriesDir(workspaceRoot) {
  return normalizeText(workspaceRoot)
    ? path.join(normalizeText(workspaceRoot), DEFAULT_IDEA_CATEGORIES_DIR)
    : "";
}

function resolveIdeaCategoryPath(workspaceRoot, theme) {
  return path.join(resolveIdeaCategoriesDir(workspaceRoot), `${sanitizeIdeaFileName(theme)}.md`);
}

function resolveIdeaIndexPath(workspaceRoot) {
  return normalizeText(workspaceRoot)
    ? path.join(normalizeText(workspaceRoot), DEFAULT_IDEA_INDEX_RELATIVE_PATH)
    : "";
}

function resolveIdeaTrashPath(workspaceRoot) {
  return normalizeText(workspaceRoot)
    ? path.join(normalizeText(workspaceRoot), DEFAULT_IDEA_TRASH_RELATIVE_PATH)
    : "";
}

function ensureIdeaWorkspaceArtifacts(workspaceRoot, inboxRelativePath) {
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  if (!normalizedWorkspaceRoot) {
    return;
  }

  fs.mkdirSync(normalizedWorkspaceRoot, { recursive: true });
  fs.mkdirSync(resolveIdeaCategoriesDir(normalizedWorkspaceRoot), { recursive: true });
  ensureFileWithContent(
    resolveIdeaInboxPath(normalizedWorkspaceRoot, inboxRelativePath || DEFAULT_IDEA_INBOX_RELATIVE_PATH),
    buildIdeaInboxHeader()
  );
  ensureFileWithContent(
    resolveIdeaIndexPath(normalizedWorkspaceRoot),
    buildIdeaIndexText()
  );
  ensureFileWithContent(
    resolveIdeaTrashPath(normalizedWorkspaceRoot),
    buildIdeaTrashHeader()
  );
  normalizeIdeaTrashDocument(resolveIdeaTrashPath(normalizedWorkspaceRoot));
}

function ensureFileWithContent(filePath, content) {
  const normalizedFilePath = normalizeText(filePath);
  if (!normalizedFilePath) {
    return;
  }
  fs.mkdirSync(path.dirname(normalizedFilePath), { recursive: true });
  if (!fs.existsSync(normalizedFilePath)) {
    fs.writeFileSync(normalizedFilePath, content, "utf8");
  }
}

function buildIdeaInboxHeader() {
  return [
    "# Idea Inbox",
    "",
    "这里按时间记录原始捕捉。每条记录都会给出对应的分类页链接，按主题管理请前往 `categories/` 目录。",
    "",
  ].join("\n");
}

function buildIdeaIndexText() {
  return [
    "# Idea Index",
    "",
    "## 入口",
    "",
    "- [收件箱](idea-inbox.md)",
    "- [回收站](trash.md)",
    "",
    "## 按类别查看",
    "",
    "- [科研](categories/科研.md)",
    "- [商业](categories/商业.md)",
    "- [产品](categories/产品.md)",
    "- [内容](categories/内容.md)",
    "- [个人](categories/个人.md)",
    "- [混合](categories/混合.md)",
    "- [未定](categories/未定.md)",
    "",
    "## 使用说明",
    "",
    "- `idea:` / `idea：` 会先进入收件箱，再自动写入对应类别页。",
    "- 在分类页里直接勾选每条标题上方的“移入回收站”框；后台会把条目从收件箱移到回收站，不会直接硬删除。",
    "- `idea delete:` / `idea delete：` 可按标题删除条目，删除后会自动重建类别页。",
    "- 在回收站里勾选“恢复”框，或发送 `idea restore: 标题`，可把条目恢复回收件箱与分类页。",
    "- 在回收站里勾选“永久删除”框，可彻底移除该条，不再保留在回收站中。",
    "- 类别页默认折叠显示序号和标题；展开后可查看整理内容。",
    "- 若直接编辑 `idea-inbox.md`，后台也会自动重建类别页。",
    "",
  ].join("\n");
}

function buildIdeaCategoryHeader(theme) {
  return [
    `# ${theme}`,
    "",
    `这里集中管理主题为“${theme}”的 idea。可展开查看详情；若要移除，直接勾选每条标题上方的“移入回收站”框，后台会同步更新 [Idea Inbox](../idea-inbox.md) 与回收站。`,
    "",
  ].join("\n");
}

function buildIdeaTrashHeader() {
  return [
    "# Idea Trash",
    "",
    "这里保存从分类页移入回收站的 idea。它们不会再参与分类页重建，但仍保留原文，方便后续恢复或重新整理。",
    "勾选每条标题上方的“恢复”框后，后台会自动把对应条目放回收件箱，并同步重建分类页；勾选“永久删除”则会把该条从回收站彻底移除。",
    "",
  ].join("\n");
}

function deleteIdeaEntry(runtime, { workspaceRoot, title }) {
  return deleteIdeaEntriesByTitles(runtime, {
    workspaceRoot,
    titles: [title],
    theme: "",
  });
}

function restoreIdeaEntry(runtime, { workspaceRoot, title }) {
  return restoreIdeaEntriesByTitlesFromTrash(runtime, {
    workspaceRoot,
    titles: [title],
  });
}

function deleteIdeaEntriesByTitles(runtime, { workspaceRoot, titles, theme = "" }) {
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  const normalizedTitles = Array.isArray(titles)
    ? titles.map((title) => normalizeText(title)).filter(Boolean)
    : [];
  const normalizedTheme = normalizeText(theme);
  if (!normalizedWorkspaceRoot || !normalizedTitles.length) {
    return { removedEntries: 0 };
  }

  const inboxRelativePath = resolveConfiguredIdeaInboxRelativePath(runtime);
  const inboxPath = resolveIdeaInboxPath(normalizedWorkspaceRoot, inboxRelativePath);
  ensureIdeaWorkspaceArtifacts(normalizedWorkspaceRoot, inboxRelativePath);

  const document = parseIdeaInboxDocument(fs.readFileSync(inboxPath, "utf8"));
  const keptEntries = [];
  let removedEntries = 0;
  const titleSet = new Set(normalizedTitles);

  for (const entry of document.entries) {
    const entryTitle = normalizeText(entry.title);
    const entryTheme = extractIdeaMetadataValue(entry.segment, "主题");
    const entryThemes = normalizeIdeaThemes(entryTheme);
    if (
      titleSet.has(entryTitle)
      && (!normalizedTheme || entryThemes.includes(normalizedTheme))
    ) {
      removedEntries += 1;
      continue;
    }
    keptEntries.push(entry);
  }

  if (removedEntries < 1) {
    return { removedEntries: 0 };
  }

  fs.writeFileSync(inboxPath, buildIdeaInboxDocument(document.header, keptEntries), "utf8");
  rebuildIdeaCategoryIndexes(normalizedWorkspaceRoot, inboxPath);
  return { removedEntries };
}

function moveIdeaEntriesByTitlesToTrash(runtime, { workspaceRoot, titles, theme = "" }) {
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  const normalizedTitles = Array.isArray(titles)
    ? titles.map((title) => normalizeText(title)).filter(Boolean)
    : [];
  const normalizedTheme = normalizeText(theme);
  if (!normalizedWorkspaceRoot || !normalizedTitles.length) {
    return { movedEntries: 0 };
  }

  const inboxRelativePath = resolveConfiguredIdeaInboxRelativePath(runtime);
  const inboxPath = resolveIdeaInboxPath(normalizedWorkspaceRoot, inboxRelativePath);
  const trashPath = resolveIdeaTrashPath(normalizedWorkspaceRoot);
  ensureIdeaWorkspaceArtifacts(normalizedWorkspaceRoot, inboxRelativePath);

  const document = parseIdeaInboxDocument(fs.readFileSync(inboxPath, "utf8"));
  const keptEntries = [];
  const movedEntries = [];
  const titleSet = new Set(normalizedTitles);

  for (const entry of document.entries) {
    const entryTitle = normalizeText(entry.title);
    const entryTheme = extractIdeaMetadataValue(entry.segment, "主题");
    const entryThemes = normalizeIdeaThemes(entryTheme);
    if (
      titleSet.has(entryTitle)
      && (!normalizedTheme || entryThemes.includes(normalizedTheme))
    ) {
      movedEntries.push(entry);
      continue;
    }
    keptEntries.push(entry);
  }

  if (!movedEntries.length) {
    return { movedEntries: 0 };
  }

  fs.writeFileSync(inboxPath, buildIdeaInboxDocument(document.header, keptEntries), "utf8");
  appendIdeaTrashEntries(trashPath, movedEntries);
  rebuildIdeaCategoryIndexes(normalizedWorkspaceRoot, inboxPath);
  return { movedEntries: movedEntries.length };
}

function restoreIdeaEntriesByTitlesFromTrash(runtime, { workspaceRoot, titles }) {
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  const normalizedTitles = Array.isArray(titles)
    ? titles.map((title) => normalizeText(title)).filter(Boolean)
    : [];
  if (!normalizedWorkspaceRoot || !normalizedTitles.length) {
    return { restoredEntries: 0 };
  }

  const inboxRelativePath = resolveConfiguredIdeaInboxRelativePath(runtime);
  const inboxPath = resolveIdeaInboxPath(normalizedWorkspaceRoot, inboxRelativePath);
  const trashPath = resolveIdeaTrashPath(normalizedWorkspaceRoot);
  ensureIdeaWorkspaceArtifacts(normalizedWorkspaceRoot, inboxRelativePath);

  const inboxDocument = parseIdeaInboxDocument(fs.readFileSync(inboxPath, "utf8"));
  const trashEntries = parseIdeaTrashEntries(fs.readFileSync(trashPath, "utf8"));
  const restoredEntries = [];
  const keptTrashEntries = [];
  const titleSet = new Set(normalizedTitles);

  for (const entry of trashEntries) {
    const entryTitle = normalizeText(entry.title);
    if (titleSet.has(entryTitle)) {
      restoredEntries.push({
        segment: buildIdeaEntryBody({
          assistantText: buildIdeaClassificationText({
            title: entry.title,
            theme: entry.theme,
            kind: entry.kind,
            status: entry.status,
            summary: entry.summary,
            nextStep: entry.nextStep,
            shouldCreateNote: entry.shouldCreateNote,
          }),
          capturedAt: entry.recordedAt,
          rawIdea: entry.rawIdea,
          source: entry.source,
          threadId: entry.threadId,
          turnId: entry.turnId,
          captureId: entry.captureId,
        }),
      });
      continue;
    }
    keptTrashEntries.push(entry);
  }

  if (!restoredEntries.length) {
    return { restoredEntries: 0 };
  }

  fs.writeFileSync(
    inboxPath,
    buildIdeaInboxDocument(inboxDocument.header, [...inboxDocument.entries, ...restoredEntries]),
    "utf8"
  );
  fs.writeFileSync(trashPath, buildIdeaTrashDocument(keptTrashEntries), "utf8");
  rebuildIdeaCategoryIndexes(normalizedWorkspaceRoot, inboxPath);
  return { restoredEntries: restoredEntries.length };
}

function appendIdeaTrashEntries(filePath, entries) {
  const normalizedFilePath = normalizeText(filePath);
  if (!normalizedFilePath) {
    return;
  }

  ensureFileWithContent(normalizedFilePath, buildIdeaTrashHeader());
  const existingEntries = parseIdeaTrashEntries(fs.readFileSync(normalizedFilePath, "utf8"));
  const normalizedEntries = Array.isArray(entries)
    ? entries.map((entry) => parseIdeaEntrySegment(entry?.segment, entry?.title)).filter((entry) => entry.title)
    : [];

  if (!normalizedEntries.length) {
    return;
  }

  fs.writeFileSync(
    normalizedFilePath,
    buildIdeaTrashDocument([...existingEntries, ...normalizedEntries]),
    "utf8"
  );
}

function deleteIdeaEntriesByTitlesFromTrash(runtime, { workspaceRoot, titles }) {
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  const normalizedTitles = Array.isArray(titles)
    ? titles.map((title) => normalizeText(title)).filter(Boolean)
    : [];
  if (!normalizedWorkspaceRoot || !normalizedTitles.length) {
    return { deletedEntries: 0 };
  }

  const trashPath = resolveIdeaTrashPath(normalizedWorkspaceRoot);
  ensureIdeaWorkspaceArtifacts(
    normalizedWorkspaceRoot,
    resolveConfiguredIdeaInboxRelativePath(runtime)
  );

  const trashEntries = parseIdeaTrashEntries(fs.readFileSync(trashPath, "utf8"));
  const keptEntries = [];
  let deletedEntries = 0;
  const titleSet = new Set(normalizedTitles);

  for (const entry of trashEntries) {
    if (titleSet.has(normalizeText(entry.title))) {
      deletedEntries += 1;
      continue;
    }
    keptEntries.push(entry);
  }

  if (deletedEntries < 1) {
    return { deletedEntries: 0 };
  }

  fs.writeFileSync(trashPath, buildIdeaTrashDocument(keptEntries), "utf8");
  return { deletedEntries };
}

function rebuildIdeaCategoryIndexes(workspaceRoot, inboxPath = "") {
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  if (!normalizedWorkspaceRoot) {
    return;
  }

  const resolvedInboxPath = normalizeText(inboxPath)
    || resolveIdeaInboxPath(normalizedWorkspaceRoot, DEFAULT_IDEA_INBOX_RELATIVE_PATH);
  ensureIdeaWorkspaceArtifacts(
    normalizedWorkspaceRoot,
    path.relative(normalizedWorkspaceRoot, resolvedInboxPath) || DEFAULT_IDEA_INBOX_RELATIVE_PATH
  );
  fs.writeFileSync(resolveIdeaIndexPath(normalizedWorkspaceRoot), buildIdeaIndexText(), "utf8");
  const entries = parseIdeaInboxEntries(resolvedInboxPath);
  const canonicalEntries = new Map();

  for (const entry of entries) {
    const ideaKey = buildCanonicalIdeaKey(entry);
    if (!ideaKey) {
      continue;
    }
    const currentEntry = canonicalEntries.get(ideaKey) || null;
    canonicalEntries.set(ideaKey, pickCanonicalIdeaEntry(currentEntry, entry));
  }
  const entriesByTheme = new Map(KNOWN_IDEA_THEMES.map((theme) => [theme, new Map()]));

  for (const entry of canonicalEntries.values()) {
    const themes = normalizeIdeaThemes(entry.theme);
    for (const theme of themes) {
      if (!entriesByTheme.has(theme)) {
        entriesByTheme.set(theme, new Map());
      }
      const key = buildIdeaCategoryId(theme, entry.rawIdea || entry.title) || `${theme}:${entry.title}`;
      const targetMap = entriesByTheme.get(theme);
      if (targetMap.has(key)) {
        targetMap.delete(key);
      }
      targetMap.set(key, entry);
    }
  }

  for (const theme of KNOWN_IDEA_THEMES) {
    const categoryPath = resolveIdeaCategoryPath(normalizedWorkspaceRoot, theme);
    const themeEntries = Array.from((entriesByTheme.get(theme) || new Map()).values());
    fs.writeFileSync(categoryPath, buildIdeaCategoryListText(theme, themeEntries), "utf8");
  }
}

function parseIdeaInboxEntries(filePath) {
  const normalizedFilePath = normalizeText(filePath);
  if (!normalizedFilePath || !fs.existsSync(normalizedFilePath)) {
    return [];
  }

  const document = parseIdeaInboxDocument(fs.readFileSync(normalizedFilePath, "utf8"));
  return document.entries
    .map((entry) => parseIdeaEntrySegment(entry.segment, entry.title))
    .filter((entry) => entry.title);
}

function parseIdeaEntrySegment(segment, fallbackTitle = "") {
  const text = String(segment || "");
  const captureIdMatch = text.match(/<!-- idea-capture:\s*(.+?)\s*-->/);
  const headingMatch = text.match(/^##\s+(.+)$/m);
  return {
    title: normalizeText(headingMatch?.[1] || fallbackTitle),
    theme: extractIdeaMetadataValue(text, "主题"),
    recordedAt: extractIdeaMetadataValue(text, "记录时间"),
    kind: extractIdeaMetadataValue(text, "类型"),
    status: extractIdeaMetadataValue(text, "状态"),
    source: extractIdeaMetadataValue(text, "来源"),
    shouldCreateNote: extractIdeaMetadataValue(text, "单独建 note"),
    threadId: extractIdeaMetadataValue(text, "线程"),
    turnId: extractIdeaMetadataValue(text, "Turn"),
    summary: extractIdeaSectionValue(text, "一句话整理"),
    nextStep: extractIdeaSectionValue(text, "下一步"),
    rawIdea: extractIdeaSectionValue(text, "原始碎片"),
    captureId: normalizeText(captureIdMatch?.[1]),
  };
}

function parseIdeaTrashEntries(textOrFilePath) {
  const input = normalizeText(textOrFilePath);
  const text = input && fs.existsSync(input)
    ? fs.readFileSync(input, "utf8")
    : String(textOrFilePath || "");
  const normalizedText = text.replace(/\r\n/g, "\n");
  const calloutMatches = Array.from(normalizedText.matchAll(/^> \[!note\]- \d+\.\s+(.+)$/gm));
  if (!calloutMatches.length) {
    const legacyDocument = parseIdeaInboxDocument(normalizedText);
    return legacyDocument.entries
      .map((entry) => parseIdeaEntrySegment(stripIdeaTrashControls(entry.segment), entry.title))
      .filter((entry) => entry.title);
  }

  const starts = calloutMatches.map((match) => findIdeaCalloutEntryStartBeforeMarker(normalizedText, match.index));
  return starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : normalizedText.length;
    const segment = normalizedText.slice(start, end).trim();
    return parseIdeaTrashCalloutSegment(segment, normalizeText(calloutMatches[index]?.[1]));
  }).filter((entry) => entry.title);
}

function findHistoricalIdeaEntry(filePath, { rawIdea = "", title = "" } = {}) {
  const normalizedRawIdea = normalizeText(rawIdea);
  const normalizedTitle = normalizeText(title);
  const entries = parseIdeaInboxEntries(filePath);

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!normalizeText(entry.theme)) {
      continue;
    }
    if (normalizedRawIdea && normalizeText(entry.rawIdea) === normalizedRawIdea) {
      return entry;
    }
    if (!normalizedRawIdea && normalizedTitle && normalizeText(entry.title) === normalizedTitle) {
      return entry;
    }
  }

  return null;
}

function buildIdeaClassificationText(parsed) {
  return [
    `标题：${parsed.title || "未命名 idea"}`,
    `主题：${parsed.theme || "未定"}`,
    `类型：${parsed.kind || "线索"}`,
    `状态：${parsed.status || "收集"}`,
    `一句话整理：${parsed.summary || ""}`,
    `下一步：${parsed.nextStep || ""}`,
    `是否值得单独建 note：${parsed.shouldCreateNote || "未定"}`,
  ].join("\n");
}

function buildCanonicalIdeaKey(entry) {
  const rawIdea = normalizeText(entry?.rawIdea);
  if (rawIdea) {
    return `raw:${buildIdeaFingerprint(rawIdea)}`;
  }

  const title = normalizeText(entry?.title);
  if (title) {
    return `title:${buildIdeaFingerprint(title)}`;
  }

  return "";
}

function pickCanonicalIdeaEntry(currentEntry, incomingEntry) {
  if (!currentEntry) {
    return incomingEntry;
  }
  if (isClassifiedIdeaEntry(incomingEntry)) {
    return incomingEntry;
  }
  if (isClassifiedIdeaEntry(currentEntry)) {
    return currentEntry;
  }
  return incomingEntry;
}

function isClassifiedIdeaEntry(entry) {
  return Boolean(normalizeText(entry?.theme));
}

function parseIdeaInboxDocument(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  const headingMatches = Array.from(normalized.matchAll(/^## .+$/gm));
  if (!headingMatches.length) {
    return {
      header: normalized.trimEnd(),
      entries: [],
    };
  }

  const starts = headingMatches.map((match) => findIdeaEntryStartBeforeHeading(normalized, match.index));
  const header = normalized.slice(0, starts[0]).trimEnd();
  const entries = starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : normalized.length;
    const segment = normalized.slice(start, end).trim();
    return {
      title: normalizeText((headingMatches[index][0] || "").replace(/^##\s+/, "")),
      segment: normalizeIdeaEntrySegment(segment),
    };
  });

  return { header, entries };
}

function buildIdeaInboxDocument(header, entries) {
  const normalizedHeader = normalizeText(header) || buildIdeaInboxHeader().trimEnd();
  const normalizedEntries = Array.isArray(entries)
    ? entries.map((entry) => normalizeIdeaEntrySegment(entry.segment)).filter(Boolean)
    : [];
  return joinMarkdownLines([
    normalizedHeader,
    "",
    ...normalizedEntries.flatMap((entry) => [entry, ""]),
  ]).trimEnd() + "\n";
}

function buildIdeaTrashDocument(entries) {
  const normalizedEntries = Array.isArray(entries)
    ? entries.filter((entry) => normalizeText(entry?.title))
    : [];
  return joinMarkdownLines([
    buildIdeaTrashHeader(),
    ...(normalizedEntries.length
      ? normalizedEntries.flatMap((entry, index) => buildIdeaTrashCallout(entry, index + 1))
      : ["- 暂无内容"]),
    "",
  ]);
}

function findIdeaEntryStartBeforeHeading(text, headingStart) {
  const normalizedText = String(text || "");
  const headingLineStart = normalizedText.lastIndexOf("\n", Math.max(0, headingStart - 1)) + 1;
  let entryStart = headingLineStart;
  let cursor = headingLineStart;
  let sawManagedPrefix = false;
  while (cursor > 0) {
    const previousLineEnd = cursor - 1;
    const previousLineStart = normalizedText.lastIndexOf("\n", Math.max(0, previousLineEnd - 1)) + 1;
    const previousLine = normalizedText.slice(previousLineStart, previousLineEnd).trim();
    if (
      /^<!-- idea-capture: .+ -->$/.test(previousLine)
      || /^- \[(?: |x|X)\] 恢复：.+$/.test(previousLine)
      || /^- \[(?: |x|X)\] 永久删除：.+$/.test(previousLine)
    ) {
      entryStart = previousLineStart;
      cursor = previousLineStart;
      sawManagedPrefix = true;
      continue;
    }
    if (!previousLine && sawManagedPrefix) {
      entryStart = previousLineStart;
      cursor = previousLineStart;
      continue;
    }
    break;
  }
  return entryStart;
}

function normalizeIdeaEntrySegment(segment) {
  const normalized = String(segment || "").trim();
  if (!normalized) {
    return "";
  }
  if (/\n---$/.test(normalized) || normalized.endsWith("---")) {
    return normalized;
  }
  return `${normalized}\n\n---`;
}

function stripIdeaTrashControls(segment) {
  const normalized = normalizeIdeaEntrySegment(segment);
  if (!normalized) {
    return "";
  }
  return normalized
    .replace(/^- \[(?: |x|X)\] 恢复：.+(?:\n\s*)+/u, "")
    .replace(/^- \[(?: |x|X)\] 永久删除：.+(?:\n\s*)+/u, "")
    .trim();
}

function extractIdeaTitleFromSegment(segment) {
  const match = String(segment || "").match(/^##\s+(.+)$/m);
  return normalizeText(match?.[1]);
}

function normalizeIdeaTrashDocument(filePath) {
  const normalizedFilePath = normalizeText(filePath);
  if (!normalizedFilePath || !fs.existsSync(normalizedFilePath)) {
    return;
  }

  const currentText = fs.readFileSync(normalizedFilePath, "utf8");
  const entries = parseIdeaTrashEntries(currentText);
  const nextText = buildIdeaTrashDocument(entries);
  if (nextText !== currentText) {
    fs.writeFileSync(normalizedFilePath, nextText, "utf8");
  }
}

function findIdeaCalloutEntryStartBeforeMarker(text, markerStart) {
  const normalizedText = String(text || "");
  const markerLineStart = normalizedText.lastIndexOf("\n", Math.max(0, markerStart - 1)) + 1;
  let entryStart = markerLineStart;
  let cursor = markerLineStart;
  let sawManagedPrefix = false;
  while (cursor > 0) {
    const previousLineEnd = cursor - 1;
    const previousLineStart = normalizedText.lastIndexOf("\n", Math.max(0, previousLineEnd - 1)) + 1;
    const previousLine = normalizedText.slice(previousLineStart, previousLineEnd).trim();
    if (
      /^- \[(?: |x|X)\] 恢复：.+$/.test(previousLine)
      || /^- \[(?: |x|X)\] (?:永久删除|删除)：.+$/.test(previousLine)
    ) {
      entryStart = previousLineStart;
      cursor = previousLineStart;
      sawManagedPrefix = true;
      continue;
    }
    if (!previousLine && sawManagedPrefix) {
      entryStart = previousLineStart;
      cursor = previousLineStart;
      continue;
    }
    break;
  }
  return entryStart;
}

function parseIdeaTrashCalloutSegment(segment, fallbackTitle = "") {
  const normalizedSegment = String(segment || "").trim();
  const plainText = normalizedSegment
    .replace(/^- \[(?: |x|X)\] 恢复：.+$/gm, "")
    .replace(/^- \[(?: |x|X)\] (?:永久删除|删除)：.+$/gm, "")
    .replace(/^>\s?/gm, "")
    .trim();

  return {
    title: normalizeText(fallbackTitle || extractIdeaTitleFromSegment(plainText)),
    theme: extractIdeaMetadataValue(plainText, "主题"),
    recordedAt: extractIdeaMetadataValue(plainText, "记录时间"),
    kind: extractIdeaMetadataValue(plainText, "类型"),
    status: extractIdeaMetadataValue(plainText, "状态"),
    source: extractIdeaMetadataValue(plainText, "来源"),
    shouldCreateNote: extractIdeaMetadataValue(plainText, "单独建 note"),
    threadId: extractIdeaMetadataValue(plainText, "线程"),
    turnId: extractIdeaMetadataValue(plainText, "Turn"),
    summary: extractIdeaCalloutSectionValue(plainText, "一句话整理"),
    nextStep: extractIdeaCalloutSectionValue(plainText, "下一步"),
    rawIdea: extractIdeaCalloutSectionValue(plainText, "原始碎片"),
    captureId: "",
  };
}

function extractIdeaCalloutSectionValue(text, sectionName) {
  const normalizedText = String(text || "").replace(/\r\n/g, "\n");
  const escapedSectionName = escapeRegex(sectionName);
  const allSections = ["一句话整理", "下一步", "原始碎片"]
    .map((item) => escapeRegex(item))
    .join("|");
  const match = normalizedText.match(
    new RegExp(`(?:^|\\n)${escapedSectionName}\\n+([\\s\\S]*?)(?=\\n(?:${allSections})\\n|$)`)
  );
  return normalizeText(match?.[1]);
}

function extractIdeaSectionValue(text, sectionName) {
  const normalizedText = String(text || "").replace(/\r\n/g, "\n");
  const normalizedSectionName = normalizeText(sectionName);
  if (!normalizedSectionName) {
    return "";
  }
  const match = normalizedText.match(new RegExp(`### ${normalizedSectionName}\\s*\\n+([\\s\\S]*?)(?=\\n### |\\n---|$)`));
  return normalizeText(match?.[1]);
}

function parseIdeaCategoryTitles(text) {
  const normalizedText = String(text || "").replace(/\r\n/g, "\n");
  return Array.from(normalizedText.matchAll(/^> \[!note\]- \d+\.\s+(.+)$/gm))
    .map((match) => normalizeText(match[1]))
    .filter(Boolean);
}

function parseIdeaCategoryDeleteMarkedTitles(text) {
  const normalizedText = String(text || "").replace(/\r\n/g, "\n");
  return Array.from(normalizedText.matchAll(/^- \[(?:x|X)\] (?:移入回收站|删除)：(.+)$/gm))
    .map((match) => normalizeText(match[1]))
    .filter(Boolean);
}

function parseIdeaTrashRestoreMarkedTitles(text) {
  const normalizedText = String(text || "").replace(/\r\n/g, "\n");
  return Array.from(normalizedText.matchAll(/^- \[(?:x|X)\] 恢复：(.+)$/gm))
    .map((match) => normalizeText(match[1]))
    .filter(Boolean);
}

function parseIdeaTrashDeleteMarkedTitles(text) {
  const normalizedText = String(text || "").replace(/\r\n/g, "\n");
  return Array.from(normalizedText.matchAll(/^- \[(?:x|X)\] (?:永久删除|删除)：(.+)$/gm))
    .map((match) => normalizeText(match[1]))
    .filter(Boolean);
}

function buildIdeaTrashCallout(entry, index) {
  const serial = String(index).padStart(2, "0");
  const title = normalizeText(entry?.title) || "未命名";
  const contentLines = [
    entry?.recordedAt ? `- 记录时间：${entry.recordedAt}` : null,
    entry?.source ? `- 来源：${entry.source}` : null,
    entry?.theme ? `- 主题：${entry.theme}` : null,
    entry?.kind ? `- 类型：${entry.kind}` : null,
    entry?.status ? `- 状态：${entry.status}` : null,
    entry?.shouldCreateNote ? `- 单独建 note：${entry.shouldCreateNote}` : null,
    entry?.threadId ? `- 线程：${entry.threadId}` : null,
    entry?.turnId ? `- Turn：${entry.turnId}` : null,
    "",
    "一句话整理",
    entry?.summary || "_暂无整理_",
    "",
    "下一步",
    entry?.nextStep || "_暂无下一步_",
    "",
    "原始碎片",
    entry?.rawIdea || "_未捕获到原始碎片_",
  ].filter((line) => line !== null && line !== undefined);

  return [
    `- [ ] 恢复：${title}`,
    `- [ ] 永久删除：${title}`,
    "",
    `> [!note]- ${serial}. ${title}`,
    ...contentLines.map((line) => (line ? `> ${line}` : ">")),
    "",
  ];
}

function buildIdeaCategoryListText(theme, entries) {
  const normalizedEntries = Array.isArray(entries)
    ? entries.filter((entry) => normalizeText(entry?.title))
    : [];
  return joinMarkdownLines([
    buildIdeaCategoryHeader(theme),
    ...(normalizedEntries.length
      ? normalizedEntries.flatMap((entry, index) => buildIdeaCategoryCallout(entry, index + 1))
      : ["- 暂无内容"]),
    "",
  ]);
}

function buildIdeaCategoryCallout(entry, index) {
  const serial = String(index).padStart(2, "0");
  const title = normalizeText(entry?.title) || "未命名";
  const contentLines = [
    entry?.recordedAt ? `- 记录时间：${entry.recordedAt}` : null,
    entry?.source ? `- 来源：${entry.source}` : null,
    entry?.kind ? `- 类型：${entry.kind}` : null,
    entry?.status ? `- 状态：${entry.status}` : null,
    "",
    "一句话整理",
    entry?.summary || "_暂无整理_",
    "",
    "下一步",
    entry?.nextStep || "_暂无下一步_",
    "",
    "原始碎片",
    entry?.rawIdea || "_未捕获到原始碎片_",
  ].filter((line) => line !== null && line !== undefined);

  return [
    `- [ ] 移入回收站：${title}`,
    "",
    `> [!note]- ${serial}. ${title}`,
    ...contentLines.map((line) => (line ? `> ${line}` : ">")),
    "",
  ];
}

function sanitizeIdeaFileName(value) {
  const normalized = normalizeText(value) || "未定";
  return normalized.replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_");
}

function normalizeIdeaInboxRelativePath(value) {
  const normalized = normalizeText(value) || DEFAULT_IDEA_INBOX_RELATIVE_PATH;
  const sanitized = path.normalize(normalized).replace(/^([/\\])+/, "");
  if (!sanitized || sanitized.startsWith("..")) {
    return DEFAULT_IDEA_INBOX_RELATIVE_PATH;
  }
  return sanitized;
}

async function tryResumeThread(runtime, threadId) {
  if (typeof runtime?.codex?.resumeThread !== "function") {
    return null;
  }
  try {
    return await runtime.codex.resumeThread({ threadId });
  } catch {
    return null;
  }
}

function liveIdeaCaptureFromContext(value) {
  return value && typeof value === "object" ? value : null;
}

function extractRawIdeaFromPrompt(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n");
  const markerIndex = normalized.lastIndexOf(IDEA_PROMPT_MARKER);
  if (markerIndex < 0) {
    return normalizeText(text);
  }
  return normalizeText(normalized.slice(markerIndex + IDEA_PROMPT_MARKER.length));
}

function buildIdeaPersistenceKey(threadId, turnId) {
  return turnId ? `${threadId}:${turnId}` : `${threadId}:latest`;
}

function buildIdeaCaptureId({ capturedAt, source, rawText }) {
  const seed = [
    normalizeText(capturedAt),
    normalizeText(source),
    normalizeText(rawText),
  ].join("|");
  if (!seed.replace(/\|/g, "")) {
    return "";
  }

  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = ((hash * 31) + seed.charCodeAt(index)) >>> 0;
  }
  return `idea-${hash.toString(16).padStart(8, "0")}`;
}

function buildIdeaCaptureMarker(captureId) {
  const normalizedCaptureId = normalizeText(captureId);
  return normalizedCaptureId ? `<!-- idea-capture: ${normalizedCaptureId} -->` : "";
}

function buildIdeaCategoryMarker(categoryId) {
  const normalizedCategoryId = normalizeText(categoryId);
  return normalizedCategoryId ? `<!-- idea-category: ${normalizedCategoryId} -->` : "";
}

function findLegacyPendingIdeaEntryStart(text, match) {
  const capturedAt = normalizeText(match?.capturedAt);
  const rawIdea = normalizeText(match?.rawIdea);
  if (!capturedAt || !rawIdea) {
    return -1;
  }

  const heading = `## ${capturedAt}`;
  let searchStart = 0;
  while (searchStart < text.length) {
    const entryStart = text.indexOf(heading, searchStart);
    if (entryStart < 0) {
      return -1;
    }
    const entryEnd = findIdeaEntryEnd(text, entryStart);
    const segment = text.slice(entryStart, entryEnd);
    if (
      segment.includes(rawIdea)
      && segment.includes("状态：待分类")
      && (!normalizeText(match?.source) || segment.includes(`- 来源：${normalizeText(match.source)}`))
    ) {
      return entryStart;
    }
    searchStart = entryEnd;
  }
  return -1;
}

function findIdeaEntryEnd(text, entryStart) {
  const separatorIndex = text.indexOf("\n---", entryStart);
  if (separatorIndex < 0) {
    return text.length;
  }

  let entryEnd = separatorIndex + "\n---".length;
  while (entryEnd < text.length && text[entryEnd] === "\n") {
    entryEnd += 1;
  }
  return entryEnd;
}

function upsertIdeaCategoryEntry(filePath, theme, parsedIdea, metadata) {
  const normalizedFilePath = normalizeText(filePath);
  if (!normalizedFilePath) {
    return;
  }

  const rawIdea = normalizeText(metadata?.rawIdea);
  const categoryId = buildIdeaCategoryId(theme, rawIdea || parsedIdea?.title || "");
  const marker = buildIdeaCategoryMarker(categoryId);
  const currentText = fs.readFileSync(normalizedFilePath, "utf8");

  if (marker) {
    const markerIndex = currentText.indexOf(marker);
    if (markerIndex >= 0) {
      const entryEnd = findIdeaEntryEnd(currentText, markerIndex);
      const segment = currentText.slice(markerIndex, entryEnd);
      const body = buildIdeaCategoryEntryBody(theme, parsedIdea, metadata, {
        categoryId,
        ...mergeIdeaMentionTimestamps(parseIdeaCategoryEntryMetadata(segment), metadata?.capturedAt),
      });
      const nextText = `${currentText.slice(0, markerIndex)}${body}${currentText.slice(entryEnd)}`;
      fs.writeFileSync(normalizedFilePath, nextText, "utf8");
      return;
    }
  }

  const legacyStart = findLegacyCategoryEntryStart(currentText, rawIdea);
  if (legacyStart >= 0) {
    const legacyEnd = findIdeaEntryEnd(currentText, legacyStart);
    const segment = currentText.slice(legacyStart, legacyEnd);
    const timestamps = mergeIdeaMentionTimestamps(parseIdeaCategoryEntryMetadata(segment), metadata?.capturedAt);
    let dedupedText = currentText;
    let searchStart = legacyEnd;
    while (true) {
      const duplicateStart = findLegacyCategoryEntryStart(dedupedText, rawIdea, searchStart);
      if (duplicateStart < 0) {
        break;
      }
      const duplicateEnd = findIdeaEntryEnd(dedupedText, duplicateStart);
      dedupedText = `${dedupedText.slice(0, duplicateStart)}${dedupedText.slice(duplicateEnd)}`;
      searchStart = legacyEnd;
    }
    const replaceEnd = findIdeaEntryEnd(dedupedText, legacyStart);
    const body = buildIdeaCategoryEntryBody(theme, parsedIdea, metadata, {
      categoryId,
      ...timestamps,
    });
    const nextText = `${dedupedText.slice(0, legacyStart)}${body}${dedupedText.slice(replaceEnd)}`;
    fs.writeFileSync(normalizedFilePath, nextText, "utf8");
    return;
  }

  const body = buildIdeaCategoryEntryBody(theme, parsedIdea, metadata, {
    categoryId,
    ...mergeIdeaMentionTimestamps({}, metadata?.capturedAt),
  });
  fs.appendFileSync(normalizedFilePath, body, "utf8");
}

function buildIdeaCategoryEntryBody(theme, parsedIdea, metadata, {
  categoryId = "",
  recordedAt = "",
  recentMentionAt = "",
} = {}) {
  const normalizedRecordedAt = normalizeText(recordedAt) || formatIdeaTimestamp(metadata?.capturedAt || new Date().toISOString());
  const normalizedRecentMentionAt = normalizeText(recentMentionAt);
  return joinMarkdownLines([
    buildIdeaCategoryMarker(categoryId) || null,
    `## ${parsedIdea?.title || deriveIdeaTitle(metadata?.rawIdea)}`,
    "",
    `- 首次记录：${normalizedRecordedAt}`,
    normalizedRecentMentionAt && normalizedRecentMentionAt !== normalizedRecordedAt
      ? `- 最近再次提及：${normalizedRecentMentionAt}`
      : null,
    `- 主题：${parsedIdea?.theme || theme}`,
    `- 类型：${parsedIdea?.kind || "未定"}`,
    `- 状态：${parsedIdea?.status || "收集"}`,
    `- 来源：${metadata?.source || "feishu"}`,
    `- 收件箱：[Idea Inbox](../idea-inbox.md)`,
    `- 单独建 note：${parsedIdea?.shouldCreateNote || "未定"}`,
    metadata?.threadId ? `- 线程：${metadata.threadId}` : null,
    metadata?.turnId ? `- Turn：${metadata.turnId}` : null,
    "",
    "### 一句话整理",
    "",
    parsedIdea?.summary || "_暂无整理_",
    "",
    "### 下一步",
    "",
    parsedIdea?.nextStep || "_暂无下一步_",
    "",
    "### 原始碎片",
    "",
    metadata?.rawIdea || "_未捕获到原始碎片_",
    "",
    "---",
    "",
  ]);
}

function parseIdeaCategoryEntryMetadata(segment) {
  const text = String(segment || "");
  return {
    recordedAt: extractIdeaMetadataValue(text, "首次记录") || extractIdeaMetadataValue(text, "记录时间"),
    recentMentionAt: extractIdeaMetadataValue(text, "最近再次提及"),
  };
}

function extractIdeaMetadataValue(text, label) {
  const match = String(text || "").match(new RegExp(`- ${label}[：:]\\s*(.+)`));
  return normalizeText(match?.[1]);
}

function mergeIdeaMentionTimestamps(existing, capturedAt) {
  const currentDisplayTime = formatIdeaTimestamp(capturedAt || new Date().toISOString());
  const firstRecordedAt = normalizeText(existing?.recordedAt) || currentDisplayTime;
  let recentMentionAt = normalizeText(existing?.recentMentionAt);
  if (currentDisplayTime && currentDisplayTime !== firstRecordedAt) {
    recentMentionAt = currentDisplayTime;
  }
  if (recentMentionAt === firstRecordedAt) {
    recentMentionAt = "";
  }
  return {
    recordedAt: firstRecordedAt,
    recentMentionAt,
  };
}

function findLegacyCategoryEntryStart(text, rawIdea, searchStart = 0) {
  const normalizedRawIdea = normalizeText(rawIdea);
  if (!normalizedRawIdea) {
    return -1;
  }

  let cursor = Math.max(0, searchStart);
  while (cursor < text.length) {
    const entryStart = text.indexOf("## ", cursor);
    if (entryStart < 0) {
      return -1;
    }
    const entryEnd = findIdeaEntryEnd(text, entryStart);
    const segment = text.slice(entryStart, entryEnd);
    if (segment.includes("### 原始碎片") && segment.includes(normalizedRawIdea)) {
      return entryStart;
    }
    cursor = entryEnd;
  }
  return -1;
}

function hasStructuredIdeaClassification(text) {
  const normalized = String(text || "");
  return /(^|\n)标题[：:]/.test(normalized) || /(^|\n)主题[：:]/.test(normalized);
}

function formatIdeaTimestamp(value) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return "";
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(normalized)) {
    return normalized;
  }

  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    return normalized;
  }
  const pad = (number) => String(number).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-") + ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function buildIdeaThemeLinks(themes) {
  return themes
    .map((theme) => `[${theme}](categories/${sanitizeIdeaFileName(theme)}.md)`)
    .join(" / ");
}

function buildIdeaCategoryId(theme, value) {
  const normalizedTheme = normalizeText(theme);
  const fingerprint = buildIdeaFingerprint(value);
  if (!normalizedTheme || !fingerprint) {
    return "";
  }
  return `${normalizedTheme}:${fingerprint}`;
}

function buildIdeaFingerprint(value) {
  const normalized = normalizeText(value);
  if (!normalized) {
    return "";
  }

  let hash = 0;
  for (let index = 0; index < normalized.length; index += 1) {
    hash = ((hash * 31) + normalized.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function joinMarkdownLines(lines) {
  return lines
    .filter((line) => line !== null && line !== undefined)
    .join("\n");
}

function hasIdeaPersistenceKey(runtime, persistenceKey) {
  const store = runtime?.persistedIdeaTurnKeys;
  if (!(store instanceof Map) || !persistenceKey) {
    return false;
  }
  return store.has(persistenceKey);
}

function rememberIdeaPersistenceKey(runtime, persistenceKey) {
  if (!persistenceKey) {
    return;
  }
  if (!(runtime.persistedIdeaTurnKeys instanceof Map)) {
    runtime.persistedIdeaTurnKeys = new Map();
  }
  if (runtime.persistedIdeaTurnKeys.has(persistenceKey)) {
    runtime.persistedIdeaTurnKeys.delete(persistenceKey);
  }
  runtime.persistedIdeaTurnKeys.set(persistenceKey, Date.now());
  while (runtime.persistedIdeaTurnKeys.size > IDEA_PERSISTENCE_LIMIT) {
    const oldestKey = runtime.persistedIdeaTurnKeys.keys().next().value;
    if (!oldestKey) {
      break;
    }
    runtime.persistedIdeaTurnKeys.delete(oldestKey);
  }
}

function normalizeText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function normalizeCompactText(value) {
  return normalizeText(String(value || "").replace(/\s+/g, " "));
}

function escapeRegex(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

module.exports = {
  DEFAULT_IDEA_INBOX_RELATIVE_PATH,
  KNOWN_IDEA_THEMES,
  captureIdeaImmediately,
  deleteIdeaEntry,
  deleteIdeaEntriesByTitles,
  deleteIdeaEntriesByTitlesFromTrash,
  handleIdeaCommand,
  moveIdeaEntriesByTitlesToTrash,
  parseIdeaCategoryDeleteMarkedTitles,
  parseIdeaCategoryTitles,
  parseIdeaTrashDeleteMarkedTitles,
  parseIdeaTrashRestoreMarkedTitles,
  persistIdeaCaptureCompletion,
  persistIdeaCaptureDraft,
  prepareIdeaTurnInput,
  rebuildIdeaCategoryIndexes,
  resolveIdeaTrashPath,
  resolveIdeaCategoryPath,
  resolveIdeaInboxPath,
  resolveIdeaWorkspaceContext,
  restoreIdeaEntriesByTitlesFromTrash,
  restoreIdeaEntry,
};
