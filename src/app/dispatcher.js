const messageNormalizers = require("../presentation/message/normalizers");
const eventsRuntime = require("./codex-event-service");
const { formatFailureText } = require("../shared/error-text");

async function onFeishuTextEvent(runtime, event) {
  const normalized = messageNormalizers.normalizeFeishuTextEvent(event, runtime.config);
  if (!normalized) {
    return;
  }

  console.log(
    `[codex-im] feishu_text receive message=${normalized.messageId || "-"} `
    + `chat=${normalized.chatId || "-"} threadKey=${normalized.threadKey || "-"} `
    + `command=${normalized.command || "message"}`
  );

  if (!runtime.claimFeishuMessage(normalized.messageId)) {
    console.warn(
      `[codex-im] duplicate Feishu message ignored message=${normalized.messageId || "-"} `
      + `chat=${normalized.chatId || "-"} threadKey=${normalized.threadKey || "-"}`
    );
    return;
  }

  try {
    if (await runtime.dispatchTextCommand(normalized)) {
      return;
    }

    if (normalized.ideaDeleteRequested && !normalized.ideaDeleteTitle) {
      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: normalized.messageId,
        text: "用法：`idea delete: 要删除的标题`",
      });
      return;
    }

    if (normalized.ideaRestoreRequested && !normalized.ideaRestoreTitle) {
      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: normalized.messageId,
        text: "用法：`idea restore: 要恢复的标题`",
      });
      return;
    }

    if (normalized.ideaCaptureRequested && !normalized.ideaCaptureText) {
      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: normalized.messageId,
        text: "用法：`idea: 你的想法`",
      });
      return;
    }

    const workspaceResolver = typeof runtime.resolveIdeaWorkspaceContext === "function"
      ? runtime.resolveIdeaWorkspaceContext.bind(runtime)
      : runtime.resolveWorkspaceContext.bind(runtime);
    const workspaceContext = await workspaceResolver(normalized, {
      replyToMessageId: normalized.messageId,
      missingWorkspaceText: "当前会话还未绑定项目。先发送 `/codex bind /绝对路径`。",
    });
    if (!workspaceContext) {
      return;
    }

    const { bindingKey, workspaceRoot } = workspaceContext;
    if (normalized.ideaDeleteRequested) {
      const result = runtime.deleteIdeaEntry?.({
        workspaceRoot,
        title: normalized.ideaDeleteTitle,
      });
      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: normalized.messageId,
        text: buildIdeaDeleteResultText(normalized.ideaDeleteTitle, result),
      });
      return;
    }

    if (normalized.ideaRestoreRequested) {
      const result = runtime.restoreIdeaEntry?.({
        workspaceRoot,
        title: normalized.ideaRestoreTitle,
      });
      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: normalized.messageId,
        text: buildIdeaRestoreResultText(normalized.ideaRestoreTitle, result),
      });
      return;
    }

    const preparedMessage = typeof runtime.prepareIdeaTurnInput === "function"
      ? runtime.prepareIdeaTurnInput({
        bindingKey,
        workspaceRoot,
        normalized,
      })
      : normalized;

    if (normalized.ideaCaptureRequested) {
      try {
        runtime.persistIdeaCaptureDraft?.({
          bindingKey,
          workspaceRoot,
          normalized: preparedMessage,
        });
      } catch (error) {
        console.error(`[codex-im] failed to persist idea draft: ${error.message}`);
      }

      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: normalized.messageId,
        kind: "progress",
        text: [
          "已收到 idea，正在分类。",
          `已先写入收件箱：\`${preparedMessage.ideaCapture?.inboxPath || ""}\``,
          "完成后会自动继续写入对应类别页。",
        ].filter(Boolean).join("\n"),
      });
    }

    const shouldUseFreshThread = Boolean(preparedMessage?.ideaCapture?.enabled);
    console.log(
      `[codex-im] idea routing message=${normalized.messageId || "-"} `
      + `requested=${Boolean(normalized.ideaCaptureRequested)} `
      + `enabled=${Boolean(preparedMessage?.ideaCapture?.enabled)} `
      + `mode=${preparedMessage?.ideaCapture?.captureMode || "-"} `
      + `freshThread=${shouldUseFreshThread} `
      + `workspace=${workspaceRoot || "-"}`
    );
    let threadId = "";
    if (!shouldUseFreshThread) {
      ({ threadId } = await runtime.resolveWorkspaceThreadState({
        bindingKey,
        workspaceRoot,
        normalized: preparedMessage,
        autoSelectThread: true,
      }));
    }

    runtime.setPendingBindingContext(bindingKey, preparedMessage);
    if (threadId) {
      runtime.setPendingThreadContext(threadId, preparedMessage);
    }

    await runtime.addPendingReaction(bindingKey, normalized.messageId);

    try {
      const resolvedThreadId = await runtime.ensureThreadAndSendMessage({
        bindingKey,
        workspaceRoot,
        normalized: preparedMessage,
        threadId,
      });
      runtime.movePendingReactionToThread(bindingKey, resolvedThreadId);
    } catch (error) {
      await runtime.clearPendingReactionForBinding(bindingKey);
      await runtime.sendInfoCardMessage({
        chatId: normalized.chatId,
        replyToMessageId: normalized.messageId,
        text: formatFailureText("处理失败", error),
      });
      runtime.releaseFeishuMessage(normalized.messageId);
      throw error;
    }
  } catch (error) {
    runtime.releaseFeishuMessage(normalized.messageId);
    throw error;
  }
}

async function onFeishuCardAction(runtime, data) {
  try {
    return await runtime.handleCardAction(data);
  } catch (error) {
    console.error(`[codex-im] failed to process card action: ${error.message}`);
    return runtime.buildCardToast(formatFailureText("处理失败", error));
  }
}

function onCodexMessage(runtime, message) {
  eventsRuntime.handleCodexMessage(runtime, message);
}

function buildIdeaDeleteResultText(title, result) {
  const normalizedTitle = String(title || "").trim();
  const removedCount = Number(result?.removedEntries || 0);
  if (removedCount > 0) {
    return [
      `已删除：${normalizedTitle}`,
      `收件箱删除条数：${removedCount}`,
      "对应分类页已自动重建。",
    ].join("\n");
  }
  return [
    `未找到同名条目：${normalizedTitle || "(空标题)"}`,
    "请直接复制文档里的标题再发一次，例如：`idea delete: 脑电耳机产品构想`",
  ].join("\n");
}

function buildIdeaRestoreResultText(title, result) {
  const normalizedTitle = String(title || "").trim();
  const restoredCount = Number(result?.restoredEntries || 0);
  if (restoredCount > 0) {
    return [
      `已恢复：${normalizedTitle}`,
      `恢复条数：${restoredCount}`,
      "收件箱与对应分类页已自动重建。",
    ].join("\n");
  }
  return [
    `回收站里未找到同名条目：${normalizedTitle || "(空标题)"}`,
    "请直接复制回收站里的标题再发一次，例如：`idea restore: 脑电耳机产品构想`",
  ].join("\n");
}

module.exports = {
  onCodexMessage,
  onFeishuCardAction,
  onFeishuTextEvent,
};
