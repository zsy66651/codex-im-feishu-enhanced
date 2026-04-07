const codexMessageUtils = require("../../infra/codex/message-utils");
const messageNormalizers = require("../message/normalizers");
const reactionRepo = require("../../infra/feishu/reaction-repo");
const { formatFailureText } = require("../../shared/error-text");
const {
  buildApprovalCard,
  buildApprovalResolvedCard,
  buildAssistantReplyCard,
  buildCardResponse,
  buildInfoCard,
  mergeReplyText,
} = require("./builders");

const REPLY_CARD_STREAMING_FLUSH_DELAY_MS = 800;

async function sendInfoCardMessage(runtime, { chatId, text, replyToMessageId = "", replyInThread = false, kind = "info" }) {
  if (!chatId || !text) {
    return null;
  }

  return sendInteractiveCard(runtime, {
    chatId,
    replyToMessageId,
    replyInThread,
    card: buildInfoCard(text, { kind }),
  });
}

async function sendFeedbackByContext(runtime, normalized, { text, kind = "info", replyToMessageId = "" } = {}) {
  if (!normalized?.chatId || !text) {
    return null;
  }
  return sendInfoCardMessage(runtime, {
    chatId: normalized.chatId,
    replyToMessageId: replyToMessageId || normalized.messageId || "",
    text,
    kind,
  });
}

async function sendInteractiveApprovalCard(runtime, { chatId, approval, replyToMessageId = "", replyInThread = false }) {
  if (!chatId || !approval) {
    return null;
  }

  return sendInteractiveCard(runtime, {
    chatId,
    replyToMessageId,
    replyInThread,
    card: buildApprovalCard(approval),
  });
}

async function updateInteractiveCard(runtime, { messageId, approval }) {
  if (!messageId || !approval) {
    return null;
  }
  return patchInteractiveCard(runtime, {
    messageId,
    card: buildApprovalResolvedCard(approval),
  });
}

async function sendInteractiveCard(runtime, { chatId, card, replyToMessageId = "", replyInThread = false }) {
  if (!chatId || !card) {
    return null;
  }
  return runtime.requireFeishuAdapter().sendInteractiveCard({
    chatId,
    card,
    replyToMessageId,
    replyInThread,
  });
}

async function patchInteractiveCard(runtime, { messageId, card }) {
  if (!messageId || !card) {
    return null;
  }
  return runtime.requireFeishuAdapter().patchInteractiveCard({ messageId, card });
}

async function handleCardAction(runtime, data) {
  const action = messageNormalizers.extractCardAction(data);
  console.log(
    `[codex-im] card callback kind=${action?.kind || "-"} action=${action?.action || "-"} `
    + `thread=${action?.threadId || "-"} request=${action?.requestId || "-"} selected=${action?.selectedValue || "-"}`
  );
  if (!action) {
    runCardActionTask(runtime, sendCardActionFeedback(runtime, data, "无法识别卡片操作。", "error"));
    return buildCardResponse({});
  }

  if (action.kind === "approval") {
    runCardActionTask(runtime, runtime.handleApprovalCardActionAsync(action, data));
    return buildCardResponse({});
  }

  let normalized = messageNormalizers.normalizeCardActionContext(data, runtime.config);
  if (!normalized) {
    runCardActionTask(runtime, sendCardActionFeedback(runtime, data, "无法解析当前卡片上下文。", "error"));
    return buildCardResponse({});
  }

  normalized = restoreCardActionThreadContext(runtime, action, normalized);

  try {
    const handled = runtime.dispatchCardAction(action, normalized);
    if (handled) {
      return handled;
    }
  } catch (error) {
    runCardActionTask(
      runtime,
      sendCardActionFeedbackByContext(runtime, normalized, formatFailureText("处理失败", error), "error")
    );
    return buildCardResponse({});
  }

  runCardActionTask(runtime, sendCardActionFeedbackByContext(runtime, normalized, "未支持的卡片操作。", "error"));
  return buildCardResponse({});
}

function queueCardActionWithFeedback(runtime, normalized, feedbackText, task) {
  runCardActionTask(runtime, (async () => {
    await sendCardActionFeedbackByContext(runtime, normalized, feedbackText, "progress");
    await task();
  })());
  return buildCardResponse({});
}

function runCardActionTask(runtime, taskPromise) {
  Promise.resolve(taskPromise).catch((error) => {
    console.error(`[codex-im] async card action failed: ${error.message}`);
  });
}

