const { readConfig } = require("../infra/config/config");
const { SessionStore } = require("../infra/storage/session-store");
const { CodexRpcClient } = require("../infra/codex/rpc-client");
const {
  buildCardResponse,
  buildCardToast,
  buildCompletionNoticeCard,
  buildEffortInfoText,
  buildEffortListText,
  buildEffortValidationErrorText,
  buildHelpCardText,
  buildModelInfoText,
  buildModelListText,
  buildModelValidationErrorText,
  buildStatusPanelCard,
  buildThreadMessagesSummary,
  buildThreadPickerCard,
  buildWorkspaceBindingsCard,
  listBoundWorkspaces,
} = require("../presentation/card/builders");
const {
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
} = require("../presentation/card/card-service");
const {
  FeishuClientAdapter,
  patchWsClientForCardCallbacks,
} = require("../infra/feishu/client-adapter");
const runtimeCommands = require("./command-dispatcher");
const approvalRuntime = require("../domain/approval/approval-service");
const runtimeState = require("../domain/session/binding-context");
const threadRuntime = require("../domain/thread/thread-service");
const ideaRuntime = require("../domain/idea/idea-service");
const workspaceRuntime = require("../domain/workspace/workspace-service");
const eventsRuntime = require("./codex-event-service");
const approvalPolicyRuntime = require("../domain/approval/approval-policy");
const appDispatcher = require("./dispatcher");
const { extractModelCatalogFromListResponse } = require("../shared/model-catalog");
const fs = require("fs");
const path = require("path");

const RECENT_FEISHU_MESSAGE_TTL_MS = 10 * 60 * 1000;
const MAX_RECENT_FEISHU_MESSAGE_IDS = 1024;

class FeishuBotRuntime {
  constructor(config = readConfig()) {
    this.config = config;
    this.sessionStore = new SessionStore({ filePath: config.sessionsFile });
    this.codex = new CodexRpcClient({
      endpoint: config.codexEndpoint,
      env: process.env,
      codexCommand: config.codexCommand,
    });
    this.lark = null;
    this.client = null;
    this.wsClient = null;
    this.feishuAdapter = null;
    this.pendingChatContextByThreadId = new Map();
    this.lastChatContextByThreadId = new Map();
    this.pendingChatContextByBindingKey = new Map();
    this.persistedIdeaTurnKeys = new Map();
    this.activeTurnIdByThreadId = new Map();
    this.pendingApprovalByThreadId = new Map();
    this.pendingApprovalByRequestKey = new Map();
    this.replyCardByRunKey = new Map();
    this.currentRunKeyByThreadId = new Map();
    this.replyFlushTimersByRunKey = new Map();
    this.replyFlushInFlightByRunKey = new Set();
    this.replyFlushPendingByRunKey = new Set();
    this.pendingReactionByBindingKey = new Map();
    this.pendingReactionByThreadId = new Map();
    this.recentFeishuMessageIds = new Map();
    this.bindingKeyByThreadId = new Map();
    this.workspaceRootByThreadId = new Map();
    this.parentThreadIdByThreadId = new Map();
    this.threadTitleByThreadId = new Map();
    this.threadTaskSummaryByThreadId = new Map();
    this.lastAssistantPreviewByThreadId = new Map();
    this.lastAssistantTextByThreadId = new Map();
    this.lastTurnStateByThreadId = new Map();
    this.lastAssistantMessageIdByThreadId = new Map();
    this.recentCommandEventsByThreadId = new Map();
    this.threadListCacheByWorkspaceRoot = new Map();
    this.threadListInFlightByWorkspaceRoot = new Map();
    this.workspacePanelCardSubscriptionsByMessageId = new Map();
    this.workspacePanelMessageIdsByWorkspaceRoot = new Map();
    this.workspacePanelRefreshTimersByWorkspaceRoot = new Map();
    this.workspacePanelRefreshInFlightByWorkspaceRoot = new Set();
    this.workspacePanelRefreshPendingByWorkspaceRoot = new Set();
    this.approvalAllowlistByWorkspaceRoot = new Map();
    this.inFlightApprovalRequestKeys = new Set();
    this.resumedThreadIds = new Set();
    this.externalCompletionSignatureByThreadId = new Map();
    this.externalChildCompletionSignatureByThreadId = new Map();
    this.notifiedCompletionTurnIdByThreadId = new Map();
    this.externalCompletionMonitorTimer = null;
    this.externalCompletionMonitorInFlight = false;
    this.ideaInboxWatchPath = "";
    this.ideaInboxWatchListener = null;
    this.ideaInboxWatchDebounceTimer = null;
    this.ideaTrashWatchPath = "";
    this.ideaTrashWatchListener = null;
    this.ideaTrashWatchDebounceTimer = null;
    this.ideaTrashSnapshot = "";
    this.ideaCategoryWatchersByPath = new Map();
    this.ideaCategoryDebounceTimersByPath = new Map();
    this.ideaCategorySnapshotByPath = new Map();
    this.ideaCategorySuppressUntilByPath = new Map();
    this.codex.onMessage((message) => appDispatcher.onCodexMessage(this, message));
  }

