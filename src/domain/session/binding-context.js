const { repairPotentialMojibake } = require("../../shared/text-repair");

const MAX_PENDING_BINDING_CONTEXT_ENTRIES = 300;
const MAX_PENDING_THREAD_CONTEXT_ENTRIES = 500;
const MAX_REPLY_CARD_ENTRIES = 500;
const MAX_THREAD_CONTEXT_CACHE_ENTRIES = 500;
const MAX_PARENT_THREAD_CONTEXT_CACHE_ENTRIES = 5000;

function resolveWorkspaceRootForBinding(runtime, bindingKey) {
  const active = runtime.sessionStore.getActiveWorkspaceRoot(bindingKey);
  return typeof active === "string" && active.trim() ? active.trim() : "";
}

function resolveThreadIdForBinding(runtime, bindingKey, workspaceRoot) {
  return runtime.sessionStore.getThreadIdForWorkspace(bindingKey, workspaceRoot);
}

function setThreadBindingKey(runtime, threadId, bindingKey) {
  if (!threadId || !bindingKey) {
    return;
  }
  setBoundedMapEntry(runtime, runtime.bindingKeyByThreadId, threadId, bindingKey, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
}

function setThreadWorkspaceRoot(runtime, threadId, workspaceRoot) {
  if (!threadId || !workspaceRoot) {
    return;
  }
  setBoundedMapEntry(
    runtime,
    runtime.workspaceRootByThreadId,
    threadId,
    workspaceRoot,
    MAX_THREAD_CONTEXT_CACHE_ENTRIES
  );
}

function setThreadTitle(runtime, threadId, title) {
  const normalizedTitle = normalizeThreadText(title, 80);
  if (!threadId || !normalizedTitle) {
    return;
  }
  setBoundedMapEntry(
    runtime,
    runtime.threadTitleByThreadId,
    threadId,
    normalizedTitle,
    MAX_THREAD_CONTEXT_CACHE_ENTRIES
  );
}

function resolveThreadTitle(runtime, threadId, fallbackTitle = "") {
  if (!threadId) {
    return normalizeThreadText(fallbackTitle, 80);
  }

  const cachedTitle = normalizeThreadText(runtime.threadTitleByThreadId.get(threadId), 80);
  if (cachedTitle) {
    return cachedTitle;
  }

  const resolvedTitle = normalizeThreadText(fallbackTitle, 80)
    || normalizeThreadText(runtime.pendingChatContextByThreadId.get(threadId)?.text, 80)
    || normalizeThreadText(runtime.threadTaskSummaryByThreadId.get(threadId), 80);
  if (!resolvedTitle) {
    return "";
  }

  setThreadTitle(runtime, threadId, resolvedTitle);
  return resolvedTitle;
}

function setThreadTaskSummary(runtime, threadId, summary) {
  const normalizedSummary = normalizeThreadText(summary, 120);
  if (!threadId || !normalizedSummary) {
    return;
  }
  setBoundedMapEntry(
    runtime,
    runtime.threadTaskSummaryByThreadId,
    threadId,
    normalizedSummary,
    MAX_THREAD_CONTEXT_CACHE_ENTRIES
  );
}

function setThreadParentThreadId(runtime, threadId, parentThreadId) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  const normalizedParentThreadId = typeof parentThreadId === "string" ? parentThreadId.trim() : "";
  if (!normalizedThreadId || !normalizedParentThreadId || normalizedThreadId === normalizedParentThreadId) {
    return;
  }
  setBoundedMapEntry(
    runtime,
    runtime.parentThreadIdByThreadId,
    normalizedThreadId,
    normalizedParentThreadId,
    MAX_PARENT_THREAD_CONTEXT_CACHE_ENTRIES
  );
}

function resolveThreadParentThreadId(runtime, threadId) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalizedThreadId) {
    return "";
  }
  return runtime?.parentThreadIdByThreadId?.get?.(normalizedThreadId) || "";
}

