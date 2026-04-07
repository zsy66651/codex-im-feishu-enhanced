const fs = require("fs");
const path = require("path");
const { filterThreadsByWorkspaceRoot, normalizeWorkspacePath } = require("../../shared/workspace-paths");
const { extractSwitchThreadId } = require("../../shared/command-parsing");
const codexMessageUtils = require("../../infra/codex/message-utils");

const THREAD_SOURCE_KINDS = new Set([
  "app",
  "cli",
  "vscode",
  "exec",
  "appServer",
  "subAgent",
  "subAgentReview",
  "subAgentCompact",
  "subAgentThreadSpawn",
  "subAgentOther",
  "unknown",
]);
const SESSION_SCAN_FILE_LIMIT = 240;
const THREAD_LIST_CACHE_TTL_MS = 2500;
const MAX_THREAD_LIST_CACHE_ENTRIES = 48;
const DEFAULT_THREAD_LIST_LIVE_LIMIT = 200;
const DEFAULT_THREAD_LIST_MAX_PAGES = 10;
const FAST_THREAD_LIST_LIVE_LIMIT = 40;
const FAST_THREAD_LIST_MAX_PAGES = 1;
const FULL_RESULT_MESSAGE_MAX_BYTES = 10 * 1024;
const IDEA_FAST_CODEX_MODEL = "gpt-5.3-codex-spark";
const IDEA_FAST_CODEX_EFFORT = "low";

async function resolveWorkspaceThreadState(runtime, {
  bindingKey,
  workspaceRoot,
  normalized,
  autoSelectThread = true,
}) {
  const threads = await refreshWorkspaceThreads(runtime, bindingKey, workspaceRoot, normalized);
  const selectedThreadId = runtime.resolveThreadIdForBinding(bindingKey, workspaceRoot);
  const threadId = selectPreferredWorkspaceThreadId(runtime, {
    threads,
    selectedThreadId,
    autoSelectThread,
  });
  if (threadId && threadId !== selectedThreadId) {
    runtime.sessionStore.setThreadIdForWorkspace(
      bindingKey,
      workspaceRoot,
      threadId,
      codexMessageUtils.buildBindingMetadata(normalized)
    );
  }
  if (threadId) {
    runtime.setThreadBindingKey(threadId, bindingKey);
    runtime.setThreadWorkspaceRoot(threadId, workspaceRoot);
    if (normalized) {
      runtime.setPendingThreadContext(threadId, normalized);
    }
  }
  return { threads, threadId, selectedThreadId };
}

async function ensureThreadAndSendMessage(runtime, { bindingKey, workspaceRoot, normalized, threadId }) {
  const codexParams = selectCodexParamsForMessage(runtime, {
    bindingKey,
    workspaceRoot,
    normalized,
  });
  console.log(
    `[codex-im] send params workspace=${workspaceRoot || "-"} `
    + `thread=${threadId || "(new)"} `
    + `idea=${Boolean(normalized?.ideaCapture?.enabled)} `
    + `model=${codexParams.model || "(default)"} `
    + `effort=${codexParams.effort || "(default)"}`
  );

  if (!threadId) {
    const createdThreadId = await createWorkspaceThread(runtime, {
      bindingKey,
      workspaceRoot,
      normalized,
    });
    cacheThreadActivity(runtime, createdThreadId, normalized, { seedTitle: true });
    console.log(`[codex-im] turn/start first message thread=${createdThreadId}`);
    await runtime.codex.sendUserMessage({
      threadId: createdThreadId,
      text: normalized.text,
      model: codexParams.model || null,
      effort: codexParams.effort || null,
      accessMode: runtime.config.defaultCodexAccessMode,
      workspaceRoot,
    });
    runtime.setThreadBindingKey(createdThreadId, bindingKey);
    runtime.setThreadWorkspaceRoot(createdThreadId, workspaceRoot);
    return createdThreadId;
  }

  try {
    await ensureThreadResumed(runtime, threadId);
    cacheThreadActivity(runtime, threadId, normalized);
    runtime.setPendingThreadContext(threadId, normalized);
    await runtime.codex.sendUserMessage({
      threadId,
      text: normalized.text,
      model: codexParams.model || null,
      effort: codexParams.effort || null,
      accessMode: runtime.config.defaultCodexAccessMode,
      workspaceRoot,
    });
    console.log(`[codex-im] turn/start ok workspace=${workspaceRoot} thread=${threadId}`);
    runtime.setThreadBindingKey(threadId, bindingKey);
    runtime.setThreadWorkspaceRoot(threadId, workspaceRoot);
    return threadId;
  } catch (error) {
    if (!shouldRecreateThread(error)) {
      throw error;
    }

    console.warn(`[codex-im] stale thread detected, recreating workspace thread: ${threadId}`);
    runtime.resumedThreadIds.delete(threadId);
    runtime.sessionStore.clearThreadIdForWorkspace(bindingKey, workspaceRoot);
    const recreatedThreadId = await createWorkspaceThread(runtime, {
      bindingKey,
      workspaceRoot,
      normalized,
    });
    cacheThreadActivity(runtime, recreatedThreadId, normalized, { seedTitle: true });
    console.log(`[codex-im] turn/start retry thread=${recreatedThreadId}`);
    await runtime.codex.sendUserMessage({
      threadId: recreatedThreadId,
      text: normalized.text,
      model: codexParams.model || null,
      effort: codexParams.effort || null,
      accessMode: runtime.config.defaultCodexAccessMode,
      workspaceRoot,
    });
    runtime.setThreadBindingKey(recreatedThreadId, bindingKey);
    runtime.setThreadWorkspaceRoot(recreatedThreadId, workspaceRoot);
    return recreatedThreadId;
  }
}