function restoreCardActionThreadContext(runtime, action, normalized) {
  if (!normalized || normalized.threadKey) {
    return normalized;
  }

  const restored = resolveCardActionThreadContext(runtime, action, normalized.messageId);
  if (!restored.threadKey) {
    return normalized;
  }

  console.log(
    `[codex-im] restored card threadKey from ${restored.source} message=${normalized.messageId || "-"}`
  );
  return {
    ...normalized,
    threadKey: restored.threadKey,
  };
}

function resolveCardActionThreadContext(runtime, action, messageId) {
  const fromSubscription = normalizeThreadKey(
    runtime?.workspacePanelCardSubscriptionsByMessageId?.get(messageId)?.actionContext?.threadKey
  );
  if (fromSubscription) {
    return { threadKey: fromSubscription, source: "workspace-panel" };
  }

  const threadId = normalizeThreadKey(action?.threadId);
  if (!threadId) {
    return { threadKey: "", source: "" };
  }

  const fromNotification = normalizeThreadKey(
    runtime?.sessionStore?.getThreadNotificationContext?.(threadId)?.threadKey
  );
  if (fromNotification) {
    return { threadKey: fromNotification, source: "thread-notification" };
  }

  const fromLastChatContext = normalizeThreadKey(
    typeof runtime?.resolveLastChatContext === "function"
      ? runtime.resolveLastChatContext(threadId)?.threadKey
      : ""
  );
  if (fromLastChatContext) {
    return { threadKey: fromLastChatContext, source: "last-chat-context" };
  }

  return { threadKey: "", source: "" };
}

