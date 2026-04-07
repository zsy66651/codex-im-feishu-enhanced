const {
  isAbsoluteWorkspacePath,
  isWorkspaceAllowed,
  normalizeWorkspacePath,
} = require("../../shared/workspace-paths");
const {
  extractBindPath,
  extractEffortValue,
  extractModelValue,
  extractRemoveWorkspacePath,
} = require("../../shared/command-parsing");
const {
  extractModelCatalogFromListResponse,
  findModelByQuery,
  normalizeText,
  resolveEffectiveModelForEffort,
} = require("../../shared/model-catalog");
const codexMessageUtils = require("../../infra/codex/message-utils");

const WORKSPACE_PANEL_KIND_STATUS = "status_panel";
const WORKSPACE_PANEL_KIND_THREAD_PICKER = "thread_picker";
const MAX_WORKSPACE_PANEL_SUBSCRIPTIONS = 120;
const MAX_WORKSPACE_PANEL_SUBSCRIPTIONS_PER_WORKSPACE = 12;
const WORKSPACE_PANEL_REFRESH_DELAY_MS = 1200;
const WORKSPACE_PANEL_PENDING_REFRESH_DELAY_MS = 400;
const MAX_STATUS_PANEL_OTHER_THREADS = 3;
const MAX_STATUS_PANEL_PINNED_BACKGROUND_THREADS = 2;
const MAX_THREAD_PICKER_VISIBLE_THREADS = 6;

async function resolveWorkspaceContext(
  runtime,
  normalized,
  {
    replyToMessageId = "",
    missingWorkspaceText = "当前会话还没有绑定项目。",
  } = {}
) {
  const replyTarget = runtime.resolveReplyToMessageId(normalized, replyToMessageId);
  const { bindingKey, workspaceRoot } = runtime.getBindingContext(normalized);
  if (!workspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: missingWorkspaceText,
    });
    return null;
  }

  return { bindingKey, workspaceRoot, replyTarget };
}

async function handleBindCommand(runtime, normalized) {
  const bindingKey = runtime.resolveBindingKey(normalized);
  const rawWorkspaceRoot = extractBindPath(normalized.text);
  if (!rawWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "用法: `/codex bind /绝对路径`",
    });
    return;
  }

  const workspaceRoot = normalizeWorkspacePath(rawWorkspaceRoot);
  if (!isAbsoluteWorkspacePath(workspaceRoot)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "只支持绝对路径绑定。Windows 例如 `C:\\code\\repo`，macOS/Linux 例如 `/Users/name/repo`。",
    });
    return;
  }
  if (!isWorkspaceAllowed(workspaceRoot, runtime.config.workspaceAllowlist)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "该项目不在允许绑定的白名单中。",
    });
    return;
  }

  const workspaceStats = await runtime.resolveWorkspaceStats(workspaceRoot);
  if (!workspaceStats.exists) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `项目不存在: ${workspaceRoot}`,
    });
    return;
  }

  if (!workspaceStats.isDirectory) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `路径非法: ${workspaceRoot}`,
    });
    return;
  }

  applyDefaultCodexParamsOnBind(runtime, bindingKey, workspaceRoot);
  runtime.sessionStore.setActiveWorkspaceRoot(bindingKey, workspaceRoot);
  await runtime.refreshWorkspaceThreads(bindingKey, workspaceRoot, normalized);
  const existingThreadId = runtime.resolveThreadIdForBinding(bindingKey, workspaceRoot);
  await showStatusPanel(runtime, normalized, {
    replyToMessageId: normalized.messageId,
    autoSelectThread: !existingThreadId,
    noticeText: existingThreadId
      ? "已切换到项目，并恢复原会话上下文。"
      : "已绑定项目。",
  });
}

async function handleWhereCommand(runtime, normalized) {
  await showStatusPanel(runtime, normalized, {
    autoSelectThread: false,
    preferFastThreadList: true,
  });
}

async function showStatusPanel(
  runtime,
  normalized,
  {
    replyToMessageId,
    noticeText = "",
    autoSelectThread = true,
    preferFastThreadList = false,
  } = {}
) {
  const workspaceContext = await resolveWorkspaceContext(runtime, normalized, { replyToMessageId });
  if (!workspaceContext) {
    return;
  }
  const { bindingKey, workspaceRoot, replyTarget } = workspaceContext;
  const actionContext = buildWorkspacePanelActionContext(normalized);
  const card = await buildStatusPanelCard(runtime, {
    bindingKey,
    workspaceRoot,
    normalized,
    autoSelectThread,
    noticeText,
    actionContext,
    preferFastThreadList,
  });
  const response = await runtime.sendInteractiveCard({
    chatId: normalized.chatId,
    replyToMessageId: replyTarget,
    card,
  });
  runtime.registerWorkspacePanelCard({
    messageId: codexMessageUtils.extractCreatedMessageId(response),
    kind: WORKSPACE_PANEL_KIND_STATUS,
    bindingKey,
    workspaceRoot,
    actionContext,
  });
}