function selectCodexParamsForMessage(runtime, {
  bindingKey,
  workspaceRoot,
  normalized,
}) {
  const workspaceParams = runtime.getCodexParamsForWorkspace(bindingKey, workspaceRoot) || {};
  const workspaceModel = typeof workspaceParams.model === "string" ? workspaceParams.model.trim() : "";
  const workspaceEffort = typeof workspaceParams.effort === "string" ? workspaceParams.effort.trim() : "";
  const isIdeaCapture = Boolean(normalized?.ideaCapture?.enabled);

  if (!isIdeaCapture) {
    return {
      model: workspaceModel,
      effort: workspaceEffort,
    };
  }

  return {
    model: IDEA_FAST_CODEX_MODEL,
    effort: IDEA_FAST_CODEX_EFFORT,
  };
}

async function createWorkspaceThread(runtime, { bindingKey, workspaceRoot, normalized }) {
  const response = await runtime.codex.startThread({
    cwd: workspaceRoot,
  });
  console.log(`[codex-im] thread/start ok workspace=${workspaceRoot}`);

  const resolvedThreadId = codexMessageUtils.extractThreadId(response);
  if (!resolvedThreadId) {
    throw new Error("thread/start did not return a thread id");
  }

  runtime.sessionStore.setThreadIdForWorkspace(
    bindingKey,
    workspaceRoot,
    resolvedThreadId,
    codexMessageUtils.buildBindingMetadata(normalized)
  );
  runtime.sessionStore.rememberVisibleThreadForWorkspace?.(bindingKey, workspaceRoot, resolvedThreadId);
  console.log(
    `[codex-im] thread/start persisted binding=${bindingKey || "-"} `
    + `workspace=${workspaceRoot || "-"} selected=${runtime.sessionStore.getThreadIdForWorkspace(bindingKey, workspaceRoot) || "-"}`
  );
  runtime.resumedThreadIds.add(resolvedThreadId);
  runtime.setPendingThreadContext(resolvedThreadId, normalized);
  runtime.setThreadBindingKey(resolvedThreadId, bindingKey);
  runtime.setThreadWorkspaceRoot(resolvedThreadId, workspaceRoot);
  setCachedWorkspaceThreads(runtime, workspaceRoot, null);
  return resolvedThreadId;
}

async function ensureThreadResumed(runtime, threadId) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalizedThreadId || runtime.resumedThreadIds.has(normalizedThreadId)) {
    return null;
  }

  const response = await runtime.codex.resumeThread({ threadId: normalizedThreadId });
  const resumedThread = response?.result?.thread || null;
  const resumedTitle = typeof resumedThread?.name === "string" && resumedThread.name.trim()
    ? resumedThread.name.trim()
    : typeof resumedThread?.preview === "string" && resumedThread.preview.trim()
      ? resumedThread.preview.trim()
      : "";
  if (resumedTitle) {
    runtime.setThreadTitle(normalizedThreadId, resumedTitle);
  }
  const resumedWorkspaceRoot = normalizeWorkspacePath(resumedThread?.cwd || "");
  if (resumedWorkspaceRoot) {
    runtime.setThreadWorkspaceRoot(normalizedThreadId, resumedWorkspaceRoot);
  }
  runtime.resumedThreadIds.add(normalizedThreadId);
  console.log(`[codex-im] thread/resume ok thread=${normalizedThreadId}`);
  return response;
}

async function loadThreadSnapshot(runtime, threadId) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalizedThreadId) {
    throw new Error("缺少线程 ID");
  }

  const response = await runtime.codex.resumeThread({ threadId: normalizedThreadId });
  const resumedThread = response?.result?.thread || null;
  const resumedTitle = typeof resumedThread?.name === "string" && resumedThread.name.trim()
    ? resumedThread.name.trim()
    : typeof resumedThread?.preview === "string" && resumedThread.preview.trim()
      ? resumedThread.preview.trim()
      : "";
  if (resumedTitle) {
    runtime.setThreadTitle(normalizedThreadId, resumedTitle);
  }
  const resumedWorkspaceRoot = normalizeWorkspacePath(resumedThread?.cwd || "");
  if (resumedWorkspaceRoot) {
    runtime.setThreadWorkspaceRoot(normalizedThreadId, resumedWorkspaceRoot);
  }
  runtime.resumedThreadIds.add(normalizedThreadId);
  console.log(`[codex-im] thread/snapshot ok thread=${normalizedThreadId}`);
  return response;
}

