// ── AI Assistant Feature Module ─────────────────────────────────────────────
// Extracted from static/js/chat.js (Phase 1 frontend modularization).
// Fixes included:
//  - R4: per-account localStorage & SecureKV isolation (never reads unowned legacy keys)
//  - R4: forwardMessagesToAiAssistant sends directly without overwriting composer draft
//        or relying on sleep(30) / fake success return
//  - B:  IME composition guard on AI composer & AI search Enter handling
//  - Search cleanup on assistant switch / history clear

const AI_MODEL_SETTINGS_KEY = 'ichat_ai_model_settings';
const AI_HISTORY_KEY = 'ichat_ai_history';
const AI_CONVERSATION_ID = 'ai-assistant';
const AI_ASSISTANTS_KEY = 'ichat_ai_assistants';
const AI_ENDPOINT_HISTORY_KEY = 'ichat_ai_endpoint_history';

let aiServiceStatus = { label: 'ai_status_checking', model: '' };
const AI_DEFAULT_MODEL_SETTINGS = {
  endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  apiKey: '',
  model: 'qwen-plus'
};
const AI_ENDPOINT_PRESETS = [
  {
    label: 'DashScope Qwen',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  },
  {
    label: 'OpenAI',
    endpoint: 'https://api.openai.com/v1/chat/completions',
  },
  {
    label: 'Anthropic Claude',
    endpoint: 'https://api.anthropic.com/v1/messages',
  },
  {
    label: '4Router',
    endpoint: 'https://4router.net/v1/chat/completions',
  },
];

function getVerifiedAiUserId() {
  if (typeof myUserId === 'number' && Number.isInteger(myUserId) && myUserId > 0) {
    return myUserId;
  }
  if (typeof document !== 'undefined') {
    const keyScript = document.getElementById('ichat-key-manager-script');
    const parsed = keyScript ? parseInt(keyScript.dataset.currentUserId, 10) : NaN;
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function getAiAccountScopePrefix() {
  const uid = getVerifiedAiUserId();
  return uid ? `u:${uid}:` : null;
}

function getAiAssistantsStorageKey() {
  const prefix = getAiAccountScopePrefix();
  return prefix ? `${prefix}${AI_ASSISTANTS_KEY}` : null;
}

function getAiEndpointHistoryStorageKey() {
  const prefix = getAiAccountScopePrefix();
  return prefix ? `${prefix}${AI_ENDPOINT_HISTORY_KEY}` : null;
}

function getAiHistoryKey(sessionId = activeAiAssistantId) {
  const prefix = getAiAccountScopePrefix();
  const normalizedId = String(sessionId || AI_CONVERSATION_ID);
  return prefix ? `${prefix}${AI_HISTORY_KEY}:${normalizedId}` : null;
}

function getAiModelSettingsKey(sessionId = activeAiAssistantId) {
  const prefix = getAiAccountScopePrefix();
  const normalizedId = String(sessionId || AI_CONVERSATION_ID);
  return prefix ? `${prefix}${AI_MODEL_SETTINGS_KEY}:${normalizedId}` : null;
}

function getAiHistoryStorageKeys() {
  const prefix = getAiAccountScopePrefix();
  if (!prefix) return [];
  const fullPrefix = `${prefix}${AI_HISTORY_KEY}:`;
  const defaultKey = `${fullPrefix}${AI_CONVERSATION_ID}`;
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(fullPrefix)) keys.push(k);
  }
  if (!keys.includes(defaultKey)) keys.push(defaultKey);
  return keys;
}

function _isAiImeComposing(e, el) {
  return Boolean(
    e && (e.isComposing || e.keyCode === 229)
    || (el && el.dataset && el.dataset.imeComposing === '1')
  );
}

function _bindAiImeTracking(el) {
  if (!el || el.dataset.aiImeBound === '1') return;
  el.dataset.aiImeBound = '1';
  el.addEventListener('compositionstart', () => {
    el.dataset.imeComposing = '1';
  });
  el.addEventListener('compositionend', () => {
    el.dataset.imeComposing = '0';
  });
}

function getAiAssistantSessions() {
  const storageKey = getAiAssistantsStorageKey();
  const defaultSession = {
    id: AI_CONVERSATION_ID,
    title: 'AI Assistant',
    created_at: new Date().toISOString(),
  };
  if (!storageKey) {
    return [defaultSession];
  }
  let sessions = [];
  try {
    sessions = JSON.parse(localStorage.getItem(storageKey) || '[]');
  } catch (err) {
    sessions = [];
  }
  if (!Array.isArray(sessions)) sessions = [];
  if (!sessions.some(session => session && session.id === AI_CONVERSATION_ID)) {
    sessions.unshift(defaultSession);
  }
  localStorage.setItem(storageKey, JSON.stringify(sessions));
  return sessions;
}

function getAiAssistantSession(sessionId = activeAiAssistantId) {
  const sessions = getAiAssistantSessions();
  return sessions.find(session => session.id === sessionId) || sessions[0];
}

function getAiHistory(sessionId = activeAiAssistantId) {
  // T21: served from the secure-KV cache (hydrated at startup, encrypted at
  // rest on desktop builds) - AI history may contain user prompts.
  const key = getAiHistoryKey(sessionId);
  if (!key) return [];
  const cached = secureKvCache[key];
  return Array.isArray(cached) ? cached : [];
}

function setAiHistory(history, sessionId = activeAiAssistantId) {
  const key = getAiHistoryKey(sessionId);
  if (!key) return;
  secureKvWrite(key, history || []);
}

function getAiDisplayModel(sessionId = activeAiAssistantId) {
  return sessionId === activeSpecialChatId ? aiServiceStatus.model : '';
}

function getAiProviderInfo(modelId = getAiDisplayModel()) {
  const key = String(modelId || '').toLowerCase();
  if (key.includes('claude')) {
    return {
      key: 'claude',
      model: modelId,
      providerName: 'Claude',
      displayName: 'Claude Assistant',
      shortLabel: 'C',
      iconUrl: '/static/images/ai-model-claude.svg',
    };
  }
  if (key.includes('gpt') || key.startsWith('o1') || key.startsWith('o3') || key.startsWith('o4') || key.includes('openai')) {
    return {
      key: 'gpt',
      model: modelId,
      providerName: 'GPT',
      displayName: 'GPT Assistant',
      shortLabel: 'GPT',
      iconUrl: '/static/images/ai-model-gpt.svg',
    };
  }
  if (key.includes('qwen') || key.includes('tongyi')) {
    return {
      key: 'qwen',
      model: modelId,
      providerName: 'Qwen',
      displayName: 'Qwen Assistant',
      shortLabel: 'Q',
      iconUrl: '/static/images/ai-model-qwen.svg',
    };
  }
  return {
    key: 'ai',
    model: modelId,
    providerName: 'AI',
    displayName: 'AI Assistant',
    shortLabel: 'AI',
    iconUrl: '',
  };
}

function renderAiAvatarInner(info) {
  if (info && info.iconUrl) {
    return `<img src="${escapeHtml(info.iconUrl)}" alt="${escapeHtml(info.providerName)}" class="ai-model-logo-img">`;
  }
  return escapeHtml((info && info.shortLabel) || 'AI');
}

function renderAiAvatarHtml(className = 'message-avatar', extraClass = '') {
  const info = getAiProviderInfo();
  const classes = info.iconUrl
    ? `${className} ai-model-avatar ${extraClass}`
    : `${className} ai-default-avatar flex items-center justify-center font-bold text-xs ${extraClass}`;
  return `<div class="${classes}" title="${escapeHtml(info.displayName)}">${renderAiAvatarInner(info)}</div>`;
}

