const fs = require("fs");
const path = require("path");
const codexMessageUtils = require("../infra/codex/message-utils");
const { formatFailureText } = require("../shared/error-text");
const { normalizeWorkspacePath } = require("../shared/workspace-paths");

const EXTERNAL_COMPLETION_MONITOR_INTERVAL_MS = 5000;
const EXTERNAL_COMPLETION_SCAN_FILE_LIMIT = 160;
const EXTERNAL_COMPLETION_READ_MAX_BYTES = 256 * 1024;
const EXTERNAL_COMPLETION_SIGNATURE_LIMIT = 512;
const EXTERNAL_CHILD_COMPLETION_SIGNATURE_LIMIT = 4096;

async function handleStopCommand(runtime, normalized) {
  const bindingKey = runtime.resolveBindingKey(normalized);
  const workspaceRoot = runtime.resolveWorkspaceRootForBinding(bindingKey);
  const threadId = workspaceRoot ? runtime.resolveThreadIdForBinding(bindingKey, workspaceRoot) : null;
  const turnId = threadId ? runtime.activeTurnIdByThreadId.get(threadId) || null : null;

  if (!threadId) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "当前会话还没有可停止的运行任务。",
    });
    return;
  }

  try {
    await sendTurnInterruptRequest(runtime, { threadId, turnId });
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: "已发送停止请求。",
    });
  } catch (error) {
    await runtime.sendInfoCardMessage({
      chatId: normalized.chatId,
      replyToMessageId: normalized.messageId,
      text: formatFailureText("停止失败", error),
    });
  }
}

async function sendTurnInterruptRequest(runtime, { threadId, turnId }) {
  const params = { threadId };
  if (turnId) {
    params.turnId = turnId;
  }

  try {
    await runtime.codex.sendRequest("turn/interrupt", params);
    return;
  } catch (error) {
    const message = String(error?.message || "");
    if (!/unknown variant `turn\/interrupt`|expected one of/i.test(message)) {
      throw error;
    }
  }

  await runtime.codex.sendRequest("turn/cancel", params);
}

function handleCodexMessage(runtime, message) {
  if (typeof message?.method === "string") {
    console.log(`[codex-im] codex event ${message.method}`);
  }
  codexMessageUtils.trackRunningTurn(runtime.activeTurnIdByThreadId, message);
  codexMessageUtils.trackPendingApproval(runtime.pendingApprovalByThreadId, runtime.pendingApprovalByRequestKey, message);
  codexMessageUtils.trackRunKeyState(runtime.currentRunKeyByThreadId, runtime.activeTurnIdByThreadId, message);
  trackThreadLifecycleState(runtime, message);
  trackThreadMetadata(runtime, message);
  trackCommandExecutionPreview(runtime, message);
  const trackedThreadId = resolveThreadIdFromMessage(message?.params || {});
  runtime.pruneRuntimeMapSizes();
  const outbound = codexMessageUtils.mapCodexMessageToImEvent(message);
  trackAssistantPreview(runtime, trackedThreadId, outbound);
  if (trackedThreadId && typeof runtime.scheduleWorkspacePanelRefresh === "function") {
    const workspaceRoot = runtime.resolveWorkspaceRootForThread(trackedThreadId);
    if (workspaceRoot) {
      runtime.scheduleWorkspacePanelRefresh(workspaceRoot);
    }
  }
  if (!outbound) {
    return;
  }

  const threadId = outbound.payload?.threadId || trackedThreadId || "";
  if (!outbound.payload.turnId) {
    outbound.payload.turnId = runtime.activeTurnIdByThreadId.get(threadId) || "";
  }
  const context = runtime.resolveLastChatContext(threadId);
  if (context) {
    outbound.payload.chatId = context.chatId;
    outbound.payload.threadKey = context.threadKey;
  }

  if (codexMessageUtils.eventShouldClearPendingReaction(outbound)) {
    runtime.clearPendingReactionForThread(threadId).catch((error) => {
      console.error(`[codex-im] failed to clear pending reaction: ${error.message}`);
    });
  }

  const shouldCleanupThreadState = isTerminalTurnMessage(message);
  runtime.deliverToFeishu(outbound)
    .catch((error) => {
      console.error(`[codex-im] failed to deliver Feishu message: ${error.message}`);
    })
    .finally(() => {
      if (!shouldCleanupThreadState || !threadId) {
        return;
      }
      runtime.clearPendingReactionForThread(threadId).catch((error) => {
        console.error(`[codex-im] failed to clear pending reaction: ${error.message}`);
      });
      runtime.cleanupThreadRuntimeState(threadId);
    });
}