async function handleNewCommand(runtime, normalized) {
  const bindingKey = runtime.resolveBindingKey(normalized);
  const workspaceRoot = runtime.resolveWorkspaceRootForBinding(bindingKey);
  if (!workspaceRoot) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "当前会话还未绑定项目。先发送 `/codex bind /绝对路径`。",
    });
    return;
  }

  try {
    const selectedThreadIdBeforeCreate = runtime.resolveThreadIdForBinding(bindingKey, workspaceRoot) || "";
    console.log(
      `[codex-im] new_thread request binding=${bindingKey || "-"} workspace=${workspaceRoot || "-"} `
      + `selected=${selectedThreadIdBeforeCreate || "-"} message=${normalized.messageId || "-"} `
      + `threadKey=${normalized.threadKey || "-"}`
    );
    const createdThreadId = await createWorkspaceThread(runtime, {
      bindingKey,
      workspaceRoot,
      normalized,
    });
    const selectedThreadIdAfterCreate = runtime.resolveThreadIdForBinding(bindingKey, workspaceRoot) || "";
    console.log(
      `[codex-im] new_thread created binding=${bindingKey || "-"} workspace=${workspaceRoot || "-"} `
      + `created=${createdThreadId || "-"} selected=${selectedThreadIdAfterCreate || "-"} `
      + `message=${normalized.messageId || "-"}`
    );
    const noticeText = `已创建新线程并切换到它：${createdThreadId}`;
    let refreshedCurrentPanel = false;
    if (typeof runtime.refreshWorkspacePanelByMessageId === "function") {
      refreshedCurrentPanel = await runtime.refreshWorkspacePanelByMessageId(
        normalized.messageId,
        { noticeText }
      );
      console.log(
        `[codex-im] new_thread panel_refresh message=${normalized.messageId || "-"} `
        + `refreshed=${refreshedCurrentPanel}`
      );
    }
    if (typeof runtime.scheduleWorkspacePanelRefresh === "function") {
      runtime.scheduleWorkspacePanelRefresh(workspaceRoot, { delayMs: 200 });
    }
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `已创建新线程并切换到它：\n${workspaceRoot}\n\nthread: ${createdThreadId}`,
    });
    if (!refreshedCurrentPanel) {
      await runtime.showStatusPanel(normalized, {
        replyToMessageId: normalized.messageId,
        autoSelectThread: false,
      });
    }
  } catch (error) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: `创建新线程失败: ${error.message}`,
    });
  }
}

async function handleSwitchCommand(runtime, normalized) {
  const threadId = extractSwitchThreadId(normalized.text);
  if (!threadId) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "用法: `/codex switch <threadId>`",
    });
    return;
  }

  await switchThreadById(runtime, normalized, threadId, { replyToMessageId: normalized.messageId });
}

async function showThreadFullResultById(runtime, normalized, threadId, { replyToMessageId = "" } = {}) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  const resolvedChatId = String(
    normalized?.chatId
    || runtime.resolveLastChatContext?.(normalizedThreadId)?.chatId
    || ""
  ).trim();
  if (!normalizedThreadId || !resolvedChatId) {
    return;
  }

  const replyTarget = runtime.resolveReplyToMessageId(normalized || {}, replyToMessageId);
  let resumeResponse = null;
  try {
    resumeResponse = await loadThreadSnapshot(runtime, normalizedThreadId);
  } catch (error) {
    await runtime.sendInfoCardMessage({
      chatId: resolvedChatId,
      replyToMessageId: replyTarget,
      text: `获取完整结果失败：${error.message}`,
      kind: "error",
    });
    return;
  }

  const resumedThread = resumeResponse?.result?.thread || {};
  const workspaceRoot = normalizeWorkspacePath(
    resumedThread?.cwd
    || runtime.resolveWorkspaceRootForThread(normalizedThreadId)
    || ""
  );
  const threadTitle = runtime.resolveThreadTitle(
    normalizedThreadId,
    resumedThread?.name || resumedThread?.preview || normalizedThreadId
  );
  const latestPrompt = codexMessageUtils.extractLatestUserMessageFromResumeResponse(resumeResponse)
    || String(runtime.resolveLastChatContext?.(normalizedThreadId)?.text || "").trim();
  const fullResult = codexMessageUtils.extractLatestAssistantMessageFromResumeResponse(resumeResponse);
  const recentCommands = runtime.resolveThreadCommandHistory(normalizedThreadId);
  const messages = fullResult
    ? buildThreadFullResultMessages({
      workspaceRoot,
      threadId: normalizedThreadId,
      threadTitle,
      prompt: latestPrompt,
      fullResult,
    })
    : [runtime.buildThreadMessagesSummary({
      workspaceRoot: workspaceRoot || "未识别项目",
      thread: {
        id: normalizedThreadId,
        title: threadTitle,
      },
      recentMessages: codexMessageUtils.extractRecentConversationFromResumeResponse(resumeResponse, 6),
      recentCommands,
    })];

  for (let index = 0; index < messages.length; index += 1) {
    await runtime.sendInfoCardMessage({
      chatId: resolvedChatId,
      replyToMessageId: replyTarget,
      text: messages[index],
      kind: index === 0 ? "success" : "info",
    });
  }
}