  async start() {
    this.validateConfig();
    this.initializeFeishuSdk();
    console.log(
      `[codex-im] runtime config defaultModel=${this.config.defaultCodexModel || "-"} `
      + `defaultEffort=${this.config.defaultCodexEffort || "-"} `
      + `ideaModel=${this.config.ideaCodexModel || "-"} `
      + `ideaEffort=${this.config.ideaCodexEffort || "-"}`
    );
    await this.codex.connect();
    await this.codex.initialize();
    await this.refreshAvailableModelCatalogAtStartup();
    this.startLongConnection();
    this.startIdeaInboxWatcher();
    await eventsRuntime.seedExternalThreadCompletionState(this);
    eventsRuntime.startExternalThreadCompletionMonitor(this);
    console.log(`[codex-im] feishu-bot runtime ready for app ${maskSecret(this.config.feishu.appId)}`);
  }

  validateConfig() {
    if (!this.config.feishu.appId || !this.config.feishu.appSecret) {
      throw new Error("FEISHU_APP_ID and FEISHU_APP_SECRET are required for feishu-bot mode");
    }
    if (!String(this.config.defaultCodexModel || "").trim()) {
      throw new Error("CODEX_IM_DEFAULT_CODEX_MODEL is required");
    }
    if (!String(this.config.defaultCodexEffort || "").trim()) {
      throw new Error("CODEX_IM_DEFAULT_CODEX_EFFORT is required");
    }
    if (!String(this.config.defaultCodexAccessMode || "").trim()) {
      throw new Error(
        "CODEX_IM_DEFAULT_CODEX_ACCESS_MODE is required and must be one of: default, full-access"
      );
    }
  }

  initializeFeishuSdk() {
    try {
      // Official SDK: https://github.com/larksuite/node-sdk
      this.lark = require("@larksuiteoapi/node-sdk");
    } catch {
      throw new Error(
        "Missing @larksuiteoapi/node-sdk. Run `npm install` in codex-im before starting feishu-bot mode."
      );
    }

    this.client = new this.lark.Client({
      appId: this.config.feishu.appId,
      appSecret: this.config.feishu.appSecret,
      appType: this.lark.AppType.SelfBuild,
      domain: this.lark.Domain.Feishu,
      loggerLevel: this.lark.LoggerLevel.info,
    });

    this.wsClient = new this.lark.WSClient({
      appId: this.config.feishu.appId,
      appSecret: this.config.feishu.appSecret,
      appType: this.lark.AppType.SelfBuild,
      domain: this.lark.Domain.Feishu,
      loggerLevel: this.lark.LoggerLevel.info,
      wsConfig: {
        PingInterval: 30,
        PingTimeout: 5,
      },
    });
    this.feishuAdapter = new FeishuClientAdapter(this.client);
    patchWsClientForCardCallbacks(this.wsClient);
  }