async function deliverToFeishu(runtime, event) {
  if (event.type === "im.agent_reply") {
    await runtime.upsertAssistantReplyCard({
      threadId: event.payload.threadId,
      turnId: event.payload.turnId,
      chatId: event.payload.chatId,
      text: event.payload.text,
      state: "streaming",
      deferFlush: !runtime.config.feishuStreamingOutput,
    });
    return;
  }

  if (event.type === "im.run_state") {
    console.log(
      `[codex-im] run_state thread=${event.payload.threadId || "-"} `
      + `turn=${event.payload.turnId || "-"} state=${event.payload.state || "-"} `
      + `chat=${event.payload.chatId || "-"}`
    );
    if (event.payload.state === "streaming") {
      if (!runtime.config.feishuStreamingOutput) {
        return;
      }
      await runtime.upsertAssistantReplyCard({
        threadId: event.payload.threadId,
        turnId: event.payload.turnId,
        chatId: event.payload.chatId,
        state: "streaming",
      });
    } else if (event.payload.state === "completed") {
      try {
        await runtime.upsertAssistantReplyCard({
          threadId: event.payload.threadId,
          turnId: event.payload.turnId,
          chatId: event.payload.chatId,
          state: "completed",
        });
      } catch (error) {
        console.error(`[codex-im] failed to update reply card before completion notice: ${error.message}`);
      }
      if (typeof runtime.persistIdeaCaptureCompletion === "function") {
        try {
          await runtime.persistIdeaCaptureCompletion({
            threadId: event.payload.threadId,
            turnId: event.payload.turnId,
          });
        } catch (error) {
          console.error(`[codex-im] failed to persist idea capture: ${error.message}`);
        }
      }
      await notifyTurnCompleted(runtime, event.payload);
    } else if (event.payload.state === "failed") {
      await runtime.upsertAssistantReplyCard({
        threadId: event.payload.threadId,
        turnId: event.payload.turnId,
        chatId: event.payload.chatId,
        text: event.payload.text || "执行失败",
        state: "failed",
      });
    } else if (event.payload.state === "cancelled") {
      await runtime.upsertAssistantReplyCard({
        threadId: event.payload.threadId,
        turnId: event.payload.turnId,
        chatId: event.payload.chatId,
        text: event.payload.text || "已停止",
        state: "cancelled",
      });
    }
    return;
  }

  if (event.type === "im.approval_request") {
    const approval = runtime.pendingApprovalByThreadId.get(event.payload.threadId);
    if (!approval) {
      return;
    }
    const autoApproved = await runtime.tryAutoApproveRequest(event.payload.threadId, approval);
    if (autoApproved) {
      return;
    }
    const notificationContext = await resolveThreadNotificationContext(runtime, event.payload.threadId);
    approval.threadTitle = runtime.resolveThreadTitle(event.payload.threadId);
    approval.chatId = event.payload.chatId || notificationContext.chatId || approval.chatId || "";
    approval.replyToMessageId = notificationContext.replyToMessageId || approval.replyToMessageId || "";
    if (!approval.chatId) {
      return;
    }
    try {
      const response = await runtime.sendInteractiveApprovalCard({
        chatId: approval.chatId,
        approval,
        replyToMessageId: "",
      });
      const messageId = codexMessageUtils.extractCreatedMessageId(response);
      if (messageId) {
        approval.cardMessageId = messageId;
      }
    } catch (error) {
      console.error(`[codex-im] failed to send approval card: ${error.message}`);
      await runtime.sendInfoCardMessage({
        chatId: approval.chatId,
        replyToMessageId: "",
        text: buildApprovalFallbackText(approval),
        kind: "error",
      }).catch((fallbackError) => {
        console.error(`[codex-im] failed to send approval fallback: ${fallbackError.message}`);
      });
    }
  }
}

function buildApprovalFallbackText(approval) {
  return [
    "授权卡片发送失败，请改用命令处理当前授权。",
    approval?.threadTitle ? `线程：${approval.threadTitle}` : "",
    approval?.reason ? `原因：${approval.reason}` : "",
    "可用命令：/codex approve 或 /codex reject",
  ].filter(Boolean).join("\n");
}

async function notifyTurnCompleted(runtime, payload) {
  if (!runtime.config.feishuCompletionNotify) {
    return false;
  }

  const threadId = payload?.threadId || "";
  const parentThreadId = resolveThreadParentThreadId(runtime, threadId, payload);
  if (parentThreadId) {
    console.log(
      `[codex-im] skip completion notice for child thread=${threadId || "-"} `
      + `parent=${parentThreadId}`
    );
    return false;
  }
  const notificationContext = await resolveThreadNotificationContext(runtime, threadId);
  const chatId = payload?.chatId || notificationContext.chatId || "";
  const replyToMessageId = notificationContext.replyToMessageId || "";
  const replyInThread = Boolean(notificationContext.threadKey);
  if (!chatId) {
    console.warn(`[codex-im] skip completion notice: missing chatId for thread ${threadId || "-"}`);
    return false;
  }

  const workspaceRoot = normalizeWorkspacePath(
    typeof runtime?.resolveWorkspaceRootForThread === "function"
      ? runtime.resolveWorkspaceRootForThread(threadId)
      : ""
  );
  if (workspaceRoot) {
    trackWorkspaceNotificationBinding(runtime, {
      chatId,
      threadId,
      workspaceRoot,
    });
  }

  const threadTitle = runtime.resolveThreadTitle(threadId) || threadId || "\u672a\u547d\u540d\u7ebf\u7a0b";
  const prompt = await resolveCompletionPrompt(runtime, threadId);
  const summary = resolveThreadOutcomeSummary(runtime, threadId);
  if (summary && typeof runtime?.setThreadTaskSummary === "function") {
    runtime.setThreadTaskSummary(threadId, summary);
  }
  const card = runtime.buildCompletionNoticeCard({
    threadId,
    threadTitle,
    prompt,
    summary,
    actionContext: notificationContext.threadKey
      ? { threadKey: notificationContext.threadKey }
      : null,
  });

  try {
    await runtime.sendInteractiveCard({
      chatId,
      replyToMessageId,
      replyInThread,
      card,
    });
    console.log(`[codex-im] completion notice sent thread=${threadId || "-"} target=${replyToMessageId ? "reply" : "chat"}`);
    markCompletionTurnNotified(runtime, threadId, payload?.turnId || "");
    return true;
  } catch (error) {
    console.error(`[codex-im] failed to send completion notice card: ${error.message}`);
    await runtime.sendInfoCardMessage({
      chatId,
      replyToMessageId,
      replyInThread,
      kind: "success",
      text: [
        `\u7ebf\u7a0b\uff1a${threadTitle}`,
        "\u4efb\u52a1\u5df2\u5b8c\u6210\u3002",
        summary ? `\u7ed3\u679c\u6982\u89c8\uff1a${summary}` : "",
        "\u82e5\u672a\u770b\u5230\u7ed3\u679c\u5361\u7247\uff0c\u53ef\u53d1\u9001 /codex message \u67e5\u770b\u7ed3\u679c\u3002",
      ].filter(Boolean).join("\n"),
    }).catch((fallbackError) => {
      console.error(`[codex-im] failed to send completion notice fallback: ${fallbackError.message}`);
    });
    markCompletionTurnNotified(runtime, threadId, payload?.turnId || "");
    return true;
  }
}
function isTerminalTurnMessage(message) {
  const method = typeof message?.method === "string" ? message.method : "";
  return method === "turn/completed" || method === "turn/failed" || method === "turn/cancelled";
}