async function handleMessageCommand(runtime, normalized) {
  const workspaceContext = await resolveWorkspaceContext(runtime, normalized, {
    replyToMessageId: normalized.messageId,
  });
  if (!workspaceContext) {
    return;
  }
  const { bindingKey, workspaceRoot } = workspaceContext;

  const { threads, threadId } = await runtime.resolveWorkspaceThreadState({
    bindingKey,
    workspaceRoot,
    normalized,
    autoSelectThread: false,
  });

  if (!threadId) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `当前项目：\`${workspaceRoot}\`\n\n该项目还没有可查看的线程消息。`,
    });
    return;
  }

  const currentThread = threads.find((thread) => thread.id === threadId) || {
    id: threadId,
    title: runtime.resolveThreadTitle(threadId),
  };
  runtime.resumedThreadIds.delete(threadId);
  const resumeResponse = await runtime.ensureThreadResumed(threadId);
  const recentMessages = codexMessageUtils.extractRecentConversationFromResumeResponse(resumeResponse);
  const recentCommands = runtime.resolveThreadCommandHistory(threadId);

  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: runtime.buildThreadMessagesSummary({
      workspaceRoot,
      thread: currentThread,
      recentMessages,
      recentCommands,
    }),
  });
}

async function handleHelpCommand(runtime, normalized) {
  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: runtime.buildHelpCardText(),
  });
}

async function handleUnknownCommand(runtime, normalized) {
  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: "无效的 Codex 命令。\n\n可使用 `/codex help` 查看命令教程。",
  });
}

async function handleModelCommand(runtime, normalized) {
  const workspaceContext = await resolveCodexSettingWorkspaceContext(runtime, normalized);
  if (!workspaceContext) {
    return;
  }
  const { bindingKey, workspaceRoot } = workspaceContext;

  const rawModel = extractModelValue(normalized.text);
  if (!rawModel) {
    const current = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
    const availableModelsResult = await loadAvailableModels(runtime, {
      forceRefresh: false,
    });
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: runtime.buildModelInfoText(workspaceRoot, current, availableModelsResult),
    });
    return;
  }

  const modelUpdateDirective = parseUpdateDirective(rawModel);
  if (modelUpdateDirective) {
    const availableModelsResult = await loadAvailableModels(runtime, {
      forceRefresh: true,
    });
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: runtime.buildModelListText(workspaceRoot, availableModelsResult, {
        refreshed: true,
      }),
    });
    return;
  }

  const availableModelsResult = await loadAvailableModelsForSetting(runtime, normalized, {
    settingType: "model",
  });
  if (!availableModelsResult) {
    return;
  }

  const resolvedModel = resolveRequestedModel(availableModelsResult.models, rawModel);
  if (!resolvedModel) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: runtime.buildModelValidationErrorText(workspaceRoot, rawModel, availableModelsResult.models),
    });
    return;
  }

  const current = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  runtime.sessionStore.setCodexParamsForWorkspace(bindingKey, workspaceRoot, {
    model: resolvedModel,
    effort: current.effort || "",
  });
  await runtime.showStatusPanel(normalized, {
    replyToMessageId: normalized.messageId,
    noticeText: `已设置模型：${resolvedModel}`,
  });
}

async function handleEffortCommand(runtime, normalized) {
  const workspaceContext = await resolveCodexSettingWorkspaceContext(runtime, normalized);
  if (!workspaceContext) {
    return;
  }
  const { bindingKey, workspaceRoot } = workspaceContext;

  const rawEffort = extractEffortValue(normalized.text);
  if (!rawEffort) {
    const current = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
    const availableModelsResult = await loadAvailableModels(runtime, {
      forceRefresh: false,
    });
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: runtime.buildEffortInfoText(workspaceRoot, current, availableModelsResult),
    });
    return;
  }

  const availableModelsResult = await loadAvailableModelsForSetting(runtime, normalized, {
    settingType: "effort",
  });
  if (!availableModelsResult) {
    return;
  }

  const current = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  const effectiveModel = resolveEffectiveModelForEffort(availableModelsResult.models, current.model);
  if (!effectiveModel) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "当前无法确定模型，请先执行 `/codex model` 并设置模型后再设置推理强度。",
    });
    return;
  }

  const resolvedEffort = resolveRequestedEffort(effectiveModel, rawEffort);
  if (!resolvedEffort) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: runtime.buildEffortValidationErrorText(workspaceRoot, effectiveModel, rawEffort),
    });
    return;
  }

  runtime.sessionStore.setCodexParamsForWorkspace(bindingKey, workspaceRoot, {
    model: current.model || "",
    effort: resolvedEffort,
  });
  await runtime.showStatusPanel(normalized, {
    replyToMessageId: normalized.messageId,
    noticeText: `已设置推理强度：${resolvedEffort}`,
  });
}

async function handleWorkspacesCommand(runtime, normalized, { replyToMessageId } = {}) {
  const bindingKey = runtime.resolveBindingKey(normalized);
  const binding = runtime.sessionStore.getBinding(bindingKey) || {};
  const items = runtime.listBoundWorkspaces(binding);
  const replyTarget = runtime.resolveReplyToMessageId(normalized, replyToMessageId);
  const actionContext = buildWorkspacePanelActionContext(normalized);
  if (!items.length) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: "当前会话还没有已绑定项目。先发送 `/codex bind /绝对路径`。",
    });
    return;
  }

  await runtime.sendInteractiveCard({
    chatId: normalized.chatId,
    replyToMessageId: replyTarget,
    card: runtime.buildWorkspaceBindingsCard(items, actionContext),
  });
}