function normalizeThreadKey(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

async function sendCardActionFeedbackByContext(runtime, normalized, text, kind = "info") {
  await sendFeedbackByContext(runtime, normalized, { text, kind });
}

async function sendCardActionFeedback(runtime, data, text, kind = "info") {
  const normalized = messageNormalizers.normalizeCardActionContext(data, runtime.config);
  if (!normalized) {
    return;
  }
  await sendCardActionFeedbackByContext(runtime, normalized, text, kind);
}

async function upsertAssistantReplyCard(
  runtime,
  { threadId, turnId, chatId, text, state, deferFlush = false }
) {
  if (!threadId || !chatId) {
    return;
  }

  const resolvedTurnId = turnId
    || runtime.activeTurnIdByThreadId.get(threadId)
    || codexMessageUtils.extractTurnIdFromRunKey(runtime.currentRunKeyByThreadId.get(threadId) || "")
    || "";
  const preferredRunKey = codexMessageUtils.buildRunKey(threadId, resolvedTurnId);
  let runKey = preferredRunKey;
  let existing = runtime.replyCardByRunKey.get(runKey) || null;

  if (!existing) {
    const currentRunKey = runtime.currentRunKeyByThreadId.get(threadId) || "";
    const currentEntry = runtime.replyCardByRunKey.get(currentRunKey) || null;
    const shouldReuseCurrent = !!(
      currentEntry
      && currentEntry.state !== "completed"
      && currentEntry.state !== "failed"
      && (!resolvedTurnId || !currentEntry.turnId || currentEntry.turnId === resolvedTurnId)
    );
    if (shouldReuseCurrent) {
      runKey = currentRunKey;
      existing = currentEntry;
    }
  }

  if (!existing) {
    existing = {
      messageId: "",
      chatId,
      replyToMessageId: "",
      text: "",
      state: "streaming",
      threadId,
      turnId: resolvedTurnId,
    };
  }

  if (typeof text === "string" && text.trim()) {
    existing.text = mergeReplyText(existing.text, text.trim());
  }
  existing.chatId = chatId;
  existing.replyToMessageId = runtime.resolveLastChatContext(threadId)?.messageId || existing.replyToMessageId || "";
  if (state) {
    existing.state = state;
  }
  if (resolvedTurnId) {
    existing.turnId = resolvedTurnId;
  }

  updateAssistantPreview(runtime, threadId, existing.text, existing.state);
  runtime.setReplyCardEntry(runKey, existing);
  runtime.setCurrentRunKeyForThread(threadId, runKey);

  if (deferFlush && existing.state !== "completed" && existing.state !== "failed" && existing.state !== "cancelled") {
    return;
  }

  const shouldFlushImmediately = existing.state === "completed"
    || existing.state === "failed"
    || existing.state === "cancelled"
    || (!existing.messageId && typeof existing.text === "string" && existing.text.trim());
  await scheduleReplyCardFlush(runtime, runKey, { immediate: shouldFlushImmediately });
}

async function scheduleReplyCardFlush(runtime, runKey, { immediate = false } = {}) {
  const entry = runtime.replyCardByRunKey.get(runKey);
  if (!entry) {
    return;
  }

  if (runtime.replyFlushInFlightByRunKey.has(runKey)) {
    runtime.replyFlushPendingByRunKey.add(runKey);
    return;
  }

  if (immediate) {
    clearReplyFlushTimer(runtime, runKey);
    await runReplyCardFlush(runtime, runKey);
    return;
  }

  if (runtime.replyFlushTimersByRunKey.has(runKey)) {
    return;
  }

  const timer = setTimeout(() => {
    runtime.replyFlushTimersByRunKey.delete(runKey);
    runReplyCardFlush(runtime, runKey).catch((error) => {
      console.error(`[codex-im] failed to flush reply card: ${error.message}`);
    });
  }, REPLY_CARD_STREAMING_FLUSH_DELAY_MS);
  runtime.replyFlushTimersByRunKey.set(runKey, timer);
}

function clearReplyFlushTimer(runtime, runKey) {
  const timer = runtime.replyFlushTimersByRunKey.get(runKey);
  if (!timer) {
    return;
  }
  clearTimeout(timer);
  runtime.replyFlushTimersByRunKey.delete(runKey);
}

async function runReplyCardFlush(runtime, runKey) {
  if (runtime.replyFlushInFlightByRunKey.has(runKey)) {
    runtime.replyFlushPendingByRunKey.add(runKey);
    return;
  }

  runtime.replyFlushInFlightByRunKey.add(runKey);
  try {
    await flushReplyCard(runtime, runKey);
  } finally {
    runtime.replyFlushInFlightByRunKey.delete(runKey);
    if (!runtime.replyFlushPendingByRunKey.delete(runKey) || !runtime.replyCardByRunKey.has(runKey)) {
      return;
    }

    const latestEntry = runtime.replyCardByRunKey.get(runKey) || null;
    const shouldFlushImmediately = isTerminalReplyState(latestEntry?.state);
    scheduleReplyCardFlush(runtime, runKey, { immediate: shouldFlushImmediately }).catch((error) => {
      console.error(`[codex-im] failed to schedule deferred reply card flush: ${error.message}`);
    });
  }
}

async function flushReplyCard(runtime, runKey) {
  const entry = runtime.replyCardByRunKey.get(runKey);
  if (!entry) {
    return;
  }

  if (entry.messageId && !didReplyCardPayloadChange(entry)) {
    if (isTerminalReplyState(entry.state)) {
      runtime.disposeReplyRunState(runKey, entry.threadId);
    }
    return;
  }

  const card = buildAssistantReplyCard({
    text: entry.text,
    state: entry.state,
  });
  const flushedText = entry.text;
  const flushedState = entry.state;

  if (!entry.messageId) {
    console.log(
      `[codex-im] reply_card send thread=${entry.threadId || "-"} run=${runKey || "-"} `
      + `state=${entry.state || "-"} replyTo=${entry.replyToMessageId || "-"} `
      + `textLength=${String(entry.text || "").length}`
    );
    const response = await sendInteractiveCard(runtime, {
      chatId: entry.chatId,
      card,
      replyToMessageId: entry.replyToMessageId,
    });
    entry.messageId = codexMessageUtils.extractCreatedMessageId(response);
    if (!entry.messageId) {
      return;
    }
    runtime.lastAssistantMessageIdByThreadId.set(entry.threadId, entry.messageId);
    markReplyCardFlushed(entry, { text: flushedText, state: flushedState });
    runtime.setReplyCardEntry(runKey, entry);
    runtime.clearPendingReactionForThread(entry.threadId).catch((error) => {
      console.error(`[codex-im] failed to clear pending reaction after first reply card: ${error.message}`);
    });
    if (entry.state === "completed" || entry.state === "failed" || entry.state === "cancelled") {
      runtime.disposeReplyRunState(runKey, entry.threadId);
    }
    return;
  }

  console.log(
    `[codex-im] reply_card patch thread=${entry.threadId || "-"} run=${runKey || "-"} `
    + `message=${entry.messageId || "-"} state=${entry.state || "-"} `
    + `textLength=${String(entry.text || "").length}`
  );
  await patchInteractiveCard(runtime, {
    messageId: entry.messageId,
    card,
  });
  runtime.lastAssistantMessageIdByThreadId.set(entry.threadId, entry.messageId);
  markReplyCardFlushed(entry, { text: flushedText, state: flushedState });
  runtime.setReplyCardEntry(runKey, entry);

  if (entry.state === "completed" || entry.state === "failed" || entry.state === "cancelled") {
    runtime.disposeReplyRunState(runKey, entry.threadId);
  }
}

async function addPendingReaction(runtime, bindingKey, messageId) {
  if (!bindingKey || !messageId) {
    return;
  }

  await clearPendingReactionForBinding(runtime, bindingKey);

  const reaction = await createReaction(runtime, {
    messageId,
    emojiType: "Typing",
  });
  runtime.pendingReactionByBindingKey.set(bindingKey, {
    messageId,
    reactionId: reaction.reactionId,
  });
}

function movePendingReactionToThread(runtime, bindingKey, threadId) {
  if (!bindingKey || !threadId) {
    return;
  }

  const pending = runtime.pendingReactionByBindingKey.get(bindingKey);
  if (!pending) {
    return;
  }
  runtime.pendingReactionByBindingKey.delete(bindingKey);
  runtime.pendingReactionByThreadId.set(threadId, pending);
}

async function clearPendingReactionForBinding(runtime, bindingKey) {
  const pending = runtime.pendingReactionByBindingKey.get(bindingKey);
  if (!pending) {
    return;
  }
  runtime.pendingReactionByBindingKey.delete(bindingKey);
  await deleteReaction(runtime, pending);
}

async function clearPendingReactionForThread(runtime, threadId) {
  if (!threadId) {
    return;
  }
  const pending = runtime.pendingReactionByThreadId.get(threadId);
  if (!pending) {
    return;
  }
  runtime.pendingReactionByThreadId.delete(threadId);
  await deleteReaction(runtime, pending);
}

async function createReaction(runtime, { messageId, emojiType }) {
  return reactionRepo.createReaction(runtime.requireFeishuAdapter(), { messageId, emojiType });
}

async function deleteReaction(runtime, { messageId, reactionId }) {
  await reactionRepo.deleteReaction(runtime.requireFeishuAdapter(), { messageId, reactionId });
}

function disposeReplyRunState(runtime, runKey, threadId) {
  if (runKey) {
    clearReplyFlushTimer(runtime, runKey);
    runtime.replyFlushPendingByRunKey.delete(runKey);
    runtime.replyFlushInFlightByRunKey.delete(runKey);
    runtime.replyCardByRunKey.delete(runKey);
  }
  if (threadId && runtime.currentRunKeyByThreadId.get(threadId) === runKey) {
    runtime.currentRunKeyByThreadId.delete(threadId);
  }
}

function didReplyCardPayloadChange(entry) {
  return entry?.lastFlushedState !== entry?.state || entry?.lastFlushedText !== entry?.text;
}

function markReplyCardFlushed(entry, { text, state } = {}) {
  if (!entry) {
    return;
  }
  entry.lastFlushedState = state;
  entry.lastFlushedText = text;
}

function isTerminalReplyState(state) {
  const normalizedState = String(state || "").trim().toLowerCase();
  return normalizedState === "completed"
    || normalizedState === "failed"
    || normalizedState === "cancelled";
}


function updateAssistantPreview(runtime, threadId, text, state) {
  if (!runtime || !runtime.lastAssistantPreviewByThreadId || !threadId) {
    return;
  }

  const preview = extractAssistantPreview(text)
    || (state === "failed"
      ? "\u6267\u884c\u5931\u8d25"
      : state === "completed"
        ? "\u5df2\u5b8c\u6210"
        : state === "cancelled"
          ? "\u5df2\u505c\u6b62"
          : state === "streaming"
            ? "\u601d\u8003\u4e2d"
            : "");
  if (!preview) {
    return;
  }

  runtime.lastAssistantPreviewByThreadId.set(threadId, preview);
}

function extractAssistantPreview(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return "";
  }

  const lines = normalized
    .split("\n")
    .map((line) => line.replace(/^[#>*\-\d\.\)\s`]+/, "").trim())
    .filter(Boolean);
  if (!lines.length) {
    return "";
  }

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line && line !== "\u601d\u8003\u4e2d" && line !== "\u5df2\u5b8c\u6210") {
      return truncateAssistantPreview(line, 120);
    }
  }

  return truncateAssistantPreview(lines[lines.length - 1], 120);
}

function truncateAssistantPreview(text, maxLength) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return "";
  }

  const chars = Array.from(normalized);
  if (!Number.isFinite(maxLength) || maxLength <= 0 || chars.length <= maxLength) {
    return normalized;
  }
  return `${chars.slice(0, maxLength).join("")}...`;
}

module.exports = {
  addPendingReaction,
  clearPendingReactionForBinding,
  clearPendingReactionForThread,
  disposeReplyRunState,
  handleCardAction,
  movePendingReactionToThread,
  patchInteractiveCard,
  queueCardActionWithFeedback,
  runCardActionTask,
  sendCardActionFeedback,
  sendCardActionFeedbackByContext,
  sendInfoCardMessage,
  sendInteractiveApprovalCard,
  sendInteractiveCard,
  updateInteractiveCard,
  upsertAssistantReplyCard,
};