window.renderAiAvatarHtml = renderAiAvatarHtml;

function applyAiAvatarToElement(el, sizeClass) {
  if (!el) return;
  el.removeAttribute('data-peer-avatar');
  const info = getAiProviderInfo();
  el.style.removeProperty("background-color");
  el.className = sizeClass + (info.iconUrl
    ? ' ai-model-avatar flex items-center justify-center'
    : ' ai-default-avatar flex items-center justify-center font-bold shadow-sm');
  el.innerHTML = renderAiAvatarInner(info);
  el.title = info.displayName;
}

function updateAiHeaderModel() {
  const info = getAiProviderInfo();
  const headerTitle = document.getElementById("ai-header-title");
  if (headerTitle) headerTitle.textContent = info.iconUrl
    ? info.displayName
    : window.t("menu_ai_assistant", "AI Assistant");
  applyAiAvatarToElement(
    document.getElementById("ai-header-avatar"),
    "chat-header-avatar overflow-hidden"
  );
  // History can render before the model status arrives. Keep the bubbles in place.
  const avatars = aiServiceStatus.label === "ai_status_checking"
    ? "#ai-greeting-avatar"
    : "#ai-history-container .message-avatar";
  document.querySelectorAll(avatars).forEach(avatar => {
    applyAiAvatarToElement(avatar, "message-avatar");
  });
  const headerStatus = document.getElementById("ai-header-model-status");
  if (headerStatus) {
    headerStatus.dataset.i18n = aiServiceStatus.label;
    headerStatus.textContent = window.t(aiServiceStatus.label);
  }
  setDetailsHidden("ai-suggestions-row", aiServiceStatus.label !== "ai_status_configured");
  if (activeSpecialChatId === activeAiAssistantId) {
    updateAiModelSummary();
  }
}

async function refreshAiServiceStatus() {
  const sessionId = activeAiAssistantId;
  const pending = { label: 'ai_status_checking', model: '' };
  aiServiceStatus = pending;
  updateAiHeaderModel();

  let status = { label: 'ai_status_unknown', model: '' };
  try {
    const data = await apiFetch('/api/ai/status/', {
      method: 'POST',
      body: JSON.stringify({ model_config: getAiRequestConfigForSend(sessionId) }),
    });
    if (data.mock_mode === true) {
      status = { label: 'ai_status_mock', model: '' };
    } else if (data.mock_mode === false && typeof data.active_model === 'string' && data.active_model) {
      status = { label: 'ai_status_configured', model: data.active_model };
    }
  } catch (_) {
    // The service can still accept requests if the status lookup fails.
  }

  if (aiServiceStatus !== pending || activeSpecialChatId !== sessionId) return;
  aiServiceStatus = status;
  updateAiHeaderModel();
  refreshAiConversationListItem();
}

function getAiConversationListItem(sessionId = activeAiAssistantId) {
  const session = getAiAssistantSession(sessionId);
  const history = getAiHistory(sessionId);
  const lastTurn = history.length ? history[history.length - 1] : null;
  const lastDate = lastTurn && lastTurn.created_at ? new Date(lastTurn.created_at) : null;
  const info = getAiProviderInfo(getAiDisplayModel(sessionId));
  return {
    id: sessionId,
    type: 'ai',
    is_ai_assistant: true,
    name: session && session.title ? session.title : info.displayName,
    model_display_name: info.displayName,
    initials: info.shortLabel,
    avatar_url: info.iconUrl,
    avatar_fit: info.iconUrl ? 'contain' : '',
    avatar_color: '#5b6ee1',
    is_secure: false,
    unread: 0,
    last_message_preview: lastTurn
      ? (lastTurn.role === 'user' ? `${currentLanguage === 'zh' ? '你' : 'You'}: ${lastTurn.content}` : lastTurn.content)
      : (currentLanguage === 'zh' ? '端云智能对话 · 点击开始提问' : 'Ask anything to get started'),
    last_message_at: lastDate && !Number.isNaN(lastDate.getTime()) ? lastDate.toISOString() : null,
  };
}

window.getAiAssistantForwardTargets = function() {
  return getAiAssistantSessions().map(function(session) {
    return getAiConversationListItem(session.id);
  });
};

function refreshAiConversationListItem() {
  renderChatList();
}

function aiTurnToMessage(turn, index) {
  const id = turn.id || `ai-msg-${turn.role}-${index}`;
  const createdAt = turn.created_at || new Date().toISOString();
  return {
    id,
    text: turn.content || '',
    created_at: createdAt,
    time: formatClockTime(new Date(createdAt)),
    isSelf: turn.role === 'user',
    sender_name: turn.role === 'user' ? (currentLanguage === 'zh' ? '你' : 'You') : getAiProviderInfo().displayName,
    aiRole: turn.role,
    isAiAssistant: true,
    message_type: 'text',
  };
}

function syncAiMessagesForActions(history) {
  aiMessages = (history || getAiHistory()).map(aiTurnToMessage);
}

function findAiTurnById(messageId) {
  return getAiHistory().find(function(turn, index) {
    return String(turn.id || `ai-msg-${turn.role}-${index}`) === String(messageId);
  });
}

window.deleteAiMessage = function(messageId) {
  const history = getAiHistory().filter(function(turn, index) {
    return String(turn.id || `ai-msg-${turn.role}-${index}`) !== String(messageId);
  });
  setAiHistory(history);
  syncAiMessagesForActions(history);
  renderAiHistory(history);
  refreshAiConversationListItem();
};

function createAiAssistantSession() {
  const storageKey = getAiAssistantsStorageKey();
  if (!storageKey) return;
  const sessions = getAiAssistantSessions();
  const id = `ai-assistant-${Date.now()}`;
  const count = sessions.length + 1;
  sessions.push({
    id,
    title: `AI Assistant ${count}`,
    created_at: new Date().toISOString(),
  });
  localStorage.setItem(storageKey, JSON.stringify(sessions));
  setAiModelSettings(AI_DEFAULT_MODEL_SETTINGS, id);
  renderChatList();
  openAiAssistant(id);
}

function deleteAiAssistantSession(sessionId) {
  if (sessionId === AI_CONVERSATION_ID) {
    clearAiAssistantSession(sessionId);
    return;
  }
  const storageKey = getAiAssistantsStorageKey();
  if (!storageKey) return;
  if (!confirm(currentLanguage === 'zh' ? '确定删除这个 AI Assistant 吗？' : 'Delete this AI Assistant?')) return;
  const sessions = getAiAssistantSessions().filter(session => session.id !== sessionId);
  localStorage.setItem(storageKey, JSON.stringify(sessions));
  const historyKey = getAiHistoryKey(sessionId);
  if (historyKey) {
    delete secureKvCache[historyKey];
    secureKvClear(historyKey);
  }
  const settingsKey = getAiModelSettingsKey(sessionId);
  if (settingsKey) {
    localStorage.removeItem(settingsKey);
  }
  if (activeAiAssistantId === sessionId) {
    activeAiAssistantId = AI_CONVERSATION_ID;
    renderChatList();
    openAiAssistant(AI_CONVERSATION_ID);
    return;
  }
  renderChatList();
}

function clearAiAssistantSession(sessionId = activeAiAssistantId) {
  const historyKey = getAiHistoryKey(sessionId);
  if (historyKey) {
    delete secureKvCache[historyKey];
    secureKvClear(historyKey);
  }
  if (activeAiAssistantId === sessionId) {
    closeAiSearch();
    syncAiMessagesForActions([]);
    renderAiHistory([]);
  }
  renderChatList();
}