async function showThreadPicker(runtime, normalized, { replyToMessageId } = {}) {
  const replyTarget = runtime.resolveReplyToMessageId(normalized, replyToMessageId);
  const { bindingKey, workspaceRoot } = runtime.getBindingContext(normalized);
  if (!workspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: "当前会话还未绑定项目。先发送 `/codex bind /绝对路径`。",
    });
    return;
  }

  const threads = await runtime.refreshWorkspaceThreads(bindingKey, workspaceRoot, normalized);
  const actionContext = buildWorkspacePanelActionContext(normalized);
  if (!threads.length) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: `当前项目：\`${workspaceRoot}\`\n\n还没有可切换的历史线程。`,
    });
    return;
  }

  const card = buildThreadPickerCard(runtime, {
    bindingKey,
    workspaceRoot,
    threads,
    actionContext,
  });
  const response = await runtime.sendInteractiveCard({
    chatId: normalized.chatId,
    replyToMessageId: replyTarget,
    card,
  });
  runtime.registerWorkspacePanelCard({
    messageId: codexMessageUtils.extractCreatedMessageId(response),
    kind: WORKSPACE_PANEL_KIND_THREAD_PICKER,
    bindingKey,
    workspaceRoot,
    actionContext,
  });
}

async function handleRemoveCommand(runtime, normalized) {
  const workspaceRoot = extractRemoveWorkspacePath(normalized.text);
  if (!workspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "用法: `/codex remove /绝对路径`",
    });
    return;
  }

  if (!isAbsoluteWorkspacePath(workspaceRoot)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "路径必须是绝对路径。",
    });
    return;
  }

  await removeWorkspaceByPath(runtime, normalized, workspaceRoot, {
    replyToMessageId: normalized.messageId,
  });
}

async function switchWorkspaceByPath(runtime, normalized, workspaceRoot, { replyToMessageId } = {}) {
  const targetWorkspaceRoot = normalizeWorkspacePath(workspaceRoot);
  if (!targetWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "目标项目无效，请刷新后重试。",
    });
    return;
  }

  const bindingKey = runtime.resolveBindingKey(normalized);
  const currentWorkspaceRoot = runtime.resolveWorkspaceRootForBinding(bindingKey);
  if (currentWorkspaceRoot && currentWorkspaceRoot === targetWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "已经是当前项目，无需切换。",
    });
    return;
  }

  const binding = runtime.sessionStore.getBinding(bindingKey) || {};
  const items = runtime.listBoundWorkspaces(binding);
  if (!items.some((item) => item.workspaceRoot === targetWorkspaceRoot)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "该项目未绑定到当前会话，请先执行 `/codex bind /绝对路径`。",
    });
    return;
  }

  runtime.sessionStore.setActiveWorkspaceRoot(bindingKey, targetWorkspaceRoot);
  await runtime.resolveWorkspaceThreadState({
    bindingKey,
    workspaceRoot: targetWorkspaceRoot,
    normalized,
    autoSelectThread: true,
  });

  await handleWorkspacesCommand(runtime, normalized, {
    replyToMessageId: replyToMessageId || normalized.messageId,
  });
}

async function removeWorkspaceByPath(runtime, normalized, workspaceRoot, { replyToMessageId } = {}) {
  const targetWorkspaceRoot = normalizeWorkspacePath(workspaceRoot);
  if (!targetWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "目标项目无效，请刷新后重试。",
    });
    return;
  }

  const bindingKey = runtime.resolveBindingKey(normalized);
  const currentWorkspaceRoot = runtime.resolveWorkspaceRootForBinding(bindingKey);
  if (currentWorkspaceRoot && currentWorkspaceRoot === targetWorkspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "当前项目不支持移除，请先切换到其他项目。",
    });
    return;
  }

  const binding = runtime.sessionStore.getBinding(bindingKey) || {};
  const items = runtime.listBoundWorkspaces(binding);
  if (!items.some((item) => item.workspaceRoot === targetWorkspaceRoot)) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyToMessageId || normalized.messageId,
      text: "该项目未绑定到当前会话，无需移除。",
    });
    return;
  }

  runtime.sessionStore.removeWorkspace(bindingKey, targetWorkspaceRoot);
  await handleWorkspacesCommand(runtime, normalized, {
    replyToMessageId: replyToMessageId || normalized.messageId,
  });
}

module.exports = {
  handleBindCommand,
  handleEffortCommand,
  handleHelpCommand,
  handleMessageCommand,
  handleModelCommand,
  handleRemoveCommand,
  handleUnknownCommand,
  handleWhereCommand,
  handleWorkspacesCommand,
  refreshWorkspacePanelByMessageId,
  registerWorkspacePanelCard,
  removeWorkspaceByPath,
  resolveWorkspaceContext,
  scheduleWorkspacePanelRefresh,
  showStatusPanel,
  showThreadPicker,
  switchWorkspaceByPath,
  validateDefaultCodexParamsConfig,
};