async function refreshWorkspaceThreads(runtime, bindingKey, workspaceRoot, normalized) {
  const cachedThreads = getCachedWorkspaceThreads(runtime, workspaceRoot);
  if (cachedThreads) {
    return cachedThreads;
  }

  const threadListOptions = resolveThreadListOptions(normalized);
  const cacheKey = normalizeWorkspacePath(workspaceRoot);
  const inFlightRequest = cacheKey
    ? runtime.threadListInFlightByWorkspaceRoot.get(cacheKey) || null
    : null;
  const staleThreads = getCachedWorkspaceThreads(runtime, workspaceRoot, { allowExpired: true });
  const sessionThreads = listWorkspaceThreadsFromSessionFiles(runtime, workspaceRoot);
  const fastFallbackThreads = buildWorkspaceThreadFallback(runtime, {
    staleThreads,
    sessionThreads,
  });

  if (threadListOptions.preferFast && fastFallbackThreads.length) {
    if (!inFlightRequest) {
      const refreshPromise = createWorkspaceThreadRefreshPromise(runtime, {
        bindingKey,
        workspaceRoot,
        staleThreads,
        threadListOptions,
      });
      if (cacheKey) {
        runtime.threadListInFlightByWorkspaceRoot.set(cacheKey, refreshPromise);
        refreshPromise.finally(() => {
          if (runtime.threadListInFlightByWorkspaceRoot.get(cacheKey) === refreshPromise) {
            runtime.threadListInFlightByWorkspaceRoot.delete(cacheKey);
          }
        });
      }
    }
    return fastFallbackThreads;
  }

  if (inFlightRequest) {
    return inFlightRequest;
  }

  const refreshPromise = createWorkspaceThreadRefreshPromise(runtime, {
    bindingKey,
    workspaceRoot,
    staleThreads,
    threadListOptions,
  });

  if (cacheKey) {
    runtime.threadListInFlightByWorkspaceRoot.set(cacheKey, refreshPromise);
  }

  try {
    return await refreshPromise;
  } finally {
    if (cacheKey && runtime.threadListInFlightByWorkspaceRoot.get(cacheKey) === refreshPromise) {
      runtime.threadListInFlightByWorkspaceRoot.delete(cacheKey);
    }
  }
}

function createWorkspaceThreadRefreshPromise(runtime, {
  bindingKey,
  workspaceRoot,
  staleThreads,
  threadListOptions,
}) {
  return (async () => {
    try {
      const liveThreads = hydrateThreadList(
        runtime,
        await listCodexThreadsForWorkspace(runtime, workspaceRoot, threadListOptions)
      );
      const sessionThreads = listWorkspaceThreadsFromSessionFiles(runtime, workspaceRoot);
      const mergedThreads = mergeWorkspaceThreads(liveThreads, sessionThreads)
        .sort((left, right) => Number(right?.updatedAt || 0) - Number(left?.updatedAt || 0));
      const currentThreadId = runtime.sessionStore.getThreadIdForWorkspace(bindingKey, workspaceRoot);
      const shouldKeepCurrentThread = currentThreadId && runtime.resumedThreadIds.has(currentThreadId);
      if (currentThreadId && !shouldKeepCurrentThread && !mergedThreads.some((thread) => thread.id === currentThreadId)) {
        runtime.sessionStore.clearThreadIdForWorkspace(bindingKey, workspaceRoot);
      }
      setCachedWorkspaceThreads(runtime, workspaceRoot, mergedThreads);
      return decorateWorkspaceThreads(runtime, mergedThreads);
    } catch (error) {
      console.warn(`[codex-im] thread/list failed for workspace=${workspaceRoot}: ${error.message}`);
      return staleThreads || [];
    }
  })();
}

async function listCodexThreadsForWorkspace(runtime, workspaceRoot, options = {}) {
  const allThreads = await listCodexThreadsPaginated(runtime, options);
  const sourceFiltered = allThreads.filter((thread) => isSupportedThreadSourceKind(thread?.sourceKind));
  return filterThreadsByWorkspaceRoot(sourceFiltered, workspaceRoot);
}

async function listCodexThreadsPaginated(runtime, {
  liveLimit = DEFAULT_THREAD_LIST_LIVE_LIMIT,
  maxPages = DEFAULT_THREAD_LIST_MAX_PAGES,
} = {}) {
  const allThreads = [];
  const seenThreadIds = new Set();
  let cursor = null;

  for (let page = 0; page < maxPages; page += 1) {
    const response = await runtime.codex.listThreads({
      cursor,
      limit: liveLimit,
      sortKey: "updated_at",
    });
    const pageThreads = codexMessageUtils.extractThreadsFromListResponse(response);
    for (const thread of pageThreads) {
      if (seenThreadIds.has(thread.id)) {
        continue;
      }
      seenThreadIds.add(thread.id);
      allThreads.push(thread);
    }

    const nextCursor = codexMessageUtils.extractThreadListCursor(response);
    if (!nextCursor || nextCursor === cursor) {
      break;
    }
    cursor = nextCursor;
    if (pageThreads.length === 0) {
      break;
    }
  }

  return allThreads;
}

