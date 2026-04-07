const fs = require("fs");
const path = require("path");
const { normalizeModelCatalog } = require("../../shared/model-catalog");
const { normalizeWorkspacePath } = require("../../shared/workspace-paths");
const { repairPotentialMojibake } = require("../../shared/text-repair");

class SessionStore {
  constructor({ filePath }) {
    this.filePath = filePath;
    this.state = createEmptyState();
    this.ensureParentDirectory();
    this.load();
  }

  ensureParentDirectory() {
    const parentDirectory = path.dirname(this.filePath);
    fs.mkdirSync(parentDirectory, { recursive: true });
  }

  load() {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.bindings) {
        this.state = {
          ...createEmptyState(),
          ...parsed,
          bindings: normalizeBindingsState(parsed.bindings || {}),
          approvalCommandAllowlistByWorkspaceRoot: normalizeWorkspaceAllowlistMap(
            parsed.approvalCommandAllowlistByWorkspaceRoot || {}
          ),
          threadNotificationContextByThreadId: parsed.threadNotificationContextByThreadId || {},
          availableModelCatalog: parsed.availableModelCatalog || {
            models: [],
            updatedAt: "",
          },
        };
      }
    } catch {
      this.state = createEmptyState();
    }
  }

  save() {
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2));
  }

  getBinding(bindingKey) {
    return this.state.bindings[bindingKey] || null;
  }

  getActiveWorkspaceRoot(bindingKey) {
    return normalizeWorkspaceRootValue(this.state.bindings[bindingKey]?.activeWorkspaceRoot || "");
  }

  setActiveWorkspaceRoot(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    const current = this.getBinding(bindingKey) || { threadIdByWorkspaceRoot: {} };
    const threadIdByWorkspaceRoot = getThreadMap(current);
    if (normalizedWorkspaceRoot && !(normalizedWorkspaceRoot in threadIdByWorkspaceRoot)) {
      threadIdByWorkspaceRoot[normalizedWorkspaceRoot] = "";
    }

    return this.updateBinding(bindingKey, {
      ...current,
      activeWorkspaceRoot: normalizedWorkspaceRoot,
      threadIdByWorkspaceRoot,
    });
  }

  getThreadIdForWorkspace(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return "";
    }
    return this.state.bindings[bindingKey]?.threadIdByWorkspaceRoot?.[normalizedWorkspaceRoot] || "";
  }

  setThreadIdForWorkspace(bindingKey, workspaceRoot, threadId, extra = {}) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return this.getBinding(bindingKey);
    }

    const current = this.getBinding(bindingKey) || {};
    const threadIdByWorkspaceRoot = {
      ...getThreadMap(current),
      [normalizedWorkspaceRoot]: threadId,
    };

    return this.updateBinding(bindingKey, {
      ...current,
      ...extra,
      activeWorkspaceRoot: normalizedWorkspaceRoot,
      threadIdByWorkspaceRoot,
    });
  }

  clearThreadIdForWorkspace(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return this.getBinding(bindingKey);
    }

    const current = this.getBinding(bindingKey) || {};
    const threadIdByWorkspaceRoot = {
      ...getThreadMap(current),
      [normalizedWorkspaceRoot]: "",
    };

    return this.updateBinding(bindingKey, {
      ...current,
      threadIdByWorkspaceRoot,
    });
  }

  getCodexParamsForWorkspace(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return { model: "", effort: "" };
    }
    const raw = this.state.bindings[bindingKey]?.codexParamsByWorkspaceRoot?.[normalizedWorkspaceRoot];
    if (!raw || typeof raw !== "object") {
      return { model: "", effort: "" };
    }
    return {
      model: normalizeValue(raw.model),
      effort: normalizeValue(raw.effort),
    };
  }

  setCodexParamsForWorkspace(bindingKey, workspaceRoot, { model, effort }) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return this.getBinding(bindingKey);
    }

    const current = this.getBinding(bindingKey) || {};
    const codexParamsByWorkspaceRoot = {
      ...getCodexParamsMap(current),
      [normalizedWorkspaceRoot]: {
        model: normalizeValue(model),
        effort: normalizeValue(effort),
      },
    };

    return this.updateBinding(bindingKey, {
      ...current,
      codexParamsByWorkspaceRoot,
    });
  }

  getIdeaSettingsForWorkspace(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return { enabled: false, inboxRelativePath: "" };
    }
    const raw = this.state.bindings[bindingKey]?.ideaSettingsByWorkspaceRoot?.[normalizedWorkspaceRoot];
    if (!raw || typeof raw !== "object") {
      return { enabled: false, inboxRelativePath: "" };
    }
    return {
      enabled: Boolean(raw.enabled),
      inboxRelativePath: normalizeValue(raw.inboxRelativePath),
    };
  }

  setIdeaSettingsForWorkspace(bindingKey, workspaceRoot, { enabled, inboxRelativePath }) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return this.getBinding(bindingKey);
    }

    const current = this.getBinding(bindingKey) || {};
    const ideaSettingsByWorkspaceRoot = {
      ...getIdeaSettingsMap(current),
      [normalizedWorkspaceRoot]: {
        enabled: Boolean(enabled),
        inboxRelativePath: normalizeValue(inboxRelativePath),
      },
    };

    return this.updateBinding(bindingKey, {
      ...current,
      ideaSettingsByWorkspaceRoot,
    });
  }

  getThreadVisibilityScopeForWorkspace(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return null;
    }
    const raw = this.state.bindings[bindingKey]?.threadVisibilityByWorkspaceRoot?.[normalizedWorkspaceRoot];
    return normalizeThreadVisibilityScope(raw);
  }

  setThreadVisibilityScopeForWorkspace(bindingKey, workspaceRoot, scope = {}) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return this.getBinding(bindingKey);
    }

    const current = this.getBinding(bindingKey) || {};
    const threadVisibilityByWorkspaceRoot = getThreadVisibilityMap(current);
    const normalizedScope = normalizeThreadVisibilityScope(scope);

    if (normalizedScope) {
      threadVisibilityByWorkspaceRoot[normalizedWorkspaceRoot] = normalizedScope;
    } else {
      delete threadVisibilityByWorkspaceRoot[normalizedWorkspaceRoot];
    }

    return this.updateBinding(bindingKey, {
      ...current,
      threadVisibilityByWorkspaceRoot,
    });
  }

  rememberVisibleThreadForWorkspace(bindingKey, workspaceRoot, threadId) {
    const normalizedThreadId = normalizeValue(threadId);
    if (!normalizedThreadId) {
      return this.getBinding(bindingKey);
    }

    const currentScope = this.getThreadVisibilityScopeForWorkspace(bindingKey, workspaceRoot);
    if (!currentScope) {
      return this.getBinding(bindingKey);
    }

    const includeThreadIds = [
      ...new Set([...(currentScope.includeThreadIds || []), normalizedThreadId]),
    ];
    return this.setThreadVisibilityScopeForWorkspace(bindingKey, workspaceRoot, {
      ...currentScope,
      includeThreadIds,
    });
  }

  getApprovalCommandAllowlistForWorkspace(workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return [];
    }
    const allowlist = this.state.approvalCommandAllowlistByWorkspaceRoot?.[normalizedWorkspaceRoot];
    if (!Array.isArray(allowlist)) {
      return [];
    }
    return normalizeCommandAllowlist(allowlist);
  }

  getAvailableModelCatalog() {
    const raw = this.state.availableModelCatalog;
    if (!raw || typeof raw !== "object") {
      return null;
    }
    const models = normalizeModelCatalog(raw.models);
    if (!models.length) {
      return null;
    }
    const updatedAt = normalizeValue(raw.updatedAt);
    return {
      models,
      updatedAt,
    };
  }

  getThreadNotificationContext(threadId) {
    const normalizedThreadId = normalizeValue(threadId);
    if (!normalizedThreadId) {
      return null;
    }
    const raw = this.state.threadNotificationContextByThreadId?.[normalizedThreadId];
    if (!raw || typeof raw !== "object") {
      return null;
    }
    return normalizeThreadNotificationContext(raw);
  }

  setThreadNotificationContext(threadId, context = {}) {
    const normalizedThreadId = normalizeValue(threadId);
    if (!normalizedThreadId) {
      return null;
    }

    const current = this.getThreadNotificationContext(normalizedThreadId) || {};
    const next = normalizeThreadNotificationContext({
      ...current,
      ...context,
      provider: normalizeValue(context.provider) || current.provider || "",
      workspaceId: normalizeValue(context.workspaceId) || current.workspaceId || "",
      chatId: normalizeValue(context.chatId) || current.chatId || "",
      threadKey: normalizeValue(context.threadKey) || current.threadKey || "",
      senderId: normalizeValue(context.senderId) || current.senderId || "",
      messageId: normalizeValue(context.messageId) || current.messageId || "",
      receivedAt: normalizeValue(context.receivedAt) || current.receivedAt || new Date().toISOString(),
    });
    if (!next?.chatId) {
      return current || null;
    }

    this.state.threadNotificationContextByThreadId = {
      ...(this.state.threadNotificationContextByThreadId || {}),
      [normalizedThreadId]: next,
    };
    this.save();
    return next;
  }

  resolveWorkspaceBindingByThreadId(threadId) {
    const normalizedThreadId = normalizeValue(threadId);
    if (!normalizedThreadId) {
      return null;
    }

    for (const [bindingKey, binding] of Object.entries(this.state.bindings || {})) {
      const threadIdByWorkspaceRoot = binding?.threadIdByWorkspaceRoot;
      if (!threadIdByWorkspaceRoot || typeof threadIdByWorkspaceRoot !== "object") {
        continue;
      }
      for (const [workspaceRoot, boundThreadId] of Object.entries(threadIdByWorkspaceRoot)) {
        if (normalizeValue(boundThreadId) !== normalizedThreadId) {
          continue;
        }
        return {
          bindingKey,
          workspaceRoot: normalizeWorkspaceRootValue(workspaceRoot),
          binding,
        };
      }
    }

    return null;
  }

  setAvailableModelCatalog(models) {
    const normalizedModels = normalizeModelCatalog(models);
    if (!normalizedModels.length) {
      return null;
    }

    this.state.availableModelCatalog = {
      models: normalizedModels,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.state.availableModelCatalog;
  }

  rememberApprovalCommandPrefixForWorkspace(workspaceRoot, commandTokens) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    const normalizedTokens = normalizeCommandTokens(commandTokens);
    if (!normalizedWorkspaceRoot || !normalizedTokens.length) {
      return null;
    }

    const currentAllowlist = this.getApprovalCommandAllowlistForWorkspace(normalizedWorkspaceRoot);
    const exists = currentAllowlist.some((prefix) => (
      prefix.length === normalizedTokens.length
      && prefix.every((token, index) => token === normalizedTokens[index])
    ));
    if (exists) {
      return currentAllowlist;
    }

    this.state.approvalCommandAllowlistByWorkspaceRoot = {
      ...(this.state.approvalCommandAllowlistByWorkspaceRoot || {}),
      [normalizedWorkspaceRoot]: [...currentAllowlist, normalizedTokens],
    };
    this.save();
    return this.state.approvalCommandAllowlistByWorkspaceRoot[normalizedWorkspaceRoot];
  }

  removeWorkspace(bindingKey, workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return this.getBinding(bindingKey);
    }

    const current = this.getBinding(bindingKey) || {};
    const threadIdByWorkspaceRoot = getThreadMap(current);
    const codexParamsByWorkspaceRoot = getCodexParamsMap(current);
    const ideaSettingsByWorkspaceRoot = getIdeaSettingsMap(current);
    const threadVisibilityByWorkspaceRoot = getThreadVisibilityMap(current);
    const hasWorkspaceEntry = Object.prototype.hasOwnProperty.call(
      threadIdByWorkspaceRoot,
      normalizedWorkspaceRoot
    );
    const activeWorkspaceRoot = normalizeWorkspaceRootValue(current.activeWorkspaceRoot);
    if (!hasWorkspaceEntry && activeWorkspaceRoot !== normalizedWorkspaceRoot) {
      return current;
    }

    delete threadIdByWorkspaceRoot[normalizedWorkspaceRoot];
    delete codexParamsByWorkspaceRoot[normalizedWorkspaceRoot];
    delete ideaSettingsByWorkspaceRoot[normalizedWorkspaceRoot];
    delete threadVisibilityByWorkspaceRoot[normalizedWorkspaceRoot];

    const nextActiveWorkspaceRoot = activeWorkspaceRoot === normalizedWorkspaceRoot
      ? (Object.keys(threadIdByWorkspaceRoot).sort((left, right) => left.localeCompare(right))[0] || "")
      : activeWorkspaceRoot;

    return this.updateBinding(bindingKey, {
      ...current,
      activeWorkspaceRoot: nextActiveWorkspaceRoot,
      codexParamsByWorkspaceRoot,
      ideaSettingsByWorkspaceRoot,
      threadVisibilityByWorkspaceRoot,
      threadIdByWorkspaceRoot,
    });
  }

  updateBinding(bindingKey, nextBinding) {
    this.state.bindings[bindingKey] = {
      ...normalizeBindingState(nextBinding),
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.state.bindings[bindingKey];
  }

  cloneBinding(sourceBindingKey, targetBindingKey, metadata = {}) {
    const normalizedSourceKey = normalizeValue(sourceBindingKey);
    const normalizedTargetKey = normalizeValue(targetBindingKey);
    if (!normalizedSourceKey || !normalizedTargetKey) {
      return null;
    }
    if (normalizedSourceKey === normalizedTargetKey) {
      return this.getBinding(normalizedTargetKey);
    }

    const source = this.getBinding(normalizedSourceKey);
    if (!source) {
      return null;
    }

    return this.updateBinding(normalizedTargetKey, {
      ...source,
      workspaceId: normalizeValue(metadata.workspaceId) || normalizeValue(source.workspaceId),
      chatId: normalizeValue(metadata.chatId) || normalizeValue(source.chatId),
      threadKey: normalizeValue(metadata.threadKey) || normalizeValue(source.threadKey),
      senderId: normalizeValue(metadata.senderId) || normalizeValue(source.senderId),
      activeWorkspaceRoot: normalizeWorkspaceRootValue(source.activeWorkspaceRoot),
      threadIdByWorkspaceRoot: getThreadMap(source),
      codexParamsByWorkspaceRoot: getCodexParamsMap(source),
      ideaSettingsByWorkspaceRoot: getIdeaSettingsMap(source),
      threadVisibilityByWorkspaceRoot: getThreadVisibilityMap(source),
    });
  }

  buildSenderBindingKey({ workspaceId, chatId, senderId }) {
    return `${workspaceId}:${chatId}:sender:${senderId}`;
  }

  buildChatBindingKey({ workspaceId, chatId }) {
    return `${workspaceId}:${chatId}:chat`;
  }

  buildThreadBindingKey({ workspaceId, chatId, threadKey, messageId }) {
    const normalizedThreadKey = normalizeValue(threadKey);
    const normalizedMessageId = normalizeValue(messageId);
    const hasStableThreadKey = normalizedThreadKey && normalizedThreadKey !== normalizedMessageId;

    if (!hasStableThreadKey) {
      return "";
    }
    return `${workspaceId}:${chatId}:thread:${normalizedThreadKey}`;
  }

  buildBindingKey({ workspaceId, chatId, threadKey, senderId, messageId }) {
    const threadBindingKey = this.buildThreadBindingKey({
      workspaceId,
      chatId,
      threadKey,
      messageId,
    });
    if (threadBindingKey) {
      return threadBindingKey;
    }
    return this.buildSenderBindingKey({ workspaceId, chatId, senderId });
  }

}