async function buildStatusPanelCard(
  runtime,
  {
    bindingKey,
    workspaceRoot,
    normalized,
    autoSelectThread = false,
    noticeText = "",
    actionContext = null,
    preferFastThreadList = false,
  }
) {
  const threadStateNormalized = preferFastThreadList
    ? { ...(normalized || {}), preferFastThreadList: true }
    : normalized;
  const { threads, threadId } = await runtime.resolveWorkspaceThreadState({
    bindingKey,
    workspaceRoot,
    normalized: threadStateNormalized,
    autoSelectThread,
  });
  const visibleThreads = resolveVisibleWorkspaceThreads(runtime, {
    bindingKey,
    workspaceRoot,
    threads,
    currentThreadId: threadId,
  });
  const currentThread = threadId
    ? (visibleThreads.find((thread) => thread.id === threadId)
      || threads.find((thread) => thread.id === threadId)
      || {
      id: threadId,
      title: runtime.resolveThreadTitle(threadId),
    })
    : null;
  const currentThreadStatus = runtime.describeWorkspaceStatus(threadId);
  const pinnedBackgroundThreads = collectPinnedBackgroundThreads(runtime, {
    bindingKey,
    threads: visibleThreads,
    currentThreadId: threadId,
    workspaceRoot,
  });
  const pinnedBackgroundIds = new Set(pinnedBackgroundThreads.map((entry) => entry.thread.id));
  const recentThreads = visibleThreads
    .filter((thread) => thread.id !== threadId && !pinnedBackgroundIds.has(thread.id))
    .slice(0, Math.max(0, MAX_STATUS_PANEL_OTHER_THREADS - pinnedBackgroundThreads.length));
  const threadRows = [];
  if (currentThread) {
    threadRows.push({
      isCurrent: true,
      thread: currentThread,
      status: currentThreadStatus,
    });
  }
  for (const entry of pinnedBackgroundThreads) {
    threadRows.push({
      isCurrent: false,
      thread: entry.thread,
      status: entry.status,
    });
  }
  for (const thread of recentThreads) {
    threadRows.push({
      isCurrent: false,
      thread,
      status: runtime.describeWorkspaceStatus(thread.id),
    });
  }
  const codexParams = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  const availableCatalog = runtime.sessionStore.getAvailableModelCatalog();
  const availableModels = Array.isArray(availableCatalog?.models) ? availableCatalog.models : [];
  const modelOptions = buildModelSelectOptions(availableModels);
  const effortOptions = buildEffortSelectOptions(availableModels, codexParams?.model || "");
  const normalizedActionContext = buildWorkspacePanelActionContext(actionContext || normalized);
  return runtime.buildStatusPanelCard({
    workspaceRoot,
    codexParams,
    modelOptions,
    effortOptions,
    threadId,
    threadRows,
    totalThreadCount: visibleThreads.length,
    currentThreadStatus,
    backgroundActiveThreadCount: pinnedBackgroundThreads.length,
    noticeText,
    actionContext: normalizedActionContext,
  });
}

function collectPinnedBackgroundThreads(runtime, { bindingKey, threads, currentThreadId, workspaceRoot }) {
  const visibleThreadById = new Map();
  const visibilityScope = resolveThreadVisibilityScope(runtime, bindingKey, workspaceRoot);
  for (const thread of threads || []) {
    const threadId = String(thread?.id || "").trim();
    if (!threadId) {
      continue;
    }
    visibleThreadById.set(threadId, thread);
  }

  const pinnedThreadIds = new Set();
  for (const thread of threads || []) {
    const threadId = String(thread?.id || "").trim();
    if (!threadId || threadId === currentThreadId) {
      continue;
    }
    if (shouldPinBackgroundThread(runtime.describeWorkspaceStatus(threadId))) {
      pinnedThreadIds.add(threadId);
    }
  }

  collectPinnedThreadIdsFromRuntimeMap(runtime?.activeTurnIdByThreadId, {
    bindingKey,
    pinnedThreadIds,
    currentThreadId,
    workspaceRoot,
    runtime,
    visibilityScope,
    visibleThreadById,
  });
  collectPinnedThreadIdsFromRuntimeMap(runtime?.pendingApprovalByThreadId, {
    bindingKey,
    pinnedThreadIds,
    currentThreadId,
    workspaceRoot,
    runtime,
    visibilityScope,
    visibleThreadById,
  });

  return [...pinnedThreadIds]
    .map((threadId) => ({
      thread: visibleThreadById.get(threadId) || buildSyntheticThreadEntry(runtime, threadId),
      status: runtime.describeWorkspaceStatus(threadId),
    }))
    .filter((entry) => entry.thread?.id && shouldPinBackgroundThread(entry.status))
    .sort((left, right) => {
      const leftPriority = resolvePinnedThreadPriority(left.status);
      const rightPriority = resolvePinnedThreadPriority(right.status);
      if (leftPriority !== rightPriority) {
        return leftPriority - rightPriority;
      }
      return Number(right.thread?.updatedAt || 0) - Number(left.thread?.updatedAt || 0);
    })
    .slice(0, MAX_STATUS_PANEL_PINNED_BACKGROUND_THREADS);
}

function collectPinnedThreadIdsFromRuntimeMap(mapLike, {
  bindingKey,
  pinnedThreadIds,
  currentThreadId,
  workspaceRoot,
  runtime,
  visibilityScope,
  visibleThreadById,
}) {
  if (!mapLike || typeof mapLike.keys !== "function") {
    return;
  }

  for (const rawThreadId of mapLike.keys()) {
    const threadId = String(rawThreadId || "").trim();
    if (!threadId || threadId === currentThreadId || pinnedThreadIds.has(threadId)) {
      continue;
    }
    if (typeof runtime?.resolveWorkspaceRootForThread === "function") {
      const resolvedWorkspaceRoot = String(runtime.resolveWorkspaceRootForThread(threadId) || "").trim();
      if (resolvedWorkspaceRoot && resolvedWorkspaceRoot !== workspaceRoot) {
        continue;
      }
    }
    if (!threadBelongsToBinding(runtime, threadId, bindingKey)) {
      continue;
    }
    if (!isThreadIdVisibleInScope(threadId, visibilityScope, visibleThreadById)) {
      continue;
    }
    if (!shouldPinBackgroundThread(runtime.describeWorkspaceStatus(threadId))) {
      continue;
    }
    pinnedThreadIds.add(threadId);
  }
}

function shouldPinBackgroundThread(status) {
  const code = String(status?.code || "").trim().toLowerCase();
  return code === "running" || code === "approval";
}