function renameAiAssistantSession(sessionId) {
  const storageKey = getAiAssistantsStorageKey();
  if (!storageKey) return;
  const sessions = getAiAssistantSessions();
  const session = sessions.find(item => item.id === sessionId);
  if (!session) return;
  const nextTitle = prompt(currentLanguage === 'zh' ? '输入新的 Assistant 名称' : 'Enter a new Assistant name', session.title || 'AI Assistant');
  if (!nextTitle || !nextTitle.trim()) return;
  session.title = nextTitle.trim();
  localStorage.setItem(storageKey, JSON.stringify(sessions));
  renderChatList();
  if (activeAiAssistantId === sessionId) updateAiHeaderModel();
}

function showAiAssistantConversationMenu(e, conv) {
  if (!window.ContextMenu || !conv) return;
  const x = e.clientX || 0;
  const y = e.clientY || 0;
  const items = [
    {
      icon: 'sparkles',
      label: currentLanguage === 'zh' ? '\u65b0\u5efa Assistant' : 'New Assistant',
      onClick: createAiAssistantSession,
    },
    {
      icon: 'edit-3',
      label: currentLanguage === 'zh' ? '\u91cd\u547d\u540d' : 'Rename',
      onClick: function() { renameAiAssistantSession(conv.id); },
    },
    { divider: true },
    {
      icon: 'x-circle',
      label: currentLanguage === 'zh' ? '\u6e05\u7a7a\u5386\u53f2' : 'Clear History',
      onClick: function() { clearAiAssistantSession(conv.id); },
    },
  ];

  if (conv.id !== AI_CONVERSATION_ID) {
    items.push({
      icon: 'trash-2',
      label: currentLanguage === 'zh' ? '\u5220\u9664 Assistant' : 'Delete Assistant',
      danger: true,
      onClick: function() { deleteAiAssistantSession(conv.id); },
    });
  }

  window.ContextMenu.show(x, y, items);
}

function bindAiMessageActionHandlers() {
  const container = document.getElementById("ai-history-container");
  if (!container || container.dataset.aiActionsBound === "1") return;
  container.dataset.aiActionsBound = "1";
  container.addEventListener("contextmenu", function(e) {
    const bubble = e.target.closest(".message-bubble-custom[data-message-id]");
    if (!bubble || !container.contains(bubble)) return;
    const msg = aiMessages.find(function(item) {
      return String(item.id) === String(bubble.dataset.messageId);
    });
    if (!msg || !window.MessageActions || typeof window.MessageActions.showMenu !== 'function') return;
    e.preventDefault();
    e.stopPropagation();
    window.MessageActions.showMenu(e, msg, getAiConversationListItem());
  });
}

function getAiModelSettings(sessionId = activeAiAssistantId) {
  const settingsKey = getAiModelSettingsKey(sessionId);
  if (!settingsKey) return Object.assign({}, AI_DEFAULT_MODEL_SETTINGS);
  try {
    const saved = JSON.parse(localStorage.getItem(settingsKey) || '{}');
    const result = Object.assign({}, AI_DEFAULT_MODEL_SETTINGS, saved || {});
    // Migrate legacy plaintext apiKey: if apiKey has a value, mark configured and clear it
    if (result.apiKey && !result.apiKeyConfigured) {
      result.apiKeyConfigured = true;
      result.apiKey = '';
      localStorage.setItem(settingsKey, JSON.stringify(result));
    }
    return result;
  } catch (err) {
    return Object.assign({}, AI_DEFAULT_MODEL_SETTINGS);
  }
}

function setAiModelSettings(settings, sessionId = activeAiAssistantId) {
  const normalized = Object.assign({}, AI_DEFAULT_MODEL_SETTINGS, settings || {});
  // Never persist the raw API key; use a boolean flag instead.
  // The actual key is stored server-side (encrypted) via UserLLMConfig.
  if (normalized.apiKey) {
    normalized.apiKeyConfigured = true;
  }
  normalized.apiKey = '';
  const settingsKey = getAiModelSettingsKey(sessionId);
  if (settingsKey) {
    localStorage.setItem(settingsKey, JSON.stringify(normalized));
  }
  return normalized;
}

function normalizeAiEndpoint(value) {
  return String(value || '').trim();
}

function getAiEndpointHistory() {
  const storageKey = getAiEndpointHistoryStorageKey();
  if (!storageKey) return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) || '[]');
    return Array.isArray(parsed)
      ? parsed.map(normalizeAiEndpoint).filter(Boolean)
      : [];
  } catch (err) {
    return [];
  }
}

function setAiEndpointHistory(endpoints) {
  const unique = [];
  (endpoints || []).forEach(function(endpoint) {
    const normalized = normalizeAiEndpoint(endpoint);
    if (normalized && !unique.some(item => item.toLowerCase() === normalized.toLowerCase())) {
      unique.push(normalized);
    }
  });
  const sliced = unique.slice(0, 8);
  const storageKey = getAiEndpointHistoryStorageKey();
  if (storageKey) {
    localStorage.setItem(storageKey, JSON.stringify(sliced));
  }
  return sliced;
}

function rememberAiEndpoint(endpoint) {
  const normalized = normalizeAiEndpoint(endpoint);
  if (!normalized) return getAiEndpointHistory();
  return setAiEndpointHistory([normalized].concat(getAiEndpointHistory()));
}

function getAiEndpointOptions() {
  const options = [];
  getAiEndpointHistory().forEach(function(endpoint) {
    options.push({
      label: currentLanguage === 'zh' ? '最近使用' : 'Recent',
      endpoint,
      saved: true,
    });
  });
  AI_ENDPOINT_PRESETS.forEach(function(preset) {
    options.push(Object.assign({ saved: false }, preset));
  });
  const unique = [];
  options.forEach(function(option) {
    if (option.endpoint && !unique.some(item => item.endpoint.toLowerCase() === option.endpoint.toLowerCase())) {
      unique.push(option);
    }
  });
  return unique;
}

function renderAiEndpointMenu() {
  const menu = document.getElementById("ai-model-endpoint-menu");
  const input = document.getElementById("ai-model-endpoint");
  if (!menu) return;
  const current = normalizeAiEndpoint(input && input.value);
  menu.innerHTML = getAiEndpointOptions().map(function(option) {
    const active = current && current.toLowerCase() === option.endpoint.toLowerCase();
    const label = option.saved
      ? `${option.label} · ${option.endpoint.replace(/^https?:\/\//, '').split('/')[0]}`
      : option.label;
    return `<button type="button" class="ai-endpoint-option${active ? ' is-active' : ''}" data-endpoint="${escapeHtml(option.endpoint)}">
      <span class="ai-endpoint-option-title">${escapeHtml(label)}</span>
      <span class="ai-endpoint-option-url">${escapeHtml(option.endpoint)}</span>
    </button>`;
  }).join("");
}

function closeAiEndpointMenu() {
  const menu = document.getElementById("ai-model-endpoint-menu");
  const wrapper = menu ? menu.closest(".ai-endpoint-combobox") : null;
  if (menu) menu.classList.add("hidden");
  if (wrapper) wrapper.classList.remove("is-open");
}

function openAiEndpointMenu() {
  const menu = document.getElementById("ai-model-endpoint-menu");
  const wrapper = menu ? menu.closest(".ai-endpoint-combobox") : null;
  if (!menu) return;
  renderAiEndpointMenu();
  menu.classList.remove("hidden");
  if (wrapper) wrapper.classList.add("is-open");
  if (window.lucide) window.lucide.createIcons();
}