function resolveThreadTaskSummary(runtime, threadId, fallbackSummary = "") {
  if (!threadId) {
    return normalizeThreadText(fallbackSummary, 120);
  }

  const cachedSummary = normalizeThreadText(runtime.threadTaskSummaryByThreadId.get(threadId), 120);
  if (cachedSummary) {
    return cachedSummary;
  }

  const resolvedSummary = normalizeThreadText(fallbackSummary, 120)
    || normalizeThreadText(runtime.pendingChatContextByThreadId.get(threadId)?.text, 120);
  if (!resolvedSummary) {
    return "";
  }

  setThreadTaskSummary(runtime, threadId, resolvedSummary);
  return resolvedSummary;
}

function recordThreadCommandEvent(runtime, threadId, event) {
  if (!threadId || !event || typeof event !== "object") {
    return;
  }

  const normalizedCommand = normalizeThreadText(event.command, 240);
  const normalizedStatus = normalizeThreadText(event.status, 32);
  const normalizedOutput = normalizeThreadText(event.output, 240);
  const normalizedEvent = {
    id: typeof event.id === "string" && event.id.trim() ? event.id.trim() : `command-${Date.now()}`,
    status: normalizedStatus,
    command: normalizedCommand,
    output: normalizedOutput,
    exitCode: Number.isInteger(event.exitCode) ? event.exitCode : null,
    updatedAt: Number.isFinite(event.updatedAt) ? event.updatedAt : Date.now(),
  };

  const current = Array.isArray(runtime.recentCommandEventsByThreadId.get(threadId))
    ? runtime.recentCommandEventsByThreadId.get(threadId)
    : [];
  const next = current.filter((item) => item?.id !== normalizedEvent.id);
  next.push(normalizedEvent);
  next.sort((left, right) => Number(left?.updatedAt || 0) - Number(right?.updatedAt || 0));
  runtime.recentCommandEventsByThreadId.set(threadId, next.slice(-8));
}

function resolveThreadCommandHistory(runtime, threadId) {
  if (!threadId) {
    return [];
  }
  const history = runtime.recentCommandEventsByThreadId.get(threadId);
  return Array.isArray(history) ? history.slice() : [];
}

function clearThreadTaskSummary(runtime, threadId) {
  if (!threadId) {
    return;
  }
  runtime.threadTaskSummaryByThreadId.delete(threadId);
}

function setPendingBindingContext(runtime, bindingKey, normalized) {
  if (!bindingKey || !normalized) {
    return;
  }
  setBoundedMapEntry(
    runtime,
    runtime.pendingChatContextByBindingKey,
    bindingKey,
    normalized,
    MAX_PENDING_BINDING_CONTEXT_ENTRIES
  );
}

function setPendingThreadContext(runtime, threadId, normalized) {
  if (!threadId || !normalized) {
    return;
  }
  setBoundedMapEntry(
    runtime,
    runtime.pendingChatContextByThreadId,
    threadId,
    normalized,
    MAX_PENDING_THREAD_CONTEXT_ENTRIES
  );
  setBoundedMapEntry(
    runtime,
    runtime.lastChatContextByThreadId,
    threadId,
    normalized,
    MAX_THREAD_CONTEXT_CACHE_ENTRIES
  );
  runtime.sessionStore.setThreadNotificationContext(threadId, normalized);
}

function setReplyCardEntry(runtime, runKey, entry) {
  if (!runKey || !entry) {
    return;
  }
  if (runtime.replyCardByRunKey.has(runKey)) {
    runtime.replyCardByRunKey.delete(runKey);
  }
  runtime.replyCardByRunKey.set(runKey, entry);
  while (runtime.replyCardByRunKey.size > MAX_REPLY_CARD_ENTRIES) {
    const oldestRunKey = runtime.replyCardByRunKey.keys().next().value;
    if (!oldestRunKey) {
      break;
    }
    const oldestEntry = runtime.replyCardByRunKey.get(oldestRunKey) || null;
    runtime.disposeReplyRunState(oldestRunKey, oldestEntry?.threadId || "");
  }
}

function setCurrentRunKeyForThread(runtime, threadId, runKey) {
  if (!threadId || !runKey) {
    return;
  }
  setBoundedMapEntry(
    runtime,
    runtime.currentRunKeyByThreadId,
    threadId,
    runKey,
    MAX_THREAD_CONTEXT_CACHE_ENTRIES
  );
}