function resolvePinnedThreadPriority(status) {
  const code = String(status?.code || "").trim().toLowerCase();
  if (code === "running") {
    return 0;
  }
  if (code === "approval") {
    return 1;
  }
  return 2;
}

function buildSyntheticThreadEntry(runtime, threadId) {
  return {
    id: threadId,
    title: runtime.resolveThreadTitle(threadId),
    updatedAt: Math.floor(Date.now() / 1000),
  };
}

function buildThreadPickerCard(runtime, { bindingKey, workspaceRoot, threads, actionContext = null }) {
  const selectedThreadId = runtime.resolveThreadIdForBinding(bindingKey, workspaceRoot) || "";
  const visibleThreads = resolveVisibleWorkspaceThreads(runtime, {
    bindingKey,
    workspaceRoot,
    threads,
    currentThreadId: selectedThreadId,
    limit: MAX_THREAD_PICKER_VISIBLE_THREADS,
  });
  const currentThreadId = selectedThreadId || visibleThreads[0]?.id || "";
  const statusByThreadId = {};
  for (const thread of visibleThreads) {
    statusByThreadId[thread.id] = runtime.describeWorkspaceStatus(thread.id);
  }
  const normalizedActionContext = buildWorkspacePanelActionContext(actionContext);
  return runtime.buildThreadPickerCard({
    workspaceRoot,
    threads: visibleThreads,
    currentThreadId,
    statusByThreadId,
    actionContext: normalizedActionContext,
  });
}

function resolveVisibleWorkspaceThreads(
  runtime,
  {
    bindingKey,
    workspaceRoot,
    threads,
    currentThreadId = "",
    limit = 0,
  } = {}
) {
  const normalizedThreads = Array.isArray(threads) ? threads : [];
  const normalizedBindingKey = String(bindingKey || "").trim();
  const normalizedWorkspaceRoot = String(workspaceRoot || "").trim();
  const normalizedCurrentThreadId = String(currentThreadId || "").trim();
  const visibilityScope = resolveThreadVisibilityScope(runtime, normalizedBindingKey, normalizedWorkspaceRoot);
  const visibleThreads = [];
  const visibleThreadIds = new Set();

  const pushThread = (thread) => {
    const threadId = String(thread?.id || "").trim();
    if (!threadId || visibleThreadIds.has(threadId)) {
      return;
    }
    visibleThreadIds.add(threadId);
    visibleThreads.push(thread);
  };

  if (normalizedCurrentThreadId) {
    const currentThread = normalizedThreads.find((thread) => thread?.id === normalizedCurrentThreadId);
    if (currentThread) {
      pushThread(currentThread);
    }
  }

  for (const thread of normalizedThreads) {
    if (
      shouldIncludeWorkspaceThread(runtime, thread, {
        bindingKey: normalizedBindingKey,
        workspaceRoot: normalizedWorkspaceRoot,
        visibilityScope,
      })
    ) {
      pushThread(thread);
    }
  }

  if (!visibleThreads.length && !visibilityScope) {
    for (const thread of normalizedThreads) {
      pushThread(thread);
      if (limit > 0 && visibleThreads.length >= limit) {
        break;
      }
    }
  }

  return limit > 0 ? visibleThreads.slice(0, limit) : visibleThreads;
}

function resolveThreadVisibilityScope(runtime, bindingKey, workspaceRoot) {
  if (
    !bindingKey
    || !workspaceRoot
    || typeof runtime?.sessionStore?.getThreadVisibilityScopeForWorkspace !== "function"
  ) {
    return null;
  }
  return runtime.sessionStore.getThreadVisibilityScopeForWorkspace(bindingKey, workspaceRoot);
}

function isThreadVisibleInScope(thread, visibilityScope) {
  if (!visibilityScope) {
    return true;
  }

  const threadId = String(thread?.id || "").trim();
  if (!threadId) {
    return false;
  }

  if (thread?.visibleInCurrentClient) {
    return true;
  }

  if (Array.isArray(visibilityScope.includeThreadIds) && visibilityScope.includeThreadIds.includes(threadId)) {
    return true;
  }

  const sinceTimestamp = Math.max(0, Math.floor(Number(visibilityScope.sinceTimestamp || 0)));
  if (!sinceTimestamp) {
    return true;
  }

  const createdAt = Math.max(
    Number(thread?.createdAt || 0),
    Number(thread?.updatedAt || 0)
  );
  return createdAt >= sinceTimestamp;
}

function isThreadIdVisibleInScope(threadId, visibilityScope, threadById = null) {
  const normalizedThreadId = String(threadId || "").trim();
  if (!normalizedThreadId) {
    return false;
  }
  if (!visibilityScope) {
    return true;
  }
  if (threadById instanceof Map && threadById.has(normalizedThreadId)) {
    return isThreadVisibleInScope(threadById.get(normalizedThreadId), visibilityScope);
  }
  return Array.isArray(visibilityScope.includeThreadIds)
    && visibilityScope.includeThreadIds.includes(normalizedThreadId);
}

function shouldIncludeWorkspaceThread(runtime, thread, {
  bindingKey,
  workspaceRoot,
  visibilityScope,
} = {}) {
  const normalizedThreadId = String(thread?.id || "").trim();
  if (!normalizedThreadId || !isThreadVisibleInScope(thread, visibilityScope)) {
    return false;
  }
  if (threadBelongsToBinding(runtime, normalizedThreadId, bindingKey)) {
    return true;
  }
  if (thread?.visibleInCurrentClient && workspaceRoot) {
    const threadWorkspaceRoot = String(thread?.cwd || "").trim();
    return Boolean(threadWorkspaceRoot && threadWorkspaceRoot === workspaceRoot);
  }
  return false;
}