function toggleAiEndpointMenu() {
  const menu = document.getElementById("ai-model-endpoint-menu");
  if (!menu) return;
  if (menu.classList.contains("hidden")) {
    openAiEndpointMenu();
  } else {
    closeAiEndpointMenu();
  }
}

function bindAiEndpointCombobox() {
  const input = document.getElementById("ai-model-endpoint");
  const toggle = document.getElementById("ai-model-endpoint-toggle");
  const menu = document.getElementById("ai-model-endpoint-menu");
  if (!input || !toggle || !menu || menu.dataset.bound === "1") return;
  menu.dataset.bound = "1";

  const key = document.getElementById("ai-model-api-key");
  input.addEventListener("input", () => {
    if (input.dataset.previousEndpoint && input.value.trim() !== input.dataset.previousEndpoint) {
      key.value = "";
      key.placeholder = "sk-...";
    }
    input.dataset.previousEndpoint = input.value.trim();
    scheduleAiModels();
  });
  key.addEventListener("input", () => scheduleAiModels());
  const keyToggle = document.getElementById("ai-model-api-key-toggle");
  if (keyToggle && key) {
    keyToggle.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const revealing = key.type === "password";
      key.type = revealing ? "text" : "password";
      keyToggle.innerHTML = `<i data-lucide="${revealing ? "eye-off" : "eye"}"></i>`;
      if (window.lucide) window.lucide.createIcons();
    });
  }
  document.getElementById("ai-model-name").addEventListener("change", () => {
    aiModelFormEdited = true;
  });

  toggle.addEventListener("click", function(event) {
    event.preventDefault();
    event.stopPropagation();
    toggleAiEndpointMenu();
  });
  input.addEventListener("focus", function() {
    renderAiEndpointMenu();
  });
  input.addEventListener("input", renderAiEndpointMenu);
  menu.addEventListener("click", function(event) {
    const option = event.target.closest(".ai-endpoint-option");
    if (!option) return;
    input.value = option.dataset.endpoint || "";
    input.dispatchEvent(new Event("input"));
    closeAiEndpointMenu();
    input.focus();
  });
  document.addEventListener("click", function(event) {
    if (!menu.closest(".ai-endpoint-combobox").contains(event.target)) {
      closeAiEndpointMenu();
    }
  });
}

let aiModelFormEdited = false;
let aiModelTimer;
let aiModelRequest;
let aiPresetOptions;

function scheduleAiModels(initial = false) {
  clearTimeout(aiModelTimer);
  aiModelRequest?.abort();
  aiModelRequest = null;
  if (!initial) aiModelFormEdited = true;
  const sessionId = activeAiAssistantId;
  const settings = getAiModelSettings(sessionId);
  const address = document.getElementById("ai-model-endpoint");
  const endpoint = address.value.trim();
  const keyInput = document.getElementById("ai-model-api-key");
  const apiKey = normalizeAiApiKeyInput(keyInput.value);
  const useSaved = !keyInput.value && settings.apiKeyConfigured && endpoint === settings.endpoint;
  const select = document.getElementById("ai-model-name");
  const save = document.getElementById("ai-model-save-settings");
  const status = document.getElementById("ai-model-settings-status");
  function showStatus(message) {
    delete status.dataset.i18n;
    status.textContent = message;
  }
  if (!aiPresetOptions) aiPresetOptions = select.cloneNode(true);
  select.replaceChildren(...aiPresetOptions.cloneNode(true).children);
  if (settings.model && !Array.from(select.options).some(option => option.value === settings.model)) {
    select.add(new Option(settings.model, settings.model));
  }
  select.value = settings.model || AI_DEFAULT_MODEL_SETTINGS.model;
  select.disabled = false;
  const validAddress = endpoint && address.validity.valid;
  save.disabled = !validAddress || (!apiKey && !useSaved && Boolean(settings.apiKeyConfigured || keyInput.value));
  if (!validAddress || (!apiKey && !useSaved)) {
    showStatus(window.t("ai_models_hint"));
    return;
  }

  select.disabled = save.disabled = true;
  showStatus(window.t("ai_models_loading"));
  const controller = new AbortController();
  aiModelRequest = controller;
  aiModelTimer = setTimeout(async () => {
    const stale = () => controller !== aiModelRequest || sessionId !== activeAiAssistantId;
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const result = await apiFetch("/api/ai/models/", {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({ assistant_id: sessionId, endpoint, api_key: apiKey })
      });
      if (stale()) return;
      if (!result.models?.length) {
        showStatus(window.t("ai_models_empty"));
        return;
      }
      const options = result.models.map(({ id, name }) =>
        new Option(name && name !== id ? name + " (" + id + ")" : id, id)
      );
      const preserveModel = settings.apiKeyConfigured && endpoint === settings.endpoint && settings.model;
      if (preserveModel && !options.some(option => option.value === settings.model)) {
        options.unshift(new Option(settings.model, settings.model));
      }
      select.replaceChildren(...options);
      if (options.some(option => option.value === settings.model)) select.value = settings.model;
      showStatus(window.t("ai_models_loaded").replace("{count}", String(result.models.length)));
    } catch (error) {
      if (!stale()) {
        showStatus(window.t(error.code === "key_required" ? "ai_models_hint" : "ai_models_failed"));
      }
    } finally {
      clearTimeout(timeout);
      if (!stale()) select.disabled = save.disabled = false;
    }
  }, initial ? 0 : 550);
}

function syncAiModelSettingsForm() {
  const settings = getAiModelSettings();
  const endpoint = document.getElementById("ai-model-endpoint");
  const key = document.getElementById("ai-model-api-key");
  if (!endpoint || !key) return;
  bindAiEndpointCombobox();
  aiModelFormEdited = false;
  endpoint.value = settings.endpoint || "";
  endpoint.dataset.previousEndpoint = endpoint.value;
  renderAiEndpointMenu();
  key.value = "";
  key.placeholder = settings.apiKeyConfigured ? window.t("ai_key_saved") : "sk-...";
  scheduleAiModels(true);
}

async function syncAiServerModelConfig(sessionId = activeAiAssistantId) {
  const normalizedSessionId = decodeURIComponent(String(sessionId || AI_CONVERSATION_ID));
  try {
    const resp = await fetch(`/api/ai/config/?assistant_id=${encodeURIComponent(normalizedSessionId)}`, {
      method: 'GET',
      headers: {
        ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
        'Accept': 'application/json'
      }
    });
    if (!resp.ok) return getAiModelSettings(normalizedSessionId);
    const body = await resp.json().catch(function() { return {}; });
    const current = getAiModelSettings(normalizedSessionId);
    const next = Object.assign({}, current, {
      apiKey: '',
      apiKeyConfigured: Boolean(body.has_api_key)
    });
    if (body.endpoint) {
      next.endpoint = body.endpoint;
    }
    const settings = setAiModelSettings(next, normalizedSessionId);
    if (normalizedSessionId === activeSpecialChatId && !aiModelFormEdited &&
        !document.getElementById("right-panel")?.classList.contains("collapsed")) {
      syncAiModelSettingsForm();
    }
    return settings;
  } catch (_) {
    return getAiModelSettings(normalizedSessionId);
  }
}

function normalizeAiApiKeyInput(value) {
  const apiKey = String(value || '').trim();
  if (!apiKey) return '';
  if (/[^\x20-\x7E]/.test(apiKey)) return '';
  if (/^[*.\-]{6,}$/.test(apiKey)) return '';
  return apiKey;
}