function setBoundedMapEntry(runtime, map, key, value, limit) {
  if (!map || !key) {
    return;
  }
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > limit) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) {
      break;
    }
    map.delete(oldestKey);
  }
}

function resolveBindingKey(runtime, normalized) {
  if (!runtime?.sessionStore || !normalized) {
    return "";
  }

  const preferredBindingKey = runtime.sessionStore.buildBindingKey(normalized);
  if (!preferredBindingKey) {
    return "";
  }
  if (runtime.sessionStore.getBinding(preferredBindingKey)) {
    return preferredBindingKey;
  }

  const threadBindingKey = runtime.sessionStore.buildThreadBindingKey(normalized);
  const senderBindingKey = runtime.sessionStore.buildSenderBindingKey(normalized);
  const chatBindingKey = runtime.sessionStore.buildChatBindingKey(normalized);

  if (!threadBindingKey || preferredBindingKey !== threadBindingKey) {
    if (runtime.sessionStore.getBinding(chatBindingKey)) {
      return chatBindingKey;
    }
    return preferredBindingKey;
  }

  const senderBinding = runtime.sessionStore.getBinding(senderBindingKey);
  if (senderBinding) {
    migrateBindingToThreadScope(runtime, normalized, {
      sourceBindingKey: senderBindingKey,
      sourceLabel: "sender",
      targetBindingKey: threadBindingKey,
    });
    return threadBindingKey;
  }

  const chatBinding = runtime.sessionStore.getBinding(chatBindingKey);
  if (chatBinding) {
    migrateBindingToThreadScope(runtime, normalized, {
      sourceBindingKey: chatBindingKey,
      sourceLabel: "chat",
      targetBindingKey: threadBindingKey,
    });
    return threadBindingKey;
  }

  return preferredBindingKey;
}

function resolveBindingKeyForThread(runtime, threadId) {
  if (!threadId) {
    return "";
  }

  const fromMap = runtime.bindingKeyByThreadId.get(threadId) || "";
  if (fromMap) {
    return fromMap;
  }

  const context = runtime.pendingChatContextByThreadId.get(threadId);
  if (!context) {
    return "";
  }

  const resolved = resolveBindingKey(runtime, context);
  setThreadBindingKey(runtime, threadId, resolved);
  return resolved;
}

function resolveWorkspaceRootForThread(runtime, threadId) {
  if (!threadId) {
    return "";
  }

  const fromMap = runtime.workspaceRootByThreadId.get(threadId) || "";
  if (fromMap) {
    return fromMap;
  }

  const bindingKey = resolveBindingKeyForThread(runtime, threadId);
  const workspaceRoot = resolveWorkspaceRootForBinding(runtime, bindingKey);
  if (workspaceRoot) {
    setThreadWorkspaceRoot(runtime, threadId, workspaceRoot);
    if (bindingKey) {
      setThreadBindingKey(runtime, threadId, bindingKey);
    }
    return workspaceRoot;
  }

  const storedBinding = runtime.sessionStore.resolveWorkspaceBindingByThreadId(threadId);
  if (!storedBinding?.workspaceRoot) {
    return "";
  }
  setThreadWorkspaceRoot(runtime, threadId, storedBinding.workspaceRoot);
  if (storedBinding.bindingKey) {
    setThreadBindingKey(runtime, threadId, storedBinding.bindingKey);
  }
  return storedBinding.workspaceRoot;
}

function resolveLastChatContext(runtime, threadId) {
  if (!threadId) {
    return null;
  }
  const liveContext = runtime.pendingChatContextByThreadId.get(threadId)
    || runtime.lastChatContextByThreadId.get(threadId)
    || null;
  if (liveContext) {
    return liveContext;
  }

  const storedContext = runtime.sessionStore.getThreadNotificationContext(threadId);
  if (!storedContext) {
    return null;
  }
  setBoundedMapEntry(
    runtime,
    runtime.lastChatContextByThreadId,
    threadId,
    storedContext,
    MAX_THREAD_CONTEXT_CACHE_ENTRIES
  );
  return storedContext;
}