function threadBelongsToBinding(runtime, threadId, bindingKey) {
  const normalizedThreadId = String(threadId || "").trim();
  const normalizedBindingKey = String(bindingKey || "").trim();
  if (!normalizedThreadId || !normalizedBindingKey) {
    return false;
  }

  const runtimeBindingKey = String(runtime?.bindingKeyByThreadId?.get?.(normalizedThreadId) || "").trim();
  if (runtimeBindingKey && runtimeBindingKey === normalizedBindingKey) {
    return true;
  }

  const notificationContext = runtime?.sessionStore?.getThreadNotificationContext?.(normalizedThreadId);
  if (!notificationContext) {
    return false;
  }

  const contextBindingKey = String(runtime.sessionStore.buildBindingKey(notificationContext) || "").trim();
  if (contextBindingKey && contextBindingKey === normalizedBindingKey) {
    return true;
  }

  const threadBindingKey = String(runtime.sessionStore.buildThreadBindingKey(notificationContext) || "").trim();
  if (threadBindingKey && threadBindingKey === normalizedBindingKey) {
    return true;
  }

  const senderBindingKey = String(runtime.sessionStore.buildSenderBindingKey(notificationContext) || "").trim();
  return Boolean(senderBindingKey && senderBindingKey === normalizedBindingKey);
}

function registerWorkspacePanelCard(runtime, { messageId, kind, bindingKey, workspaceRoot, actionContext = null }) {
  const normalizedMessageId = String(messageId || "").trim();
  const normalizedKind = String(kind || "").trim();
  const normalizedBindingKey = String(bindingKey || "").trim();
  const normalizedWorkspaceRoot = String(workspaceRoot || "").trim();
  const normalizedActionContext = buildWorkspacePanelActionContext(actionContext);
  if (!normalizedMessageId || !normalizedKind || !normalizedBindingKey || !normalizedWorkspaceRoot) {
    return;
  }

  const existing = runtime.workspacePanelCardSubscriptionsByMessageId.get(normalizedMessageId) || null;
  if (existing?.workspaceRoot) {
    removeWorkspacePanelCardSubscription(runtime, normalizedMessageId);
  }

  runtime.workspacePanelCardSubscriptionsByMessageId.set(normalizedMessageId, {
    messageId: normalizedMessageId,
    kind: normalizedKind,
    bindingKey: normalizedBindingKey,
    workspaceRoot: normalizedWorkspaceRoot,
    actionContext: normalizedActionContext,
    updatedAt: Date.now(),
  });

  const ids = runtime.workspacePanelMessageIdsByWorkspaceRoot.get(normalizedWorkspaceRoot) || new Set();
  ids.delete(normalizedMessageId);
  ids.add(normalizedMessageId);
  runtime.workspacePanelMessageIdsByWorkspaceRoot.set(normalizedWorkspaceRoot, ids);

  while (ids.size > MAX_WORKSPACE_PANEL_SUBSCRIPTIONS_PER_WORKSPACE) {
    const oldestMessageId = ids.values().next().value;
    if (!oldestMessageId) {
      break;
    }
    removeWorkspacePanelCardSubscription(runtime, oldestMessageId);
  }

  while (runtime.workspacePanelCardSubscriptionsByMessageId.size > MAX_WORKSPACE_PANEL_SUBSCRIPTIONS) {
    const oldestMessageId = runtime.workspacePanelCardSubscriptionsByMessageId.keys().next().value;
    if (!oldestMessageId) {
      break;
    }
    removeWorkspacePanelCardSubscription(runtime, oldestMessageId);
  }
}

function scheduleWorkspacePanelRefresh(
  runtime,
  workspaceRoot,
  { delayMs = WORKSPACE_PANEL_REFRESH_DELAY_MS } = {}
) {
  const normalizedWorkspaceRoot = String(workspaceRoot || "").trim();
  if (!normalizedWorkspaceRoot) {
    return;
  }

  const subscribedMessageIds = runtime.workspacePanelMessageIdsByWorkspaceRoot.get(normalizedWorkspaceRoot);
  if (!(subscribedMessageIds instanceof Set) || subscribedMessageIds.size === 0) {
    return;
  }

  if (runtime.workspacePanelRefreshInFlightByWorkspaceRoot.has(normalizedWorkspaceRoot)) {
    runtime.workspacePanelRefreshPendingByWorkspaceRoot.add(normalizedWorkspaceRoot);
    return;
  }

  if (runtime.workspacePanelRefreshTimersByWorkspaceRoot.has(normalizedWorkspaceRoot)) {
    return;
  }

  const timer = setTimeout(() => {
    runtime.workspacePanelRefreshTimersByWorkspaceRoot.delete(normalizedWorkspaceRoot);
    runWorkspacePanelRefresh(runtime, normalizedWorkspaceRoot).catch((error) => {
      console.error(`[codex-im] failed to refresh workspace panels: ${error.message}`);
    });
  }, Math.max(200, Number(delayMs) || WORKSPACE_PANEL_REFRESH_DELAY_MS));
  runtime.workspacePanelRefreshTimersByWorkspaceRoot.set(normalizedWorkspaceRoot, timer);
}