async function saveAiModelSettings() {
  const sessionId = activeAiAssistantId;
  const endpointInput = document.getElementById("ai-model-endpoint");
  const apiKeyInput = document.getElementById("ai-model-api-key");
  const modelSelect = document.getElementById("ai-model-name");
  if (modelSelect?.disabled) return;
  const nextSettings = {
    endpoint: endpointInput ? endpointInput.value.trim() : AI_DEFAULT_MODEL_SETTINGS.endpoint,
    apiKey: normalizeAiApiKeyInput(apiKeyInput ? apiKeyInput.value : ""),
    model: modelSelect ? modelSelect.value : AI_DEFAULT_MODEL_SETTINGS.model
  };

  // Sync endpoint + API key to server-side UserLLMConfig first.
  // Only persist to localStorage after server confirms success.
  try {
    const resp = await fetch('/api/ai/config/', {
      method: 'POST',
      headers: {
        ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
        'Content-Type': 'application/json',
        'X-CSRFToken': getCookie('csrftoken') || ''
      },
      body: JSON.stringify({
        assistant_id: sessionId,
        endpoint: nextSettings.endpoint,
        api_key: nextSettings.apiKey
      })
    });
    const body = await resp.json().catch(function() { return {}; });
    if (!resp.ok) {
      throw new Error(body.error || 'Save failed (' + resp.status + ')');
    }
    const settings = setAiModelSettings({
      endpoint: body.endpoint || nextSettings.endpoint,
      model: nextSettings.model,
      apiKeyConfigured: Boolean(body.has_api_key),
    }, sessionId);
    rememberAiEndpoint(settings.endpoint);
    if (sessionId === activeSpecialChatId) {
      syncAiModelSettingsForm();
      refreshAiServiceStatus();
    }
    window.showToast && window.showToast(currentLanguage === 'zh' ? 'AI 模型设置已保存。' : 'AI model settings saved.');
  } catch (err) {
    // Keep existing localStorage settings on failure — do not overwrite.
    window.showToast && window.showToast(
      (currentLanguage === 'zh' ? '服务端保存失败: ' : 'Server save failed: ') + (err.message || 'Unknown error')
    );
  }
}

async function clearAiModelSettings() {
  const sessionId = activeAiAssistantId;
  try {
    const resp = await fetch('/api/ai/config/', {
      method: 'POST',
      headers: {
        ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
        'Content-Type': 'application/json',
        'X-CSRFToken': getCookie('csrftoken') || ''
      },
      body: JSON.stringify({ assistant_id: sessionId, endpoint: '', api_key: '' })
    });
    if (!resp.ok) throw new Error("Could not clear AI configuration");
  } catch (_) {
    window.showToast(window.t("ai_clear_failed", "Could not clear the model settings. Please try again."));
    return;
  }

  const settingsKey = getAiModelSettingsKey(sessionId);
  if (settingsKey) {
    localStorage.removeItem(settingsKey);
  }
  if (sessionId === activeSpecialChatId) {
    syncAiModelSettingsForm();
    refreshAiServiceStatus();
  }
  window.showToast(window.t("ai_cleared", "Model settings cleared."));
}

function getAiRequestConfigForSend(sessionId = activeAiAssistantId) {
  const normalizedSessionId = String(sessionId || AI_CONVERSATION_ID);
  const settings = getAiModelSettings(normalizedSessionId);
  // Only send endpoint + model; API key is resolved server-side from UserLLMConfig.
  return {
    assistant_id: normalizedSessionId,
    endpoint: settings.endpoint || AI_DEFAULT_MODEL_SETTINGS.endpoint,
    model: settings.model || AI_DEFAULT_MODEL_SETTINGS.model
  };
}

function updateAiModelSummary() {
  const info = getAiProviderInfo();
  const model = getAiDisplayModel();
  applyAiAvatarToElement(document.getElementById("details-avatar"), "chat-details-avatar");
  setDetailsText("details-name", info.iconUrl ? info.displayName : window.t("menu_ai_assistant", "AI Assistant"));
  setDetailsText("right-panel-username", model);
  setDetailsHidden("right-panel-summary-card", !model);
  const status = document.getElementById("details-status");
  if (status) {
    status.textContent = window.t(aiServiceStatus.label);
  }
}

function openAiAssistant(sessionId = AI_CONVERSATION_ID) {
  clearTimeout(aiModelTimer);
  aiModelRequest?.abort();
  aiModelRequest = null;
  aiModelFormEdited = false;
  activeAiAssistantId = decodeURIComponent(String(sessionId || AI_CONVERSATION_ID));
  getAiAssistantSessions();
  // Save draft of currently active chat
  saveActiveConversationDraftFromInput();
  closeChatSearch();
  closeAiSearch();

  // De-select active chat item
  document.querySelectorAll(".chat-item-btn").forEach(item => item.classList.remove("active"));
  activeChatId = null;
  detailsPanelRequestId += 1;
  activeSpecialChatId = activeAiAssistantId;
  const aiListItem = document.getElementById(`chat-item-${activeAiAssistantId}`);
  if (aiListItem) aiListItem.classList.add("active");

  // Toggle layout window visibility
  const emptyState = document.getElementById("empty-state-window");
  if (emptyState) emptyState.classList.add("hidden");

  const activeWindow = document.getElementById("active-chat-window");
  if (activeWindow) activeWindow.classList.add("hidden");

  const aiWindow = document.getElementById("ai-assistant-window");
  if (aiWindow) aiWindow.classList.remove("hidden");

  document.getElementById("right-panel")?.classList.add("collapsed");
  showRightPanelMainView();

  refreshAiServiceStatus();

  // Load and render stored history.
  const history = getAiHistory();
  syncAiMessagesForActions(history);
  renderAiHistory(history);
  bindAiMessageActionHandlers();
  syncAiServerModelConfig(activeAiAssistantId);

  // Set greeting time to current system time
  const greetingTime = document.getElementById("ai-greeting-time");
  if (greetingTime) {
    const now = new Date();
    greetingTime.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // Bind Enter key to textarea (unbind old listener first to avoid duplicates)
  const textarea = document.getElementById("ai-input-textarea");
  if (textarea) {
    _bindAiImeTracking(textarea);
    if (window._aiEnterListener) {
      textarea.removeEventListener("keydown", window._aiEnterListener);
    }
    window._aiEnterListener = function(e) {
      if (_isAiImeComposing(e, textarea)) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendAiMessage();
      }
    };
    textarea.addEventListener("keydown", window._aiEnterListener);
  }

  // Mobile layout responsiveness
  if (window.innerWidth < 768) {
    const layout = document.querySelector(".chat-layout");
    if (layout) layout.classList.add("chat-window-active");
    document.getElementById("sidebar-container").classList.add("hidden");
    document.getElementById("chat-window-container").classList.remove("hidden");
    document.getElementById("chat-window-container").classList.add("w-full");
    if (window.location.hash !== '#ai-assistant-open') {
      window.location.hash = 'ai-assistant-open';
    }
    syncMobileDockState();
  }

  scrollAiToBottom();
  if (typeof lucide !== 'undefined') {
    lucide.createIcons();
  }
}

function scrollAiToBottom() {
  const container = document.getElementById("ai-history-container");
  if (container) {
    container.scrollTop = container.scrollHeight;
  }
}

function aiUsePrompt(promptText, mode = 'chat') {
  currentAiMode = mode || 'chat';
  const textarea = document.getElementById("ai-input-textarea");
  if (textarea) {
    textarea.value = promptText;
    textarea.focus();
    adjustTextareaHeight(textarea);
  }
}