  startLongConnection() {
    const eventDispatcher = new this.lark.EventDispatcher({}).register({
      "im.message.receive_v1": async (data) => {
        appDispatcher.onFeishuTextEvent(this, data).catch((error) => {
          console.error(`[codex-im] failed to process Feishu message: ${error.message}`);
        });
      },
      "card.action.trigger": async (data) => appDispatcher.onFeishuCardAction(this, data),
    });

    this.wsClient.start({ eventDispatcher });
    console.log("[codex-im] Feishu long connection started");
  }

  async refreshAvailableModelCatalogAtStartup() {
    const response = await this.codex.listModels();
    const models = extractModelCatalogFromListResponse(response);
    if (!models.length) {
      throw new Error("model/list returned no models at startup");
    }
    this.sessionStore.setAvailableModelCatalog(models);
    const validatedDefaults = workspaceRuntime.validateDefaultCodexParamsConfig(this, models);
    if (!validatedDefaults.model) {
      throw new Error(`Invalid CODEX_IM_DEFAULT_CODEX_MODEL: ${this.config.defaultCodexModel}`);
    }
    if (!validatedDefaults.effort) {
      throw new Error(
        `Invalid CODEX_IM_DEFAULT_CODEX_EFFORT: ${this.config.defaultCodexEffort} for model ${validatedDefaults.model}`
      );
    }
    console.log(`[codex-im] model catalog refreshed at startup: ${models.length} entries`);
  }

  startIdeaInboxWatcher() {
    const workspaceRoot = String(this.config.defaultIdeaWorkspace || "").trim();
    if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
      return;
    }

    const previousWatchPath = this.ideaInboxWatchPath;
    const inboxPath = ideaRuntime.resolveIdeaInboxPath(
      workspaceRoot,
      this.config.defaultIdeaInboxRelativePath || ideaRuntime.DEFAULT_IDEA_INBOX_RELATIVE_PATH
    );
    const previousTrashWatchPath = this.ideaTrashWatchPath;
    const trashPath = ideaRuntime.resolveIdeaTrashPath(workspaceRoot);

    this.syncIdeaCategoriesFromInbox(workspaceRoot, inboxPath, "startup");
    this.startIdeaCategoryWatchers(workspaceRoot, inboxPath);
    this.startIdeaTrashWatcher(workspaceRoot, inboxPath, trashPath, previousTrashWatchPath);

    if (this.ideaInboxWatchListener) {
      fs.unwatchFile(previousWatchPath || inboxPath, this.ideaInboxWatchListener);
      this.ideaInboxWatchListener = null;
    }

    this.ideaInboxWatchListener = (curr, prev) => {
      if (!curr || !prev || curr.mtimeMs === prev.mtimeMs) {
        return;
      }
      if (this.ideaInboxWatchDebounceTimer) {
        clearTimeout(this.ideaInboxWatchDebounceTimer);
      }
      this.ideaInboxWatchDebounceTimer = setTimeout(() => {
        this.ideaInboxWatchDebounceTimer = null;
        try {
          this.syncIdeaCategoriesFromInbox(workspaceRoot, inboxPath, "inbox change");
        } catch (error) {
          console.error(`[codex-im] failed to rebuild idea categories after inbox change: ${error.message}`);
        }
      }, 400);
    };