async function runWorkspacePanelRefresh(runtime, workspaceRoot) {
  if (runtime.workspacePanelRefreshInFlightByWorkspaceRoot.has(workspaceRoot)) {
    runtime.workspacePanelRefreshPendingByWorkspaceRoot.add(workspaceRoot);
    return;
  }

  runtime.workspacePanelRefreshInFlightByWorkspaceRoot.add(workspaceRoot);
  try {
    await refreshSubscribedWorkspacePanels(runtime, workspaceRoot);
  } finally {
    runtime.workspacePanelRefreshInFlightByWorkspaceRoot.delete(workspaceRoot);
    if (!runtime.workspacePanelRefreshPendingByWorkspaceRoot.delete(workspaceRoot)) {
      return;
    }
    scheduleWorkspacePanelRefresh(runtime, workspaceRoot, {
      delayMs: WORKSPACE_PANEL_PENDING_REFRESH_DELAY_MS,
    });
  }
}

async function refreshSubscribedWorkspacePanels(runtime, workspaceRoot) {
  const normalizedWorkspaceRoot = String(workspaceRoot || "").trim();
  if (!normalizedWorkspaceRoot) {
    return;
  }

  const ids = runtime.workspacePanelMessageIdsByWorkspaceRoot.get(normalizedWorkspaceRoot);
  if (!(ids instanceof Set) || ids.size === 0) {
    return;
  }

  for (const messageId of [...ids]) {
    const subscription = runtime.workspacePanelCardSubscriptionsByMessageId.get(messageId) || null;
    if (!subscription) {
      ids.delete(messageId);
      continue;
    }
    await refreshWorkspacePanelCard(runtime, subscription);
  }

  if (ids.size === 0) {
    runtime.workspacePanelMessageIdsByWorkspaceRoot.delete(normalizedWorkspaceRoot);
  }
}

async function refreshWorkspacePanelCard(runtime, subscription) {
  if (!subscription?.messageId || !subscription?.workspaceRoot || !subscription?.bindingKey) {
    return;
  }

  let card = null;
  if (subscription.kind === WORKSPACE_PANEL_KIND_STATUS) {
    card = await buildStatusPanelCard(runtime, {
      bindingKey: subscription.bindingKey,
      workspaceRoot: subscription.workspaceRoot,
      autoSelectThread: false,
      noticeText: String(subscription.noticeText || "").trim(),
      actionContext: subscription.actionContext,
    });
  } else if (subscription.kind === WORKSPACE_PANEL_KIND_THREAD_PICKER) {
    const threads = await runtime.refreshWorkspaceThreads(subscription.bindingKey, subscription.workspaceRoot);
    if (!threads.length) {
      return;
    }
    card = buildThreadPickerCard(runtime, {
      bindingKey: subscription.bindingKey,
      workspaceRoot: subscription.workspaceRoot,
      threads,
      actionContext: subscription.actionContext,
    });
  }

  if (!card) {
    return;
  }

  try {
    await runtime.patchInteractiveCard({
      messageId: subscription.messageId,
      card,
    });
  } catch (error) {
    console.error(`[codex-im] failed to patch workspace panel ${subscription.messageId}: ${error.message}`);
  }
}

async function refreshWorkspacePanelByMessageId(runtime, messageId, { noticeText = "" } = {}) {
  const normalizedMessageId = String(messageId || "").trim();
  if (!normalizedMessageId) {
    return false;
  }

  const subscription = runtime.workspacePanelCardSubscriptionsByMessageId.get(normalizedMessageId) || null;
  if (!subscription) {
    return false;
  }

  await refreshWorkspacePanelCard(runtime, {
    ...subscription,
    noticeText: String(noticeText || "").trim(),
  });
  return true;
}

function removeWorkspacePanelCardSubscription(runtime, messageId) {
  const normalizedMessageId = String(messageId || "").trim();
  if (!normalizedMessageId) {
    return;
  }

  const existing = runtime.workspacePanelCardSubscriptionsByMessageId.get(normalizedMessageId) || null;
  runtime.workspacePanelCardSubscriptionsByMessageId.delete(normalizedMessageId);
  if (!existing?.workspaceRoot) {
    return;
  }

  const ids = runtime.workspacePanelMessageIdsByWorkspaceRoot.get(existing.workspaceRoot);
  if (!(ids instanceof Set)) {
    return;
  }
  ids.delete(normalizedMessageId);
  if (ids.size === 0) {
    runtime.workspacePanelMessageIdsByWorkspaceRoot.delete(existing.workspaceRoot);
    return;
  }
  runtime.workspacePanelMessageIdsByWorkspaceRoot.set(existing.workspaceRoot, ids);
}

function buildWorkspacePanelActionContext(source) {
  const threadKey = String(source?.threadKey || "").trim();
  return threadKey ? { threadKey } : {};
}

function parseUpdateDirective(value) {
  const normalized = String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (normalized === "update") {
    return { forceRefresh: true };
  }
  return null;
}

function applyDefaultCodexParamsOnBind(runtime, bindingKey, workspaceRoot) {
  const current = runtime.sessionStore.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  if (current.model || current.effort) {
    return;
  }

  const availableCatalog = runtime.sessionStore.getAvailableModelCatalog();
  const availableModels = Array.isArray(availableCatalog?.models) ? availableCatalog.models : [];
  const validatedDefaults = validateDefaultCodexParamsConfig(runtime, availableModels);
  const defaultModel = validatedDefaults.model;
  const defaultEffort = validatedDefaults.effort;
  if (!defaultModel && !defaultEffort) {
    return;
  }

  runtime.sessionStore.setCodexParamsForWorkspace(bindingKey, workspaceRoot, {
    model: defaultModel,
    effort: defaultEffort,
  });
}