function describeWorkspaceStatus(runtime, threadId) {
  if (!threadId) {
    return { code: "idle", label: "空闲" };
  }

  const approval = runtime.pendingApprovalByThreadId.get(threadId) || null;
  if (approval) {
    return {
      code: "approval",
      label: "待审批",
      detail: buildApprovalStatusDetail(runtime, threadId, approval),
    };
  }

  if (runtime.activeTurnIdByThreadId.has(threadId)) {
    return {
      code: "running",
      label: "执行中",
      detail: buildRunningStatusDetail(runtime, threadId),
    };
  }

  const lastState = String(runtime.lastTurnStateByThreadId.get(threadId) || "").trim().toLowerCase();
  if (lastState === "completed") {
    return {
      code: "completed",
      label: "已完成",
      detail: buildCompletedStatusDetail(runtime, threadId),
    };
  }

  if (lastState === "failed") {
    return {
      code: "failed",
      label: "已失败",
      detail: buildFailedStatusDetail(runtime, threadId),
    };
  }

  if (lastState === "cancelled") {
    return {
      code: "cancelled",
      label: "已停止",
      detail: buildCancelledStatusDetail(runtime, threadId),
    };
  }

  return { code: "idle", label: "空闲" };
}

async function switchThreadById(runtime, normalized, threadId, { replyToMessageId } = {}) {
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

  const currentThreadId = runtime.resolveThreadIdForBinding(bindingKey, workspaceRoot);
  if (currentThreadId && currentThreadId === threadId) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: "已经是当前线程，无需切换。",
    });
    return;
  }

  const availableThreads = await refreshWorkspaceThreads(runtime, bindingKey, workspaceRoot, normalized);
  const selectedThread = availableThreads.find((thread) => thread.id === threadId) || null;
  if (!selectedThread) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: replyTarget,
      text: "指定线程当前不可用，请刷新后重试。",
    });
    return;
  }

  const resolvedWorkspaceRoot = selectedThread.cwd || workspaceRoot;
  runtime.sessionStore.setActiveWorkspaceRoot(bindingKey, resolvedWorkspaceRoot);
  runtime.sessionStore.setThreadIdForWorkspace(
    bindingKey,
    resolvedWorkspaceRoot,
    threadId,
    codexMessageUtils.buildBindingMetadata(normalized)
  );
  runtime.sessionStore.rememberVisibleThreadForWorkspace?.(bindingKey, resolvedWorkspaceRoot, threadId);
  runtime.setThreadBindingKey(threadId, bindingKey);
  runtime.setThreadWorkspaceRoot(threadId, resolvedWorkspaceRoot);
  runtime.resumedThreadIds.delete(threadId);
  await ensureThreadResumed(runtime, threadId);
  await runtime.showStatusPanel(normalized, {
    replyToMessageId: replyTarget,
    autoSelectThread: false,
    noticeText: "已切换到所选线程。",
  });
}

function resolveThreadListOptions(normalized) {
  const preferFast = Boolean(normalized?.preferFastThreadList);
  return {
    preferFast,
    liveLimit: preferFast ? FAST_THREAD_LIST_LIVE_LIMIT : DEFAULT_THREAD_LIST_LIVE_LIMIT,
    maxPages: preferFast ? FAST_THREAD_LIST_MAX_PAGES : DEFAULT_THREAD_LIST_MAX_PAGES,
  };
}

function isSupportedThreadSourceKind(sourceKind) {
  const normalized = typeof sourceKind === "string" && sourceKind.trim() ? sourceKind.trim() : "unknown";
  return THREAD_SOURCE_KINDS.has(normalized);
}

function selectPreferredWorkspaceThreadId(runtime, {
  threads,
  selectedThreadId,
  autoSelectThread,
}) {
  const latestThreadId = threads[0]?.id || "";
  if (!selectedThreadId) {
    if (autoSelectThread) {
      return latestThreadId;
    }
    const latestCurrentClientThreadId = (threads || []).find((thread) => thread?.visibleInCurrentClient)?.id || "";
    return latestCurrentClientThreadId || "";
  }

  const currentThread = threads.find((thread) => thread.id === selectedThreadId) || null;
  if (!currentThread) {
    if (runtime?.resumedThreadIds instanceof Set && runtime.resumedThreadIds.has(selectedThreadId)) {
      return selectedThreadId;
    }
    return autoSelectThread ? (latestThreadId || "") : selectedThreadId;
  }

  return selectedThreadId;
}

function shouldRecreateThread(error) {
  const message = String(error?.message || "").toLowerCase();
  return message.includes("thread not found") || message.includes("unknown thread");
}

function cacheThreadActivity(runtime, threadId, normalized, { seedTitle = false } = {}) {
  if (!threadId || !normalized?.text) {
    return;
  }
  runtime.lastAssistantPreviewByThreadId.delete(threadId);
  runtime.setThreadTaskSummary(threadId, normalized.text);
  if (seedTitle) {
    runtime.setThreadTitle(threadId, normalized.text);
  }
}

function hydrateThreadList(runtime, threads) {
  if (!Array.isArray(threads)) {
    return [];
  }

  return threads.map((thread) => {
    const threadId = typeof thread?.id === "string" ? thread.id.trim() : "";
    if (!threadId) {
      return thread;
    }
    runtime.setThreadTitle(threadId, thread?.title || "");
    return {
      ...thread,
      title: runtime.resolveThreadTitle(threadId, thread?.title || ""),
      visibleInCurrentClient: true,
    };
  });
}