function clearAiChat() {
  const confirmMsg = currentLanguage === 'zh'
    ? '确定要清空与 AI 助手的对话历史吗？'
    : 'Are you sure you want to clear your AI Assistant chat history?';

  if (confirm(confirmMsg)) {
    const historyKey = getAiHistoryKey(activeAiAssistantId);
    if (historyKey) {
      secureKvClear(historyKey);
    }
    closeAiSearch();
    syncAiMessagesForActions([]);
    renderAiHistory([]);
    refreshAiConversationListItem();
  }
}

function renderMarkdownText(text) {
  return renderMessageMarkdown(text);
}

window.renderAiMessages = function () {
  if (typeof activeSpecialChatId !== "undefined" && activeSpecialChatId && typeof getAiHistory === "function") {
    renderAiHistory(getAiHistory(activeSpecialChatId));
  }
};

function renderAiHistory(history) {
  const container = document.getElementById("ai-history-container");
  if (!container) return;
  syncAiMessagesForActions(history);

  // Clear everything except default greeting
  const greeting = document.getElementById("ai-greeting-bubble");
  container.innerHTML = "";
  if (greeting) {
    container.appendChild(greeting);
  }

  history.forEach((turn, index) => {
    const msgId = turn.id || `ai-msg-${turn.role}-${index}`;
    const createdAt = turn.created_at ? new Date(turn.created_at) : new Date();
    const timeStr = formatClockTime(createdAt);
    let bubbleHtml = "";
    if (turn.role === 'user') {
      bubbleHtml = `
        <div class="message-row message-row-self">
          <div class="message-bubble-custom bubble-self" data-message-id="${msgId}"><div class="message-text-content">${escapeHtml(turn.content)}</div><div class="message-meta-line"><span>${timeStr}</span></div></div>
        </div>
      `;
    } else if (turn.role === 'assistant') {
      bubbleHtml = `
        <div class="message-row message-row-peer">
          ${renderAiAvatarHtml('message-avatar')}
          <div class="message-bubble-custom bubble-peer" data-message-id="${msgId}"><div class="message-text-content">${renderMarkdownText(turn.content)}</div><div class="message-meta-line"><span>${timeStr}</span></div></div>
        </div>
      `;
    }
    container.insertAdjacentHTML('beforeend', bubbleHtml);
  });
  scrollAiToBottom();
}

async function sendAiMessage(options) {
  const hasExplicitText = Boolean(options && typeof options === 'object' && typeof options.text === 'string');
  const preserveComposer = Boolean(options && options.preserveComposer);
  const textarea = document.getElementById("ai-input-textarea");
  let text = '';
  if (hasExplicitText) {
    text = options.text.trim();
  } else {
    if (!textarea) return false;
    text = textarea.value.trim();
  }
  if (!text) return false;

  const sessionId = (options && options.sessionId)
    ? decodeURIComponent(String(options.sessionId))
    : activeAiAssistantId;

  // Clear text input only for direct composer sends (never overwrite user draft on forward).
  if (!preserveComposer && textarea) {
    textarea.value = "";
    textarea.style.height = "auto";
  }

  const container = document.getElementById("ai-history-container");
  const isViewingTarget = () => activeSpecialChatId === sessionId && Boolean(container);

  const now = new Date();
  const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const userMsgId = 'ai-msg-user-' + Date.now();

  // 1. Append user message bubble if viewing this assistant
  if (isViewingTarget()) {
    const userHtml = `
      <div class="message-row message-row-self">
        <div class="message-bubble-custom bubble-self" data-message-id="${userMsgId}"><div class="message-text-content">${escapeHtml(text)}</div><div class="message-meta-line"><span>${timeStr}</span></div></div>
      </div>
    `;
    container.insertAdjacentHTML('beforeend', userHtml);
    scrollAiToBottom();
  }

  // 2. Fetch history and update local history (locked to sessionId)
  const aiHistory = getAiHistory(sessionId).slice();
  const historyBeforeSend = aiHistory.slice(-10).map(h => ({ role: h.role, content: h.content }));
  aiHistory.push({ role: 'user', content: text, id: userMsgId, created_at: now.toISOString() });
  setAiHistory(aiHistory, sessionId);
  if (activeSpecialChatId === sessionId) {
    syncAiMessagesForActions(aiHistory);
  }
  refreshAiConversationListItem();

  // 3. Append temporary typing bubble
  const typingId = "ai-typing-" + Date.now();
  if (isViewingTarget()) {
    const typingHtml = `
      <div class="message-row message-row-peer" id="${typingId}">
        ${renderAiAvatarHtml('message-avatar')}
        <div class="message-bubble-custom bubble-peer"><div class="message-text-content flex items-center space-x-1.5 py-1"><span class="w-1.5 h-1.5 bg-textSecondary rounded-full animate-bounce" style="animation-delay: 0ms"></span><span class="w-1.5 h-1.5 bg-textSecondary rounded-full animate-bounce" style="animation-delay: 150ms"></span><span class="w-1.5 h-1.5 bg-textSecondary rounded-full animate-bounce" style="animation-delay: 300ms"></span></div></div>
      </div>
    `;
    container.insertAdjacentHTML('beforeend', typingHtml);
    scrollAiToBottom();
  }

  let succeeded = false;
  try {
    const requestMode = (options && options.mode) || currentAiMode || 'chat';
    if (!hasExplicitText) {
      currentAiMode = 'chat';
    }
    const response = await fetch('/api/ai/chat/', {
      method: 'POST',
      headers: {
        ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
        'Content-Type': 'application/json',
        'X-CSRFToken': getCookie('csrftoken') || ''
      },
      body: JSON.stringify({
        message: text,
        mode: requestMode,
        history: historyBeforeSend,
        model_config: getAiRequestConfigForSend(sessionId),
        stream: true
      })
    });

    const typingBubble = isViewingTarget() ? document.getElementById(typingId) : null;
    const replyMsgId = 'ai-msg-assistant-' + Date.now();
    const replyCreatedAt = new Date();
    const replyTimeStr = formatClockTime(replyCreatedAt);
    let reply = "";

    if (response.ok && response.body && (response.headers.get('Content-Type') || '').includes('text/event-stream')) {
      let displayedReply = "";
      if (typingBubble) {
        typingBubble.outerHTML = `
          <div class="message-row message-row-peer" id="${typingId}">
            ${renderAiAvatarHtml('message-avatar')}
            <div class="message-bubble-custom bubble-peer" data-message-id="${replyMsgId}"><div class="message-text-content"></div><div class="message-meta-line"><span>${replyTimeStr}</span></div></div>
          </div>
        `;
      }

      const replyBubble = isViewingTarget()
        ? document.querySelector(`.message-bubble-custom[data-message-id="${replyMsgId}"] .message-text-content`)
        : null;
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let done = false;
      let renderScheduled = false;

      const scheduleRender = async () => {
        if (renderScheduled) return;
        renderScheduled = true;
        try {
          while (replyBubble?.isConnected && activeSpecialChatId === sessionId && displayedReply.length < reply.length) {
            const remaining = reply.length - displayedReply.length;
            const step = remaining > 120 ? 6 : remaining > 40 ? 3 : 1;
            displayedReply = reply.slice(0, displayedReply.length + step);
            replyBubble.innerHTML = renderMarkdownText(displayedReply);
            scrollAiToBottom();
            await sleep(18);
          }
        } finally {
          renderScheduled = false;
          if (replyBubble?.isConnected && activeSpecialChatId === sessionId && displayedReply.length < reply.length) {
            scheduleRender();
          }
        }
      };

      while (!done) {
        const readResult = await reader.read();
        done = readResult.done;
        buffer += decoder.decode(readResult.value || new Uint8Array(), { stream: !done });

        const events = buffer.split("\n\n");
        buffer = events.pop() || "";
        for (const eventText of events) {
          const dataLines = eventText.split("\n")
            .filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).trim());
          for (const dataLine of dataLines) {
            if (!dataLine || dataLine === "[DONE]") continue;
            const eventData = JSON.parse(dataLine);
            if (eventData.error) {
              throw new Error(eventData.detail || eventData.error);
            }
            if (eventData.delta) {
              reply += eventData.delta;
              scheduleRender();
            }
          }
        }
      }

      while (replyBubble?.isConnected && activeSpecialChatId === sessionId && (displayedReply.length < reply.length || renderScheduled)) {
        await sleep(18);
      }
      if (replyBubble && activeSpecialChatId === sessionId) {
        replyBubble.innerHTML = renderMarkdownText(reply);
      }

      if (!reply.trim()) {
        throw new Error("AI assistant returned an empty response.");
      }

    } else {
      const data = await response.json();

      if (response.ok && data.response) {
        reply = data.response;

        if (typingBubble) {
          typingBubble.outerHTML = `
            <div class="message-row message-row-peer">
              ${renderAiAvatarHtml('message-avatar')}
              <div class="message-bubble-custom bubble-peer" data-message-id="${replyMsgId}"><div class="message-text-content">${renderMarkdownText(reply)}</div><div class="message-meta-line"><span>${replyTimeStr}</span></div></div>
            </div>
          `;
        }
      } else {
        const serverMessage = data.detail || data.error || 'Server error';
        throw new Error(serverMessage);
      }
    }

    const history = getAiHistory(sessionId);
    const promptIndex = history.findIndex(turn => turn.id === userMsgId);
    if (promptIndex !== -1) {
      history.splice(promptIndex + 1, 0, {
        role: 'assistant', content: reply, id: replyMsgId, created_at: replyCreatedAt.toISOString()
      });
      setAiHistory(history, sessionId);
      if (isViewingTarget()) {
        if (container.querySelector(`[data-message-id="${replyMsgId}"]`)) {
          syncAiMessagesForActions(history);
        } else {
          renderAiHistory(history);
        }
      }
      refreshAiConversationListItem();
    }
    succeeded = true;
  } catch (err) {
    console.error("AI Assistant service failed:", err);
    const typingBubble = isViewingTarget() ? document.getElementById(typingId) : null;
    if (typingBubble) {
      typingBubble.outerHTML = `
        <div class="message-row message-row-peer">
          ${renderAiAvatarHtml('message-avatar')}
          <div class="message-bubble-custom bubble-peer border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/20 text-red-600 dark:text-red-400"><div class="message-text-content">AI Assistant response failed. Please check the request address, API key, and model name in Model Info.<br><small class="opacity-80">${escapeHtml(err.message)}</small></div><div class="message-meta-line"><span>Error</span></div></div>
        </div>
      `;
    }
  }
  if (sessionId === activeSpecialChatId) scrollAiToBottom();
  if (typeof lucide !== 'undefined') {
    lucide.createIcons();
  }
  return succeeded;
}