function normalizeValue(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeWorkspaceRootValue(value) {
  const repaired = repairPotentialMojibake(normalizeValue(value));
  return normalizeWorkspacePath(repaired);
}

function createEmptyState() {
  return {
    bindings: {},
    approvalCommandAllowlistByWorkspaceRoot: {},
    threadNotificationContextByThreadId: {},
    availableModelCatalog: {
      models: [],
      updatedAt: "",
    },
  };
}

function getThreadMap(binding) {
  return { ...(binding?.threadIdByWorkspaceRoot || {}) };
}

function getCodexParamsMap(binding) {
  return { ...(binding?.codexParamsByWorkspaceRoot || {}) };
}

function getIdeaSettingsMap(binding) {
  return { ...(binding?.ideaSettingsByWorkspaceRoot || {}) };
}

function getThreadVisibilityMap(binding) {
  return { ...(binding?.threadVisibilityByWorkspaceRoot || {}) };
}

function normalizeCommandTokens(tokens) {
  if (!Array.isArray(tokens)) {
    return [];
  }
  return tokens
    .map((token) => (typeof token === "string" ? token.trim() : ""))
    .filter(Boolean);
}

function normalizeCommandAllowlist(allowlist) {
  if (!Array.isArray(allowlist)) {
    return [];
  }
  return allowlist
    .map((tokens) => normalizeCommandTokens(tokens))
    .filter((tokens) => tokens.length > 0);
}

function normalizeThreadNotificationContext(value) {
  if (!value || typeof value !== "object") {
    return null;
  }

  const normalized = {
    provider: normalizeValue(value.provider),
    workspaceId: normalizeValue(value.workspaceId),
    chatId: normalizeValue(value.chatId),
    threadKey: normalizeValue(value.threadKey),
    senderId: normalizeValue(value.senderId),
    messageId: normalizeValue(value.messageId),
    receivedAt: normalizeValue(value.receivedAt),
  };

  return normalized.chatId ? normalized : null;
}

function normalizeThreadVisibilityScope(value) {
  if (!value || typeof value !== "object") {
    return null;
  }

  const sinceTimestamp = Math.max(0, Math.floor(Number(value.sinceTimestamp || 0)));
  const includeThreadIds = [
    ...new Set(
      (Array.isArray(value.includeThreadIds) ? value.includeThreadIds : [])
        .map((item) => normalizeValue(item))
        .filter(Boolean)
    ),
  ];

  if (!sinceTimestamp && includeThreadIds.length === 0) {
    return null;
  }

  return {
    sinceTimestamp,
    includeThreadIds,
  };
}

function normalizeBindingsState(bindings) {
  const normalized = {};
  for (const [bindingKey, binding] of Object.entries(bindings || {})) {
    normalized[normalizeValue(bindingKey)] = normalizeBindingState(binding);
  }
  return normalized;
}

function normalizeBindingState(binding) {
  if (!binding || typeof binding !== "object") {
    return {
      activeWorkspaceRoot: "",
      threadIdByWorkspaceRoot: {},
    };
  }

  const threadIdByWorkspaceRoot = normalizeThreadIdMap(binding.threadIdByWorkspaceRoot);
  const codexParamsByWorkspaceRoot = normalizeCodexParamsMap(binding.codexParamsByWorkspaceRoot);
  const ideaSettingsByWorkspaceRoot = normalizeIdeaSettingsMap(binding.ideaSettingsByWorkspaceRoot);
  const threadVisibilityByWorkspaceRoot = normalizeThreadVisibilityMap(binding.threadVisibilityByWorkspaceRoot);
  const activeWorkspaceRoot = resolveCanonicalWorkspaceRoot(binding.activeWorkspaceRoot, [
    ...Object.keys(threadIdByWorkspaceRoot),
    ...Object.keys(codexParamsByWorkspaceRoot),
    ...Object.keys(ideaSettingsByWorkspaceRoot),
    ...Object.keys(threadVisibilityByWorkspaceRoot),
  ]);

  if (activeWorkspaceRoot && !(activeWorkspaceRoot in threadIdByWorkspaceRoot)) {
    threadIdByWorkspaceRoot[activeWorkspaceRoot] = "";
  }

  return {
    ...binding,
    activeWorkspaceRoot,
    threadIdByWorkspaceRoot,
    codexParamsByWorkspaceRoot,
    ideaSettingsByWorkspaceRoot,
    threadVisibilityByWorkspaceRoot,
  };
}

function normalizeThreadIdMap(map) {
  const normalized = {};
  for (const [workspaceRoot, threadId] of Object.entries(map || {})) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      continue;
    }
    const normalizedThreadId = normalizeValue(threadId);
    if (!(normalizedWorkspaceRoot in normalized) || normalizedThreadId) {
      normalized[normalizedWorkspaceRoot] = normalizedThreadId;
    }
  }
  return normalized;
}