function listWorkspaceThreadsFromSessionFiles(runtime, workspaceRoot) {
  const sessionsRoot = resolveCodexSessionsRoot(runtime);
  if (!sessionsRoot || !fs.existsSync(sessionsRoot)) {
    return [];
  }

  const indexByThreadId = loadThreadIndexById(sessionsRoot);
  const files = listRecentSessionFiles(sessionsRoot, SESSION_SCAN_FILE_LIMIT);
  const sessionThreads = [];

  for (const file of files) {
    const metadata = readSessionMetaFromFile(file.filePath);
    if (!metadata?.id || !metadata.cwd) {
      continue;
    }
    sessionThreads.push({
      id: metadata.id,
      cwd: metadata.cwd,
      title: indexByThreadId.get(metadata.id)?.title || "",
      createdAt: Number(metadata.createdAt || 0),
      updatedAt: Math.max(
        Number(metadata.updatedAt || 0),
        Math.floor(Number(file.mtimeMs || 0) / 1000)
      ),
      sourceKind: metadata.sourceKind || "unknown",
      visibleInCurrentClient: false,
    });
  }

  return filterThreadsByWorkspaceRoot(sessionThreads, workspaceRoot);
}

function decorateWorkspaceThreads(runtime, threads) {
  return (Array.isArray(threads) ? threads : []).map((thread) => ({
    ...thread,
    title: runtime.resolveThreadTitle(thread.id, thread.title || ""),
  }));
}

function buildWorkspaceThreadFallback(runtime, { staleThreads, sessionThreads }) {
  const mergedThreads = mergeWorkspaceThreads(staleThreads || [], sessionThreads || [])
    .sort((left, right) => Number(right?.updatedAt || 0) - Number(left?.updatedAt || 0));
  return decorateWorkspaceThreads(runtime, mergedThreads);
}

function getCachedWorkspaceThreads(runtime, workspaceRoot, { allowExpired = false } = {}) {
  const cacheKey = normalizeWorkspacePath(workspaceRoot);
  if (!cacheKey) {
    return null;
  }

  const cached = runtime.threadListCacheByWorkspaceRoot.get(cacheKey) || null;
  if (!cached || !Array.isArray(cached.threads)) {
    return null;
  }

  const ageMs = Date.now() - Number(cached.fetchedAt || 0);
  if (!allowExpired && ageMs > THREAD_LIST_CACHE_TTL_MS) {
    return null;
  }

  return decorateWorkspaceThreads(runtime, cached.threads);
}

function setCachedWorkspaceThreads(runtime, workspaceRoot, threads) {
  const cacheKey = normalizeWorkspacePath(workspaceRoot);
  if (!cacheKey) {
    return;
  }

  if (!Array.isArray(threads)) {
    runtime.threadListCacheByWorkspaceRoot.delete(cacheKey);
    return;
  }

  if (runtime.threadListCacheByWorkspaceRoot.has(cacheKey)) {
    runtime.threadListCacheByWorkspaceRoot.delete(cacheKey);
  }
  runtime.threadListCacheByWorkspaceRoot.set(cacheKey, {
    fetchedAt: Date.now(),
    threads: threads.map((thread) => ({ ...thread })),
  });

  while (runtime.threadListCacheByWorkspaceRoot.size > MAX_THREAD_LIST_CACHE_ENTRIES) {
    const oldestCacheKey = runtime.threadListCacheByWorkspaceRoot.keys().next().value;
    if (!oldestCacheKey) {
      break;
    }
    runtime.threadListCacheByWorkspaceRoot.delete(oldestCacheKey);
  }
}

function mergeWorkspaceThreads(primaryThreads, secondaryThreads) {
  const merged = new Map();

  for (const thread of [...(secondaryThreads || []), ...(primaryThreads || [])]) {
    const threadId = typeof thread?.id === "string" ? thread.id.trim() : "";
    if (!threadId) {
      continue;
    }

    const current = merged.get(threadId) || null;
    merged.set(threadId, mergeThreadEntry(current, thread));
  }

  return [...merged.values()];
}

function mergeThreadEntry(current, incoming) {
  if (!current) {
    return {
      id: incoming.id,
      cwd: normalizeWorkspacePath(incoming.cwd),
      title: incoming.title || "",
      createdAt: Number(incoming.createdAt || incoming.updatedAt || 0),
      updatedAt: Number(incoming.updatedAt || 0),
      sourceKind: incoming.sourceKind || "unknown",
      visibleInCurrentClient: Boolean(incoming.visibleInCurrentClient),
    };
  }

  return {
    id: current.id,
    cwd: normalizeWorkspacePath(current.cwd || incoming.cwd),
    title: current.title || incoming.title || "",
    createdAt: Math.min(
      Number(current.createdAt || current.updatedAt || Number.MAX_SAFE_INTEGER),
      Number(incoming.createdAt || incoming.updatedAt || Number.MAX_SAFE_INTEGER)
    ),
    updatedAt: Math.max(Number(current.updatedAt || 0), Number(incoming.updatedAt || 0)),
    sourceKind: current.sourceKind || incoming.sourceKind || "unknown",
    visibleInCurrentClient: Boolean(current.visibleInCurrentClient || incoming.visibleInCurrentClient),
  };
}