function trackThreadLifecycleState(runtime, message) {
  const method = typeof message?.method === "string" ? message.method : "";
  const params = message?.params || {};
  const threadId = resolveThreadIdFromMessage(params);
  if (!threadId) {
    return;
  }

  if (method === "turn/started" || method === "turn/start") {
    runtime.lastTurnStateByThreadId.set(threadId, "running");
    return;
  }

  if (method === "turn/failed") {
    runtime.lastTurnStateByThreadId.set(threadId, "failed");
    return;
  }

  if (method === "turn/cancelled") {
    runtime.lastTurnStateByThreadId.set(threadId, "cancelled");
    return;
  }

  if (method === "turn/completed") {
    const turnStatus = String(params?.turn?.status || "").trim().toLowerCase();
    if (turnStatus === "failed" || params?.turn?.error || params?.error) {
      runtime.lastTurnStateByThreadId.set(threadId, "failed");
      return;
    }
    if (turnStatus === "interrupted" || turnStatus === "cancelled") {
      runtime.lastTurnStateByThreadId.set(threadId, "cancelled");
      return;
    }
    runtime.lastTurnStateByThreadId.set(threadId, "completed");
  }
}

function trackThreadMetadata(runtime, message) {
  const params = message?.params || {};
  const threadId = resolveThreadIdFromMessage(params);
  if (!threadId) {
    return;
  }

  const workspaceRoot = normalizeWorkspacePath(
    params?.thread?.cwd
    || params?.cwd
    || params?.thread?.workspaceRoot
    || ""
  );
  if (workspaceRoot && typeof runtime?.setThreadWorkspaceRoot === "function") {
    runtime.setThreadWorkspaceRoot(threadId, workspaceRoot);
  }

  const parentThreadId = resolveParentThreadIdFromPayload(params);
  if (parentThreadId && typeof runtime?.setThreadParentThreadId === "function") {
    runtime.setThreadParentThreadId(threadId, parentThreadId);
  }

  const title = String(
    params?.thread?.name
    || params?.thread?.title
    || params?.thread?.preview
    || ""
  ).trim();
  if (title && typeof runtime?.setThreadTitle === "function") {
    runtime.setThreadTitle(threadId, title);
  }
}

function trackCommandExecutionPreview(runtime, message) {
  if (!runtime?.lastAssistantPreviewByThreadId || typeof runtime.recordThreadCommandEvent !== "function") {
    return;
  }

  const method = typeof message?.method === "string" ? message.method : "";
  if (method !== "item/started" && method !== "item/completed") {
    return;
  }

  const params = message?.params || {};
  const item = params?.item || {};
  if (String(item?.type || "").trim().toLowerCase() !== "commandexecution") {
    return;
  }

  const threadId = resolveThreadIdFromMessage(params);
  if (!threadId) {
    return;
  }

  const command = summarizeCommandExecution(item?.command || item?.commandActions?.[0]?.command || "");
  const status = String(item?.status || "").trim().toLowerCase();
  const exitCode = item?.exitCode;
  const output = String(item?.aggregatedOutput || "").trim();
  runtime.recordThreadCommandEvent(threadId, {
    id: typeof item?.id === "string" ? item.id : "",
    status,
    command: item?.command || item?.commandActions?.[0]?.command || "",
    output,
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    updatedAt: Date.now(),
  });

  if (method === "item/started" || status === "inprogress") {
    runtime.lastAssistantPreviewByThreadId.set(threadId, command ? `客户端进程：运行中 ${command}` : "客户端进程：运行中");
    return;
  }

  if (status === "completed" && Number.isInteger(exitCode) && exitCode !== 0) {
    const preview = command ? `客户端进程：失败 ${command}` : "客户端进程：失败";
    runtime.lastAssistantPreviewByThreadId.set(threadId, preview);
    syncThreadTaskSummary(runtime, threadId, preview);
    return;
  }

  const preview = command ? `客户端进程：已完成 ${command}` : "客户端进程：已完成";
  runtime.lastAssistantPreviewByThreadId.set(threadId, preview);
  syncThreadTaskSummary(runtime, threadId, preview);
}

function trackAssistantPreview(runtime, threadId, outbound) {
  if (!runtime?.lastAssistantPreviewByThreadId || !threadId || outbound?.type !== "im.agent_reply") {
    return;
  }
  const fullText = String(outbound?.payload?.text || "").replace(/\r\n/g, "\n").trim();
  if (runtime?.lastAssistantTextByThreadId && fullText) {
    runtime.lastAssistantTextByThreadId.set(threadId, fullText);
  }
  const preview = extractAssistantPreviewSnippet(outbound?.payload?.text || "");
  if (!preview) {
    return;
  }
  runtime.lastAssistantPreviewByThreadId.set(threadId, preview);
  syncThreadTaskSummary(runtime, threadId, preview);
}