function normalizeCodexParamsMap(map) {
  const normalized = {};
  for (const [workspaceRoot, params] of Object.entries(map || {})) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      continue;
    }
    const current = normalized[normalizedWorkspaceRoot] || { model: "", effort: "" };
    const next = {
      model: normalizeValue(params?.model) || current.model || "",
      effort: normalizeValue(params?.effort) || current.effort || "",
    };
    normalized[normalizedWorkspaceRoot] = next;
  }
  return normalized;
}

function normalizeIdeaSettingsMap(map) {
  const normalized = {};
  for (const [workspaceRoot, settings] of Object.entries(map || {})) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      continue;
    }
    normalized[normalizedWorkspaceRoot] = {
      enabled: Boolean(settings?.enabled),
      inboxRelativePath: normalizeValue(settings?.inboxRelativePath),
    };
  }
  return normalized;
}

function normalizeThreadVisibilityMap(map) {
  const normalized = {};
  for (const [workspaceRoot, scope] of Object.entries(map || {})) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      continue;
    }
    const normalizedScope = normalizeThreadVisibilityScope(scope);
    if (!normalizedScope) {
      continue;
    }
    const current = normalized[normalizedWorkspaceRoot] || null;
    normalized[normalizedWorkspaceRoot] = current
      ? mergeThreadVisibilityScope(current, normalizedScope)
      : normalizedScope;
  }
  return normalized;
}