function loadThreadIndexById(sessionsRoot) {
  const indexPath = path.join(sessionsRoot, "..", "session_index.jsonl");
  const index = new Map();
  if (!fs.existsSync(indexPath)) {
    return index;
  }

  try {
    const lines = fs.readFileSync(indexPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const parsed = JSON.parse(trimmed);
      const threadId = typeof parsed?.id === "string" ? parsed.id.trim() : "";
      const threadName = typeof parsed?.thread_name === "string" ? parsed.thread_name.trim() : "";
      const updatedAt = Date.parse(parsed?.updated_at || "") || 0;
      if (threadId && threadName) {
        const current = index.get(threadId) || null;
        if (!current || updatedAt >= current.updatedAt) {
          index.set(threadId, {
            title: threadName,
            updatedAt,
          });
        }
      }
    }
  } catch (error) {
    console.warn(`[codex-im] failed to load session index ${indexPath}: ${error.message}`);
  }

  return index;
}

function listRecentSessionFiles(sessionsRoot, limit) {
  const queue = [sessionsRoot];
  const files = [];

  while (queue.length) {
    const currentDirectory = queue.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(currentDirectory, { withFileTypes: true });
    } catch (error) {
      console.warn(`[codex-im] failed to read session directory ${currentDirectory}: ${error.message}`);
      continue;
    }

    for (const entry of entries) {
      const absolutePath = path.join(currentDirectory, entry.name);
      if (entry.isDirectory()) {
        queue.push(absolutePath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name === "session_index.jsonl") {
        continue;
      }
      try {
        const stats = fs.statSync(absolutePath);
        files.push({
          filePath: absolutePath,
          mtimeMs: Number(stats.mtimeMs || 0),
        });
      } catch {
        // Ignore files that disappear or become unreadable during a scan.
      }
    }
  }

  files.sort((left, right) => Number(right.mtimeMs || 0) - Number(left.mtimeMs || 0));
  return Number.isFinite(limit) && limit > 0 ? files.slice(0, limit) : files;
}

function readSessionMetaFromFile(filePath) {
  try {
    const firstLine = readFirstLine(filePath);
    if (!firstLine) {
      return null;
    }
    const parsed = JSON.parse(firstLine);
    const payload = parsed?.payload || {};
    const threadId = typeof payload?.id === "string" ? payload.id.trim() : "";
    const cwd = normalizeWorkspacePath(payload?.cwd || "");
    if (!threadId || !cwd) {
      return null;
    }
    return {
      id: threadId,
      cwd,
      createdAt: Math.floor(Date.parse(parsed?.timestamp || "") / 1000) || 0,
      updatedAt: Math.floor(Date.parse(parsed?.timestamp || "") / 1000) || 0,
      sourceKind: typeof payload?.source === "string" ? payload.source.trim() : "unknown",
    };
  } catch (error) {
    console.warn(`[codex-im] failed to read session metadata ${filePath}: ${error.message}`);
    return null;
  }
}

function readFirstLine(filePath, chunkSize = 65536, maxBytes = 1024 * 1024) {
  const fd = fs.openSync(filePath, "r");
  try {
    const chunks = [];
    let position = 0;
    let totalBytes = 0;

    while (totalBytes < maxBytes) {
      const buffer = Buffer.alloc(Math.min(chunkSize, maxBytes - totalBytes));
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead <= 0) {
        break;
      }
      chunks.push(buffer.slice(0, bytesRead));
      totalBytes += bytesRead;
      position += bytesRead;
      const currentText = Buffer.concat(chunks).toString("utf8");
      const newlineIndex = currentText.indexOf("\n");
      if (newlineIndex >= 0) {
        return currentText.slice(0, newlineIndex).trim();
      }
    }

    return Buffer.concat(chunks).toString("utf8").trim();
  } finally {
    fs.closeSync(fd);
  }
}

function resolveCodexSessionsRoot(runtime) {
  const configured = normalizeSessionFilesystemPath(process.env.CODEX_IM_CODEX_SESSIONS_ROOT || "");
  if (configured) {
    return configured;
  }

  const codexHome = normalizeSessionFilesystemPath(process.env.CODEX_HOME || "");
  if (codexHome) {
    return path.join(codexHome, "sessions");
  }

  const codexCommand = String(runtime?.config?.codexCommand || "").trim();
  const windowsUserMatch = codexCommand.match(/^\/mnt\/([a-z])\/Users\/([^/]+)\//i);
  if (windowsUserMatch) {
    return `/mnt/${windowsUserMatch[1].toLowerCase()}/Users/${windowsUserMatch[2]}/.codex/sessions`;
  }

  const windowsPathMatch = codexCommand.match(/^([A-Za-z]):[\\/]+Users[\\/]+([^\\/]+)[\\/]/);
  if (windowsPathMatch) {
    return `${windowsPathMatch[1]}:/Users/${windowsPathMatch[2]}/.codex/sessions`;
  }

  const fallbackHome = normalizeSessionFilesystemPath(process.env.HOME || "");
  return fallbackHome ? path.join(fallbackHome, ".codex", "sessions") : "";
}

function normalizeSessionFilesystemPath(value) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return "";
  }
  return normalized.replace(/\\/g, path.sep).replace(/[\\/]+$/g, "");
}