function resolveThreadOutcomeSummary(runtime, threadId) {
  const assistantPreview = normalizeOutcomeSummary(
    runtime?.lastAssistantPreviewByThreadId?.get?.(threadId) || ""
  );
  if (assistantPreview) {
    return assistantPreview;
  }

  const commandSummary = summarizeLatestCommandOutcome(
    typeof runtime?.resolveThreadCommandHistory === "function"
      ? runtime.resolveThreadCommandHistory(threadId)
      : []
  );
  if (commandSummary) {
    return commandSummary;
  }

  return normalizeOutcomeSummary(
    typeof runtime?.resolveThreadTaskSummary === "function"
      ? runtime.resolveThreadTaskSummary(threadId)
      : ""
  );
}

async function resolveCompletionPrompt(runtime, threadId) {
  const contextPrompt = normalizeCompletionPrompt(
    typeof runtime?.resolveLastChatContext === "function"
      ? runtime.resolveLastChatContext(threadId)?.text
      : ""
  );
  if (contextPrompt) {
    return contextPrompt;
  }

  if (typeof runtime?.codex?.resumeThread !== "function") {
    return "";
  }

  try {
    const response = await runtime.codex.resumeThread({ threadId });
    return normalizeCompletionPrompt(
      codexMessageUtils.extractLatestUserMessageFromResumeResponse(response)
    );
  } catch (error) {
    console.warn(
      `[codex-im] failed to resolve completion prompt for thread=${threadId || "-"}: ${error.message}`
    );
    return "";
  }
}

function normalizeCompletionPrompt(value) {
  const normalized = String(value || "").replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  const chars = Array.from(normalized);
  if (chars.length <= 160) {
    return normalized;
  }
  return `${chars.slice(0, 160).join("")}...`;
}

function syncThreadTaskSummary(runtime, threadId, summary) {
  if (!threadId || typeof runtime?.setThreadTaskSummary !== "function") {
    return;
  }
  const normalizedSummary = normalizeOutcomeSummary(summary);
  if (!normalizedSummary) {
    return;
  }
  runtime.setThreadTaskSummary(threadId, normalizedSummary);
}

function normalizeOutcomeSummary(value) {
  const normalized = String(value || "").replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }

  if (
    normalized === "思考中"
    || normalized === "已完成"
    || normalized === "已停止"
    || normalized === "执行失败"
    || normalized === "客户端进程：运行中"
  ) {
    return "";
  }

  const chars = Array.from(normalized);
  if (chars.length <= 120) {
    return normalized;
  }
  return `${chars.slice(0, 120).join("")}...`;
}

function summarizeLatestCommandOutcome(history) {
  if (!Array.isArray(history) || history.length === 0) {
    return "";
  }

  const latest = history
    .slice()
    .sort((left, right) => Number(right?.updatedAt || 0) - Number(left?.updatedAt || 0))[0];
  if (!latest) {
    return "";
  }

  const command = summarizeCommandExecution(latest.command || "");
  const output = normalizeOutcomeSummary(latest.output || "");
  const status = String(latest.status || "").trim().toLowerCase();

  if ((status === "completed" || status === "failed") && Number.isInteger(latest.exitCode) && latest.exitCode !== 0) {
    return normalizeOutcomeSummary(
      output
        ? `客户端进程失败（退出码 ${latest.exitCode}）：${output}`
        : command
          ? `客户端进程失败（退出码 ${latest.exitCode}）：${command}`
          : `客户端进程失败（退出码 ${latest.exitCode}）`
    );
  }

  if (status === "completed") {
    return normalizeOutcomeSummary(
      output
        ? `客户端进程已完成：${output}`
        : command
          ? `客户端进程已完成：${command}`
          : "客户端进程已完成"
    );
  }

  return "";
}