window.forwardMessagesToAiAssistant = async function(items, targetAiId) {
  if (!getVerifiedAiUserId()) return false;
  const forwardItems = Array.isArray(items) ? items.filter(Boolean) : [items].filter(Boolean);
  if (!forwardItems.length) return false;
  const blocks = forwardItems.map(function(msg, index) {
    const sender = msg.isSelf
      ? (currentLanguage === 'zh' ? '我' : 'Me')
      : (msg.sender_name || msg.sender || (msg.isAiAssistant ? getAiProviderInfo().displayName : 'Unknown'));
    const rawText = msg.text || msg.content || '';
    const markdownPayload = getMarkdownPayload(rawText);
    const text = markdownPayload === null ? rawText : markdownPayload;
    return forwardItems.length > 1
      ? `### ${index + 1}. ${sender}\n\n${text}`
      : text;
  });
  const prefix = currentLanguage === 'zh'
    ? '以下是我转发给你的内容，请基于这些内容继续处理：'
    : 'Here is content I forwarded to you. Please continue based on it:';
  const forwardedText = forwardItems.length > 1
    ? `${prefix}\n\n${blocks.join('\n\n---\n\n')}`
    : blocks[0];
  if (!String(forwardedText || '').trim()) return false;

  const targetSessionId = decodeURIComponent(String(targetAiId || AI_CONVERSATION_ID));
  openAiAssistant(targetSessionId);
  return await sendAiMessage({
    text: forwardedText,
    mode: 'chat',
    sessionId: targetSessionId,
    preserveComposer: true,
  });
};

// ── AI Assistant Right Panel & Dropdown ──

function toggleAiRightPanel() {
  const rightPanel = document.getElementById("right-panel");
  if (!rightPanel) return;

  const opening = rightPanel.classList.contains("collapsed");
  if (opening) updateDetailsPanelForAi();
  window.toggleRightPanel();
  if (opening) {
    document.getElementById("right-panel-main-view").scrollTop = 0;
  }
}

function toggleAiMoreMenu(e) {
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }
  const menu = document.getElementById("ai-header-more-dropdown");
  if (menu) {
    menu.classList.toggle("hidden");
  }
}

function updateDetailsPanelForAi() {
  setDetailsText("right-panel-title", currentLanguage === 'zh' ? '模型信息' : 'Model Info');
  setDetailsHidden("right-panel-ai-settings-card", false);
  syncAiModelSettingsForm();
  updateAiModelSummary();
  setDetailsText("right-panel-username-label", window.t("ai_configured_model", "Configured model"));
  setDetailsHidden("right-panel-username-row", false);

  setDetailsHidden("right-panel-bio-row", true);
  setDetailsHidden("right-panel-email-row", true);
  setDetailsHidden("right-panel-phone-row", true);
  setDetailsHidden("right-panel-location-row", true);
  setDetailsHidden("right-panel-link-row", true);
  setDetailsHidden("right-panel-notify-row", true);
  setDetailsHidden("right-panel-qr-btn", true);

  setDetailsHidden("right-panel-actions-card", true);
  setDetailsHidden("right-panel-encryption-card", true);
  setDetailsHidden("right-panel-group-section", true);

  if (window.lucide) window.lucide.createIcons();
}

// ── AI Assistant Search Handlers ──

let aiSearchResults = [];
let aiSearchIndex = -1;

function getAiSearchEls() {
  return {
    overlay: document.getElementById("ai-search-overlay"),
    input: document.getElementById("ai-search-input"),
    results: document.getElementById("ai-search-results"),
    prev: document.getElementById("ai-search-prev"),
    next: document.getElementById("ai-search-next"),
    close: document.getElementById("ai-search-close")
  };
}

function isAiSearchOpen() {
  const overlay = document.getElementById("ai-search-overlay");
  return !!overlay && !overlay.classList.contains("hidden");
}

function openAiSearch() {
  const els = getAiSearchEls();
  if (!els.overlay || !els.input) return;
  const header = document.getElementById("ai-header-normal");
  if (header) header.classList.add("chat-search-active");
  els.overlay.classList.remove("hidden");
  els.input.focus();
  els.input.select();
  runAiSearch(false);
  if (window.lucide) window.lucide.createIcons();
}

function closeAiSearch() {
  const els = getAiSearchEls();
  const header = document.getElementById("ai-header-normal");
  if (header) header.classList.remove("chat-search-active");
  clearAiSearchHighlight();
  aiSearchResults = [];
  aiSearchIndex = -1;
  if (els.input) els.input.value = "";
  if (els.results) {
    els.results.innerHTML = "";
    els.results.classList.add("hidden");
  }
  if (els.prev) els.prev.classList.add("hidden");
  if (els.next) els.next.classList.add("hidden");
  if (els.overlay) els.overlay.classList.add("hidden");
}