function buildRunningStatusDetail(runtime, threadId) {
  const assistantDetail = buildAssistantStatusDetail(runtime, threadId);
  return assistantDetail || "Codex: 思考中";
}

function buildApprovalStatusDetail(runtime, threadId, approval) {
  const assistantDetail = buildAssistantStatusDetail(runtime, threadId);
  if (assistantDetail) {
    return assistantDetail;
  }

  const command = buildInlineCommandPreview(approval?.command);
  if (command) {
    return `待审批：${command}`;
  }
  return "等待审批中";
}

function buildCompletedStatusDetail(runtime, threadId) {
  const summary = runtime.resolveThreadTaskSummary(threadId);
  return summary ? `最近完成：${summary}` : "";
}

function buildFailedStatusDetail(runtime, threadId) {
  const summary = runtime.resolveThreadTaskSummary(threadId);
  return summary ? `最近失败：${summary}` : "";
}

function buildCancelledStatusDetail(runtime, threadId) {
  const summary = runtime.resolveThreadTaskSummary(threadId);
  return summary ? `最近停止：${summary}` : "";
}

function buildAssistantStatusDetail(runtime, threadId) {
  const preview = normalizeStatusText(
    runtime && runtime.lastAssistantPreviewByThreadId ? runtime.lastAssistantPreviewByThreadId.get(threadId) || "" : "",
    120
  );
  return preview ? `Codex: ${preview}` : "";
}

function buildInlineCommandPreview(command) {
  const normalized = String(command || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return "";
  }
  const lines = normalized.split("\n").map((line) => line.trim()).filter(Boolean);
  const firstLine = lines[0] || normalized;
  return normalizeStatusText(firstLine, 72);
}

function normalizeStatusText(value, maxLength) {
  const normalized = String(value || "").replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  const chars = Array.from(normalized);
  if (!Number.isFinite(maxLength) || maxLength <= 0 || chars.length <= maxLength) {
    return normalized;
  }
  return `${chars.slice(0, maxLength).join("")}...`;
}

function buildThreadFullResultMessages({ workspaceRoot, threadId, threadTitle, prompt = "", fullResult }) {
  const normalizedResult = String(fullResult || "").replace(/\r\n/g, "\n").trim();
  if (!normalizedResult) {
    return [];
  }

  const resultChunks = splitTextByUtf8Bytes(normalizedResult, FULL_RESULT_MESSAGE_MAX_BYTES);
  const threadLabel = String(threadTitle || threadId || "未命名线程").trim();
  const promptLabel = String(prompt || "").replace(/\s+/g, " ").trim();
  return resultChunks.map((chunk, index) => {
    const lines = [
      promptLabel ? `本次问题：${promptLabel}` : "",
      workspaceRoot ? `项目：\`${workspaceRoot}\`` : "",
      `线程：${threadLabel}`,
      resultChunks.length > 1 ? `完整结果（${index + 1}/${resultChunks.length}）` : "完整结果",
      "***",
      chunk,
    ].filter(Boolean);
    return lines.join("\n\n");
  });
}

function splitTextByUtf8Bytes(text, maxBytes) {
  const normalizedText = String(text || "").trim();
  if (!normalizedText) {
    return [];
  }

  const chunks = [];
  let remaining = normalizedText;
  while (remaining) {
    if (Buffer.byteLength(remaining, "utf8") <= maxBytes) {
      chunks.push(remaining);
      break;
    }

    const sliceIndex = findUtf8SliceIndex(remaining, maxBytes);
    const nextChunk = remaining.slice(0, sliceIndex).trimEnd();
    chunks.push(nextChunk || remaining.slice(0, sliceIndex));
    remaining = remaining.slice(sliceIndex).trimStart();
  }
  return chunks.filter(Boolean);
}

function findUtf8SliceIndex(text, maxBytes) {
  let bytes = 0;
  let charIndex = 0;
  let preferredBreakIndex = 0;

  for (const char of String(text || "")) {
    const nextBytes = Buffer.byteLength(char, "utf8");
    if (bytes + nextBytes > maxBytes) {
      break;
    }
    bytes += nextBytes;
    charIndex += char.length;
    if (char === "\n" || /\s/.test(char)) {
      preferredBreakIndex = charIndex;
    }
  }

  if (preferredBreakIndex > 0 && preferredBreakIndex >= Math.floor(charIndex * 0.6)) {
    return preferredBreakIndex;
  }
  return Math.max(charIndex, 1);
}

module.exports = {
  createWorkspaceThread,
  describeWorkspaceStatus,
  ensureThreadAndSendMessage,
  ensureThreadResumed,
  handleNewCommand,
  handleSwitchCommand,
  refreshWorkspaceThreads,
  resolveWorkspaceThreadState,
  selectCodexParamsForMessage,
  selectPreferredWorkspaceThreadId,
  showThreadFullResultById,
  switchThreadById,
};