function extractAssistantPreviewSnippet(text) {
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

  const previewLines = [...lines];
  while (previewLines.length > 1 && previewLines[0].length <= 6) {
    previewLines.shift();
  }
  return truncateAssistantPreview(previewLines.join(" "), 120);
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
    if (line && line !== "思考中" && line !== "已完成") {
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

function summarizeCommandExecution(command) {
  const normalized = String(command || "").replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  const chars = Array.from(normalized);
  if (chars.length <= 80) {
    return normalized;
  }
  return `${chars.slice(0, 80).join("")}...`;
}

function resolveThreadIdFromMessage(params) {
  const candidates = [
    params?.threadId,
    params?.thread?.id,
    params?.turn?.threadId,
    params?.item?.threadId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "";
}

function resolveParentThreadIdFromPayload(value) {
  const directCandidates = [
    value?.parentThreadId,
    value?.parent_thread_id,
    value?.thread?.parentThreadId,
    value?.thread?.parent_thread_id,
    value?.source?.subagent?.thread_spawn?.parentThreadId,
    value?.source?.subagent?.thread_spawn?.parent_thread_id,
    value?.thread?.source?.subagent?.thread_spawn?.parentThreadId,
    value?.thread?.source?.subagent?.thread_spawn?.parent_thread_id,
  ];
  for (const candidate of directCandidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  if (!hasSubagentThreadMarker(value)) {
    return "";
  }

  const forkCandidates = [
    value?.forkedFromId,
    value?.forked_from_id,
    value?.thread?.forkedFromId,
    value?.thread?.forked_from_id,
  ];
  for (const candidate of forkCandidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "";
}

function hasSubagentThreadMarker(value) {
  return Boolean(
    value?.agentRole
    || value?.agent_role
    || value?.agentNickname
    || value?.agent_nickname
    || value?.source?.subagent
    || value?.thread?.agentRole
    || value?.thread?.agent_role
    || value?.thread?.agentNickname
    || value?.thread?.agent_nickname
    || value?.thread?.source?.subagent
  );
}

function resolveThreadParentThreadId(runtime, threadId, payload = null) {
  const payloadParentThreadId = resolveParentThreadIdFromPayload(payload);
  if (payloadParentThreadId && typeof runtime?.setThreadParentThreadId === "function") {
    runtime.setThreadParentThreadId(threadId, payloadParentThreadId);
  }
  if (payloadParentThreadId) {
    return payloadParentThreadId;
  }
  if (typeof runtime?.resolveThreadParentThreadId === "function") {
    return runtime.resolveThreadParentThreadId(threadId);
  }
  return runtime?.parentThreadIdByThreadId?.get?.(threadId) || "";
}

async function resolveThreadNotificationContext(runtime, threadId) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  const chatContext = runtime.resolveLastChatContext(normalizedThreadId) || {};
  const replyCardMessageId = runtime.lastAssistantMessageIdByThreadId.get(normalizedThreadId) || "";
  const fallbackContext = chatContext.chatId
    ? null
    : await resolveWorkspaceBindingNotificationContext(runtime, normalizedThreadId);

  if (!chatContext.chatId && fallbackContext?.chatId) {
    console.log(
      `[codex-im] resolved notification fallback thread=${normalizedThreadId || "-"} `
      + `chat=${fallbackContext.chatId || "-"} source=${fallbackContext.source || "-"}`
    );
  }

  return {
    chatId: chatContext.chatId || fallbackContext?.chatId || "",
    replyToMessageId: replyCardMessageId || chatContext.messageId || "",
    threadKey: chatContext.threadKey || fallbackContext?.threadKey || "",
  };
}

async function resolveWorkspaceBindingNotificationContext(runtime, threadId) {
  const runtimeBinding = resolveBindingByKey(
    runtime,
    typeof runtime?.bindingKeyByThreadId?.get === "function"
      ? runtime.bindingKeyByThreadId.get(threadId)
      : ""
  );
  const runtimeBindingContext = buildBindingNotificationContext(runtimeBinding, "runtime-binding");
  if (runtimeBindingContext) {
    return runtimeBindingContext;
  }

  const persistedBinding = runtime?.sessionStore?.resolveWorkspaceBindingByThreadId?.(threadId)?.binding || null;
  const persistedBindingContext = buildBindingNotificationContext(persistedBinding, "thread-binding");
  if (persistedBindingContext) {
    return persistedBindingContext;
  }

  const workspaceRoot = await resolveThreadWorkspaceRoot(runtime, threadId);
  if (!workspaceRoot) {
    return buildDefaultNotificationContext(runtime);
  }

  const preferredBinding = findPreferredBindingForWorkspace(runtime, workspaceRoot, threadId);
  const preferredBindingContext = buildBindingNotificationContext(preferredBinding, "workspace-binding");
  if (preferredBindingContext) {
    return preferredBindingContext;
  }

  return buildDefaultNotificationContext(runtime);
}

async function resolveThreadWorkspaceRoot(runtime, threadId) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalizedThreadId || typeof runtime?.resolveWorkspaceRootForThread !== "function") {
    return "";
  }

  const initialWorkspaceRoot = normalizeWorkspacePath(runtime.resolveWorkspaceRootForThread(normalizedThreadId));
  if (initialWorkspaceRoot) {
    return initialWorkspaceRoot;
  }

  const listedWorkspaceRoot = await resolveWorkspaceRootFromThreadList(runtime, normalizedThreadId);
  if (listedWorkspaceRoot) {
    return listedWorkspaceRoot;
  }

  if (typeof runtime?.ensureThreadResumed !== "function") {
    return "";
  }

  try {
    await runtime.ensureThreadResumed(normalizedThreadId);
  } catch (error) {
    console.warn(
      `[codex-im] failed to resolve workspace root for notification thread=${normalizedThreadId}: ${error.message}`
    );
  }

  return normalizeWorkspacePath(runtime.resolveWorkspaceRootForThread(normalizedThreadId));
}

async function resolveWorkspaceRootFromThreadList(runtime, threadId) {
  if (typeof runtime?.codex?.listThreads !== "function") {
    return "";
  }

  let cursor = null;
  for (let page = 0; page < 5; page += 1) {
    const response = await runtime.codex.listThreads({
      cursor,
      limit: 200,
      sortKey: "updated_at",
    });
    const threads = codexMessageUtils.extractThreadsFromListResponse(response);
    const matchedThread = threads.find((thread) => thread?.id === threadId) || null;
    if (matchedThread?.cwd) {
      return normalizeWorkspacePath(matchedThread.cwd);
    }

    const nextCursor = codexMessageUtils.extractThreadListCursor(response);
    if (!nextCursor || nextCursor === cursor || threads.length === 0) {
      break;
    }
    cursor = nextCursor;
  }

  return "";
}

function findPreferredBindingForWorkspace(runtime, workspaceRoot, threadId) {
  const normalizedWorkspaceRoot = normalizeWorkspacePath(workspaceRoot);
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalizedWorkspaceRoot) {
    return null;
  }

  const bindings = runtime?.sessionStore?.state?.bindings;
  if (!bindings || typeof bindings !== "object") {
    return null;
  }

  let bestBinding = null;
  let bestScore = -1;
  let bestUpdatedAt = -1;

  for (const binding of Object.values(bindings)) {
    if (!binding || typeof binding !== "object") {
      continue;
    }

    const threadIdByWorkspaceRoot = binding.threadIdByWorkspaceRoot || {};
    const visibilityByWorkspaceRoot = binding.threadVisibilityByWorkspaceRoot || {};
    const selectedThreadId = typeof threadIdByWorkspaceRoot[normalizedWorkspaceRoot] === "string"
      ? threadIdByWorkspaceRoot[normalizedWorkspaceRoot].trim()
      : "";
    const visibilityScope = visibilityByWorkspaceRoot[normalizedWorkspaceRoot] || null;
    const includeThreadIds = Array.isArray(visibilityScope?.includeThreadIds)
      ? visibilityScope.includeThreadIds
      : [];
    const hasWorkspaceState = normalizeWorkspacePath(binding.activeWorkspaceRoot) === normalizedWorkspaceRoot
      || Object.prototype.hasOwnProperty.call(threadIdByWorkspaceRoot, normalizedWorkspaceRoot)
      || Object.prototype.hasOwnProperty.call(visibilityByWorkspaceRoot, normalizedWorkspaceRoot);
    if (!hasWorkspaceState) {
      continue;
    }

    let score = 1;
    if (normalizeWorkspacePath(binding.activeWorkspaceRoot) === normalizedWorkspaceRoot) {
      score += 10;
    }
    if (Object.prototype.hasOwnProperty.call(threadIdByWorkspaceRoot, normalizedWorkspaceRoot)) {
      score += 20;
    }
    if (Object.prototype.hasOwnProperty.call(visibilityByWorkspaceRoot, normalizedWorkspaceRoot)) {
      score += 5;
    }
    if (normalizedThreadId && includeThreadIds.includes(normalizedThreadId)) {
      score += 50;
    }
    if (normalizedThreadId && selectedThreadId && selectedThreadId === normalizedThreadId) {
      score += 100;
    }

    const updatedAt = Date.parse(String(binding.updatedAt || "")) || 0;
    if (score > bestScore || (score === bestScore && updatedAt > bestUpdatedAt)) {
      bestBinding = binding;
      bestScore = score;
      bestUpdatedAt = updatedAt;
    }
  }

  return bestBinding;
}

function resolveBindingByKey(runtime, bindingKey) {
  const normalizedBindingKey = typeof bindingKey === "string" ? bindingKey.trim() : "";
  if (!normalizedBindingKey || typeof runtime?.sessionStore?.getBinding !== "function") {
    return null;
  }
  return runtime.sessionStore.getBinding(normalizedBindingKey);
}

function buildBindingNotificationContext(binding, source) {
  if (!binding || typeof binding !== "object") {
    return null;
  }

  const chatId = typeof binding.chatId === "string" ? binding.chatId.trim() : "";
  if (!chatId) {
    return null;
  }

  return {
    chatId,
    threadKey: typeof binding.threadKey === "string" ? binding.threadKey.trim() : "",
    source,
  };
}

async function seedExternalThreadCompletionState(runtime) {
  await scanExternalThreadCompletions(runtime, { seedOnly: true });
}

function startExternalThreadCompletionMonitor(runtime, { intervalMs = EXTERNAL_COMPLETION_MONITOR_INTERVAL_MS } = {}) {
  if (!runtime || runtime.externalCompletionMonitorTimer) {
    return;
  }

  const tick = async () => {
    if (runtime.externalCompletionMonitorInFlight) {
      return;
    }
    runtime.externalCompletionMonitorInFlight = true;
    try {
      await scanExternalThreadCompletions(runtime);
    } catch (error) {
      console.error(`[codex-im] external completion monitor failed: ${error.message}`);
    } finally {
      runtime.externalCompletionMonitorInFlight = false;
    }
  };

  runtime.externalCompletionMonitorTimer = setInterval(() => {
    tick().catch(() => {});
  }, Math.max(1000, Number(intervalMs) || EXTERNAL_COMPLETION_MONITOR_INTERVAL_MS));
  if (typeof runtime.externalCompletionMonitorTimer.unref === "function") {
    runtime.externalCompletionMonitorTimer.unref();
  }
}

async function scanExternalThreadCompletions(runtime, { seedOnly = false } = {}) {
  const watchedWorkspaceRoots = resolveWatchedWorkspaceRoots(runtime);
  if (watchedWorkspaceRoots instanceof Set && watchedWorkspaceRoots.size === 0) {
    return [];
  }

  const sessionsRoot = resolveCodexSessionsRoot(runtime);
  if (!sessionsRoot || !fs.existsSync(sessionsRoot)) {
    return [];
  }

  const files = listRecentSessionFiles(sessionsRoot, EXTERNAL_COMPLETION_SCAN_FILE_LIMIT);
  const threadIndexById = loadThreadIndexById(sessionsRoot);
  const notifications = [];

  for (const file of files) {
    const metadata = readSessionMetaFromFile(file.filePath);
    if (!metadata?.id || !metadata?.cwd) {
      continue;
    }
    if (watchedWorkspaceRoots instanceof Set && !watchedWorkspaceRoots.has(metadata.cwd)) {
      continue;
    }
    if (metadata.parentThreadId && typeof runtime?.setThreadParentThreadId === "function") {
      runtime.setThreadParentThreadId(metadata.id, metadata.parentThreadId);
    }

    const completion = readLatestTaskCompleteFromFile(file.filePath);
    if (!completion?.timestampMs) {
      continue;
    }

    const signature = buildExternalCompletionSignature(completion);
    const previousSignature = readExternalCompletionSignature(runtime, metadata.id, {
      childThread: Boolean(metadata.parentThreadId),
    });
    const alreadyNotifiedTurnId = runtime.notifiedCompletionTurnIdByThreadId?.get?.(metadata.id) || "";

    if (previousSignature === signature || (completion.turnId && alreadyNotifiedTurnId === completion.turnId)) {
      continue;
    }

    if (seedOnly) {
      rememberExternalCompletionSignature(runtime, metadata.id, signature, {
        childThread: Boolean(metadata.parentThreadId),
      });
      continue;
    }

    if (metadata.parentThreadId) {
      rememberExternalCompletionSignature(runtime, metadata.id, signature, { childThread: true });
      console.log(
        `[codex-im] skip external completion notice for child thread=${metadata.id} `
        + `parent=${metadata.parentThreadId}`
      );
      continue;
    }

    if (completion.lastAgentMessage) {
      runtime.lastAssistantPreviewByThreadId?.set?.(metadata.id, completion.lastAgentMessage);
      syncThreadTaskSummary(runtime, metadata.id, completion.lastAgentMessage);
    }
    runtime.lastTurnStateByThreadId?.set?.(metadata.id, "completed");
    runtime.setThreadWorkspaceRoot?.(metadata.id, metadata.cwd);
    const indexedTitle = threadIndexById.get(metadata.id)?.title || "";
    if (indexedTitle) {
      runtime.setThreadTitle?.(metadata.id, indexedTitle);
    }

    if (typeof runtime.persistIdeaCaptureCompletion === "function") {
      try {
        await runtime.persistIdeaCaptureCompletion({
          threadId: metadata.id,
          turnId: completion.turnId || "",
        });
      } catch (error) {
        console.error(`[codex-im] failed to persist external idea capture: ${error.message}`);
      }
    }

    const delivered = await notifyTurnCompleted(runtime, {
      threadId: metadata.id,
      turnId: completion.turnId || "",
    });
    if (!delivered) {
      continue;
    }

    rememberExternalCompletionSignature(runtime, metadata.id, signature);
    notifications.push({
      threadId: metadata.id,
      turnId: completion.turnId || "",
      timestampMs: completion.timestampMs,
    });
    console.log(`[codex-im] external completion detected thread=${metadata.id} turn=${completion.turnId || "-"} source=rollout`);
  }

  return notifications;
}

function collectBoundWorkspaceRoots(runtime) {
  const roots = new Set();
  const bindings = runtime?.sessionStore?.state?.bindings;
  if (!bindings || typeof bindings !== "object") {
    return roots;
  }

  for (const binding of Object.values(bindings)) {
    const activeWorkspaceRoot = normalizeWorkspacePath(binding?.activeWorkspaceRoot || "");
    if (activeWorkspaceRoot) {
      roots.add(activeWorkspaceRoot);
    }
    for (const workspaceRoot of Object.keys(binding?.threadIdByWorkspaceRoot || {})) {
      const normalized = normalizeWorkspacePath(workspaceRoot);
      if (normalized) {
        roots.add(normalized);
      }
    }
    for (const workspaceRoot of Object.keys(binding?.threadVisibilityByWorkspaceRoot || {})) {
      const normalized = normalizeWorkspacePath(workspaceRoot);
      if (normalized) {
        roots.add(normalized);
      }
    }
  }

  return roots;
}

function resolveWatchedWorkspaceRoots(runtime) {
  if (resolveDefaultChatId(runtime)) {
    return null;
  }
  return collectBoundWorkspaceRoots(runtime);
}

function resolveDefaultChatId(runtime) {
  return typeof runtime?.config?.feishu?.defaultChatId === "string"
    ? runtime.config.feishu.defaultChatId.trim()
    : "";
}

function buildDefaultNotificationContext(runtime) {
  const chatId = resolveDefaultChatId(runtime);
  if (!chatId) {
    return null;
  }
  return {
    chatId,
    threadKey: "",
    source: "default-chat",
  };
}

function trackWorkspaceNotificationBinding(runtime, { chatId, threadId, workspaceRoot }) {
  const normalizedChatId = typeof chatId === "string" ? chatId.trim() : "";
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  const normalizedWorkspaceRoot = normalizeWorkspacePath(workspaceRoot);
  const workspaceId = typeof runtime?.config?.defaultWorkspaceId === "string"
    ? runtime.config.defaultWorkspaceId.trim()
    : "";
  if (
    !normalizedChatId
    || !normalizedThreadId
    || !normalizedWorkspaceRoot
    || !workspaceId
    || typeof runtime?.sessionStore?.buildChatBindingKey !== "function"
  ) {
    return "";
  }

  const bindingKey = runtime.sessionStore.buildChatBindingKey({
    workspaceId,
    chatId: normalizedChatId,
  });
  runtime.sessionStore.setActiveWorkspaceRoot(bindingKey, normalizedWorkspaceRoot);
  runtime.sessionStore.setThreadIdForWorkspace(
    bindingKey,
    normalizedWorkspaceRoot,
    normalizedThreadId,
    {
      workspaceId,
      chatId: normalizedChatId,
      threadKey: "",
      senderId: "",
      messageId: "",
    }
  );

  if (typeof runtime?.sessionStore?.setThreadVisibilityScopeForWorkspace === "function") {
    const currentScope = runtime.sessionStore.getThreadVisibilityScopeForWorkspace?.(
      bindingKey,
      normalizedWorkspaceRoot
    ) || null;
    runtime.sessionStore.setThreadVisibilityScopeForWorkspace(bindingKey, normalizedWorkspaceRoot, {
      sinceTimestamp: Number(currentScope?.sinceTimestamp || 1),
      includeThreadIds: [
        ...new Set([...(currentScope?.includeThreadIds || []), normalizedThreadId]),
      ],
    });
  }

  const currentCodexParams = runtime.sessionStore.getCodexParamsForWorkspace?.(
    bindingKey,
    normalizedWorkspaceRoot
  ) || { model: "", effort: "" };
  if (!currentCodexParams.model && !currentCodexParams.effort) {
    runtime.sessionStore.setCodexParamsForWorkspace?.(bindingKey, normalizedWorkspaceRoot, {
      model: String(runtime?.config?.defaultCodexModel || "").trim(),
      effort: String(runtime?.config?.defaultCodexEffort || "").trim(),
    });
  }

  runtime.setThreadBindingKey?.(normalizedThreadId, bindingKey);
  runtime.setThreadWorkspaceRoot?.(normalizedThreadId, normalizedWorkspaceRoot);
  return bindingKey;
}

function readExternalCompletionSignature(runtime, threadId, { childThread = false } = {}) {
  const store = resolveExternalCompletionSignatureStore(runtime, { childThread });
  if (!threadId || !(store instanceof Map)) {
    return "";
  }
  return store.get(threadId) || "";
}

function rememberExternalCompletionSignature(runtime, threadId, signature, { childThread = false } = {}) {
  const store = resolveExternalCompletionSignatureStore(runtime, { childThread });
  const limit = childThread ? EXTERNAL_CHILD_COMPLETION_SIGNATURE_LIMIT : EXTERNAL_COMPLETION_SIGNATURE_LIMIT;
  if (!threadId || !signature || !(store instanceof Map)) {
    return;
  }
  if (store.has(threadId)) {
    store.delete(threadId);
  }
  store.set(threadId, signature);
  while (store.size > limit) {
    const oldestThreadId = store.keys().next().value;
    if (!oldestThreadId) {
      break;
    }
    store.delete(oldestThreadId);
  }
}

function resolveExternalCompletionSignatureStore(runtime, { childThread = false } = {}) {
  if (childThread) {
    return runtime?.externalChildCompletionSignatureByThreadId;
  }
  return runtime?.externalCompletionSignatureByThreadId;
}

function buildExternalCompletionSignature(completion) {
  return [
    Number(completion?.timestampMs || 0),
    String(completion?.turnId || "").trim(),
    String(completion?.lastAgentMessage || "").trim(),
  ].join(":");
}

function markCompletionTurnNotified(runtime, threadId, turnId) {
  if (!threadId || !turnId || !(runtime?.notifiedCompletionTurnIdByThreadId instanceof Map)) {
    return;
  }
  if (runtime.notifiedCompletionTurnIdByThreadId.has(threadId)) {
    runtime.notifiedCompletionTurnIdByThreadId.delete(threadId);
  }
  runtime.notifiedCompletionTurnIdByThreadId.set(threadId, turnId);
  while (runtime.notifiedCompletionTurnIdByThreadId.size > 512) {
    const oldestThreadId = runtime.notifiedCompletionTurnIdByThreadId.keys().next().value;
    if (!oldestThreadId) {
      break;
    }
    runtime.notifiedCompletionTurnIdByThreadId.delete(oldestThreadId);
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
        // ignore transient file issues
      }
    }
  }

  files.sort((left, right) => Number(right.mtimeMs || 0) - Number(left.mtimeMs || 0));
  return Number.isFinite(limit) && limit > 0 ? files.slice(0, limit) : files;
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
      if (!threadId || !threadName) {
        continue;
      }
      const current = index.get(threadId) || null;
      if (!current || updatedAt >= current.updatedAt) {
        index.set(threadId, {
          title: threadName,
          updatedAt,
        });
      }
    }
  } catch (error) {
    console.warn(`[codex-im] failed to load session index ${indexPath}: ${error.message}`);
  }

  return index;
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
    const parentThreadId = resolveParentThreadIdFromPayload(payload);
    if (!threadId || !cwd) {
      return null;
    }
    return {
      id: threadId,
      cwd,
      parentThreadId,
    };
  } catch (error) {
    console.warn(`[codex-im] failed to read session metadata ${filePath}: ${error.message}`);
    return null;
  }
}