function deletePendingApprovalEntriesForThread(runtime, threadId) {
  if (!threadId) {
    return;
  }

  runtime.pendingApprovalByThreadId.delete(threadId);
  if (!(runtime.pendingApprovalByRequestKey instanceof Map)) {
    return;
  }

  for (const [requestKey, approval] of runtime.pendingApprovalByRequestKey.entries()) {
    if (approval?.threadId === threadId || requestKey.startsWith(`${threadId}:`)) {
      runtime.pendingApprovalByRequestKey.delete(requestKey);
    }
  }
}

function cleanupThreadRuntimeState(runtime, threadId) {
  if (!threadId) {
    return;
  }

  deletePendingApprovalEntriesForThread(runtime, threadId);
  runtime.activeTurnIdByThreadId.delete(threadId);
  runtime.pendingChatContextByThreadId.delete(threadId);
  runtime.bindingKeyByThreadId.delete(threadId);
  runtime.workspaceRootByThreadId.delete(threadId);
  runtime.lastAssistantPreviewByThreadId.delete(threadId);
  runtime.lastAssistantTextByThreadId?.delete?.(threadId);

  for (const [runKey, entry] of runtime.replyCardByRunKey.entries()) {
    if (entry?.threadId === threadId) {
      runtime.disposeReplyRunState(runKey, threadId);
    }
  }
}

function pruneRuntimeMapSizes(runtime) {
  pruneMapToLimit(runtime.activeTurnIdByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.lastChatContextByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.pendingApprovalByRequestKey, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.bindingKeyByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.currentRunKeyByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.workspaceRootByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.parentThreadIdByThreadId, MAX_PARENT_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.threadTitleByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.threadTaskSummaryByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.lastAssistantPreviewByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.lastAssistantTextByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.lastTurnStateByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.lastAssistantMessageIdByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
  pruneMapToLimit(runtime.recentCommandEventsByThreadId, MAX_THREAD_CONTEXT_CACHE_ENTRIES);
}

function pruneMapToLimit(map, limit) {
  if (!map || map.size <= limit) {
    return;
  }
  while (map.size > limit) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) {
      break;
    }
    map.delete(oldestKey);
  }
}

function normalizeThreadText(value, maxLength) {
  const normalized = String(repairPotentialMojibake(value) || "").replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  const chars = Array.from(normalized);
  if (!Number.isFinite(maxLength) || maxLength <= 0 || chars.length <= maxLength) {
    return normalized;
  }
  return `${chars.slice(0, maxLength).join("")}...`;
}

function migrateBindingToThreadScope(runtime, normalized, {
  sourceBindingKey,
  sourceLabel,
  targetBindingKey,
}) {
  runtime.sessionStore.cloneBinding(sourceBindingKey, targetBindingKey, {
    workspaceId: normalized.workspaceId,
    chatId: normalized.chatId,
    threadKey: normalized.threadKey,
    senderId: normalized.senderId,
  });
  console.log(
    `[codex-im] migrated ${sourceLabel} binding to thread scope chat=${normalized.chatId || "-"} `
    + `thread=${normalized.threadKey || "-"}`
  );
}

module.exports = {
  clearThreadTaskSummary,
  cleanupThreadRuntimeState,
  pruneRuntimeMapSizes,
  recordThreadCommandEvent,
  resolveBindingKey,
  resolveThreadIdForBinding,
  resolveThreadCommandHistory,
  resolveThreadParentThreadId,
  resolveThreadTaskSummary,
  resolveThreadTitle,
  resolveLastChatContext,
  resolveWorkspaceRootForBinding,
  resolveWorkspaceRootForThread,
  setCurrentRunKeyForThread,
  setPendingBindingContext,
  setPendingThreadContext,
  setReplyCardEntry,
  setThreadBindingKey,
  setThreadParentThreadId,
  setThreadTaskSummary,
  setThreadTitle,
  setThreadWorkspaceRoot,
};