    this.ideaInboxWatchPath = inboxPath;
    fs.watchFile(inboxPath, { interval: 1000 }, this.ideaInboxWatchListener);
  }

  startIdeaTrashWatcher(workspaceRoot, inboxPath, trashPath, previousTrashWatchPath = "") {
    this.refreshIdeaTrashSnapshot(trashPath);

    if (this.ideaTrashWatchListener) {
      fs.unwatchFile(previousTrashWatchPath || trashPath, this.ideaTrashWatchListener);
      this.ideaTrashWatchListener = null;
    }

    this.ideaTrashWatchListener = (curr, prev) => {
      if (!curr || !prev || curr.mtimeMs === prev.mtimeMs) {
        return;
      }
      if (this.ideaTrashWatchDebounceTimer) {
        clearTimeout(this.ideaTrashWatchDebounceTimer);
      }
      this.ideaTrashWatchDebounceTimer = setTimeout(() => {
        this.ideaTrashWatchDebounceTimer = null;
        try {
          this.handleIdeaTrashFileChange(workspaceRoot, inboxPath, trashPath);
        } catch (error) {
          console.error(`[codex-im] failed to handle trash change: ${error.message}`);
        }
      }, 400);
    };

    this.ideaTrashWatchPath = trashPath;
    fs.watchFile(trashPath, { interval: 1000 }, this.ideaTrashWatchListener);
  }

  syncIdeaCategoriesFromInbox(workspaceRoot, inboxPath, reason = "") {
    const categoryPaths = this.listIdeaCategoryPaths(workspaceRoot);
    this.suppressIdeaCategoryWatchers(categoryPaths, 2500);
    ideaRuntime.rebuildIdeaCategoryIndexes(workspaceRoot, inboxPath);
    this.refreshIdeaCategorySnapshots(workspaceRoot);
    console.log(`[codex-im] rebuilt idea categories from ${reason || "sync"}: ${inboxPath}`);
  }

  listIdeaCategoryPaths(workspaceRoot) {
    return ideaRuntime.KNOWN_IDEA_THEMES.map((theme) => ({
      theme,
      path: ideaRuntime.resolveIdeaCategoryPath(workspaceRoot, theme),
    }));
  }

  refreshIdeaCategorySnapshots(workspaceRoot) {
    for (const item of this.listIdeaCategoryPaths(workspaceRoot)) {
      let text = "";
      try {
        text = fs.existsSync(item.path) ? fs.readFileSync(item.path, "utf8") : "";
      } catch {
        text = "";
      }
      this.ideaCategorySnapshotByPath.set(item.path, text);
    }
  }

  refreshIdeaTrashSnapshot(trashPath) {
    try {
      this.ideaTrashSnapshot = fs.existsSync(trashPath) ? fs.readFileSync(trashPath, "utf8") : "";
    } catch {
      this.ideaTrashSnapshot = "";
    }
  }

  suppressIdeaCategoryWatchers(categoryPaths, durationMs = 1500) {
    const until = Date.now() + Math.max(0, durationMs);
    for (const item of categoryPaths) {
      const categoryPath = typeof item === "string" ? item : item?.path;
      if (!categoryPath) {
        continue;
      }
      this.ideaCategorySuppressUntilByPath.set(categoryPath, until);
    }
  }

  startIdeaCategoryWatchers(workspaceRoot, inboxPath) {
    const categoryItems = this.listIdeaCategoryPaths(workspaceRoot);
    const activePaths = new Set(categoryItems.map((item) => item.path));

    for (const [watchPath, listener] of this.ideaCategoryWatchersByPath.entries()) {
      if (activePaths.has(watchPath)) {
        continue;
      }
      fs.unwatchFile(watchPath, listener);
      this.ideaCategoryWatchersByPath.delete(watchPath);
      this.ideaCategoryDebounceTimersByPath.delete(watchPath);
      this.ideaCategorySnapshotByPath.delete(watchPath);
      this.ideaCategorySuppressUntilByPath.delete(watchPath);
    }

    for (const item of categoryItems) {
      if (this.ideaCategoryWatchersByPath.has(item.path)) {
        continue;
      }
      const listener = (curr, prev) => {
        if (!curr || !prev || curr.mtimeMs === prev.mtimeMs) {
          return;
        }
        const suppressUntil = this.ideaCategorySuppressUntilByPath.get(item.path) || 0;
        if (Date.now() <= suppressUntil) {
          return;
        }
        const existingTimer = this.ideaCategoryDebounceTimersByPath.get(item.path);
        if (existingTimer) {
          clearTimeout(existingTimer);
        }
        const timer = setTimeout(() => {
          this.ideaCategoryDebounceTimersByPath.delete(item.path);
          this.handleIdeaCategoryFileChange(workspaceRoot, inboxPath, item.theme, item.path);
        }, 500);
        this.ideaCategoryDebounceTimersByPath.set(item.path, timer);
      };
      this.ideaCategoryWatchersByPath.set(item.path, listener);
      fs.watchFile(item.path, { interval: 1000 }, listener);
    }

    this.refreshIdeaCategorySnapshots(workspaceRoot);
  }

  handleIdeaCategoryFileChange(workspaceRoot, inboxPath, theme, categoryPath) {
    try {
      const previousText = this.ideaCategorySnapshotByPath.get(categoryPath) || "";
      const currentText = fs.existsSync(categoryPath) ? fs.readFileSync(categoryPath, "utf8") : "";
      if (currentText === previousText) {
        return;
      }

      const previousTitles = ideaRuntime.parseIdeaCategoryTitles(previousText);
      const currentTitles = new Set(ideaRuntime.parseIdeaCategoryTitles(currentText));
      const removedTitles = previousTitles.filter((title) => !currentTitles.has(title));
      const markedDeleteTitles = ideaRuntime.parseIdeaCategoryDeleteMarkedTitles(currentText);
      const deleteTitles = Array.from(new Set([
        ...removedTitles,
        ...markedDeleteTitles,
      ]));

      if (deleteTitles.length > 0) {
        this.suppressIdeaCategoryWatchers(this.listIdeaCategoryPaths(workspaceRoot), 2500);
        const result = ideaRuntime.moveIdeaEntriesByTitlesToTrash(this, {
          workspaceRoot,
          titles: deleteTitles,
          theme,
        });
        this.refreshIdeaCategorySnapshots(workspaceRoot);
        console.log(
          `[codex-im] moved ${result.movedEntries} idea entries to trash from category edit theme=${theme} titles=${deleteTitles.join(" | ")}`
        );
        return;
      }

      this.syncIdeaCategoriesFromInbox(workspaceRoot, inboxPath, `category edit:${theme}`);
    } catch (error) {
      console.error(`[codex-im] failed to handle category edit for ${theme}: ${error.message}`);
    }
  }

  handleIdeaTrashFileChange(workspaceRoot, inboxPath, trashPath) {
    try {
      const previousText = this.ideaTrashSnapshot || "";
      const currentText = fs.existsSync(trashPath) ? fs.readFileSync(trashPath, "utf8") : "";
      if (currentText === previousText) {
        return;
      }

      const previousTitles = ideaRuntime.parseIdeaCategoryTitles(previousText);
      const currentTitles = new Set(ideaRuntime.parseIdeaCategoryTitles(currentText));
      const removedTitles = previousTitles.filter((title) => !currentTitles.has(title));
      const restoreTitles = Array.from(new Set(ideaRuntime.parseIdeaTrashRestoreMarkedTitles(currentText)));
      const restoreTitleSet = new Set(restoreTitles);
      const deleteTitles = Array.from(new Set([
        ...removedTitles.filter((title) => !restoreTitleSet.has(title)),
        ...ideaRuntime.parseIdeaTrashDeleteMarkedTitles(currentText).filter((title) => !restoreTitleSet.has(title)),
      ]));

      if (restoreTitles.length > 0) {
        this.suppressIdeaCategoryWatchers(this.listIdeaCategoryPaths(workspaceRoot), 2500);
        const result = ideaRuntime.restoreIdeaEntriesByTitlesFromTrash(this, {
          workspaceRoot,
          titles: restoreTitles,
        });
        this.refreshIdeaCategorySnapshots(workspaceRoot);
        this.refreshIdeaTrashSnapshot(trashPath);
        console.log(
          `[codex-im] restored ${result.restoredEntries} idea entries from trash titles=${restoreTitles.join(" | ")}`
        );
        return;
      }

      if (deleteTitles.length > 0) {
        const result = ideaRuntime.deleteIdeaEntriesByTitlesFromTrash(this, {
          workspaceRoot,
          titles: deleteTitles,
        });
        this.refreshIdeaTrashSnapshot(trashPath);
        console.log(
          `[codex-im] deleted ${result.deletedEntries} idea entries from trash titles=${deleteTitles.join(" | ")}`
        );
        return;
      }

      this.ideaTrashSnapshot = currentText;
    } catch (error) {
      console.error(`[codex-im] failed to handle trash edit: ${error.message}`);
    }
  }

  resolveReplyToMessageId(normalized, replyToMessageId = "") {
    return replyToMessageId || normalized.messageId;
  }

  claimFeishuMessage(messageId) {
    const normalizedMessageId = typeof messageId === "string" ? messageId.trim() : "";
    if (!normalizedMessageId) {
      return true;
    }

    this.pruneRecentFeishuMessageIds();
    if (this.recentFeishuMessageIds.has(normalizedMessageId)) {
      return false;
    }

    this.recentFeishuMessageIds.set(normalizedMessageId, Date.now());
    this.pruneRecentFeishuMessageIds();
    return true;
  }

  releaseFeishuMessage(messageId) {
    const normalizedMessageId = typeof messageId === "string" ? messageId.trim() : "";
    if (!normalizedMessageId) {
      return;
    }
    this.recentFeishuMessageIds.delete(normalizedMessageId);
  }

  pruneRecentFeishuMessageIds(now = Date.now()) {
    if (!(this.recentFeishuMessageIds instanceof Map) || this.recentFeishuMessageIds.size === 0) {
      return;
    }

    const cutoff = now - RECENT_FEISHU_MESSAGE_TTL_MS;
    for (const [messageId, timestamp] of this.recentFeishuMessageIds.entries()) {
      if (!Number.isFinite(timestamp) || timestamp < cutoff) {
        this.recentFeishuMessageIds.delete(messageId);
      }
    }

    while (this.recentFeishuMessageIds.size > MAX_RECENT_FEISHU_MESSAGE_IDS) {
      const oldestMessageId = this.recentFeishuMessageIds.keys().next().value;
      if (!oldestMessageId) {
        break;
      }
      this.recentFeishuMessageIds.delete(oldestMessageId);
    }
  }

  getBindingContext(normalized) {
    const bindingKey = this.resolveBindingKey(normalized);
    const workspaceRoot = this.resolveWorkspaceRootForBinding(bindingKey);
    return { bindingKey, workspaceRoot };
  }

  getCurrentThreadContext(normalized) {
    const { bindingKey, workspaceRoot } = this.getBindingContext(normalized);
    const threadId = workspaceRoot ? this.resolveThreadIdForBinding(bindingKey, workspaceRoot) : "";
    return { bindingKey, workspaceRoot, threadId };
  }

  requireFeishuAdapter() {
    if (!this.feishuAdapter) {
      throw new Error("Feishu adapter is not initialized");
    }
    return this.feishuAdapter;
  }

  async resolveWorkspaceStats(workspaceRoot) {
    const candidates = buildWorkspaceStatCandidates(workspaceRoot);
    let notFound = false;

    for (const candidate of candidates) {
      try {
        const stats = await fs.promises.stat(candidate);
        return {
          exists: true,
          isDirectory: stats.isDirectory(),
        };
      } catch (error) {
        if (error?.code === "ENOENT") {
          notFound = true;
          continue;
        }
        throw error;
      }
    }

    if (notFound) {
      return { exists: false, isDirectory: false };
    }
  }
}