function readFirstLine(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  const newlineIndex = text.indexOf("\n");
  return (newlineIndex >= 0 ? text.slice(0, newlineIndex) : text).trim();
}

function readLatestTaskCompleteFromFile(filePath) {
  let text = "";
  try {
    const stats = fs.statSync(filePath);
    const readStart = Math.max(0, Number(stats.size || 0) - EXTERNAL_COMPLETION_READ_MAX_BYTES);
    const fd = fs.openSync(filePath, "r");
    try {
      const buffer = Buffer.alloc(Number(stats.size || 0) - readStart);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, readStart);
      text = buffer.slice(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    console.warn(`[codex-im] failed to read rollout tail ${filePath}: ${error.message}`);
    return null;
  }

  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let latestTaskStartedAt = 0;
  let latestTaskComplete = null;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    let parsed = null;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const payloadType = parsed?.payload?.type || "";
    const timestampMs = Date.parse(parsed?.timestamp || "") || 0;
    if (!latestTaskStartedAt && payloadType === "task_started") {
      latestTaskStartedAt = timestampMs;
    }
    if (!latestTaskComplete && payloadType === "task_complete") {
      latestTaskComplete = {
        timestampMs,
        turnId: typeof parsed?.payload?.turn_id === "string" ? parsed.payload.turn_id.trim() : "",
        lastAgentMessage: String(parsed?.payload?.last_agent_message || "").trim(),
      };
    }
    if (latestTaskStartedAt && latestTaskComplete) {
      break;
    }
  }

  if (!latestTaskComplete) {
    return null;
  }
  if (latestTaskStartedAt && latestTaskStartedAt > latestTaskComplete.timestampMs) {
    return null;
  }
  return latestTaskComplete;
}

module.exports = {
  deliverToFeishu,
  handleCodexMessage,
  handleStopCommand,
  scanExternalThreadCompletions,
  seedExternalThreadCompletionState,
  startExternalThreadCompletionMonitor,
};