function mergeThreadVisibilityScope(current, incoming) {
  return {
    sinceTimestamp: resolveMergedSinceTimestamp(current.sinceTimestamp, incoming.sinceTimestamp),
    includeThreadIds: [
      ...new Set([...(current.includeThreadIds || []), ...(incoming.includeThreadIds || [])]),
    ],
  };
}

function resolveMergedSinceTimestamp(left, right) {
  const leftValue = Math.max(0, Math.floor(Number(left || 0)));
  const rightValue = Math.max(0, Math.floor(Number(right || 0)));
  if (!leftValue) {
    return rightValue;
  }
  if (!rightValue) {
    return leftValue;
  }
  return Math.min(leftValue, rightValue);
}

function resolveCanonicalWorkspaceRoot(activeWorkspaceRoot, candidates) {
  const normalizedActiveWorkspaceRoot = normalizeWorkspaceRootValue(activeWorkspaceRoot);
  if (normalizedActiveWorkspaceRoot) {
    return normalizedActiveWorkspaceRoot;
  }
  return [...new Set((candidates || []).map((item) => normalizeWorkspaceRootValue(item)).filter(Boolean))][0] || "";
}

function normalizeWorkspaceAllowlistMap(map) {
  const normalized = {};
  for (const [workspaceRoot, allowlist] of Object.entries(map || {})) {
    const normalizedWorkspaceRoot = normalizeWorkspaceRootValue(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      continue;
    }
    const current = normalized[normalizedWorkspaceRoot] || [];
    normalized[normalizedWorkspaceRoot] = [
      ...current,
      ...normalizeCommandAllowlist(allowlist),
    ];
  }
  return normalized;
}

module.exports = { SessionStore };