function buildWorkspaceStatCandidates(workspaceRoot) {
  const normalized = String(workspaceRoot || "").trim();
  if (!normalized) {
    return [normalized];
  }

  const candidates = [normalized];
  const windowsDriveMatch = normalized.match(/^([A-Za-z]):[\\/](.*)$/);
  if (process.platform !== "win32" && windowsDriveMatch) {
    const drive = windowsDriveMatch[1].toLowerCase();
    const rest = windowsDriveMatch[2].replace(/\\/g, "/");
    candidates.push(`/mnt/${drive}/${rest}`);
  }

  return [...new Set(candidates)];
}

function attachRuntimeForwarders() {
  const proto = FeishuBotRuntime.prototype;

  const plainForwarders = {
    buildCardResponse,
    buildCardToast,
    buildCompletionNoticeCard,
    buildEffortInfoText,
    buildEffortListText,
    buildEffortValidationErrorText,
    buildHelpCardText,
    buildModelInfoText,
    buildModelListText,
    buildModelValidationErrorText,
    buildStatusPanelCard,
    buildThreadMessagesSummary,
    buildThreadPickerCard,
    buildWorkspaceBindingsCard,
    listBoundWorkspaces,
  };

  for (const [methodName, fn] of Object.entries(plainForwarders)) {
    proto[methodName] = function forwardedPlain(...args) {
      return fn(...args);
    };
  }

  const runtimeFirstForwarders = {
    dispatchTextCommand: runtimeCommands.dispatchTextCommand,
    resolveBindingKey: runtimeState.resolveBindingKey,
    resolveIdeaWorkspaceContext: ideaRuntime.resolveIdeaWorkspaceContext,
    resolveWorkspaceContext: workspaceRuntime.resolveWorkspaceContext,
    resolveWorkspaceThreadState: threadRuntime.resolveWorkspaceThreadState,
    ensureThreadAndSendMessage: threadRuntime.ensureThreadAndSendMessage,
    ensureThreadResumed: threadRuntime.ensureThreadResumed,
    resolveWorkspaceRootForBinding: runtimeState.resolveWorkspaceRootForBinding,
    resolveThreadIdForBinding: runtimeState.resolveThreadIdForBinding,
    setThreadBindingKey: runtimeState.setThreadBindingKey,
    setThreadWorkspaceRoot: runtimeState.setThreadWorkspaceRoot,
    setThreadParentThreadId: runtimeState.setThreadParentThreadId,
    setThreadTitle: runtimeState.setThreadTitle,
    resolveThreadParentThreadId: runtimeState.resolveThreadParentThreadId,
    resolveThreadTitle: runtimeState.resolveThreadTitle,
    setThreadTaskSummary: runtimeState.setThreadTaskSummary,
    resolveThreadTaskSummary: runtimeState.resolveThreadTaskSummary,
    resolveThreadCommandHistory: runtimeState.resolveThreadCommandHistory,
    clearThreadTaskSummary: runtimeState.clearThreadTaskSummary,
    recordThreadCommandEvent: runtimeState.recordThreadCommandEvent,
    resolveLastChatContext: runtimeState.resolveLastChatContext,
    setPendingBindingContext: runtimeState.setPendingBindingContext,
    setPendingThreadContext: runtimeState.setPendingThreadContext,
    setReplyCardEntry: runtimeState.setReplyCardEntry,
    setCurrentRunKeyForThread: runtimeState.setCurrentRunKeyForThread,
    resolveWorkspaceRootForThread: runtimeState.resolveWorkspaceRootForThread,
    rememberApprovalPrefixForWorkspace: approvalPolicyRuntime.rememberApprovalPrefixForWorkspace,
    shouldAutoApproveRequest: approvalPolicyRuntime.shouldAutoApproveRequest,
    tryAutoApproveRequest: approvalPolicyRuntime.tryAutoApproveRequest,
    applyApprovalDecision: approvalRuntime.applyApprovalDecision,
    handleBindCommand: workspaceRuntime.handleBindCommand,
    handleIdeaCommand: ideaRuntime.handleIdeaCommand,
    deleteIdeaEntry: ideaRuntime.deleteIdeaEntry,
    restoreIdeaEntry: ideaRuntime.restoreIdeaEntry,
    handleWhereCommand: workspaceRuntime.handleWhereCommand,
    showStatusPanel: workspaceRuntime.showStatusPanel,
    handleMessageCommand: workspaceRuntime.handleMessageCommand,
    handleHelpCommand: workspaceRuntime.handleHelpCommand,
    handleUnknownCommand: workspaceRuntime.handleUnknownCommand,
    handleWorkspacesCommand: workspaceRuntime.handleWorkspacesCommand,
    registerWorkspacePanelCard: workspaceRuntime.registerWorkspacePanelCard,
    refreshWorkspacePanelByMessageId: workspaceRuntime.refreshWorkspacePanelByMessageId,
    scheduleWorkspacePanelRefresh: workspaceRuntime.scheduleWorkspacePanelRefresh,
    showThreadPicker: workspaceRuntime.showThreadPicker,
    handleNewCommand: threadRuntime.handleNewCommand,
    handleSwitchCommand: threadRuntime.handleSwitchCommand,
    showThreadFullResultById: threadRuntime.showThreadFullResultById,
    handleRemoveCommand: workspaceRuntime.handleRemoveCommand,
    handleModelCommand: workspaceRuntime.handleModelCommand,
    handleEffortCommand: workspaceRuntime.handleEffortCommand,
    refreshWorkspaceThreads: threadRuntime.refreshWorkspaceThreads,
    describeWorkspaceStatus: threadRuntime.describeWorkspaceStatus,
    switchThreadById: threadRuntime.switchThreadById,
    handleStopCommand: eventsRuntime.handleStopCommand,
    handleCodexMessage: eventsRuntime.handleCodexMessage,
    handleApprovalCommand: approvalRuntime.handleApprovalCommand,
    deliverToFeishu: eventsRuntime.deliverToFeishu,
    persistIdeaCaptureCompletion: ideaRuntime.persistIdeaCaptureCompletion,
    persistIdeaCaptureDraft: ideaRuntime.persistIdeaCaptureDraft,
    captureIdeaImmediately: ideaRuntime.captureIdeaImmediately,
    prepareIdeaTurnInput: ideaRuntime.prepareIdeaTurnInput,
    rebuildIdeaCategoryIndexes: ideaRuntime.rebuildIdeaCategoryIndexes,
    sendInfoCardMessage,
    sendInteractiveApprovalCard,
    updateInteractiveCard,
    sendInteractiveCard,
    patchInteractiveCard,
    handleCardAction,
    dispatchCardAction: runtimeCommands.dispatchCardAction,
    handlePanelCardAction: runtimeCommands.handlePanelCardAction,
    handleThreadCardAction: runtimeCommands.handleThreadCardAction,
    handleWorkspaceCardAction: runtimeCommands.handleWorkspaceCardAction,
    queueCardActionWithFeedback,
    runCardActionTask,
    handleApprovalCardActionAsync: approvalRuntime.handleApprovalCardActionAsync,
    sendCardActionFeedbackByContext,
    sendCardActionFeedback,
    switchWorkspaceByPath: workspaceRuntime.switchWorkspaceByPath,
    removeWorkspaceByPath: workspaceRuntime.removeWorkspaceByPath,
    upsertAssistantReplyCard,
    addPendingReaction,
    movePendingReactionToThread,
    clearPendingReactionForBinding,
    clearPendingReactionForThread,
    disposeReplyRunState,
    cleanupThreadRuntimeState: runtimeState.cleanupThreadRuntimeState,
    pruneRuntimeMapSizes: runtimeState.pruneRuntimeMapSizes,
  };

  for (const [methodName, fn] of Object.entries(runtimeFirstForwarders)) {
    proto[methodName] = function forwardedRuntimeFirst(...args) {
      return fn(this, ...args);
    };
  }

  proto.getCodexParamsForWorkspace = function getCodexParamsForWorkspace(bindingKey, workspaceRoot) {
    return this.sessionStore.getCodexParamsForWorkspace(bindingKey, workspaceRoot);
  };
}

attachRuntimeForwarders();

function maskSecret(value) {
  if (!value) {
    return "";
  }
  if (value.length <= 6) {
    return "***";
  }
  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}

module.exports = { FeishuBotRuntime };