function validateDefaultCodexParamsConfig(runtime, modelsInput) {
  const models = Array.isArray(modelsInput) ? modelsInput : [];
  const rawModel = normalizeText(runtime.config.defaultCodexModel);
  const rawEffort = normalizeEffort(runtime.config.defaultCodexEffort);
  const result = { model: "", effort: "" };
  if (!rawModel && !rawEffort) {
    return result;
  }
  if (!models.length) {
    return result;
  }

  if (rawModel) {
    result.model = resolveRequestedModel(models, rawModel);
  }

  if (rawEffort) {
    const effectiveModel = resolveEffectiveModelForEffort(models, result.model || rawModel);
    if (effectiveModel) {
      result.effort = resolveRequestedEffort(effectiveModel, rawEffort);
    }
  }

  return result;
}

async function resolveCodexSettingWorkspaceContext(runtime, normalized) {
  return resolveWorkspaceContext(runtime, normalized, {
    replyToMessageId: normalized.messageId,
    missingWorkspaceText: "当前会话还未绑定项目。先发送 `/codex bind /绝对路径`。",
  });
}

function normalizeEffort(value) {
  return String(value || "").trim().toLowerCase();
}

async function loadAvailableModelsForSetting(runtime, normalized, { settingType }) {
  const availableModelsResult = await loadAvailableModels(runtime, {
    forceRefresh: false,
  });
  if (!availableModelsResult.error) {
    return availableModelsResult;
  }
  const isEffort = settingType === "effort";
  const actionLabel = isEffort ? "推理强度" : "模型";
  const listCommand = isEffort ? "/codex effort" : "/codex model";
  await runtime.sendInfoCardMessage({
    chatId: normalized.chatId,
    replyToMessageId: normalized.messageId,
    text: [
      `无法设置${actionLabel}：${availableModelsResult.error}`,
      "",
      `请先执行 \`${listCommand}\`，确认可用${actionLabel}后重试。`,
    ].join("\n"),
  });
  return null;
}

async function loadAvailableModels(runtime, { forceRefresh = false } = {}) {
  const cached = runtime.sessionStore.getAvailableModelCatalog();
  if (!forceRefresh && cached?.models?.length) {
    return {
      models: cached.models,
      error: "",
      source: "cache",
      updatedAt: cached.updatedAt || "",
    };
  }

  try {
    const response = await runtime.codex.listModels();
    const models = extractModelCatalogFromListResponse(response);
    if (!models.length) {
      if (cached?.models?.length) {
        return {
          models: cached.models,
          error: "",
          source: "cache",
          updatedAt: cached.updatedAt || "",
          warning: "Codex 未返回模型列表，已回退本地缓存。",
        };
      }
      return {
        models: [],
        error: "Codex 未返回可用模型列表。",
        source: forceRefresh ? "refresh" : "live",
        updatedAt: "",
      };
    }
    const saved = runtime.sessionStore.setAvailableModelCatalog(models);
    return {
      models,
      error: "",
      source: forceRefresh ? "refresh" : "live",
      updatedAt: saved?.updatedAt || new Date().toISOString(),
    };
  } catch (error) {
    if (cached?.models?.length) {
      return {
        models: cached.models,
        error: "",
        source: "cache",
        updatedAt: cached.updatedAt || "",
        warning: `拉取失败，已回退本地缓存：${error?.message || "未知错误"}`,
      };
    }
    return {
      models: [],
      error: error?.message || "获取模型列表失败。",
      source: forceRefresh ? "refresh" : "live",
      updatedAt: "",
    };
  }
}

function resolveRequestedModel(models, rawInput) {
  const matched = findModelByQuery(models, rawInput);
  return matched?.model || matched?.id || "";
}

function resolveRequestedEffort(modelEntry, rawEffort) {
  if (!modelEntry) {
    return "";
  }
  const query = normalizeEffort(rawEffort);
  if (!query) {
    return "";
  }
  const availableEfforts = listModelEfforts(modelEntry, { withDefaultFallback: true });
  for (const effort of availableEfforts) {
    if (normalizeEffort(effort) === query) {
      return effort;
    }
  }
  return "";
}

function buildModelSelectOptions(models) {
  if (!Array.isArray(models) || !models.length) {
    return [];
  }
  return models
    .map((item) => normalizeText(item?.model))
    .filter(Boolean)
    .slice(0, 100)
    .map((model) => ({
      label: model,
      value: model,
    }));
}

function buildEffortSelectOptions(models, currentModel) {
  const effectiveModel = resolveEffectiveModelForEffort(models, currentModel);
  if (!effectiveModel) {
    return [];
  }
  const supported = listModelEfforts(effectiveModel, { withDefaultFallback: true });
  const options = [];
  const seen = new Set();
  for (const effort of supported) {
    const normalized = normalizeText(effort);
    if (!normalized) {
      continue;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    options.push({
      label: normalized,
      value: normalized,
    });
  }
  return options.slice(0, 20);
}

function listModelEfforts(modelEntry, { withDefaultFallback = false } = {}) {
  const supported = Array.isArray(modelEntry?.supportedReasoningEfforts)
    ? modelEntry.supportedReasoningEfforts
    : [];
  if (supported.length) {
    return supported;
  }
  if (!withDefaultFallback) {
    return [];
  }
  const defaultEffort = normalizeText(modelEntry?.defaultReasoningEffort);
  return defaultEffort ? [defaultEffort] : [];
}