function clearAiSearchHighlight() {
  document.querySelectorAll(".message-search-hit").forEach(function(el) {
    el.classList.remove("message-search-hit");
  });
}

function runAiSearch(activateFirst) {
  const els = getAiSearchEls();
  if (!els.input) return;
  const query = els.input.value.trim();
  clearAiSearchHighlight();
  aiSearchIndex = -1;

  const history = getAiHistory();

  if (!query) {
    aiSearchResults = [];
    renderAiSearchResults(query);
    return;
  }

  const lowerQuery = query.toLowerCase();
  aiSearchResults = [];
  history.forEach(function(turn, index) {
    if (!turn) return;
    if (String(turn.content || "").toLowerCase().includes(lowerQuery)) {
      aiSearchResults.push({
        id: turn.id || `ai-msg-${turn.role}-${index}`,
        role: turn.role,
        content: turn.content,
        created_at: turn.created_at || turn.timestamp,
        isSelf: turn.role === 'user',
        text: turn.content || '',
      });
    }
  });

  renderAiSearchResults(query);
  if (aiSearchResults.length && activateFirst) {
    activateAiSearchResult(0);
  }
}

function renderAiSearchResults(query) {
  const els = getAiSearchEls();
  if (!els.results) return;
  const hasQuery = String(query || "").trim().length > 0;
  if (els.prev) els.prev.classList.toggle("hidden", !hasQuery || aiSearchResults.length < 2);
  if (els.next) els.next.classList.toggle("hidden", !hasQuery || aiSearchResults.length < 2);

  if (!hasQuery) {
    els.results.classList.add("hidden");
    els.results.innerHTML = "";
    return;
  }

  els.results.classList.remove("hidden");
  if (!aiSearchResults.length) {
    els.results.innerHTML = `<div class="chat-search-empty">${_t4("No matching messages", "没有找到匹配消息", "沒有找到符合的訊息", "一致するメッセージはありません")}</div>`;
    return;
  }

  const aiInfo = getAiProviderInfo();
  els.results.innerHTML = aiSearchResults.map(function(msg, index) {
    const sender = msg.role === 'user'
      ? (currentLanguage === 'zh' ? '我' : 'You')
      : aiInfo.displayName;
    const avatarHtml = msg.role === 'user'
      ? getSearchResultAvatarHtmlRich({ isSelf: true, text: msg.content, created_at: msg.created_at }, null)
      : renderAiAvatarHtml('chat-search-result-avatar');
    const snippet = msg.role === 'assistant'
      ? renderAiSearchResultSnippet({ text: msg.content })
      : renderSearchResultSnippet({ text: msg.content });
    return `<button type="button" class="chat-search-result-item ai-search-result-item${index === aiSearchIndex ? " is-active" : ""}" data-search-index="${index}">
      ${avatarHtml}
      <span class="chat-search-result-main">
        <span class="chat-search-result-title">${escapeHtml(sender)}</span>
        <span class="chat-search-result-snippet">${snippet}</span>
      </span>
      <span class="chat-search-result-date">${escapeHtml(formatSearchResultDate(msg))}</span>
    </button>`;
  }).join("");
}

function activateAiSearchResult(index) {
  if (!aiSearchResults.length) return;
  if (index < 0) index = aiSearchResults.length - 1;
  if (index >= aiSearchResults.length) index = 0;
  aiSearchIndex = index;
  clearAiSearchHighlight();

  const msg = aiSearchResults[aiSearchIndex];
  const bubbles = Array.from(document.querySelectorAll(".message-bubble-custom[data-message-id]"));
  const bubble = bubbles.find(function(el) {
    return String(el.dataset.messageId) === String(msg.id);
  });
  const row = bubble ? bubble.closest(".message-row") : null;
  if (row) row.classList.add("message-search-hit");
  if (bubble) {
    bubble.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  const els = getAiSearchEls();
  if (els.results) {
    els.results.querySelectorAll(".chat-search-result-item").forEach(function(item, itemIndex) {
      item.classList.toggle("is-active", itemIndex === aiSearchIndex);
    });
  }
}

function bindAiSearchListeners() {
  const aiSearchInput = document.getElementById("ai-search-input");
  const aiSearchClose = document.getElementById("ai-search-close");
  const aiSearchPrev = document.getElementById("ai-search-prev");
  const aiSearchNext = document.getElementById("ai-search-next");
  const aiSearchResultsEl = document.getElementById("ai-search-results");
  if (aiSearchInput && aiSearchInput.dataset.aiSearchBound !== "1") {
    aiSearchInput.dataset.aiSearchBound = "1";
    _bindAiImeTracking(aiSearchInput);
    aiSearchInput.addEventListener("input", () => runAiSearch(false));
    aiSearchInput.addEventListener("keydown", (e) => {
      if (_isAiImeComposing(e, aiSearchInput)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeAiSearch();
      } else if (e.key === "Enter") {
        e.preventDefault();
        activateAiSearchResult(aiSearchIndex < 0 ? 0 : aiSearchIndex + (e.shiftKey ? -1 : 1));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        activateAiSearchResult(aiSearchIndex < 0 ? 0 : aiSearchIndex + 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        activateAiSearchResult(aiSearchIndex < 0 ? aiSearchResults.length - 1 : aiSearchIndex - 1);
      }
    });
  }
  if (aiSearchClose && aiSearchClose.dataset.aiSearchBound !== "1") {
    aiSearchClose.dataset.aiSearchBound = "1";
    aiSearchClose.addEventListener("click", (e) => {
      e.preventDefault();
      closeAiSearch();
    });
  }
  if (aiSearchPrev && aiSearchPrev.dataset.aiSearchBound !== "1") {
    aiSearchPrev.dataset.aiSearchBound = "1";
    aiSearchPrev.addEventListener("click", (e) => {
      e.preventDefault();
      activateAiSearchResult(aiSearchIndex < 0 ? aiSearchResults.length - 1 : aiSearchIndex - 1);
    });
  }
  if (aiSearchNext && aiSearchNext.dataset.aiSearchBound !== "1") {
    aiSearchNext.dataset.aiSearchBound = "1";
    aiSearchNext.addEventListener("click", (e) => {
      e.preventDefault();
      activateAiSearchResult(aiSearchIndex < 0 ? 0 : aiSearchIndex + 1);
    });
  }
  if (aiSearchResultsEl && aiSearchResultsEl.dataset.aiSearchBound !== "1") {
    aiSearchResultsEl.dataset.aiSearchBound = "1";
    aiSearchResultsEl.addEventListener("click", (e) => {
      const item = e.target.closest(".chat-search-result-item");
      if (!item) return;
      activateAiSearchResult(Number(item.dataset.searchIndex || 0));
    });
  }
}

window.iChatAiAssistant = {
  AI_CONVERSATION_ID,
  getVerifiedAiUserId,
  getAiAccountScopePrefix,
  getAiAssistantsStorageKey,
  getAiEndpointHistoryStorageKey,
  getAiHistoryKey,
  getAiModelSettingsKey,
  getAiHistoryStorageKeys,
  getAiAssistantSessions,
  getAiHistory,
  setAiHistory,
  getAiRequestConfigForSend,
  openAiAssistant,
  sendAiMessage,
  forwardMessagesToAiAssistant: window.forwardMessagesToAiAssistant,
  openAiSearch,
  closeAiSearch,
  runAiSearch,
  bindAiSearchListeners,
};
