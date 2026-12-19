// iChat Pro - Client-side Encrypted Chat Engine
// Vanilla JavaScript utilizing Web Crypto API for ECDH + HKDF + AES-GCM
// Connects to real backend API, WebSocket, and E2EE modules

// Global State — populated from backend APIs
let conversations = [];          // Array of conversation objects from GET /api/conversations/
let conversationsById = {};      // ID → conversation lookup map
let activeChatId = null;
let activeSpecialChatId = null;
let activeAiAssistantId = 'ai-assistant';
let currentAiMode = 'chat';
let currentLanguage = localStorage.getItem('ichat_lang') || (function() {
  try { return JSON.parse(localStorage.getItem('ichat_sessions') || '{}').uiLang; } catch(e) { return null; }
})() || 'en';
// 4-language inline helper: _t4(en, zh, zhTW, ja)
function _t4(en, zh, zhTW, ja) { return {en, zh, 'zh-TW': zhTW, ja}[currentLanguage] || en; }

function vaultText(key, fallback, value) {
  const label = window.t?.('vault_' + key, fallback) || fallback;
  return value === undefined ? label : label.replace(/%[sd]/, () => value);
}

// T18: incoming-message notification gating (mute / user switches / focus).
// `notificationSettings` is filled from /api/settings/notifications/ during
// init; while unknown, notifications and content previews stay disabled.
let notificationSettings = null;
let notificationSettingsEpoch = 0;
let notificationConversationRefresh = null;
const chatNotificationCenter = window.ChatNotifications
  ? window.ChatNotifications.createNotificationCenter({
      getSettings: () => notificationSettings,
      getConversation: (id) => conversationsById[id],
      isAppUnfocused: () => document.hidden || !document.hasFocus() || !!window.iChatAndroid,
      show: (payload) => {
        // A failed notification must never break message rendering.
        if (window.iChatDesktop && window.iChatDesktop.notifications) {
          Promise.resolve().then(() => window.iChatDesktop.notifications.show(payload)).catch(() => {});
        } else if (window.iChatAndroid && (document.hidden || !document.hasFocus() ||
                   Number(activeChatId) !== Number(payload.conversationId))) {
          void window.iChatAndroid.notify(payload.conversationId);
        }
      },
      translate: _t4,
    })
  : null;

function updateChatNotificationSettings(data) {
  if (!data || Number(data.user_id) !== Number(myUserId) || !myUserId) return;
  notificationSettings = data;
  if (data.display_notifications) window.iChatAndroid?.permission(false);
  notificationSettingsEpoch += 1;
}

window.addEventListener('ichat:notification-settings-changed', (event) => {
  updateChatNotificationSettings(event.detail);
});

// Keep a distinct name: the embedded settings page has its own loader.
async function loadChatNotificationSettings() {
  const epoch = notificationSettingsEpoch;
  try {
    const data = await apiFetch('/api/settings/notifications/');
    if (notificationSettingsEpoch === epoch) updateChatNotificationSettings(data);
  } catch (err) {
    console.warn('Notification settings unavailable; notifications disabled:', err && err.message);
  }
}

async function ensureNotificationConversation(convId) {
  if (!conversationsById[convId]) {
    if (!notificationConversationRefresh) {
      notificationConversationRefresh = Promise.resolve().then(() => fetchConversations())
        .finally(() => { notificationConversationRefresh = null; });
    }
    await notificationConversationRefresh;
  }
  return conversationsById[convId];
}

async function notifyIncomingChatMessage(meta) {
  if (!chatNotificationCenter || meta.isSelf || (meta.source && meta.source !== 'realtime')) return;
  try {
    // A first message may precede the conversation-list update. Wait for its
    // mute metadata instead of notifying with incomplete privacy information.
    if (await ensureNotificationConversation(meta.convId)) {
      chatNotificationCenter.notifyIncoming(meta);
    }
  } catch (err) {
    console.warn('Notification unavailable:', err && err.message);
  }
}

// Both native hosts route notification clicks through the current account's list.
function setupDesktopNotificationBridge() {
  const openConversation = async (payload) => {
    const convId = Number(payload && payload.conversationId);
    if (!Number.isSafeInteger(convId) || convId <= 0) return;
    try {
      if (await ensureNotificationConversation(convId)) await selectChat(convId);
    } catch (err) {
      console.warn('Notification conversation unavailable:', err && err.message);
    }
  };
  window.iChatDesktop?.notifications?.onClicked(openConversation);
  window.iChatAndroid?.listen(myUserId, openConversation);
}

let isSelectingMessages = false;
let selectedMessageIds = [];
const readTimers = new Map();
let readPreviewRefresh;
let messages = [];               // Decrypted messages for the currently active conversation
let chatSelectionVersion = 0;
let aiMessages = [];            // AI assistant conversation turns (separate from chat messages)
let messagePage = 1;
let hasMoreMessages = false;
let isLoadingMessages = false;
let currentUserProfile = { username: "", initials: "", avatarUrl: "", avatarColor: "" };
let sessionKeys = {};            // Cache: conversationId → derived CryptoKey
let myUserId = null;             // Current authenticated user PK
let wsClient = null;             // v1 /ws/chat/ client
let chatConn = null;             // T33: ChatConnection instance
let vaultSocket = null;
let chatStartupComplete = false;
let keyPreview = false;
let vaultUpdateQueue = Promise.resolve();
let chatOutbox = null;           // T33: message status/outbox instance
let chatSyncInFlight = {};       // per-conversation sync catch-up guard

// ── T21: encrypted-at-rest KV (drafts, AI history) ──────────────────────
// Desktop: values are safeStorage-encrypted before touching localStorage.
// Web fallback: plaintext (documented limitation, M4 replaces). Reads are
// served from an in-memory cache hydrated at startup - sync callers keep
// working, writes update the cache immediately and persist async.
const secureKvCache = {};
const secureKvDirty = new Set(); // edits made before hydration completed
const secureKvEpoch = {};        // per-key generation: in-flight persists abort when superseded
let secureKvReady = false;
let draftHydration;

function secureKvClear(key) {
  secureKvEpoch[key] = (secureKvEpoch[key] || 0) + 1;
  secureKvDirty.delete(key);
  delete secureKvCache[key];
  localStorage.removeItem(key);
  // T21 review: a cleared key can no longer fail to persist - drop its
  // failure state and refresh the warning banner.
  failedPersistKeys.delete(key);
  if (typeof updatePersistBanner === "function") updatePersistBanner();
}

function desktopSecureBridge() {
  return window.iChatDesktop && window.iChatDesktop.secureStorage
    ? window.iChatDesktop.secureStorage
    : null;
}

function aiHistoryStorageKeys() {
  // Per-assistant history keys share the AI_HISTORY_KEY prefix.
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(AI_HISTORY_KEY)) keys.push(k);
  }
  if (!keys.includes(AI_HISTORY_KEY)) keys.push(AI_HISTORY_KEY);
  return keys;
}

async function secureKvHydrate() {
  const bridge = desktopSecureBridge();
  const isDesktop = !!window.iChatDesktop;
  const keys = [getDraftsStorageKey(), ...aiHistoryStorageKeys()];
  for (const key of keys) {
    if (secureKvDirty.has(key)) continue;
    const raw = localStorage.getItem(key);
    if (!raw) continue;
    const epochAtStart = secureKvEpoch[key] || 0;
    let value = null;
    let parsed = false;
    if (raw.startsWith("enc:")) {
      // NEVER remove a blob we failed to decrypt.
      if (!bridge) continue;
      try {
        value = JSON.parse(await bridge.decrypt(raw.slice(4)));
        parsed = true;
      } catch (err) {
        console.warn("[SecureKV] ignoring undecryptable blob:", key);
        continue;
      }
    } else {
      try {
        value = JSON.parse(raw);
        parsed = true;
      } catch (err) {
        // Unparsable plaintext: leave the record untouched.
        console.warn("[SecureKV] ignoring unparsable legacy record:", key);
        continue;
      }
    }
    // Re-check guards after EVERY await: a clear()/write() that landed
    // while decrypting/persisting wins (review round 5).
    if (secureKvDirty.has(key) || (secureKvEpoch[key] || 0) !== epochAtStart) continue;
    secureKvCache[key] = value;
    if (raw.startsWith("enc:")) continue; // already safely at rest
    if (!(bridge && isDesktop)) continue; // web/desktop-no-bridge: plaintext stays
    // Desktop with bridge: migrate plaintext -> encrypted copy at the SAME
    // key; nothing to remove afterwards (review round 5: the old code
    // removed the key it had just written the encrypted copy to).
    const persisted = await bridge.isAvailable()
      .then((available) => {
        if (!available) return false;
        return bridge.encrypt(JSON.stringify(value)).then((cipher) => {
          // epoch re-check before the final write
          if ((secureKvEpoch[key] || 0) !== epochAtStart) return false;
          localStorage.setItem(key, "enc:" + cipher);
          return true;
        });
      })
      .catch(() => false);
    if (!persisted) {
      // Migration failed: keep the plaintext record (no data loss) and warn.
      console.warn("[SecureKV] plaintext migration failed for", key);
    }
  }
  secureKvReady = true;
}

const failedPersistKeys = new Set(); // per-key persist failures

function updatePersistBanner() {
  const banner = document.getElementById("ichat-persist-warning");
  if (failedPersistKeys.size > 0) {
    if (!banner) {
      const created = document.createElement("div");
      created.id = "ichat-persist-warning";
      created.style.cssText = "position:fixed;bottom:0;left:0;right:0;z-index:2147483647;" +
        "background:#b3261e;color:#fff;padding:8px 16px;font:14px sans-serif;text-align:center;";
      created.textContent = "警告：内容超出本地存储上限，暂时无法保存。请缩短内容（或清理 AI 历史）后重试。";
      document.body.appendChild(created);
    }
  } else if (banner) {
    banner.remove();
  }
}

function markPersistState(key, ok) {
  // T21 review: failure state is tracked PER KEY - an unrelated successful
  // save must not hide an existing failure, and a superseded write's late
  // failure must not re-show a stale warning.
  if (ok) failedPersistKeys.delete(key);
  else failedPersistKeys.add(key);
  updatePersistBanner();
}

function secureKvWrite(key, value) {
  secureKvEpoch[key] = (secureKvEpoch[key] || 0) + 1;
  const epoch = secureKvEpoch[key];
  secureKvDirty.add(key); // hydration must not clobber newer edits
  secureKvCache[key] = value;
  const bridge = desktopSecureBridge();
  const isDesktop = !!window.iChatDesktop;
  if (bridge) {
    bridge.isAvailable().then((available) => {
      if (!available || secureKvEpoch[key] !== epoch) return; // superseded
      return bridge.encrypt(JSON.stringify(value)).then((cipher) => {
        if (secureKvEpoch[key] !== epoch) return; // cleared/rewritten meanwhile
        localStorage.setItem(key, "enc:" + cipher);
        markPersistState(key, true);
      });
    }).catch((err) => {
      if (secureKvEpoch[key] !== epoch) return; // superseded write: not a real failure
      markPersistState(key, false);
      console.error("[SecureKV] encrypted persist FAILED for", key,
        "- value survives in memory but is lost on reload:", err);
    });
  } else if (!isDesktop) {
    localStorage.setItem(key, JSON.stringify(value));
    markPersistState(key, true);
  }
  // Desktop without a working bridge: memory only - never plaintext.
}
let msgApplyQueue = null;        // T33: serialized message application
const backgroundSeenRegistry = ChatConnection.createSeenRegistry(500);
const backgroundUnreadRegistry = ChatConnection.createSeenRegistry(500);

// Cross-channel dedupe for BACKGROUND conversations (sync + realtime can
// both deliver the same message); the active conversation dedupes via the
// `messages` array instead.
function backgroundSeen(convId, messageId) {
  return backgroundSeenRegistry.seen(convId, messageId);
}
function backgroundMark(convId, messageId) {
  backgroundSeenRegistry.mark(convId, messageId);
}
function backgroundUnreadMarked(convId, messageId) {
  return backgroundUnreadRegistry.seen(convId, messageId);
}
function backgroundMarkUnread(convId, messageId) {
  backgroundUnreadRegistry.mark(convId, messageId);
}

function applyDecryptedPlaceholder(existing, payload, plaintext) {
  if (existing.isDeleted || existing.isRecalled) return true;
  const conversationId = Number(payload.group_id ?? payload.conversation_id);
  if (conversationId !== Number(activeChatId) || !messages.includes(existing)) return false;
  if (readExpired(conversationId, existing.id, payload.read_expires_at)) return true;

  const auth = window.iChatAuthenticatedE2EE;
  existing.text = plaintext;
  existing.decryptError = false;
  existing.decryptErrorCode = null;
  existing.missing_legacy_key_version = null;
  existing.legacy_key_context = null;
  existing.upgradeTrust = null;
  existing.decryptErrorKey = null;
  // R4: a successful decrypt/retry keeps the ORIGINAL envelope object as
  // rawPayload — the v3 messageAuthority WeakMap is keyed by that object, so
  // clearing or copying it would drop the authentication verdict.
  existing.algorithm = payload.algorithm || null;
  existing.rawPayload = payload;
  existing.senderAuthWarning = messageSenderAuthWarning(payload);
  const fileId = payload.file_id || payload.file?.file_id;
  existing.fileKeyAlgorithm = fileId && payload.algorithm &&
    (payload.algorithm === auth?.algorithm || payload.algorithm === auth?.v3Algorithm) ? payload.algorithm : null;
  patchMessageRowInPlace(existing);
  if (!existing.isSelf) sendReadReceipts(conversationsById[conversationId], [existing]);
  return true;
}

async function retryFailedDecrypt(existing, payload) {
  const isGroup = payload.group_id !== undefined || payload.conversation_type === 'group';
  const isFile = payload.file_id || payload.file?.file_id;
  if (isFile && isLegacyMessageEnvelope(payload) &&
      !canDecryptMessagePayload(payload, isGroup ? 'group' : 'single')) {
    return applyDecryptedPlaceholder(existing, payload, '[' + (payload.message_type || 'file') + ']');
  }

  try {
    const plaintext = isGroup
      ? await window.iChatGroupE2EE.decryptGroupMessage(payload)
      : await window.iChatPrivateE2EE.decryptPrivateMessage(payload);
    return applyDecryptedPlaceholder(existing, payload, plaintext);
  } catch {
    return false;
  }
}
let e2eeKeyReady = true;
let e2eeKeyError = null;
let groupMembersByConversation = {};
let pendingOutgoingMessages = {};
let fingerprintCacheByUserId = {};
let contactKeyStatusCacheByUserId = {};
let keyTrustListCache = null;
let detailsPanelRequestId = 0;
let activeGroupManageId = null;
let groupManageState = { group: null, members: [], pendingInvitations: [], inviteCandidates: [], announcement: null, inviteOpen: false, mode: "manage" };
let groupInviteContactCache = new Map();
let groupInviteSearchTimer = null;
let pendingGroupInvitations = [];
let pendingKeyVerificationRequests = [];
// In-flight guard: a double click must not send a second respond POST and race
// two contradictory toasts. Keyed by "<requestId>:<action>".
let keyVerificationResponsesInFlight = {};
// The request ids this page just answered itself. The server pushes the
// `accepted` event to BOTH parties, so the client that clicked Accept receives
// an echo of its own action *after* respondToKeyVerification() already cleared
// the tray entry. Without this set that echo falls into the "no local snapshot"
// branch and the user is told nothing was trusted right after a real success.
// id -> epoch ms when it was recorded; entries expire after
// KEY_VERIFICATION_ECHO_TTL_MS so a replayed event cannot stay silent forever.
let locallyAnsweredVerificationIds = {};
const KEY_VERIFICATION_ECHO_TTL_MS = 60000;
let pendingGroupInvitationTimer = null;
let currentSearchTab = 'chats';     // Active search type tab
let searchDebounceTimer = null;    // Debounce timer for search input
let chatSearchResults = [];
let chatSearchIndex = -1;
let replyToMessage = null;          // { id, sender_name, text_preview } for reply quoting
let typingUsers = {};              // Map: conversationId → { userId, timeoutId }
let connectionStatus = 'connecting'; // 'connected' | 'connecting' | 'disconnected'
const AUTO_IMAGE_PREVIEW_LIMIT_BYTES = 10 * 1024 * 1024;
const FILE_PREVIEW_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const FILE_PREVIEW_CACHE_MAX_ENTRIES = 16;
const filePreviewCache = new Map();
let activeImageViewer = null;

// Expose state to window for cross-module access (T12/T13/T14 modules)
// — readable via getters that always return the current value
// — writable where new modules need to update state (clear/delete/reset)
Object.defineProperty(window, 'conversations', {
  get() { return conversations; },
  set(v) { conversations = v; },
  enumerable: true, configurable: true
});
Object.defineProperty(window, 'conversationsById', {
  get() { return conversationsById; },
  set(v) { conversationsById = v; },
  enumerable: true, configurable: true
});
Object.defineProperty(window, 'activeChatId', {
  get() { return activeChatId; },
  set(v) { activeChatId = v; },
  enumerable: true, configurable: true
});
Object.defineProperty(window, 'messages', {
  get() { return messages; },
  set(v) { messages = v; },
  enumerable: true, configurable: true
});
Object.defineProperty(window, 'myUserId', { get() { return myUserId; }, enumerable: true, configurable: true });
Object.defineProperty(window, 'currentLanguage', { get() { return currentLanguage; }, enumerable: true, configurable: true });
Object.defineProperty(window, 'isSelectingMessages', { get() { return isSelectingMessages; }, enumerable: true, configurable: true });
Object.defineProperty(window, 'selectedMessageIds', { get() { return selectedMessageIds; }, enumerable: true, configurable: true });
Object.defineProperty(window, 'wsClient', { get() { return wsClient; }, enumerable: true, configurable: true });
Object.defineProperty(window, 'replyToMessage', {
  get() { return replyToMessage; },
  set(v) { replyToMessage = v; },
  enumerable: true, configurable: true
});
Object.defineProperty(window, 'typingUsers', { get() { return typingUsers; }, enumerable: true, configurable: true });
// Read-only pagination state for satellite modules (e.g. history-search.js)
// that need to page history toward a specific message id.
Object.defineProperty(window, 'messagePage', { get() { return messagePage; }, enumerable: true, configurable: true });
Object.defineProperty(window, 'hasMoreMessages', { get() { return hasMoreMessages; }, enumerable: true, configurable: true });

function formatClockTime(date = new Date()) {
  let timeFormat = '24h';
  try {
    const saved = JSON.parse(localStorage.getItem('ichat_general') || '{}');
    if (saved.time_format) {
      timeFormat = saved.time_format;
    }
  } catch (e) {}

  let hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, '0');

  if (timeFormat === '12h') {
    const isPM = hours >= 12;
    hours = hours % 12;
    hours = hours ? hours : 12; // the hour '0' should be '12'
    const hoursStr = String(hours).padStart(2, '0');
    if (typeof currentLanguage !== 'undefined' && currentLanguage === 'zh') {
      const zhAmpm = isPM ? '下午' : '上午';
      return `${zhAmpm} ${hoursStr}:${minutes}`;
    } else {
      const ampm = isPM ? 'PM' : 'AM';
      return `${hoursStr}:${minutes} ${ampm}`;
    }
  } else {
    const hoursStr = String(hours).padStart(2, '0');
    return `${hoursStr}:${minutes}`;
  }
}

function normalizeTimeLabel(label) {
  if (!label || typeof label !== "string") return label || "";
  const trimmed = label.trim();
  const match = trimmed.match(/^(\d{1,2}):(\d{2})\s*([AP]M)$/i);
  if (!match) return trimmed;

  let hour = parseInt(match[1], 10);
  const minute = match[2];
  const period = match[3].toUpperCase();
  if (period === "PM" && hour !== 12) hour += 12;
  if (period === "AM" && hour === 12) hour = 0;

  return `${String(hour).padStart(2, "0")}:${minute}`;
}

function normalizeChatData(chat) {
  if (!chat) return chat;
  chat.unread = Number.isFinite(Number(chat.unread)) ? Number(chat.unread) : 0;
  return chat;
}

const CHAT_DRAFTS_STORAGE_KEY = "ichat_drafts";

function getDraftsStorageKey() {
  return myUserId ? `u:${myUserId}:${CHAT_DRAFTS_STORAGE_KEY}` : CHAT_DRAFTS_STORAGE_KEY;
}

function readChatDrafts() {
  const cached = secureKvCache[getDraftsStorageKey()];
  return cached && typeof cached === "object" ? cached : {};
}

function writeChatDrafts(drafts) {
  // T21: persisted encrypted on desktop builds (drafts may contain private
  // message text). Reads come from the in-memory cache.
  secureKvWrite(getDraftsStorageKey(), drafts || {});
}

function getConversationDraft(conversationId) {
  const drafts = readChatDrafts();
  return drafts[String(conversationId)] || "";
}

function setConversationDraft(conversationId, text) {
  if (!conversationId) return;
  const drafts = readChatDrafts();
  const key = String(conversationId);
  const value = String(text || "");
  if (value.trim()) {
    drafts[key] = value;
  } else {
    delete drafts[key];
  }
  writeChatDrafts(drafts);
}

function clearConversationDraft(conversationId) {
  if (!conversationId) return;
  const drafts = readChatDrafts();
  delete drafts[String(conversationId)];
  writeChatDrafts(drafts);
}

function formatDraftPreview(text) {
  return String(text || "").replace(/\s*\r?\n\s*/g, " ").trim();
}

// Helper: Convert ArrayBuffer to Hex String
function arrayBufferToHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

// Helper: Print messages to the DOM and Developer Console
function logToCryptoConsole(message) {
  console.log(message);
  const consoleLogEl = document.getElementById("crypto-console-log");
  if (consoleLogEl) {
    const time = formatClockTime();
    consoleLogEl.textContent += `\n[${time}] ${message}`;
    consoleLogEl.scrollTop = consoleLogEl.scrollHeight;
  }
}

function setE2EEKeyError(message) {
  e2eeKeyReady = false;
  e2eeKeyError = message || 'Local encryption key is unavailable.';

  const textarea = document.getElementById("chat-input-textarea");
  if (textarea) {
    textarea.disabled = true;
    textarea.value = "";
    textarea.placeholder = currentLanguage === 'zh'
      ? "请先导入此账号的密钥备份..."
      : "Import this account's key backup first...";
  }

  const banner = document.getElementById("chat-input-security-banner");
  if (banner) {
    const span = banner.querySelector("span");
    if (span) {
      span.dataset.i18n = "e2ee_key_missing";
      span.textContent = window.t("e2ee_key_missing");
    }
  }

  logToCryptoConsole(`[E2EE Key Error] ${e2eeKeyError}`);
}

function clearE2EEKeyError() {
  e2eeKeyReady = true;
  e2eeKeyError = null;

  const textarea = document.getElementById("chat-input-textarea");
  if (textarea) {
    textarea.disabled = false;
    textarea.placeholder = currentLanguage === 'zh'
      ? "编写加密消息..."
      : "Write an encrypted message...";
  }

  const banner = document.getElementById("chat-input-security-banner");
  if (banner) {
    const span = banner.querySelector("span");
    if (span) {
      span.dataset.i18n = "e2ee_banner";
      span.textContent = window.t("e2ee_banner");
    }
  }
}

async function recoverE2EEKeyForSending() {
  if (keyPreview) return false;
  if (e2eeKeyReady) return true;
  if (!window.iChatKeyManager) return false;

  const confirmed = window.confirm(
    currentLanguage === 'zh'
      ? "本机没有可用的加密私钥。可以创建新的身份密钥继续发送新消息，但旧消息仍需要原密钥备份才能解密。是否继续？"
      : "No usable local encryption key is available. Create a new identity key so you can send new messages? Older messages still require the original key backup."
  );
  if (!confirmed) return false;

  try {
    await window.iChatKeyManager.resetIdentityKey();
    clearE2EEKeyError();
    window.showToast(currentLanguage === 'zh'
      ? "已创建新的加密身份，可继续发送新消息。"
      : "New encryption identity created. You can send new messages now.");
    await fetchConversations();
    return true;
  } catch (err) {
    setE2EEKeyError(err.message);
    window.showToast(err.message);
    return false;
  }
}

async function resetIdentityKeyFromPanel() {
  if (!window.iChatKeyManager || !window.iChatKeyManager.resetIdentityKey) {
    window.showToast(currentLanguage === 'zh'
      ? '密钥管理模块不可用'
      : 'Key manager is not available.');
    return;
  }

  const confirmed = window.confirm(
    currentLanguage === 'zh'
      ? '重置密钥会创建新的端到端加密身份。之后可以继续发送新消息，但旧消息仍需要原密钥备份才能解密。是否继续？'
      : 'Resetting creates a new E2EE identity. You can send new messages afterward, but older messages still require the original key backup. Continue?'
  );
  if (!confirmed) return;

  const btn = document.getElementById('right-panel-reset-key-btn');
  if (btn) btn.disabled = true;

  try {
    await window.iChatKeyManager.resetIdentityKey();
    clearE2EEKeyError();
    await fetchConversations();
    const conv = conversationsById[activeChatId];
    if (conv) updateDetailsPanel(conv);
    window.showToast(currentLanguage === 'zh'
      ? '已重置密钥，可继续发送新消息。'
      : 'Key reset. You can send new messages now.');
  } catch (err) {
    setE2EEKeyError(err.message);
    window.showToast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function decryptFailureLabel(error) {
  const code = error && error.code;
  if (code === 'local_key_missing' && error.missing_legacy_key_version) {
    return '[' + vaultText('legacy_missing', 'Cannot decrypt: compatibility key v%d is missing on this device.',
      error.missing_legacy_key_version) + ']';
  }
  if (code === 'unverified_upgrade') {
    return currentLanguage === 'zh' ? '[请先核对发件人的 v3 指纹]' : '[Verify the sender’s v3 fingerprint]';
  }
  const labels = {
    sender_auth_failed: {
      zh: '[无法解密：发件人认证失败]',
      en: '[Cannot decrypt: sender authentication failed]'
    },
    local_key_missing: {
      zh: '[无法解密：本机缺少私钥，请导入此账号的密钥备份]',
      en: '[Cannot decrypt: local private key is missing. Import this account key backup]'
    },
    local_key_changed: {
      zh: '[无法解密：这条消息使用旧密钥，请导入对应密钥备份]',
      en: '[Cannot decrypt: this message uses an older key. Import the matching key backup]'
    },
    peer_key_changed: {
      zh: '[无法解密：联系人已更换密钥，请重新验证指纹]',
      en: '[Cannot decrypt: contact key changed. Verify the new fingerprint]'
    },
    wrong_receiver: {
      zh: '[无法解密：这条密文不属于当前账号]',
      en: '[Cannot decrypt: this message belongs to another account]'
    },
    damaged_ciphertext: {
      zh: '[无法解密：密文或认证标签已损坏]',
      en: '[Cannot decrypt: ciphertext or authentication tag is damaged]'
    },
    invalid_ciphertext: {
      zh: '[无法解密：密文格式无效]',
      en: '[Cannot decrypt: encrypted payload is malformed]'
    },
    unsupported_algorithm: {
      zh: '[无法解密：不支持的加密算法]',
      en: '[Cannot decrypt: unsupported encryption algorithm]'
    },
    peer_key_missing: {
      zh: '[无法解密：联系人缺少公开密钥]',
      en: '[Cannot decrypt: contact public key is missing]'
    },
    peer_key_unavailable: {
      zh: '[无法解密：暂时无法加载联系人密钥]',
      en: '[Cannot decrypt: contact key is currently unavailable]'
    },
    invalid_peer_key: {
      zh: '[无法解密：联系人密钥记录无效]',
      en: '[Cannot decrypt: contact key record is invalid]'
    },
    peer_trust_invalid: {
      zh: '[无法解密：本地联系人信任记录损坏]',
      en: '[Cannot decrypt: saved contact trust record is damaged]'
    },
    invalid_metadata: {
      zh: '[无法解密：消息加密元数据无效]',
      en: '[Cannot decrypt: message encryption metadata is invalid]'
    }
  };
  if (labels[code]) {
    return currentLanguage === 'zh' ? labels[code].zh : labels[code].en;
  }
  return currentLanguage === 'zh'
    ? '[无法解密：未知错误，请检查密钥状态]'
    : '[Cannot decrypt: unknown error. Check key status]';
}

function isPositiveIntegerValue(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0;
}

function isLegacyMessageEnvelope(payload) {
  return !payload.algorithm || payload.algorithm === 'AES-256-GCM';
}

function isPlainSystemMessage(payload) {
  return payload.message_type === 'system' && !payload.algorithm;
}

function messageSenderAuthWarning(payload) {
  if (isPlainSystemMessage(payload)) return null;
  if (payload.algorithm === 'AES-256-GCM' ||
      (!payload.algorithm && (payload.file_id || payload.file?.file_id))) return 'legacy';
  return window.iChatAuthenticatedE2EE?.senderAuthWarning?.(payload, window.myUserId);
}

function canDecryptMessagePayload(payload, conversationType) {
  if (!payload || isPlainSystemMessage(payload)) return true;
  if (window.iChatAuthenticatedE2EE?.v3Algorithm &&
      payload.algorithm === window.iChatAuthenticatedE2EE.v3Algorithm) {
    return payload.conversation_type === conversationType && Boolean(payload.body_ciphertext);
  }
  if (!payload.algorithm || !payload.ciphertext || !payload.nonce || !payload.auth_tag) {
    return false;
  }
  const required = [
    payload.sender_id,
    payload.receiver_id,
    payload.sender_key_version,
    payload.receiver_key_version,
  ];
  if (conversationType === 'group') {
    required.push(payload.membership_version);
  }
  return required.every(isPositiveIntegerValue);
}

// A payload can serve as durable per-message metadata only when it actually
// carries the server envelope: a real algorithm plus the ciphertext belonging
// to it. Client code never fabricates these fields (R2).
function isEncryptedEnvelopePayload(payload) {
  if (!payload || typeof payload !== 'object' || isPlainSystemMessage(payload)) return false;
  const v3Algorithm = window.iChatAuthenticatedE2EE?.v3Algorithm;
  if (payload.algorithm && payload.algorithm === v3Algorithm) {
    return typeof payload.body_ciphertext === 'string' && payload.body_ciphertext.length > 0;
  }
  return typeof payload.ciphertext === 'string' && payload.ciphertext.length > 0 &&
    typeof payload.nonce === 'string' && typeof payload.auth_tag === 'string';
}

// Attach REAL server envelope metadata (msg.algorithm + the original payload
// object as msg.rawPayload) to an existing row. The payload object identity is
// preserved on purpose: the v3 messageAuthority WeakMap is keyed by that
// object, so spreading it into a copy would permanently detach the
// authentication verdict (R4). Only fills a row that has no envelope yet, only
// when the envelope carries the same server message id, and never backfills
// recalled or deleted rows. Call sites are guarded so regression harnesses
// that extract a single function keep working without the helper.
function rawPayloadHasAuthority(payload) {
  const auth = window.iChatAuthenticatedE2EE;
  return Boolean(auth?.messageAuthority && auth.messageAuthority(payload));
}

// R4 upgrade path: an undecrypted backfill may have stored a raw server
// envelope first; afterwards the same message can arrive already decrypted as
// the ORIGINAL v3 object the messageAuthority WeakMap is keyed by. Replace the
// raw envelope only for that exact message — same server id, conversation,
// sender, algorithm and the same body_ciphertext — and only when the stored
// envelope carries no authority record while the new object carries a real
// one. Already-authenticated, failed (retryable) and recalled/deleted rows are
// never overwritten.
function canUpgradeRawPayload(msg, payload) {
  const current = msg.rawPayload;
  if (!current || typeof current !== 'object') return false;
  if (msg.decryptError || rawPayloadHasAuthority(current)) return false;
  const v3Algorithm = window.iChatAuthenticatedE2EE?.v3Algorithm;
  if (!v3Algorithm || payload.algorithm !== v3Algorithm) return false;
  if (!rawPayloadHasAuthority(payload)) return false;
  if ((current.algorithm || null) !== (payload.algorithm || null)) return false;
  if ((current.sender_id ?? null) !== (payload.sender_id ?? null)) return false;
  const conversationOf = p => p.conversation_id ?? p.group_id ?? null;
  if (conversationOf(current) !== conversationOf(payload)) return false;
  if (current.body_ciphertext !== payload.body_ciphertext) return false;
  const currentId = current.message_id ?? current.id;
  const newId = payload.message_id ?? payload.id;
  if (currentId != null && newId != null && Number(currentId) !== Number(newId)) return false;
  return true;
}

function attachMessageEncryptionMetadata(msg, payload) {
  if (!msg || msg.isDeleted || msg.isRecalled) return false;
  if (!isEncryptedEnvelopePayload(payload)) return false;
  const serverId = payload.message_id ?? payload.id;
  if (serverId != null && msg.id != null && Number(msg.id) !== Number(serverId)) return false;
  if (msg.rawPayload && !canUpgradeRawPayload(msg, payload)) return false;
  msg.algorithm = payload.algorithm || null;
  msg.rawPayload = payload;
  if (!msg.decryptError) msg.senderAuthWarning = messageSenderAuthWarning(payload);
  const fileId = payload.file_id || payload.file?.file_id;
  msg.fileKeyAlgorithm = fileId && !isLegacyMessageEnvelope(payload) ? payload.algorithm : null;
  return true;
}

function decryptConversationPayload(payload, conv, lookupMeta) {
  const auth = window.iChatAuthenticatedE2EE;
  if (auth?.v3Algorithm && payload.algorithm === auth.v3Algorithm) {
    if (payload.conversation_id !== Number(conv.id) || payload.conversation_type !== conv.type) {
      throw Object.assign(new Error('Invalid encrypted conversation.'), { code: 'invalid_metadata' });
    }
    return auth.decryptV3Message(payload, lookupMeta);
  }
  return conv.type === 'group'
    ? window.iChatGroupE2EE.decryptGroupMessage({ ...payload, group_id: conv.id })
    : window.iChatPrivateE2EE.decryptPrivateMessage({ ...payload, conversation_id: conv.id });
}

function getMessageTypeLabel(messageType) {
  const labels = {
    image: { zh: "\u56fe\u7247", en: "Image" },
    sticker: { zh: "\u8868\u60c5", en: "Sticker" },
    file: { zh: "\u6587\u4ef6", en: "File" },
    text: { zh: "\u6d88\u606f", en: "Message" }
  };
  const label = labels[messageType] || labels.text;
  return currentLanguage === "zh" ? label.zh : label.en;
}

function getMessageTypePlaceholder(messageType) {
  return "[" + getMessageTypeLabel(messageType) + "]";
}

function isDecryptFailureText(text) {
  const value = String(text || "").trim();
  return /^\[(Cannot decrypt|\u65e0\u6cd5\u89e3\u5bc6)[\s:：]/i.test(value);
}

function getMessageReplyPreviewText(msg) {
  if (!msg) return "";
  const text = getSearchableMessageText(msg).replace(/\s+/g, " ").trim();
  const messageType = msg.message_type || (msg.isFile || msg.file || msg.file_id ? "file" : "text");
  const placeholderTexts = ["[image]", "[file]", "[sticker]", "[Image]", "[File]", "[Sticker]"];
  if (text && !isDecryptFailureText(text) && placeholderTexts.indexOf(text) === -1) {
    return text;
  }
  if (msg.isFile || msg.file || msg.file_id || ["image", "file", "sticker"].indexOf(messageType) !== -1) {
    return getMessageTypePlaceholder(messageType);
  }
  return text && !isDecryptFailureText(text) ? text : getMessageTypeLabel("text");
}
window.getMessageReplyPreviewText = getMessageReplyPreviewText;

function resolvePeerDisplayMeta(userId, context = {}) {
  const uid = Number(userId);
  const conv = context.conv || (context.groupId ? conversationsById[context.groupId] : null) || conversationsById[activeChatId] || null;
  let displayName = context.displayName || '';
  const avatarUrl = '';
  let avatarColor = context.avatarColor || '#5c6bc0';
  let initials = '';

  if (conv && conv.type === 'group') {
    const member = getGroupMemberInfo(conv.id, uid);
    if (member) {
      displayName = displayName || member.display_name || member.username || '';
      avatarColor = member.avatar_color || avatarColor;
      initials = member.initials || '';
    }
  } else if (conv && conv.type === 'single' && Number(conv.peer_id) === uid) {
    displayName = displayName || conv.name || conv.peer_username || '';
    avatarColor = conv.avatar_color || avatarColor;
    initials = conv.initials || '';
  }

  if (!displayName && Array.isArray(conversations)) {
    const match = conversations.find(c => c && c.type === 'single' && Number(c.peer_id) === uid);
    if (match) {
      displayName = match.name || match.peer_username || '';
      avatarColor = match.avatar_color || avatarColor;
      initials = match.initials || '';
    }
  }

  if (!displayName) {
    displayName = currentLanguage === 'zh' ? `用户 #${uid}` : `User #${uid}`;
  }
  if (!initials) {
    initials = String(displayName).trim().slice(0, 2).toUpperCase() || '?';
  }
  return { userId: uid, displayName, avatarUrl, avatarColor, initials };
}

function getPreviousTrustedFingerprints(userId) {
  let trusted = null;
  try {
    if (window.iChatPrivateE2EE && typeof window.iChatPrivateE2EE.loadPeerTrust === 'function') {
      trusted = window.iChatPrivateE2EE.loadPeerTrust(userId);
    } else if (window.iChatGroupE2EE && typeof window.iChatGroupE2EE.loadPeerTrust === 'function') {
      trusted = window.iChatGroupE2EE.loadPeerTrust(userId);
    }
  } catch (_) {
    trusted = null;
  }
  if (!trusted || !trusted.versions || typeof trusted.versions !== 'object') return [];
  return Object.entries(trusted.versions)
    .sort((a, b) => Number(b[0]) - Number(a[0]))
    .map(([version, fp]) => ({ version: Number(version), fingerprint: fp }));
}

function confirmRotatedPeerFingerprint(key, context = {}) {
  if (!key || !key.user_id || !key.key_fingerprint) {
    return Promise.resolve(false);
  }
  if (typeof window.__ichatConfirmRotatedPeerFingerprint === 'function') {
    return Promise.resolve(window.__ichatConfirmRotatedPeerFingerprint(key, context));
  }
  if (typeof document === 'undefined' || !document.body) {
    return Promise.resolve(false);
  }

  const meta = resolvePeerDisplayMeta(key.user_id, context);
  const previousList = getPreviousTrustedFingerprints(key.user_id);
  const isZh = currentLanguage === 'zh' || currentLanguage === 'zh-TW';
  const conv = context.conv || (context.groupId ? conversationsById[context.groupId] : null);
  const isGroup = Boolean(context.isGroup || (conv && conv.type === 'group'));
  const groupTitle = isGroup && conv && conv.name ? conv.name : '';

  const previousHtml = previousList.length
    ? previousList.map(entry =>
        '<div class="font-mono text-xs break-all opacity-80">' +
        'v' + escapeHtml(String(entry.version)) + ': ' + escapeHtml(formatFingerprint(entry.fingerprint)) +
        '</div>'
      ).join('')
    : '<div class="text-xs opacity-70">' +
      escapeHtml(isZh ? '（无本地历史指纹记录）' : '(No previous local fingerprint recorded)') +
      '</div>';

  const avatarHtml = '<div' + peerAvatarAttr(meta.userId) +
    ' class="w-10 h-10 rounded-full overflow-hidden flex items-center justify-center text-white font-semibold text-sm flex-shrink-0" style="background:' +
    escapeHtml(meta.avatarColor) + ';">' + escapeHtml(meta.initials) + '</div>';

  const titleText = isZh
    ? '安全密钥变更核验'
    : 'Security Key Change Verification';
  const subtitleText = isGroup
    ? (isZh
        ? `群聊${groupTitle ? '「' + groupTitle + '」' : ''}成员的安全密钥已变更，请单独核对该成员的新指纹后再信任：`
        : `A member in group${groupTitle ? ' "' + groupTitle + '"' : ''} changed their security key. Verify this member's new fingerprint individually before trusting:`)
    : (isZh
        ? '联系人的端到端加密安全密钥已变更，请通过线下或语音核对新指纹后再信任：'
        : 'This contact changed their end-to-end encryption key. Verify the new fingerprint out-of-band before trusting:');
  const oldLabel = isZh ? '此前已信任指纹' : 'Previously Trusted Fingerprint';
  const newLabel = isZh ? `新密钥指纹（v${key.key_version}）` : `New Key Fingerprint (v${key.key_version})`;
  const cancelLabel = isZh ? '暂不信任' : 'Cancel';
  const confirmLabel = isZh ? '已核对，信任此成员新指纹' : 'Verified — Trust This New Fingerprint';

  return new Promise(resolve => {
    const existing = document.getElementById('ichat-peer-key-verify-modal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'ichat-peer-key-verify-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'ichat-peer-key-verify-title');
    overlay.dataset.peerUserId = String(key.user_id);
    overlay.dataset.keyVersion = String(key.key_version);
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:2147483600;display:flex;align-items:center;justify-content:center;' +
      'background:rgba(15,23,42,0.58);padding:16px;';

    overlay.innerHTML =
      '<div style="background:var(--color-surface,#ffffff);color:var(--color-text-primary,#0f172a);' +
      'border:1px solid var(--color-border,rgba(148,163,184,0.35));border-radius:16px;max-width:460px;width:100%;' +
      'padding:20px;box-shadow:0 20px 50px rgba(0,0,0,0.28);">' +
        '<div style="display:flex;align-items:center;gap:12px;margin-bottom:12px;">' +
          avatarHtml +
          '<div style="min-width:0;flex:1;">' +
            '<div id="ichat-peer-key-verify-title" style="font-size:16px;font-weight:700;">' + escapeHtml(titleText) + '</div>' +
            '<div style="font-size:13px;opacity:0.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' +
              escapeHtml(meta.displayName) + ' (ID: ' + escapeHtml(String(meta.userId)) + ')' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<p style="font-size:13px;line-height:1.5;margin:0 0 12px 0;opacity:0.9;">' + escapeHtml(subtitleText) + '</p>' +
        '<div style="background:rgba(148,163,184,0.12);border-radius:10px;padding:10px 12px;margin-bottom:10px;">' +
          '<div style="font-size:11px;font-weight:600;text-transform:uppercase;opacity:0.7;margin-bottom:4px;">' + escapeHtml(oldLabel) + '</div>' +
          previousHtml +
        '</div>' +
        '<div style="background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.4);border-radius:10px;padding:10px 12px;margin-bottom:16px;">' +
          '<div style="font-size:11px;font-weight:600;color:#b45309;margin-bottom:4px;">' + escapeHtml(newLabel) + '</div>' +
          '<div class="font-mono text-xs break-all" style="font-weight:600;">' + escapeHtml(formatFingerprint(key.key_fingerprint)) + '</div>' +
        '</div>' +
        '<div style="display:flex;justify-content:flex-end;gap:10px;">' +
          '<button type="button" data-action="cancel" style="padding:8px 14px;border-radius:10px;border:1px solid var(--color-border,#cbd5e1);background:transparent;color:inherit;cursor:pointer;font-size:13px;">' +
            escapeHtml(cancelLabel) +
          '</button>' +
          '<button type="button" data-action="confirm" style="padding:8px 14px;border-radius:10px;border:none;background:#2563eb;color:#ffffff;cursor:pointer;font-size:13px;font-weight:600;">' +
            escapeHtml(confirmLabel) +
          '</button>' +
        '</div>' +
      '</div>';

    let settled = false;
    function finish(result) {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown);
      overlay.remove();
      resolve(result);
    }
    function onKeyDown(e) {
      if (e.key === 'Escape') finish(false);
    }

    overlay.addEventListener('click', e => {
      if (e.target === overlay) finish(false);
    });
    const cancelBtn = overlay.querySelector('[data-action="cancel"]');
    const confirmBtn = overlay.querySelector('[data-action="confirm"]');
    if (cancelBtn) cancelBtn.addEventListener('click', () => finish(false));
    if (confirmBtn) confirmBtn.addEventListener('click', () => finish(true));
    document.addEventListener('keydown', onKeyDown);
    document.body.appendChild(overlay);
  });
}
window.confirmRotatedPeerFingerprint = confirmRotatedPeerFingerprint;

async function verifyAndRetryPeerKeyMessages(msg) {
  if (!msg || !msg.decryptErrorKey) return false;
  const key = msg.decryptErrorKey;
  const conv = conversationsById[activeChatId] || null;
  const confirmed = await confirmRotatedPeerFingerprint(key, {
    conv,
    groupId: conv && conv.type === 'group' ? conv.id : null,
    isGroup: Boolean(conv && conv.type === 'group'),
    displayName: msg.sender_name || '',
  });
  if (!confirmed) return false;

  if (window.iChatPrivateE2EE && typeof window.iChatPrivateE2EE.trustPeerKey === 'function') {
    window.iChatPrivateE2EE.trustPeerKey(key);
  }
  if (window.iChatGroupE2EE && typeof window.iChatGroupE2EE.trustPeerKey === 'function') {
    window.iChatGroupE2EE.trustPeerKey(key);
  }

  let recoveredCount = 0;
  let lastRecovered = null;
  for (const item of messages) {
    if (!item || !item.decryptError || item.decryptErrorCode !== 'peer_key_changed' || !item.rawPayload) continue;
    if (Number(item.sender) !== Number(key.user_id)) continue;
    const ok = await retryFailedDecrypt(item, item.rawPayload);
    if (ok) {
      recoveredCount += 1;
      lastRecovered = item;
    }
  }
  if (recoveredCount > 0 && conv && lastRecovered && messages.length && messages[messages.length - 1].id === lastRecovered.id) {
    const preview = lastRecovered.senderAuthWarning
      ? senderAuthWarningLabel(lastRecovered.senderAuthWarning)
      : (lastRecovered.isFile ? ('[' + (lastRecovered.message_type || 'file') + ']') : lastRecovered.text);
    updateSidebarPreview(conversationsById[conv.id], preview, lastRecovered.time, lastRecovered.sender,
      lastRecovered.id, lastRecovered.created_at);
  }
  return recoveredCount > 0;
}
window.verifyAndRetryPeerKeyMessages = verifyAndRetryPeerKeyMessages;

async function encryptPrivateMessageWithTrustRetry({ text, conv, messageType, fileId, clientMessageId, replyToMessageId, requireV3 }) {
  const binding = { clientMessageId, replyToMessageId, requireV3 };
  try {
    return await window.iChatPrivateE2EE.encryptPrivateMessage({
      plaintext: text,
      conversationId: conv.id,
      receiverId: conv.peer_id,
      messageType,
      fileId, ...binding
    });
  } catch (err) {
    if (err && err.key_change_reason === 'new_key_version' && err.key && window.iChatPrivateE2EE.trustPeerKey) {
      const confirmed = await confirmRotatedPeerFingerprint(err.key, {
        conv,
        isGroup: false,
      });
      if (confirmed) {
        window.iChatPrivateE2EE.trustPeerKey(err.key);
        return window.iChatPrivateE2EE.encryptPrivateMessage({
          plaintext: text,
          conversationId: conv.id,
          receiverId: conv.peer_id,
          messageType,
          fileId, ...binding
        });
      }
    }
    throw err;
  }
}

function groupKeyFromPeerKeyError(err) {
  if (!err) return null;
  if (err.key && err.key.user_id && err.key.key_version && err.key.key_fingerprint) {
    return err.key;
  }
  if (err.user_id && err.key_version && err.key_fingerprint) {
    return {
      user_id: err.user_id,
      key_version: err.key_version,
      key_fingerprint: err.key_fingerprint
    };
  }
  return null;
}

async function encryptGroupMessageWithTrustRetry({
  plaintext, text, conv, groupId, membershipVersion, memberIds, messageType, fileId,
  clientMessageId, replyToMessageId, requireV3
}) {
  if (!window.iChatGroupE2EE || !window.iChatGroupE2EE.encryptGroupMessage) {
    throw new Error("Group E2EE module is not loaded.");
  }

  const targetGroupId = groupId || (conv && conv.id);
  let targetMemberIds = memberIds;
  if (!targetMemberIds) {
    targetMemberIds = await fetchGroupMemberIds(targetGroupId);
  }
  const targetMembershipVersion = membershipVersion || (conv && conv.membership_version) || window.activeMembershipVersion || 1;
  const messageText = plaintext != null ? plaintext : text;
  const trustedKeys = new Set();
  const maxAttempts = Math.max(2, targetMemberIds.length + 2);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await window.iChatGroupE2EE.encryptGroupMessage({
        plaintext: messageText,
        groupId: targetGroupId,
        membershipVersion: targetMembershipVersion,
        memberIds: targetMemberIds,
        messageType,
        fileId, clientMessageId, replyToMessageId, requireV3
      });
    } catch (err) {
      const key = groupKeyFromPeerKeyError(err);
      const canTrustNewVersion = (
        err &&
        err.code === 'peer_key_changed' &&
        err.key_change_reason === 'new_key_version' &&
        key &&
        window.iChatGroupE2EE.trustPeerKey
      );
      if (!canTrustNewVersion) throw err;

      // M0: never bulk blind-trust multiple rotated group members from a single click;
      // prompt individually for each rotated member with their identity & fingerprint.
      const confirmed = await confirmRotatedPeerFingerprint(key, {
        conv: conv || (targetGroupId ? conversationsById[targetGroupId] : null),
        groupId: targetGroupId,
        isGroup: true,
      });
      if (!confirmed) throw err;

      const trustKey = `${key.user_id}:${key.key_version}:${key.key_fingerprint}`;
      if (trustedKeys.has(trustKey)) throw err;
      window.iChatGroupE2EE.trustPeerKey(key);
      trustedKeys.add(trustKey);
    }
  }

  throw new Error("Unable to encrypt the group message after trusting rotated member keys.");
}
window.encryptGroupMessageWithTrustRetry = encryptGroupMessageWithTrustRetry;
window.encryptPrivateMessageWithTrustRetry = encryptPrivateMessageWithTrustRetry;
window.confirmE2EEUpgrade = ({ peerId, master }) => {
  const contact = conversations.find(conv => Number(conv.peer_id) === Number(peerId));
  const name = contact?.name || String(peerId);
  const confirmation = vaultText('confirm_upgrade',
    'Compare this v3 encryption fingerprint with %s through a trusted channel before sending.', name);
  return window.confirm(confirmation + '\n\n' + master.fingerprint);
};
window.showE2EECompatibilityNotice = (conversationId, rolledBack) => {
  const notice = document.getElementById('chat-protocol-notice');
  if (!notice || Number(activeChatId) !== Number(conversationId)) return;
  notice.classList.toggle('hidden', !rolledBack);
  notice.textContent = rolledBack ? vaultText('rollback', 'This conversation has temporarily returned to compatibility mode.') : '';
};
function showV3SendPausedNotice() {
  window.showToast?.(e2eeSendErrorLabel('v3_send_paused'));
}

window.refreshE2EECompatibilityNotice = async conv => {
  window.showE2EECompatibilityNotice(conv.id, false);
  if (!window.iChatKeyVault?.current?.()) return;
  const members = conv.type === 'group' ? await fetchGroupMemberIds(conv.id) : [conv.peer_id];
  const participants = await window.iChatAuthenticatedE2EE.lookupDevices([myUserId, ...members]);
  window.showE2EECompatibilityNotice(conv.id, [...participants.values()].some(directory => directory.compat_rollback));
};

// ============================================================================
// 1. API Helpers
// ============================================================================

function getCookie(name) {
  let cookieValue = null;
  if (document.cookie && document.cookie !== '') {
    const cookies = document.cookie.split(';');
    for (let i = 0; i < cookies.length; i++) {
      const cookie = cookies[i].trim();
      if (cookie.substring(0, name.length + 1) === (name + '=')) {
        cookieValue = decodeURIComponent(cookie.substring(name.length + 1));
        break;
      }
    }
  }
  return cookieValue;
}

async function apiFetch(url, options = {}) {
  const csrf = getCookie('csrftoken');
  const headers = {
    'Content-Type': 'application/json',
    'X-CSRFToken': csrf,
    ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
    ...(options.headers || {}),
  };
  const resp = await fetch(url, { ...options, headers });
  // P4 T31 / R-06: an expired session now returns 401 JSON from /api/
  // instead of the HTML login redirect. Send the user to the login page.
  if (resp.status === 401) {
    const next = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.href = `/login/?next=${next}`;
    throw new Error('登录状态已失效，请重新登录');
  }
  if (!resp.ok) {
    let detail = resp.statusText;
    let code = null;
    try { const body = await resp.json(); detail = body.error || body.detail || detail; code = body.error || null; } catch (_) {}
    if (code === 'device_revoked') void window.iChatKeyVault?.onDeviceRevoked?.();
    const err = new Error(e2eeSendErrorLabel(code, detail));
    err.code = code;
    err.status = resp.status;
    throw err;
  }
  return resp.json();
}

// ============================================================================
// 2. Render Sidebar Chat List
// ============================================================================

function renderChatList() {
  const chatListContainer = document.getElementById("sidebar-chat-list");
  if (!chatListContainer) return;
  chatListContainer.innerHTML = "";
  getAiAssistantSessions().forEach(function(session) {
    appendChatItemToSidebar(getAiConversationListItem(session.id));
  });
  conversations.forEach(conv => {
    appendChatItemToSidebar(conv);
  });
  renderGroupsSidebar();
  if (typeof syncMobileDockUnread === 'function') syncMobileDockUnread();
}

function getSidebarGroups() {
  return (conversations || []).filter(function(conv) {
    return conv && conv.type === "group";
  });
}

function renderGroupsSidebar(query) {
  const list = document.getElementById("groups-sidebar-list");
  if (!list) return;
  const count = document.getElementById("groups-sidebar-count");
  const input = document.getElementById("groups-sidebar-search");
  const cleaned = String(query != null ? query : (input ? input.value : "")).trim().toLowerCase();
  const groups = getSidebarGroups().filter(function(group) {
    if (!cleaned) return true;
    const haystack = String((group.name || "") + " " + (group.last_message_preview || "")).toLowerCase();
    return haystack.includes(cleaned);
  });
  if (count) count.textContent = String(groups.length);
  if (groups.length === 0) {
    list.innerHTML = `<div class="groups-sidebar-empty">
      <i data-lucide="users-round"></i>
      <span>${cleaned ? (currentLanguage === "zh" ? "没有匹配的群聊" : "No matching groups") : (currentLanguage === "zh" ? "暂无群聊" : "No groups yet")}</span>
    </div>`;
    if (window.lucide) window.lucide.createIcons();
    return;
  }
  list.innerHTML = groups.map(function(group) {
    const safeName = escapeHtml(group.name || "Unnamed Group");
    const safeInitials = escapeHtml(group.initials || String(group.name || "G").slice(0, 2).toUpperCase());
    const safeAvatarColor = /^#[0-9a-fA-F]{6}$/.test(group.avatar_color || "") ? group.avatar_color : "#5c6bc0";
    const avatarInner = group.avatar_url
      ? `<img src="${escapeHtml(group.avatar_url)}" alt="" class="w-full h-full object-cover">`
      : safeInitials;
    const avatarStyle = group.avatar_url ? "background-color: transparent" : `background-color: ${safeAvatarColor}`;
    const members = Number(group.member_count || group.members_count || 0);
    const preview = group.last_message_preview
      ? renderSidebarPreview(group, group.last_message_preview, group.last_message_sender_id)
      : escapeHtml(_t4("Open group chat", "打开群聊", "打開群聊", "グループチャットを開く"));
    return `<div class="groups-sidebar-row" data-group-id="${Number(group.id)}">
      <button type="button" class="groups-sidebar-main" data-ichat-onclick="openGroupFromSidebar(${Number(group.id)})">
        <span class="groups-sidebar-avatar" style="${avatarStyle}">${avatarInner}</span>
        <span class="groups-sidebar-copy">
          <span class="groups-sidebar-title">${safeName}</span>
          <span class="groups-sidebar-subtitle">${preview}</span>
        </span>
        <span class="groups-sidebar-meta">${members ? members : ""}</span>
      </button>
      <button type="button" class="groups-sidebar-action" data-ichat-onclick="openGroupInviteFromSidebar(${Number(group.id)})" title="${_t4("Invite Members", "邀请成员", "邀請成員", "メンバーを招待")}">
        <i data-lucide="user-plus"></i>
      </button>
    </div>`;
  }).join("");
  if (window.lucide) window.lucide.createIcons();
}

function startGroupCreationFromGroups() {
  if (groupSubmitInFlight || groupSubmitUnknown) {
    navigateSidebar('group-create-final');
    return;
  }
  resetGroupCreationFlow();
  bindGroupDraft();
  navigateSidebar("group-add-members");
}

async function openGroupFromSidebar(groupId) {
  if (!groupId || !conversationsById[groupId]) return;
  navigateSidebar("chat");
  await selectChat(groupId);
}

async function openGroupInviteFromSidebar(groupId) {
  if (!groupId || !conversationsById[groupId]) return;
  navigateSidebar("chat");
  await selectChat(groupId);
  await openGroupInviteFromDetails(groupId);
}

function renderDraftPreview(text) {
  const markdownPayload = getMarkdownPayload(text);
  const draftText = markdownPayload === null
    ? escapeHtml(formatDraftPreview(text))
    : renderInlineMarkdown(formatDraftPreview(markdownPayload));
  return `<span class="telegram-chat-draft-label">草稿:</span> ${draftText}`;
}

function renderConversationListPreview(conv) {
  const draft = getConversationDraft(conv.id);
  if (draft.trim()) {
    return renderDraftPreview(draft);
  }
  return renderSidebarPreview(conv, conv.last_message_preview || "", conv.last_message_sender_id);
}

function refreshConversationDraftPreview(conversationId) {
  const conv = conversationsById[conversationId];
  if (!conv) return;
  const lastMsgEl = document.getElementById(`last-msg-${conversationId}`);
  if (lastMsgEl) {
    lastMsgEl.innerHTML = renderConversationListPreview(conv);
  }
}

function saveActiveConversationDraftFromInput() {
  if (!activeChatId) return;
  const textarea = document.getElementById("chat-input-textarea");
  if (!textarea) return;
  // A preview can be selected again before its draft has ever been restored.
  const owned = textarea.draftOwner === activeChatId;
  textarea.draftOwner = null;
  if (!owned || textarea.disabled) return;
  setConversationDraft(activeChatId, textarea.value);
  refreshConversationDraftPreview(activeChatId);
}

function restoreDraftForActiveConversation() {
  if (!activeChatId) return;
  const textarea = document.getElementById("chat-input-textarea");
  if (!textarea || textarea.disabled) return;
  textarea.value = getConversationDraft(activeChatId);
  textarea.draftOwner = activeChatId;
  adjustTextareaHeight(textarea);
  updateMarkdownPreview();
}

function appendChatItemToSidebar(conv) {
  const chatListContainer = document.getElementById("sidebar-chat-list");
  if (!chatListContainer) return;

  const wrapper = document.createElement("div");
  wrapper.id = `chat-item-wrapper-${conv.id}`;
  wrapper.className = "w-full";

  const lastMsgTime = conv.last_message_at ? formatClockTime(new Date(conv.last_message_at)) : '';
  const unreadCount = Number(conv.unread || 0);
  const safeId = encodeURIComponent(String(conv.id));
  const safeName = escapeHtml(conv.name || 'Unknown');
  const safeInitials = escapeHtml(conv.initials || '??');
  const safeLastMsg = renderConversationListPreview(conv);
  const safeLastTime = escapeHtml(lastMsgTime);
  const safeUnread = escapeHtml(unreadCount);
  const safeAvatarColor = /^#[0-9a-fA-F]{6}$/.test(conv.avatar_color || '') ? conv.avatar_color : '#5c6bc0';
  const directPhoto = conv.type === "group" || conv.is_ai_assistant ? conv.avatar_url : "";
  var avatarInner = directPhoto
    ? `<img src="${escapeHtml(conv.avatar_url)}" class="${conv.avatar_fit === 'contain' ? 'ai-model-logo-img' : 'w-full h-full object-cover rounded-full'}">`
    : safeInitials;
  var avatarBgStyle = directPhoto
    ? (conv.avatar_fit === 'contain' ? 'background-color: #ffffff' : 'background-color: transparent')
    : `background-color: ${safeAvatarColor}`;
  var avatarExtraClass = conv.avatar_fit === 'contain' ? ' ai-model-avatar flex items-center justify-center' : '';

  wrapper.innerHTML = `
    <button id="chat-item-${safeId}" data-ichat-onclick="${conv.is_ai_assistant ? `openAiAssistant('${safeId}')` : `selectChat('${safeId}')`}"
      class="chat-item-btn telegram-chat-item w-full text-left focus:outline-none relative group select-none ${conv.is_ai_assistant && activeSpecialChatId === conv.id ? 'active' : ''}">

      <div class="telegram-chat-avatar-wrap">
        <div class="telegram-chat-avatar${avatarExtraClass}"${conv.type === "single" && !conv.is_ai_assistant ? peerAvatarAttr(conv.peer_id) : ""} style="${avatarBgStyle}; overflow: hidden;">
          ${avatarInner}
        </div>
      </div>

      <div class="telegram-chat-content">
        <div class="telegram-chat-topline">
          <h3 class="telegram-chat-title">
            <span>${safeName}</span>
            ${conv.is_ai_assistant ? `<span class="user-role-badge badge-agent">${currentLanguage === 'zh' ? '智能助理' : 'Assistant'}</span>` : ''}
            ${conv.peer_user_type === 'agent' ? `<span class="user-role-badge badge-agent">${currentLanguage === 'zh' ? '智能代理' : 'Agent'}</span>` : ''}
            ${conv.peer_user_type === 'bot' ? `<span class="user-role-badge badge-bot">${currentLanguage === 'zh' ? '机器人' : 'Bot'}</span>` : ''}
            ${conv.is_secure ? `<i data-lucide="lock" class="w-3.5 h-3.5 text-brand-light dark:text-brand-dark inline-block flex-shrink-0" title="${escapeHtml(window.t('e2ee_badge', 'Chat messages are end-to-end encrypted'))}" data-i18n-title="e2ee_badge"></i>` : ''}
          </h3>
          <span id="chat-time-${safeId}" class="chat-item-time telegram-chat-time">${safeLastTime}</span>
        </div>

        <div class="telegram-chat-bottomline">
          <p id="last-msg-${safeId}" class="telegram-chat-preview">
            ${safeLastMsg}
          </p>

          <span id="unread-badge-${safeId}" class="${unreadCount > 0 ? "" : "hidden"} unread-badge telegram-chat-unread">
            ${safeUnread}
          </span>
        </div>
      </div>
    </button>
  `;

  chatListContainer.appendChild(wrapper);
  lucide.createIcons();

  // Wire right-click & mobile touch long-press context menu on this conversation item
  const btn = wrapper.querySelector('.chat-item-btn');
  if (btn) {
    const openConvMenu = function(evt) {
      if (conv.is_ai_assistant) {
        showAiAssistantConversationMenu(evt, conv);
        return;
      }
      if (typeof ConversationActions !== 'undefined' && ConversationActions.showMenu) {
        ConversationActions.showMenu(evt, conv);
      }
    };
    btn.addEventListener('contextmenu', function(e) {
      e.preventDefault();
      e.stopPropagation();
      openConvMenu(e);
    });
    let longPressTimer = null;
    let longPressTriggered = false;
    let touchStartX = 0;
    let touchStartY = 0;
    btn.addEventListener('touchstart', function(e) {
      if (!e.touches || e.touches.length !== 1) return;
      longPressTriggered = false;
      const touch = e.touches[0];
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(function() {
        longPressTriggered = true;
        if (navigator.vibrate) {
          try { navigator.vibrate(14); } catch (_) {}
        }
        openConvMenu({
          clientX: touchStartX,
          clientY: touchStartY,
          preventDefault: function() {},
          stopPropagation: function() {}
        });
      }, 480);
    }, { passive: true });
    btn.addEventListener('touchmove', function(e) {
      if (!longPressTimer || !e.touches || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (Math.hypot(touch.clientX - touchStartX, touch.clientY - touchStartY) > 10) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    }, { passive: true });
    const cancelLongPress = function() {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };
    btn.addEventListener('touchend', cancelLongPress, { passive: true });
    btn.addEventListener('touchcancel', cancelLongPress, { passive: true });
    btn.addEventListener('click', function(e) {
      if (longPressTriggered) {
        longPressTriggered = false;
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }

  // Add avatar class for online indicator
  const avatarDiv = wrapper.querySelector('.w-12.h-12.rounded-full');
  if (avatarDiv) {
    avatarDiv.classList.add('avatar');
    // Check if peer is online (for private chats)
    if (conv.type === 'single' && conv.is_online) {
      avatarDiv.classList.add('online');
    }
  }

  // Add status icons (pin, mute) after insertion
  if (typeof ConversationActions !== 'undefined' && ConversationActions.updateStatusIcons) {
    ConversationActions.updateStatusIcons(conv);
  }
}

function formatSidebarPreviewText(conv, text, senderId) {
  const previewText = text || '';
  const numericSenderId = senderId == null ? null : Number(senderId);
  if (!previewText || !numericSenderId || numericSenderId === Number(myUserId)) {
    return previewText;
  }
  return `${numericSenderId}：${previewText}`;
}

function renderSidebarPreviewMarkdown(text) {
  const singleLine = String(text || '').replace(/\s*\r?\n\s*/g, ' ').trim();
  const markdownPayload = getMarkdownPayload(singleLine);
  if (markdownPayload !== null) {
    return renderInlineMarkdown(markdownPayload);
  }
  return escapeHtml(singleLine);
}

function formatSidebarPreviewText(conv, text, senderId) {
  const previewText = text || '';
  const numericSenderId = senderId == null ? null : Number(senderId);
  if (!previewText || !numericSenderId || numericSenderId === Number(myUserId)) {
    return previewText;
  }
  return `${numericSenderId}: ${previewText}`;
}

function renderSidebarPreview(conv, text, senderId) {
  const previewText = text || '';
  const numericSenderId = senderId == null ? null : Number(senderId);
  const previewHtml = renderSidebarPreviewMarkdown(previewText);
  if (!previewText || !numericSenderId || numericSenderId === Number(myUserId)) {
    return previewHtml;
  }

  let senderLabel = null;
  if (conv) {
    if (conv.type === 'single') {
      senderLabel = conv.name || null;
    } else {
      const member = getGroupMemberInfo(conv.id, numericSenderId);
      senderLabel = member ? (member.display_name || member.username) : null;
    }
  }
  const prefix = senderLabel || String(numericSenderId);
  return escapeHtml(`${prefix}: `) + previewHtml;
}

// Server messages follow the same (created_at, id) order as history.
function olderPreview(id, at, currentId, currentAt) {
  if (!Number.isInteger(id) || !Number.isInteger(currentId) || id === currentId) return false;
  const delta = Date.parse(at) - Date.parse(currentAt);
  return delta ? delta < 0 : id < currentId;
}

function updateSidebarPreview(conv, text, time, senderId, previewId = null, createdAt = null) {
  if (!conv) return;
  const currentId = conv.previewId === undefined ? conv.last_message_id : conv.previewId;
  if (olderPreview(previewId, createdAt, currentId, conv.last_message_at)) return;
  conv.previewRevision = Symbol();
  conv.last_message_at = createdAt;
  conv.previewId = previewId;
  conv.last_message_preview = text || "";
  conv.last_message_sender_id = senderId;
  const lastMsgEl = document.getElementById(`last-msg-${conv.id}`);
  const timeEl = document.getElementById(`chat-time-${conv.id}`);
  if (lastMsgEl) lastMsgEl.innerHTML = renderConversationListPreview(conv);
  if (timeEl) timeEl.textContent = time;
}

// ============================================================================
// 3. API Data Loading
// ============================================================================

async function fetchConversations(autoSelect = true) {
  try {
    const request = Symbol();
    fetchConversations.latest = request;
    const preview = keyPreview;
    const revisions = new Map(Object.values(conversationsById).map(c => [c.id, c.previewRevision]));
    const data = await apiFetch(preview ? '/api/chat-preview/' : '/api/conversations/');
    if (preview !== keyPreview || fetchConversations.latest !== request) return;
    conversations = data.conversations || [];
    for (const item of conversations) {
      if (item.type === 'single' && !item.is_ai_assistant) delete item.avatar_url;
    }
    // Keep live changes made during this request, including an optimistic
    // send. A subsequent fresh snapshot may legitimately move back on delete.
    if (!preview) for (const next of conversations) {
      const live = conversationsById[next.id];
      if (!live?.previewRevision || live.previewId == null) continue;
      const pending = typeof live.previewId === 'string' && pendingOutgoingMessages[live.previewId];
      if (!pending && live.previewRevision === revisions.get(next.id)) continue;
      const id = next.last_message_id ?? next.last_message_data?.id;
      if (id === live.previewId || olderPreview(live.previewId, live.last_message_at, id, next.last_message_at)) continue;
      for (const field of ['previewId', 'previewRevision', 'last_message_at', 'last_message_preview', 'last_message_sender_id']) {
        next[field] = live[field];
      }
    }
    if (preview) {
      for (const conv of conversations) conv.last_message_preview = vaultText('waiting_message', 'Waiting for keys');
    }
    conversationsById = {};
    conversations.forEach(c => { conversationsById[c.id] = c; });
    // Decrypt last message preview for each conversation client-side
    for (const conv of conversations) {
      if (conv.last_message_data && conv.previewId === undefined) {
        try {
          let plaintext = '';
          const msg = conv.last_message_data;
          if (messageMutations.has(conv.id + ':' + msg.id)) {
            conv.last_message_preview = msg.recalled_at ? recallLabel(msg.sender_id) : '';
            conv.last_message_sender_id = null;
            continue;
          }
          if (msg.recalled_at || msg.status === 'recalled') {
            conv.last_message_preview = recallLabel(msg.sender_id);
            conv.last_message_sender_id = null;
            continue;
          }
          if (readExpired(conv.id, msg.id, msg.read_expires_at)) continue;
          const isFileMsg = msg.file_id || (msg.file && msg.file.file_id);
          if (isPlainSystemMessage(msg)) {
            plaintext = msg.ciphertext || '';
          } else if (isFileMsg && isLegacyMessageEnvelope(msg) &&
                     !canDecryptMessagePayload(msg, conv.type)) {
            plaintext = '[' + (msg.message_type || 'file') + ']';
          } else if (!canDecryptMessagePayload(msg, conv.type)) {
            throw Object.assign(new Error('Invalid encrypted message.'), { code: 'invalid_metadata' });
          } else {
            plaintext = await decryptConversationPayload(msg, conv);
          }
          if (readExpired(conv.id, msg.id) || conv.previewId !== undefined || messageMutations.has(conv.id + ':' + msg.id)) continue;
          const warning = messageSenderAuthWarning(msg);
          conv.last_message_preview = warning ? senderAuthWarningLabel(warning) : plaintext;
          conv.last_message_sender_id = isPlainSystemMessage(msg) ? null : msg.sender_id;
        } catch (decryptErr) {
          if (conv.previewId !== undefined || !conv.last_message_data || readExpired(conv.id, conv.last_message_data.id) ||
              messageMutations.has(conv.id + ':' + conv.last_message_data.id)) continue;
          console.warn(`Failed to decrypt last message preview for conversation ${conv.id}:`, decryptErr);
          conv.last_message_preview = decryptFailureLabel(decryptErr);
          conv.last_message_sender_id = null;
        }
      }
    }

    if (fetchConversations.latest !== request) return;
    renderChatList();
    // Auto-select first conversation if none active
    if (autoSelect && !activeChatId && conversations.length > 0) {
      const requestedConversation = new URLSearchParams(window.location.search).get("conversation");
      if (requestedConversation && conversationsById[parseInt(requestedConversation)]) {
        selectChat(requestedConversation);
      } else if (window.innerWidth >= 768) {
        selectChat(conversations[0].id.toString());
      }
    }
  } catch (err) {
    console.error('Failed to fetch conversations:', err);
    logToCryptoConsole(`[API] Failed to load conversations: ${err.message}`);
  }
}

async function fetchMessages(conversationId, page = 1) {
  const conv = conversationsById[Number(conversationId)];
  if (!conv) return false;
  const selectionVersion = chatSelectionVersion;

  let url;
  if (conv.type === 'group') {
    url = `/api/groups/${conversationId}/messages/?page=${page}&per_page=30`;
  } else {
    url = `/api/conversations/${conversationId}/messages/?page=${page}&per_page=30`;
  }

  try {
    const data = await apiFetch(url);
    const auth = window.iChatAuthenticatedE2EE;
    const v3Senders = auth?.v3Algorithm ? data.messages.filter(msg =>
      msg.algorithm === auth.v3Algorithm && isPositiveIntegerValue(msg.sender_id)).map(msg => msg.sender_id) : [];
    const directory = v3Senders.length ? await auth.lookupDevices(v3Senders).catch(() => null) : null;

    // Decrypt each message client-side
    const decrypted = [];
    for (const msg of data.messages) {
      // R4: rawPayload must keep the ORIGINAL server object. Normalize the
      // conversation identity in place instead of spreading a copy, so the
      // v3 messageAuthority record keyed by this object stays reachable.
      if (conv.type === 'group') {
        if (msg.group_id === undefined) msg.group_id = conv.id;
      } else if (msg.conversation_id === undefined) {
        msg.conversation_id = Number(conversationId);
      }
      if (msg.message_id === undefined) msg.message_id = msg.id;
      if (msg.recalled_at || msg.status === 'recalled') {
        decrypted.push({
          id: msg.id, text: recallLabel(msg.sender_id), created_at: msg.created_at,
          time: formatClockTime(new Date(msg.created_at)), isSelf: msg.sender_id === myUserId,
          status: 'recalled', isSystem: true, isRecalled: true,
        });
        continue;
      }
      try {
        let plaintext;
        const isFileMsg = msg.file_id || (msg.file && msg.file.file_id);
        if (isPlainSystemMessage(msg)) {
          plaintext = msg.ciphertext || '';
        } else if (isFileMsg && isLegacyMessageEnvelope(msg) &&
                   !canDecryptMessagePayload(msg, conv.type)) {
          plaintext = '[' + (msg.message_type || 'file') + ']';
        } else if (!canDecryptMessagePayload(msg, conv.type)) {
          throw Object.assign(new Error('Invalid encrypted message.'), { code: 'invalid_metadata' });
        } else {
          plaintext = await decryptConversationPayload(msg, conv, directory?.get(msg.sender_id));
        }
        decrypted.push({
          id: msg.id,
          text: plaintext,
          created_at: msg.created_at,
          time: formatClockTime(new Date(msg.created_at)),
          isSelf: msg.sender_id === myUserId,
          sender: msg.sender_id,
          sender_name: conv.type === 'group' ? msg.sender_name : conv.name,
          sender_initials: msg.sender_initials,
          sender_avatar_color: msg.sender_avatar_color,
          status: msg.status,
          senderAuthWarning: messageSenderAuthWarning(msg),
          algorithm: msg.algorithm || null,
          rawPayload: isPlainSystemMessage(msg) ? null : msg,
          fileKeyAlgorithm: isFileMsg && !isLegacyMessageEnvelope(msg) ? msg.algorithm : null,
          isSystem: isPlainSystemMessage(msg),
          isFile: isFileMsg,
          file: msg.file || null,
          message_type: msg.message_type || 'text',
          file_id: msg.file_id || (msg.file ? msg.file.file_id : null),
          reply_to_message_id: msg.reply_to_message_id,
        });
      } catch (decryptErr) {
        console.warn(`Failed to decrypt message ${msg.id}:`, decryptErr);
        const isFileMsg = msg.file_id || (msg.file && msg.file.file_id);
        const isDecryptErr = !isFileMsg || !isLegacyMessageEnvelope(msg);
        const decryptErrKey = isDecryptErr && decryptErr && decryptErr.code === 'peer_key_changed'
          ? (groupKeyFromPeerKeyError(decryptErr) || null)
          : null;
        decrypted.push({
          id: msg.id,
          text: isFileMsg && isLegacyMessageEnvelope(msg)
            ? ('[' + (msg.message_type || 'file') + ']') : decryptFailureLabel(decryptErr),
          created_at: msg.created_at,
          time: formatClockTime(new Date(msg.created_at)),
          isSelf: msg.sender_id === myUserId,
          sender: msg.sender_id,
          sender_name: conv.type === 'group' ? msg.sender_name : conv.name,
          sender_initials: msg.sender_initials,
          sender_avatar_color: msg.sender_avatar_color,
          status: msg.status,
          decryptError: isDecryptErr,
          decryptErrorCode: isDecryptErr && decryptErr ? decryptErr.code || null : null,
          decryptErrorKey: decryptErrKey,
          missing_legacy_key_version: decryptErr.missing_legacy_key_version,
          legacy_key_context: decryptErr.legacy_key_context,
          upgradeTrust: decryptErr.code === 'unverified_upgrade' ? { peerId: decryptErr.peerId, master: decryptErr.master } : null,
          rawPayload: isDecryptErr ? msg : null,
          senderAuthWarning: isLegacyMessageEnvelope(msg) ? messageSenderAuthWarning(msg) : null,
          isFile: isFileMsg,
          file: msg.file || null,
          message_type: msg.message_type || 'text',
          file_id: msg.file_id || (msg.file ? msg.file.file_id : null),
          reply_to_message_id: msg.reply_to_message_id,
        });
      }
    }

    if (selectionVersion !== chatSelectionVersion || Number(activeChatId) !== Number(conversationId)) return false;
    hasMoreMessages = data.has_next;
    messagePage = data.page;
    // A history refresh can observe the commit before the transport ACK.
    // Recalled rows still carry the sender correlation ID. Retire the optimistic row too.
    for (let i = 0; i < decrypted.length; i++) {
      const msg = data.messages[i];
      if (readExpired(conversationId, msg.id, msg.read_expires_at)) continue;
      if (decrypted[i].isRecalled) {
        handleMessageRecalled({ ...msg, conversation_id: Number(conversationId), message_id: msg.id });
      }
      if (!decrypted[i].decryptError && msg.client_message_id) {
        // The id/conversation fields were normalized on the original object;
        // passing it directly keeps the messageAuthority WeakMap attached.
        mergeOutgoingEcho(msg, Number(conversationId));
      }
    }
    const applied = new Map(messages.map(message => [message.id, message]));
    const timeline = decrypted.reverse().filter(message => {
      const mutation = messageMutations.get(conversationId + ':' + message.id);
      if (!mutation) return true;
      if (mutation.deleted) {
        applied.delete(message.id);
        return false;
      }
      applyMessageMutation(message, mutation);
      return true;
    }).map(message => {
      const existing = applied.get(message.id);
      applied.delete(message.id);
      if (existing?.isDeleted || existing?.isRecalled) return existing;
      if (message.isRecalled) return message;
      if (existing && !existing.decryptError) {
        // History dedupe keeps the live row (e.g. the optimistic self send
        // after its ACK): backfill the REAL envelope matched by server id.
        if (typeof attachMessageEncryptionMetadata === 'function') {
          attachMessageEncryptionMetadata(existing, message.rawPayload);
        }
        return existing;
      }
      return message;
    });
    for (const message of applied.values()) {
      timeline.splice(ChatConnection.timelineInsertIndex(timeline, message), 0, message);
    }
    messages = timeline;
    return { newestId: data.messages[0]?.id };
  } catch (err) {
    console.error('Failed to fetch messages:', err);
    logToCryptoConsole(`[API] Failed to load messages: ${err.message}`);
    return false;
  }
}

async function fetchGroupMemberIds(conversationId) {
  const data = await apiFetch(`/api/groups/${conversationId}/members/`);
  const membershipVersion = Number(data.membership_version);
  if (Number.isSafeInteger(membershipVersion) && membershipVersion > 0) {
    const conv = conversationsById[conversationId];
    if (conv) conv.membership_version = membershipVersion;
    window.activeMembershipVersion = membershipVersion;
  }
  groupMembersByConversation[conversationId] = {};
  (data.members || []).forEach(member => {
    groupMembersByConversation[conversationId][member.user_id] = member;
  });
  return (data.members || []).map(member => member.user_id);
}
window.fetchGroupMemberIds = fetchGroupMemberIds;

async function fetchPeerFingerprint(userId) {
  if (!userId) return null;
  if (fingerprintCacheByUserId[userId] !== undefined) {
    return fingerprintCacheByUserId[userId];
  }
  try {
    const data = await apiFetch(`/api/keys/fingerprint/${userId}/`);
    fingerprintCacheByUserId[userId] = data;
    return data;
  } catch (err) {
    fingerprintCacheByUserId[userId] = null;
    return null;
  }
}

async function fetchContactKeyStatus(userId, { force = false } = {}) {
  if (!userId) return null;
  if (!force && contactKeyStatusCacheByUserId[userId] !== undefined) {
    return contactKeyStatusCacheByUserId[userId];
  }
  try {
    const data = await apiFetch(`/api/keys/contacts/${userId}/fingerprints/`);
    contactKeyStatusCacheByUserId[userId] = data;
    return data;
  } catch (err) {
    contactKeyStatusCacheByUserId[userId] = null;
    return null;
  }
}

function getActiveKeyStatus(contactStatus) {
  if (!contactStatus || !contactStatus.active_key) return null;
  const active = contactStatus.active_key;
  const keys = Array.isArray(contactStatus.keys) ? contactStatus.keys : [];
  const matched = keys.find(key => key.key_fingerprint === active.key_fingerprint);
  return {
    ...active,
    trust_status: matched ? matched.trust_status : 'untrusted'
  };
}

function isEndorsedTrustStatus(status) {
  return status === 'trusted' || status === 'verified';
}

function contactKeyHasChanged(contactStatus) {
  if (!contactStatus || !contactStatus.active_key) return false;
  // The server computes this from the same rule and is the source of truth
  // whenever it answered; fall back to the payload only for older responses.
  if (typeof contactStatus.key_changed === 'boolean') {
    return contactStatus.key_changed;
  }
  const active = contactStatus.active_key;
  const keys = Array.isArray(contactStatus.keys) ? contactStatus.keys : [];
  const activeRecord = keys.find(key => key.key_fingerprint === active.key_fingerprint);
  // Once the current fingerprint carries a verdict the reminder is resolved:
  // re-verifying must clear it instead of leaving a permanent warning.
  if (activeRecord && isEndorsedTrustStatus(activeRecord.trust_status)) return false;
  return keys.some(key =>
    isEndorsedTrustStatus(key.trust_status) &&
    key.key_fingerprint !== active.key_fingerprint
  );
}

function trustStatusMeta(status, keyChanged = false) {
  if (keyChanged) {
    return {
      className: 'font-semibold text-red-500 flex items-center space-x-1',
      icon: 'shield-alert',
      iconClass: 'text-red-500',
      label: currentLanguage === 'zh' ? '密钥已变更' : 'Key changed'
    };
  }
  if (status === 'missing') {
    return {
      className: 'font-semibold text-red-500 flex items-center space-x-1',
      icon: 'shield-alert',
      iconClass: 'text-red-500',
      label: currentLanguage === 'zh' ? '缺少公钥' : 'No public key'
    };
  }
  if (status === 'trusted' || status === 'verified') {
    return {
      className: 'font-semibold text-emerald-500 flex items-center space-x-1',
      icon: 'shield-check',
      iconClass: 'text-emerald-500',
      label: currentLanguage === 'zh' ? '已验证' : 'Verified'
    };
  }
  return {
    className: 'font-semibold text-amber-500 flex items-center space-x-1',
    icon: 'shield-question',
    iconClass: 'text-amber-500',
    label: currentLanguage === 'zh' ? '未验证' : 'Unverified'
  };
}

function setVerificationStatus(el, status, keyChanged = false) {
  if (!el) return;
  const meta = trustStatusMeta(status, keyChanged);
  el.className = `chat-details-verification ${meta.iconClass || ""}`;
  el.innerHTML = `<i data-lucide="${meta.icon}"></i><span>${escapeHtml(meta.label)}</span>`;
}

// m-4 (round-2 review): the old `setContactKeyTrust()` helper was dead code --
// its only caller was overwritten by a later redefinition of
// `trustActiveFingerprintFromModal()` -- but it still POSTed a verdict and then
// unconditionally called trustPeerKey() on whatever key the server reported.
// The local trust store must have exactly one write path (see
// refreshKeyVerificationAfterChange), so the entry point was removed rather
// than left as a bypass. `clearContactKeyTrust()` below is the revoke path and
// stays.
async function clearContactKeyTrust(userId) {
  const data = await apiFetch(`/api/keys/contacts/${userId}/trust/`, { method: 'DELETE' });
  delete contactKeyStatusCacheByUserId[userId];
  keyTrustListCache = null;
  if (window.iChatPrivateE2EE && window.iChatPrivateE2EE.forgetPeerKey) {
    window.iChatPrivateE2EE.forgetPeerKey(userId);
  }
  return data;
}

function formatFingerprint(value) {
  if (!value) {
    return currentLanguage === 'zh' ? '联系人尚未上传公钥' : 'Contact has not uploaded a public key';
  }
  const compact = String(value).replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (!compact) return value;
  return compact.match(/.{1,4}/g).join(' ');
}

function getGroupMemberInfo(conversationId, userId) {
  const members = groupMembersByConversation[conversationId] || {};
  return members[userId] || null;
}

function getMessageSenderName(msg, conv) {
  if (msg.sender_name) return msg.sender_name;
  if (conv && conv.type === "single") return conv.name || conv.peer_username || "Unknown";
  const member = conv ? getGroupMemberInfo(conv.id, msg.sender) : null;
  return member ? (member.display_name || member.username) : "Unknown";
}

function getConversationKind(conv) {
  if (!conv) return "user";
  if (conv.type === "group") return "group";
  if (conv.peer_user_type === "agent") return "agent";
  if (conv.peer_user_type === "bot") return "bot";
  if (conv.peer_user_type === "user") return "user";
  const source = [
    conv.kind,
    conv.category,
    conv.peer_type,
    conv.name,
    conv.username,
    conv.peer_username,
    conv.display_name
  ].filter(Boolean).join(" ").toLowerCase();
  if (/\b(ai|agent|gpt|assistant)\b/.test(source) || source.includes("智能体")) return "agent";
  if (source.includes("bot") || source.includes("机器人")) return "bot";
  return "user";
}

function getConversationUsername(conv) {
  return conv.peer_username || conv.username || conv.handle || "";
}

function getConversationBio(conv, kind) {
  if (conv.peer_bio) return conv.peer_bio;
  if (conv.description || conv.bio || conv.about) return conv.description || conv.bio || conv.about;
  if (kind === "group") return "群聊公告、频道入口和成员动态会显示在这里。";
  if (kind === "bot") return "机器人会根据指令自动响应消息。发送 /help 可以查看可用命令。";
  if (kind === "agent") return "AI Agent 可以协助总结、检索和处理聊天任务。";
  return "这个联系人还没有填写个人简介。";
}

function getConversationLink(conv, kind) {
  if (conv.invite_link || conv.link || conv.url) return conv.invite_link || conv.link || conv.url;
  return "";
}

function getConversationDetailTitle(kind) {
  if (kind === "group") return "群组信息";
  if (kind === "bot") return "机器人信息";
  if (kind === "agent") return "AI Agent 信息";
  return "聊天信息";
}

function getConversationStatusText(conv, kind) {
  if (kind === "group") {
    const count = Number(conv.member_count || 0);
    const online = Number(conv.online_count || 0);
    return online > 0 ? `${count} 位成员，${online} 人在线` : `${count} 位成员`;
  }
  if (kind === "bot") return conv.subscriber_count ? `${conv.subscriber_count} users` : "机器人";
  if (kind === "agent") return "AI Agent";
  return conv.is_online ? "在线" : "联系人";
}

function setDetailsText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value || "--";
}

function setDetailsHidden(id, hidden) {
  const el = document.getElementById(id);
  if (el) el.classList.toggle("hidden", !!hidden);
}

function renderRightPanelMembers(conv) {
  const list = document.getElementById("right-panel-members-list");
  if (!list || !conv) return;
  const members = Object.values(groupMembersByConversation[conv.id] || {});
  list.innerHTML = "";
  members.forEach(member => {
    const row = document.createElement("div");
    row.className = "chat-details-member-row";
    const safeColor = /^#[0-9a-fA-F]{6}$/.test(member.avatar_color || '') ? member.avatar_color : '#5c6bc0';
    const avatarInner = escapeHtml(member.initials || "??");
    const avatarBgStyle = `background-color: ${safeColor}`;
    row.innerHTML = `
      <div class="chat-details-member-main">
        <div class="chat-details-member-avatar"${peerAvatarAttr(member.user_id)} style="${avatarBgStyle}">
          ${avatarInner}
        </div>
        <div class="chat-details-member-copy">
          <div class="chat-details-member-name">${escapeHtml(member.display_name || member.username || "Unknown")}</div>
          <div class="chat-details-member-status">${escapeHtml(member.status || member.last_seen || (String(member.username || "").toLowerCase().includes("bot") ? _t4('Bot', '机器人', '機器人', 'ボット') : _t4('Recently online', '最近曾上线', '最近曾上線', '最近オンライン')))}</div>
        </div>
      </div>
      <span class="chat-details-member-role">${escapeHtml(getRoleTranslation(member.role))}</span>
    `;
    list.appendChild(row);
  });
}

// ============================================================================
// 4. WebSocket Connection
// ============================================================================

function createVaultSocketState(send, onAccess) {
  let binding = 'unbound_or_locked';
  let ready = false;
  let terminal = false;
  let sequence = 0;
  let pending;
  let legacyAllowed = false;
  let localUnlocked = false;

  function reset() {
    ready = false;
    pending = undefined;
    binding = 'unbound_or_locked';
  }

  function requestBind(state) {
    legacyAllowed = !!state?.legacyAllowed;
    localUnlocked = !!state?.unlocked;
    if (!localUnlocked) binding = 'unbound_or_locked';
    if (!ready || terminal) return;
    const id = 'vault-bind-' + (++sequence);
    if (send({ event: 'device.session.bind', request_id: id, data: {} })) pending = id;
  }

  function canChat() {
    return ready && !terminal && (legacyAllowed || (localUnlocked && binding === 'bound_active'));
  }

  return {
    reset,
    requestBind,
    connected(state) {
      ready = true;
      requestBind(state);
      if (legacyAllowed && !terminal) onAccess();
    },
    bound(envelope) {
      if (!ready || terminal || !pending || envelope.request_id !== pending) return;
      pending = undefined;
      const previouslyAllowed = canChat();
      binding = envelope.data?.binding_state === 'bound_active' && !envelope.data.requires_vmk_unlock
        ? 'bound_active' : 'unbound_or_locked';
      if (!previouslyAllowed && canChat()) onAccess();
      return true;
    },
    stop() { terminal = true; reset(); },
    isStopped: () => terminal,
    canChat
  };
}

function resumeVaultChat(refreshList = true) {
  if (!chatStartupComplete || !vaultSocket?.canChat()) return;
  window.peerAvatars?.ready(myUserId);
  void chatOutbox?.resendPending();
  if (refreshList) void fetchConversations(false);
  sendReadReceipts(conversationsById[activeChatId]);
  void syncCatchUp();
}

function listenForAndroidNetwork(plugins, reconnect, vaultSocket) {
  const replaceConnection = () => {
    if (vaultSocket.isStopped()) return;
    if (chatConn.isOnline() || chatConn.state?.() === 'connecting') chatConn.disconnect();
    reconnect();
  };
  const fallback = () => window.addEventListener('ichat:network', event => {
    if (event.detail === true) replaceConnection();
  });
  if (!plugins?.Network?.addListener) return fallback();
  let lastTransport;
  plugins.Network.addListener('networkStatusChange', status => {
    if (!status.connected) { lastTransport = 'none'; return; }
    if (lastTransport !== status.connectionType) replaceConnection();
    else reconnect();
    lastTransport = status.connectionType;
  }).catch(fallback);
}

function connectWebSocket() {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  const url = `${protocol}://${window.location.host}/ws/chat/?e2ee_cap=v3`;

  // T33: message outbox — ACK timeout, late-ACK revival, same-ID resend.
  msgApplyQueue = ChatConnection.createApplyQueue();
  const outboxScope = (() => {
    const digest = document.getElementById('key-vault-dialog')?.dataset.sessionDigest;
    return digest && typeof myUserId === 'number' && myUserId > 0 ? myUserId + ':' + digest : null;
  })();
  chatOutbox = ChatConnection.createOutbox({
    storage: (() => { try { return window.localStorage; } catch (_) { return null; } })(),
    scope: outboxScope,
    // T34 crash durability: encrypted envelopes only, scoped per user and
    // login digest; strict durability where the platform supports it, with
    // graceful fallback to the sync localStorage API.
    journal: outboxScope && ChatConnection.createIndexedDbJournal
      ? ChatConnection.createIndexedDbJournal({ scope: outboxScope })
      : null,
    locks: window.navigator?.locks,
    onWake: () => {
      if (vaultSocket?.canChat()) void chatOutbox?.resendPending();
    },
    ackTimeout: 10000,
    maxAttempts: 5,
    onDeliver(envelope) {
      const socket = chatConn && chatConn.socket();
      if (!vaultSocket?.canChat() || !socket || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(Object.assign({ protocol_version: "1.0" }, envelope)));
      return true;
    },
    onStatus(entry, status) {
      const msg = messages.find((m) => m.id === entry.id);
      if (msg) {
        msg.status = status;
        patchMessageStatusInPlace(msg);
      }
    },
  });

  vaultSocket = createVaultSocketState(
    payload => chatConn.send({ protocol_version: '1.0', ...payload }), resumeVaultChat
  );
  const requestBinding = () => vaultSocket.requestBind(window.iChatKeyVault?.sessionState?.());
  for (const event of ['ichat:vault-ready', 'ichat:vault-unlocked', 'ichat:vault-locked']) {
    window.addEventListener(event, requestBinding);
    window.addEventListener(event, () => {
      if (document.getElementById('key-status-text')?.getClientRects().length) void refreshKeyUI();
    });
  }
  window.addEventListener('ichat:vault-compat-synced', event => {
    clearE2EEKeyError();
    void retryCurrentVaultFailures({ legacyOnly: true });
    if (event.detail?.rotated && event.detail?.activeKeyVersion) {
      window.showToast?.(vaultText(
        'compat_auto_rotated',
        'Roaming compatibility key v%d synced across your devices.',
        event.detail.activeKeyVersion
      ));
    }
  });
  if (window.iChatKeyVault) {
    window.iChatKeyVault.stopChat = () => {
      window.iChatKeyVault.cancelVaultUpdate?.();
      window.peerAvatars?.disconnect();
      vaultSocket.stop();
      chatConn.disconnect();
    };
  }
  chatConn = ChatConnection.createConnection({
    url,
    heartbeatInterval: 25000,
    pongTimeout: 10000,
    baseBackoff: 500,
    maxBackoff: 25000,
    onState(state) {
      if (state === "online") {
        updateConnectionBadge("connected");
        return;
      }
      window.iChatKeyVault?.pauseVaultUpdate?.();
      window.peerAvatars?.disconnect();
      vaultSocket.reset();
      if (state === "auth_required") {
        window.iChatKeyVault?.cancelVaultUpdate?.();
        updateConnectionBadge('auth_required');
        if (window.iChatKeyVault?.onDeviceRevoked) void window.iChatKeyVault.onDeviceRevoked();
        else window.location.assign('/login/');
        return;
      }
      if (state === "unsupported") {
        window.iChatKeyVault?.cancelVaultUpdate?.();
        window.peerAvatars?.disconnect();
        vaultSocket.stop();
        updateConnectionBadge('unsupported');
        return;
      }
      if (state === "connecting" || state === "reconnecting") {
        updateConnectionBadge("connecting");
        return;
      }
      updateConnectionBadge("disconnected");
    },
    onSendPing(ping) {
      return Object.assign({ protocol_version: "1.0" }, ping);
    },
    onEvent(envelope) {
      handleIncomingMessage(envelope);
    },
  });
  // T21: hydrate the encrypted-at-rest KV (drafts, AI history) once, then
  // refresh any visible draft preview from the decrypted cache.
  draftHydration = secureKvHydrate().then(() => {
    if (activeChatId) refreshConversationDraftPreview(activeChatId);
  });

  // T33: immediate retry when the network or the tab comes back.
  const reconnect = () => { if (!vaultSocket.isStopped()) chatConn.networkUp(); };
  window.addEventListener("online", reconnect);
  if (window.iChatAndroid) {
    const plugins = window.Capacitor?.Plugins;
    listenForAndroidNetwork(plugins, reconnect, vaultSocket);
    plugins?.App?.addListener('appStateChange', state => {
      if (state.isActive) {
        reconnect();
        if (chatStartupComplete && vaultSocket.canChat()) {
          void fetchConversations(false);
          void syncCatchUp();
        }
      }
    }).catch(() => {});
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      reconnect();
      sendReadReceipts(conversationsById[activeChatId]);
      if (chatStartupComplete && vaultSocket.canChat()) {
        void fetchConversations(false);
        void syncCatchUp();
      }
    }
  });

  wsClient = {
    PROTOCOL_VERSION: "1.0",
    sendPayload(payload) {
      return vaultSocket.canChat() && chatConn.send(Object.assign({ protocol_version: wsClient.PROTOCOL_VERSION }, payload));
    },
    outbox: chatOutbox,
    disconnect() { chatConn.disconnect(); },
    connect() { if (!vaultSocket.isStopped()) chatConn.connect(); },
  };
  chatConn.connect();
}

// T34/T33: catch up on missed messages for the active conversation using the
// server-signed sync cursor. Items are fed through the regular realtime
// handlers (which decrypt and render), deduped by message id.
async function syncCatchUp() {
  const convId = Number(activeChatId);
  if (keyPreview || !convId || !myUserId) return;
  if (chatSyncInFlight[convId]) {
    chatSyncInFlight[convId] = 'again';
    return;
  }
  const storageKey = `ichat:syncCursor:${myUserId}:${convId}`;
  chatSyncInFlight[convId] = true;
  try {
    const walker = ChatConnection.createSyncWalker({
      maxPages: 100,
      resumeAfterGap: syncCatchUp.gaps?.get(convId),
      applyQueue: msgApplyQueue,
      storage: {
        // Each tab owns its rendered timeline. Another tab cannot acknowledge its deltas.
        get: () => sessionStorage.getItem(storageKey) || "",
        set: (v) => sessionStorage.setItem(storageKey, v || ""),
        remove: () => sessionStorage.removeItem(storageKey),
      },
      fetchPage: async (cursor) => {
        try {
          const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
          const data = await apiFetch(`/api/conversations/${convId}/sync/${query}`);
          return { items: data.items || [], nextCursor: data.next_cursor || "", hasMore: !!data.has_more };
        } catch (err) {
          return { items: [], nextCursor: cursor, hasMore: false, errorCode: err && err.code };
        }
      },
      // Returns true only when the item was APPLIED (rendered or accounted
      // for). Own messages are applied too — this device may not have that
      // record yet (sent from another device), and skipping them would
      // advance the cursor past real content.
      applyItem: async (item) => {
        if (item?.mutation && (item.kind === 'recalled' || item.kind === 'deleted')) {
          if (Number(item.mutation.conversation_id) !== Number(activeChatId)) return false;
          if (item.kind === 'recalled') handleMessageRecalled(item.mutation);
          else handleMessageDeleted(item.mutation);
          return true;
        }
        const payload = item && item.message;
        if (!payload || payload.message_id == null) return true;
        if (consumeTerminalMessage(payload, convId)) return true;
        const itemConvId = payload.group_id ?? payload.conversation_id;
        // Non-active conversations share the background registry with the
        // realtime handlers, so a message delivered on BOTH channels is
        // only counted once.
        if (itemConvId !== Number(activeChatId) && backgroundSeen(itemConvId, payload.message_id)) {
          return true; // already applied via the other channel
        }
        // Dedupe within the ITEM's own conversation: `messages` holds the
        // ACTIVE conversation only, so a cross-conversation id collision
        // must not hide a real message (review round 2).
        if (itemConvId === Number(activeChatId)) {
          const existing = messages.find((m) => m.id === payload.message_id);
          if (existing) {
            if (typeof attachMessageEncryptionMetadata === 'function') {
              attachMessageEncryptionMetadata(existing, payload);
            }
            if (!existing.decryptError) return true; // genuinely applied
            // Placeholder from an earlier failed decrypt: retry directly;
            // Keep the retry cursor but continue applying subsequent events.
            return (await retryFailedDecrypt(existing, payload)) || 'deferred';
          }
        }
        const synthetic = {
          event: payload.group_id !== undefined || payload.conversation_type === 'group' ? "message.group.new" : "message.single.new",
          data: payload,
        };
        // Called INSIDE the walker's page task, which already runs on the
        // shared apply queue (realtime pushes cannot interleave mid-page).
        const applied = synthetic.event === "message.group.new"
          ? !!(await handleGroupMessageReceived(synthetic, { source: "sync" }))
          : !!(await handlePrivateMessageReceived(synthetic, { source: "sync" }));
        return applied || 'deferred';
      },
    });
    const result = await walker.run();
    syncCatchUp.gaps ??= new Map();
    if (result.resumeAfterGap) syncCatchUp.gaps.set(convId, result.resumeAfterGap);
    else syncCatchUp.gaps.delete(convId);
    if (result.status === "paused") {
      // Resume from the in-memory position when a failed decrypt pins the stored cursor.
      setTimeout(() => {
        if (chatConn && chatConn.isOnline()) syncCatchUp();
      }, 2000);
    }
  } finally {
    const again = chatSyncInFlight[convId] === 'again';
    delete chatSyncInFlight[convId];
    if (again && Number(activeChatId) === convId) void syncCatchUp();
  }
}

async function retryCurrentVaultFailures({ legacyOnly = false } = {}) {
  const conversationId = activeChatId;
  for (const item of [...messages]) {
    if (activeChatId !== conversationId) return;
    if (item.decryptError && item.rawPayload && (!legacyOnly || item.missing_legacy_key_version)) {
      await retryFailedDecrypt(item, item.rawPayload);
    }
  }
}

function handleVaultUpdate(payload) {
  window.iChatKeyVault?.queueVaultUpdate?.(refresh => {
    vaultUpdateQueue = vaultUpdateQueue.then(async () => {
      if (!await refresh()) return;
      if (typeof clearE2EEKeyError === 'function') clearE2EEKeyError();
      if (payload.compat_rollback) window.showE2EECompatibilityNotice?.(activeChatId, true);
      await retryCurrentVaultFailures();
      if (chatStartupComplete && vaultSocket?.canChat()) void syncCatchUp();
      const conv = conversationsById[activeChatId];
      if (conv && !payload.compat_rollback) await window.refreshE2EECompatibilityNotice?.(conv);
    }).catch(error => logToCryptoConsole('[Vault refresh] ' + (error.code || error.message)));
  });
}

function handleIncomingMessage(data) {
  if (!data) return;
  const event = data.event || data.type;

  if (event === 'connection.pong' || event === 'connection.ready') {
    window.peerAvatars?.checkpoint(data.data?.avatar_epoch);
    const groupEpoch = data.data?.group_image_epoch;
    if (typeof clearGroupImageReferences === 'function' && clearGroupImageReferences.epoch && clearGroupImageReferences.epoch !== groupEpoch)
      clearGroupImageReferences();
    if (typeof clearGroupImageReferences === 'function') clearGroupImageReferences.epoch = groupEpoch;
    if (event === 'connection.pong') return;
  }
  if (event === 'connection.ready') {
    logToCryptoConsole(`[WebSocket] Ready for user ${data.data?.user_id || myUserId}`);
    updateConnectionBadge('connected');
    window.iChatKeyVault?.bindSessionScope?.(data.data);
    vaultSocket?.connected(window.iChatKeyVault?.sessionState?.() || { legacyAllowed: true });
    return;
  }
  if (event === 'device.session.bind') {
    if (vaultSocket?.bound(data)) {
      window.iChatKeyVault?.bindSessionScope?.(data.data);
      window.iChatKeyVault?.resumeVaultUpdate?.(data.data);
    }
    return;
  }
  if (event === 'device.revoked') { void window.iChatKeyVault?.onDeviceRevoked?.(data.data); return; }
  if (event === 'vault.updated') { handleVaultUpdate(data.data || {}); return; }
  if (event === 'device.updated') { void window.iChatKeyVault?.onDevicesUpdated?.(); return; }
  if (event === 'pairing.updated') { window.iChatKeyVault?.onPairingUpdated?.(data.data || {}); return; }
  if (event !== 'error' && vaultSocket && !vaultSocket.canChat()) return;

  if (event === 'message.single.new') {
    if (msgApplyQueue) {
      msgApplyQueue.enqueue(() => handlePrivateMessageReceived(data));
    } else {
      handlePrivateMessageReceived(data);
    }
  } else if (event === 'message.single.accepted') {
    handleMessageAccepted(data);
  } else if (event === 'message.receipt.updated') {
    handleMessageStatusUpdate(data);
  } else if (event === 'message.group.new') {
    if (msgApplyQueue) {
      msgApplyQueue.enqueue(() => handleGroupMessageReceived(data));
    } else {
      handleGroupMessageReceived(data);
    }
  } else if (event === 'message.group.accepted') {
    handleMessageAccepted(data);
  } else if (event === 'group.members.changed') {
    fetchConversations();
  } else if (event === 'group.invitation.new') {
    handleGroupInvitationNew(data);
  } else if (event === 'key.verification.new') {
    handleKeyVerificationNew(data);
  } else if (event === 'typing' || event === 'typing.indicator') {
    handleTypingEvent(data);
  } else if (event === 'presence.updated') {
    handlePresenceEvent(data);
  } else if (event === 'profile.updated') {
    const hint = data.data || data;
    if (hint.invalidate_all_peer_avatars) clearGroupImageReferences();
    window.peerAvatars?.invalidate(hint);
  } else if (event === 'message.recalled') {
    handleMessageRecalled(data);
  } else if (event === 'message.deleted') {
    handleMessageDeleted(data);
  } else if (event === 'file.upload.completed') {
    const payload = data.data || {};
    console.log('[file-transfer] Upload completed:', payload.file_id);
    // If there's a progress bar, hide it
    if (window.iChatFileTransfer && window.iChatFileTransfer._onUploadCompleted) {
      window.iChatFileTransfer._onUploadCompleted(payload);
    }
  } else if (event === 'error') {
    handleWebSocketError(data);
  } else {
    console.log('[WebSocket] Unknown event:', event, data);
  }
}

function e2eeSendErrorLabel(code, fallback) {
  if (code === 'recipient_key_changed') return recipientKeyChangedLabel();
  if (code === 'v3_send_paused') return vaultText('send_paused',
    'Sending is temporarily paused. You can still read message history.');
  return fallback;
}
window.e2eeSendErrorLabel = e2eeSendErrorLabel;

async function handleWebSocketError(data) {
  const payload = data.data || {};
  const requestId = data.request_id || payload.request_id;
  const code = payload.code || data.code || 'error';
  const fallback = code === 'recipient_key_changed'
    ? recipientKeyChangedLabel() : (payload.message || data.message || 'Unknown error');
  const message = window.e2eeSendErrorLabel?.(code, fallback) || fallback;
  logToCryptoConsole(`[WebSocket Error] ${code}: ${message}`);

  // P4 T31: protocol-level failures are not tied to a pending message.
  if (code === 'unsupported_protocol_version') {
    vaultSocket?.stop();
    updateConnectionBadge('unsupported');
    return;
  }
  if (code === 'device_revoked') { void window.iChatKeyVault?.onDeviceRevoked?.(); return; }
  if (code === 'authentication_required') {
    const next = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.href = `/login/?next=${next}`;
    return;
  }

  const outgoing = requestId && chatOutbox?.get?.(requestId);
  if (['sent', 'delivered', 'read'].includes(outgoing?.status)) return;
  if (outgoing?.restored) {
    chatOutbox.failed(requestId, message, code === 'storage_unavailable');
    window.showToast?.(message);
    return;
  }
  if (requestId && pendingOutgoingMessages[requestId]) {
    const pending = pendingOutgoingMessages[requestId];
    const auth = window.iChatAuthenticatedE2EE;
    if (pending.retrying) return;
    if (pending.retrySend && auth?.canRetrySend?.({ code })) {
      chatOutbox.failed(requestId, message, false);
      pending.retrying = true;
      try {
        await pending.retrySend(Object.assign(new Error(message), { code }));
        return;
      } catch (cause) {
        if (!chatOutbox.get(requestId)?.retryable) delete pendingOutgoingMessages[requestId];
        if (auth.canRetrySend(cause) || cause.code === 'unverified_upgrade' || cause.code === 'v3_send_paused') {
          chatOutbox.failed(requestId, cause.message, false);
          restoreRejectedDraft(pending.conversationId, pending.text);
        }
        window.showToast?.(window.e2eeSendErrorLabel?.(cause.code, cause.message) || cause.message);
        return;
      } finally {
        pending.retrying = false;
      }
    }
    delete pendingOutgoingMessages[requestId];
    const msg = messages.find(m => m.id === requestId);
    const staleKey = code === 'recipient_key_changed' || code === 'v3_send_paused';
    if (staleKey) restoreRejectedDraft(pending.conversationId, pending.text);
    if (chatOutbox && chatOutbox.failed(requestId, message, code === 'storage_unavailable')) {
      if (msg) {
        msg.status = 'failed';
        msg.error = message;
        patchMessageStatusInPlace(msg);
      }
    }
    if (pending.conversationId && (code === 'membership_conflict' || code === 'recipients_mismatch')) {
      try {
        await fetchGroupMemberIds(pending.conversationId);
        await fetchConversations();
      } catch (refreshErr) {
        console.warn('[WebSocket Error] Failed to refresh group state after send rejection:', refreshErr);
      }
    }
  }

  if (code === 'v3_send_paused') showV3SendPausedNotice();
  else window.showToast?.(message);
}


function tagLastMessageRow(messageId) {
  const rows = document.querySelectorAll('.message-row');
  const last = rows[rows.length - 1];
  if (last && !last.dataset.rowMessageId) {
    last.dataset.rowMessageId = String(messageId);
  }
}

function consumeTerminalMessage(payload, convId) {
  if (readExpired(convId, payload.message_id, payload.read_expires_at)) return true;
  if (payload.recalled_at || payload.status === 'recalled') {
    handleMessageRecalled({ ...payload, conversation_id: convId });
    mergeOutgoingEcho({ ...payload, conversation_id: convId }, convId);
    return true;
  }
  return messageMutations.has(convId + ':' + payload.message_id);
}

function mergeOutgoingEcho(payload, convId) {
  if (Number(payload.sender_id) !== Number(myUserId) || !payload.client_message_id) return false;
  const pending = pendingOutgoingMessages[payload.client_message_id];
  if (!pending || Number(pending.conversationId) !== convId) return false;
  const hasRow = Number(activeChatId) === convId && messages.some(m => m.id === payload.client_message_id);
  // R4: hand the ORIGINAL payload to the ACK handler (no spread copy) so the
  // v3 messageAuthority record keyed by this envelope stays attached to the
  // row. Force the sent status without duplicating the object.
  const echoStatus = payload.status;
  payload.status = 'sent';
  handleMessageAccepted({ data: payload });
  payload.status = echoStatus;
  return hasRow;
}

async function handlePrivateMessageReceived(data, meta) {
  const payload = data.data || data;
  const convId = Number(payload.conversation_id);
  if (consumeTerminalMessage(payload, convId)) return true;
  const isFileMsg = payload.file_id || (payload.file && payload.file.file_id);
  const fileData = payload.file || null;
  const isSystem = isPlainSystemMessage(payload);
  let plaintext;
  let decryptError = null;

  try {
    if (isSystem) {
      plaintext = payload.ciphertext || '';
    } else if (isFileMsg && isLegacyMessageEnvelope(payload) &&
        !canDecryptMessagePayload(payload, 'single')) {
      plaintext = '[' + (payload.message_type || 'file') + ']';
    } else if (window.iChatPrivateE2EE) {
      plaintext = await window.iChatPrivateE2EE.decryptPrivateMessage(payload);
    } else {
      throw new Error('missing_key_material');
    }
  } catch (err) {
    console.error('Failed to decrypt incoming message:', err);
    if (isFileMsg && isLegacyMessageEnvelope(payload)) {
      plaintext = '[' + (payload.message_type || 'file') + ']';
    } else {
      plaintext = decryptFailureLabel(err);
      decryptError = err;
    }
  }

  if (consumeTerminalMessage(payload, convId)) return true;
  if (!decryptError && mergeOutgoingEcho(payload, convId)) return true;
  const conv = conversationsById[convId];
  const isActive = convId === Number(activeChatId);
  if (isActive) {
    const existing = messages.find(msg => msg.id === payload.message_id);
    if (existing) {
      // ACKed self rows have no envelope yet: this echo (or replay) IS the
      // real server envelope for that id — backfill it without touching the
      // text or the retry path.
      if (typeof attachMessageEncryptionMetadata === 'function') {
        attachMessageEncryptionMetadata(existing, payload);
      }
      if (!existing.decryptError) return true;
      return !decryptError && applyDecryptedPlaceholder(existing, payload, plaintext);
    }
  } else if (backgroundSeen(convId, payload.message_id)) {
    return true;
  }

  const newMsg = {
    id: payload.message_id,
    text: plaintext,
    created_at: payload.created_at || new Date().toISOString(),
    time: formatClockTime(new Date(payload.created_at || Date.now())),
    isSelf: payload.sender_id === myUserId,
    sender: payload.sender_id,
    sender_name: conv ? conv.name : undefined,
    status: payload.status === 'read' ? 'read' : 'received',
    senderAuthWarning: !decryptError && messageSenderAuthWarning(payload),
    algorithm: payload.algorithm || null,
    isSystem,
    decryptError: !!decryptError,
    decryptErrorCode: decryptError ? (decryptError.code || null) : null,
    missing_legacy_key_version: decryptError?.missing_legacy_key_version,
    legacy_key_context: decryptError?.legacy_key_context,
    upgradeTrust: decryptError?.code === 'unverified_upgrade' ? { peerId: decryptError.peerId, master: decryptError.master } : null,
    decryptErrorKey: decryptError && decryptError.code === 'peer_key_changed'
      ? (groupKeyFromPeerKeyError(decryptError) || null)
      : null,
    rawPayload: isSystem ? null : payload,
    reply_to_message_id: payload.reply_to_message_id,
    isFile: isFileMsg,
    file: fileData,
    fileKeyAlgorithm: isFileMsg && !isLegacyMessageEnvelope(payload) ? payload.algorithm : null,
    message_type: payload.message_type || 'text',
    file_id: payload.file_id || (fileData ? fileData.file_id : null),
  };

  if (conv) {
    updateSidebarPreview(
      conv,
      decryptError ? 'Encrypted message' : newMsg.senderAuthWarning
        ? senderAuthWarningLabel(newMsg.senderAuthWarning)
        : (isFileMsg ? ('[' + (payload.message_type || 'file') + ']') : plaintext),
      newMsg.time,
      decryptError || isSystem ? null : payload.sender_id, newMsg.id, payload.created_at
    );
  } else {
    ensureNotificationConversation(convId).catch(() => {});
  }

  if (isActive) {
    // T33 review: a resumed sync walk can deliver older messages after
    // newer realtime ones - insert by timeline position instead of
    // appending, and move the rendered node to the right spot.
    const insertIdx = ChatConnection.timelineInsertIndex(messages, newMsg);
    messages.splice(insertIdx, 0, newMsg);
    appendMessageElement(newMsg);
    tagLastMessageRow(newMsg.id);
    const following = messages[insertIdx + 1];
    if (following) {
      ChatConnection.repositionMessageRow(newMsg.id, following.id);
    }
    patchMessageRowInPlace(newMsg);
    scrollToBottom();
    if (wsClient && !document.hidden && isVisibleChatSelection(convId, chatSelectionVersion)) {
      sendReadReceipts(conv, [newMsg]);
    } else if (!decryptError && !newMsg.isSelf && wsClient) {
      wsClient.sendPayload({
        event: 'message.receipt.update',
        data: {
          conversation_type: 'single',
          message_id: payload.message_id,
          status: 'delivered',
        },
      });
    }
  } else {
    if (conv && !decryptError && !newMsg.isSelf) {
      backgroundMark(convId, payload.message_id);
      conv.unread = (conv.unread || 0) + 1;
      const badge = document.getElementById(`unread-badge-${convId}`);
      if (badge) {
        badge.textContent = conv.unread;
        badge.classList.remove('hidden');
      }
      if (typeof syncMobileDockUnread === 'function') syncMobileDockUnread();
    }
  }
  // T18: realtime pushes may raise a system notification (gated by the
  // notification center: mute, user switches, focus, sync source skips).
  notifyIncomingChatMessage({
    convId: convId,
    convType: 'single',
    isSelf: newMsg.isSelf,
    decryptError: !!decryptError || Boolean(newMsg.senderAuthWarning),
    isFileMsg: isFileMsg,
    text: isFileMsg ? '' : plaintext,
    senderName: conv ? conv.name : undefined,
    source: meta && meta.source,
  });
  // Sync items must report whether they were APPLIED (review: the cursor
  // may only advance after a successful apply; decryption failures stop
  // the walk without advancing).
  return !decryptError;
}

async function handleGroupMessageReceived(data, meta) {
  const payload = data.data || data;
  const convId = Number(payload.group_id ?? payload.conversation_id);
  const v3 = payload.algorithm && payload.algorithm === window.iChatAuthenticatedE2EE?.v3Algorithm;
  // R4: keep the ORIGINAL envelope object; only normalize a missing group id
  // in place so retry/detail checks see the matching conversation.
  if (payload.group_id === undefined && Number.isSafeInteger(convId)) payload.group_id = convId;
  if (consumeTerminalMessage(payload, convId)) return true;
  if (!v3 && mergeOutgoingEcho(payload, convId)) return true;
  const isFileMsg = payload.file_id || (payload.file && payload.file.file_id);
  const fileData = payload.file || null;
  const isSystem = isPlainSystemMessage(payload);
  let plaintext;
  let decryptError = null;

  try {
    if (isSystem) {
      plaintext = payload.ciphertext || '';
    } else if (isFileMsg && isLegacyMessageEnvelope(payload) &&
        !canDecryptMessagePayload(payload, 'group')) {
      plaintext = '[' + (payload.message_type || 'file') + ']';
    } else if (window.iChatGroupE2EE) {
      plaintext = await window.iChatGroupE2EE.decryptGroupMessage(
        v3 ? payload : { ...payload, group_id: convId }
      );
    } else {
      throw new Error('missing_key_material');
    }
  } catch (err) {
    console.error('Failed to decrypt incoming group message:', err);
    if (isFileMsg && isLegacyMessageEnvelope(payload)) {
      plaintext = '[' + (payload.message_type || 'file') + ']';
    } else {
      plaintext = decryptFailureLabel(err);
      decryptError = err;
    }
  }

  if (consumeTerminalMessage(payload, convId)) return true;
  if (v3 && !decryptError && mergeOutgoingEcho(payload, convId)) return true;
  const conv = conversationsById[convId];

  const isActive = convId === Number(activeChatId);
  if (isActive) {
    const existing = messages.find(msg => msg.id === payload.message_id);
    if (existing) {
      // ACKed self rows have no envelope yet: this echo (or replay) IS the
      // real server envelope for that id — backfill it without touching the
      // text or the retry path.
      if (typeof attachMessageEncryptionMetadata === 'function') {
        attachMessageEncryptionMetadata(existing, payload);
      }
      if (!existing.decryptError) return true;
      return !decryptError && applyDecryptedPlaceholder(existing, payload, plaintext);
    }
  } else if (backgroundSeen(convId, payload.message_id)) {
    return true;
  }

  const decryptErrKey = decryptError && decryptError.code === 'peer_key_changed'
    ? (typeof groupKeyFromPeerKeyError === 'function' ? groupKeyFromPeerKeyError(decryptError) : decryptError.key || null)
    : null;

  const newMsg = {
    id: payload.message_id,
    text: plaintext,
    created_at: payload.created_at || new Date().toISOString(),
    time: formatClockTime(new Date(payload.created_at || Date.now())),
    isSelf: payload.sender_id === myUserId,
    sender: payload.sender_id,
    sender_name: payload.sender_name || (getGroupMemberInfo(convId, payload.sender_id) || {}).display_name,
    status: payload.status === 'read' ? 'read' : 'received',
    senderAuthWarning: !decryptError && messageSenderAuthWarning(payload),
    algorithm: payload.algorithm || null,
    isSystem,
    decryptError: !!decryptError,
    decryptErrorCode: decryptError ? (decryptError.code || null) : null,
    missing_legacy_key_version: decryptError?.missing_legacy_key_version,
    legacy_key_context: decryptError?.legacy_key_context,
    upgradeTrust: decryptError?.code === 'unverified_upgrade' ? { peerId: decryptError.peerId, master: decryptError.master } : null,
    decryptErrorKey: decryptErrKey,
    rawPayload: isSystem ? null : payload,
    reply_to_message_id: payload.reply_to_message_id,
    isFile: isFileMsg,
    file: fileData,
    fileKeyAlgorithm: isFileMsg && !isLegacyMessageEnvelope(payload) ? payload.algorithm : null,
    message_type: payload.message_type || 'text',
    file_id: payload.file_id || (fileData ? fileData.file_id : null),
  };

  if (conv) {
    const preview = decryptError
      ? 'Encrypted message'
      : newMsg.senderAuthWarning
        ? senderAuthWarningLabel(newMsg.senderAuthWarning)
        : (isFileMsg ? ('[' + (payload.message_type || 'file') + ']') : plaintext);
    updateSidebarPreview(conv, preview, newMsg.time, decryptError || isSystem ? null : payload.sender_id, newMsg.id, payload.created_at);
  }

  if (isActive) {
    const insertIdx = ChatConnection.timelineInsertIndex(messages, newMsg);
    messages.splice(insertIdx, 0, newMsg);
    appendMessageElement(newMsg);
    tagLastMessageRow(newMsg.id);
    const following = messages[insertIdx + 1];
    if (following) {
      ChatConnection.repositionMessageRow(newMsg.id, following.id);
    }
    patchMessageRowInPlace(newMsg);
    scrollToBottom();
    if (!decryptError && !newMsg.isSelf) sendReadReceipts(conv, [newMsg]);
  } else if (conv) {
    if (!decryptError) {
      backgroundMark(Number(convId), payload.message_id);
    }
    // Increment unread at most once per (convId, message_id) so sync retries on
    // decrypt failure neither miss unread nor double-count when later recovered.
    const alreadyCounted = typeof backgroundUnreadMarked === 'function'
      ? backgroundUnreadMarked(Number(convId), payload.message_id)
      : false;
    if (!newMsg.isSelf && !alreadyCounted) {
      if (typeof backgroundMarkUnread === 'function') {
        backgroundMarkUnread(Number(convId), payload.message_id);
      }
      conv.unread = (conv.unread || 0) + 1;
      const badge = document.getElementById(`unread-badge-${convId}`);
      if (badge) {
        badge.textContent = conv.unread;
        badge.classList.remove('hidden');
      }
      if (typeof syncMobileDockUnread === 'function') syncMobileDockUnread();
    }
  }

  notifyIncomingChatMessage({
    convId: Number(convId),
    convType: 'group',
    isSelf: newMsg.isSelf,
    decryptError: !!decryptError || Boolean(newMsg.senderAuthWarning),
    isFileMsg: isFileMsg,
    text: decryptError || isFileMsg ? '' : plaintext,
    senderName: newMsg.sender_name,
    source: meta && meta.source,
  });
  return !decryptError;
}

// A deadline is scoped to one conversation and one incoming message.
// Keep it across chat switches so an expired preview is refreshed too.
// Timers may be throttled in background tabs. Check the absolute deadline
// again at every asynchronous boundary before publishing content.
function readExpired(conversationId, messageId, deadline) {
  const key = conversationId + ':' + messageId;
  if (messageMutations.get(key)?.expired) return true;
  const pending = readTimers.get(key);
  if (!pending && deadline) trackReadExpiry(conversationId, messageId, deadline);
  const timer = pending || readTimers.get(key);
  if (!timer || timer.expires > Date.now()) return false;
  clearTimeout(timer.id);
  timer.expire();
  return true;
}

function trackReadExpiry(conversationId, messageId, deadline) {
  const expires = Date.parse(deadline);
  if (!Number.isFinite(expires)) return;
  const key = conversationId + ':' + messageId;
  if (readTimers.has(key)) return;
  const expire = () => {
    readTimers.delete(key);
    window.HistorySearch?.invalidate();
    // Keep expiry terminal even if an older history request or decrypt resolves later.
    messageMutations.set(key, { deleted: true, expired: true });
    if (Number(activeChatId) === Number(conversationId)) {
      const index = messages.findIndex(m => !m.isSelf && m.id === messageId);
      if (index !== -1) {
        messages.splice(index, 1);
        renderMessages();
      }
    }
    // Clear the local preview even if the history refresh is offline.
    const conv = conversationsById[conversationId];
    if (conv && (conv.previewId === undefined ? conv.last_message_id : conv.previewId) === messageId) {
      conv.last_message_data = null;
      updateSidebarPreview(conv, '', '', null);
    }
    // Refresh once for a batch of messages read together.
    clearTimeout(readPreviewRefresh);
    readPreviewRefresh = setTimeout(() => void fetchConversations(false), 250);
  };
  readTimers.set(key, { expires, expire, id: setTimeout(expire, Math.max(0, expires - Date.now())) });
}

function handleMessageStatusUpdate(data) {
  const payload = data.data || data;
  if (payload.read_expires_at) {
    trackReadExpiry(payload.conversation_id, payload.message_id, payload.read_expires_at);
  }
  if (payload.conversation_id != null && Number(payload.conversation_id) !== Number(activeChatId)) return;
  const msg = messages.find(m => m.id === payload.message_id);
  if (msg) {
    // T33: receipts are forward-only (sending/sent/delivered/read never
    // downgrade; failed is not reachable after server persistence).
    const next = payload.status;
    if ((!msg.isSelf && msg.status === 'received' && next === 'read') ||
        !chatOutbox || chatOutbox.canTransitionMessage(msg.status, next)) {
      msg.status = next;
      patchMessageStatusInPlace(msg);
    }
  }
}

function recallLabel(senderId) {
  return window.t?.(senderId === myUserId ? 'msgYouRecalled' : 'msgRecalled') ||
    (currentLanguage === 'zh' ? '消息已被撤回' : 'message recalled');
}

// Retain only terminal state, never the content. An older history response,
// sidebar request or in-flight decrypt may finish after a realtime mutation.
const messageMutations = new Map();
let mutationRefresh;
function refreshAfterMutation(payload, deleted = false) {
  const key = payload.conversation_id + ':' + payload.message_id;
  if (!messageMutations.get(key)?.deleted) {
    messageMutations.set(key, { deleted, sender_id: payload.sender_id });
  }
  const conv = conversationsById[payload.conversation_id];
  const latest = conv?.previewId === undefined ? conv?.last_message_id : conv.previewId;
  if (conv && Number(latest) === Number(payload.message_id)) {
    updateSidebarPreview(conv, '', '', null);
    clearTimeout(mutationRefresh);
    mutationRefresh = setTimeout(() => void fetchConversations(false), 100);
  }
}

function applyMessageMutation(msg, { deleted = false, sender_id }) {
  Object.assign(msg, {
    isSystem: true, isDeleted: deleted, isRecalled: !deleted,
    isFile: false, file: null, file_id: null, rawPayload: null, decryptError: false,
    text: deleted ? (currentLanguage === 'zh' ? '消息已删除' : 'message deleted') : recallLabel(sender_id),
  });
}

function handleMessageRecalled(data) {
  window.HistorySearch?.invalidate();
  const payload = data.data || data;
  refreshAfterMutation(payload);
  if (payload.conversation_id != null && Number(payload.conversation_id) !== Number(activeChatId)) return;
  const msg = messages.find(m => m.id === payload.message_id);
  if (msg && !msg.isDeleted) {
    applyMessageMutation(msg, payload);
    patchMessageRowInPlace(msg);
  }
}

function handleMessageDeleted(data) {
  window.HistorySearch?.invalidate();
  const payload = data.data || data;
  refreshAfterMutation(payload, true);
  if (payload.conversation_id != null && Number(payload.conversation_id) !== Number(activeChatId)) return;
  // Per-user deletion notification — remove from local view if active
  const msg = messages.find(m => m.id === payload.message_id);
  if (msg) {
    applyMessageMutation(msg, { deleted: true });
    patchMessageRowInPlace(msg);
  }
}

// ============================================================================
// Lean-ACK envelope backfill (T34): an accepted payload without ciphertext
// cannot fill the row via attachMessageEncryptionMetadata. Collect such rows
// per conversation and, after a short delay, fetch the history once and
// backfill each envelope from the server echo.
// ============================================================================
const outgoingEnvelopeFetches = {};

function isLocalTempTextRow(msg) {
  return msg && msg.isSelf && !msg.isFile && !msg.isSystem && !msg.decryptError &&
    !msg.isDeleted && !msg.isRecalled && !msg.rawPayload &&
    (msg.message_type === undefined || msg.message_type === 'text');
}

function scheduleOutgoingEnvelopeFetch(convId, serverMessageId, tempId) {
  const key = Number(convId);
  if (!Number.isFinite(key) || serverMessageId == null) return;
  let bucket = outgoingEnvelopeFetches[key];
  if (!bucket) bucket = outgoingEnvelopeFetches[key] = { timer: null, items: [] };
  if (bucket.items.some(item => Number(item.messageId) === Number(serverMessageId))) return;
  // Hold IDs only (never the message object): rows are re-resolved by ID at
  // hydrate time, so stale entries can never be mutated.
  bucket.items.push({ messageId: serverMessageId, tempId: tempId || null });
  if (bucket.timer) return; // 同会话批量：已有待发的合并请求
  bucket.timer = setTimeout(() => {
    bucket.timer = null;
    const items = bucket.items;
    bucket.items = [];
    delete outgoingEnvelopeFetches[key]; // 计时器已触发，删除空桶；新请求会重建
    if (Number(activeChatId) !== key) return; // 已切走，不发请求
    // 仅当仍有待补齐的 self 消息行时才发请求
    const pending = items.filter(item => {
      if (item.messageId == null) return false;
      const row = messages.find(m => Number(m.id) === Number(item.messageId) ||
        (item.tempId && m.id === item.tempId));
      return row && isLocalTempTextRow(row); // 撤回/删除/已补齐则不再请求
    });
    if (!pending.length) return;
    void hydrateOutgoingEnvelopes(key, pending);
  }, 350);
}

async function hydrateOutgoingEnvelopes(convId, items) {
  const conv = conversationsById[convId];
  if (!conv || !items.length) return;
  const url = '/api/' + (conv.type === 'group' ? 'groups' : 'conversations') + '/' +
    convId + '/messages/?page=1&per_page=30';
  let history;
  try {
    history = await apiFetch(url);
  } catch (err) {
    return; // 回填失败不打扰正常收发，等待回声/下次同步
  }
  const envelopes = Array.isArray(history?.messages) ? history.messages : [];
  for (const { messageId, tempId } of items) {
    if (messageId == null) continue;
    if (Number(activeChatId) !== Number(convId)) continue; // 会话已切换，不回填
    // 唯一按服务端消息号匹配，不允许按 tempId 退回
    const msg = messages.find(m => Number(m.id) === Number(messageId));
    if (!msg || !messages.includes(msg)) continue;
    if (!isLocalTempTextRow(msg)) continue;               // 已回声补齐/已撤回/已删除则跳过
    const env = envelopes.find(e => Number(e.id) === Number(messageId));
    if (!env) continue;                                   // 服务端消息号必须匹配
    if (env.recalled_at || env.status === 'recalled' || env.is_deleted) continue;
    if (env.conversation_id != null && Number(env.conversation_id) !== Number(convId)) continue;
    if (env.group_id != null && Number(env.group_id) !== Number(convId)) continue;
    if (Number(env.sender_id) !== Number(myUserId)) continue;               // 本人消息
    if (env.client_message_id && tempId && env.client_message_id !== tempId) continue;
    attachMessageEncryptionMetadata(msg, env); // 仅附元数据，不落明文、不刷新整行
  }
}

function handleMessageAccepted(data) {
  const payload = data.data || data;
  const tempId = payload.client_message_id;
  if (!tempId) return;
  const pending = pendingOutgoingMessages[tempId];
  const conversationId = payload.group_id ?? payload.conversation_id ?? pending?.conversationId;
  if (pending && Number(pending.conversationId) !== Number(conversationId)) return;
  const restored = chatOutbox?.get?.(tempId)?.restored;
  delete pendingOutgoingMessages[tempId];
  if (chatOutbox) chatOutbox.accepted(tempId); // T33: revive timed-out entries
  if (restored) {
    void fetchConversations(false);
    void syncCatchUp();
  }
  const conv = conversationsById[conversationId ?? activeChatId];
  const mutation = messageMutations.get((conversationId ?? activeChatId) + ':' + payload.message_id);
  if (conv?.previewId === tempId) {
    conv.previewId = payload.message_id;
    conv.previewRevision = Symbol();
    if (payload.created_at) conv.last_message_at = payload.created_at;
    if (mutation) refreshAfterMutation({ conversation_id: conv.id, message_id: payload.message_id,
      sender_id: mutation.sender_id }, mutation.deleted);
  }
  if (conversationId != null && Number(conversationId) !== Number(activeChatId)) return;
  const msg = messages.find(m => m.id === tempId);
  if (msg) {
    const oldId = msg.id;
    const oldIndex = messages.indexOf(msg);
    const existing = messages.find(m => m !== msg && m.id === payload.message_id);
    if (existing) {
      if (typeof attachMessageEncryptionMetadata === 'function') {
        attachMessageEncryptionMetadata(existing, payload);
      }
      messages.splice(oldIndex, 1);
      selectedMessageIds = [...new Set(selectedMessageIds.map(id => id === oldId ? existing.id : id))];
      renderMessages();
      return;
    }
    const container = document.getElementById('message-history-container');
    let row = container && container.querySelector(':scope > .message-row[data-row-message-id="' + oldId + '"]');
    if (!row && container) {
      // Legacy rows may have only a bubble ID. System/error rows use the
      // stable row ID above and do not need a bubble to receive an ACK.
      const bubble = container.querySelector('.message-bubble-custom[data-message-id="' + oldId + '"]');
      row = bubble && bubble.closest('.message-row');
      if (row && row.parentNode !== container) row = null;
    }
    msg.id = payload.message_id;
    msg.status = payload.status || 'sent';
    // R2: the accepted payload can be the full server envelope (self echo,
    // WS accepted projection or HTTP response). Attach the REAL metadata now
    // so a just-sent message never waits for a conversation switch; a
    // recalled/deleted mutation below still clears it.
    if (typeof attachMessageEncryptionMetadata === 'function') {
      attachMessageEncryptionMetadata(msg, payload);
    }
    if (mutation) applyMessageMutation(msg, mutation);
    // T34: a lean ACK carries no ciphertext. When the payload above could not
    // serve as an envelope (and the row was not recalled/deleted), schedule a
    // delayed batched backfill from the conversation history.
    if (typeof scheduleOutgoingEnvelopeFetch === 'function' && !mutation &&
        payload.message_id != null && !msg.rawPayload &&
        !msg.isDeleted && !msg.isRecalled) {
      scheduleOutgoingEnvelopeFetch(conversationId ?? activeChatId, payload.message_id, tempId);
    }

    // Update the ORIGINAL row's identity before looking it up by server ID.
    // The positional neighbour patcher must never locate a temporary row.
    if (row) {
      row.dataset.rowMessageId = String(msg.id);
      const bubble = row.querySelector('.message-bubble-custom[data-message-id]');
      if (bubble) bubble.setAttribute('data-message-id', msg.id);
      const checkbox = row.querySelector('.message-select-checkbox');
      if (checkbox) checkbox.id = 'msg-select-check-' + msg.id;
    }
    const selIdx = selectedMessageIds.indexOf(oldId);
    if (selIdx >= 0) selectedMessageIds[selIdx] = msg.id;

    if (payload.created_at) {
      msg.created_at = payload.created_at;
      msg.time = formatClockTime(new Date(payload.created_at));
      messages.splice(oldIndex, 1);
      const insertIdx = ChatConnection.timelineInsertIndex(messages, msg);
      messages.splice(insertIdx, 0, msg);
      const following = messages[insertIdx + 1];

      if (row && ChatConnection.repositionMessageRow(msg.id, following ? following.id : null)) {
        // DOM and array now agree. Rebuild both the destination neighbours
        // and the gap left behind, since either boundary can change grouping.
        patchMessageRowInPlace(msg);
        if (oldIndex !== insertIdx) {
          const formerNeighbor = messages[Math.min(oldIndex, messages.length - 1)];
          if (formerNeighbor && formerNeighbor !== msg) patchMessageRowInPlace(formerNeighbor);
        }
      } else if (container) {
        // An absent row/successor means the DOM is incomplete. Restore it
        // without applying new array indexes to unrelated existing rows.
        renderMessages();
      }
    } else if (mutation || (!row && container)) {
      renderMessages();
    }
    patchMessageStatusInPlace(msg);
  }
}

// ============================================================================
// 5. ECDH Key Agreement on Select Chat
// ============================================================================

async function deriveActiveSessionKey(convId) {
  const conv = conversationsById[parseInt(convId)];
  if (!conv || !conv.is_secure) {
    sessionKeys[convId] = null;
    logToCryptoConsole(`[ECDH] Selected non-encrypted channel: ${conv ? conv.name : "N/A"}`);
    return;
  }

  // Check cache
  if (sessionKeys[convId]) return;

  try {
    logToCryptoConsole(`[ECDH] Computing shared secret for conversation ${convId} (${conv.name})`);

    if (conv.type === 'group') {
      // For groups, use the group E2EE module
      if (window.iChatGroupE2EE && window.iChatGroupE2EE.fetchGroupMemberKeys) {
        await window.iChatGroupE2EE.fetchGroupMemberKeys(convId);
      }
    } else {
      // Private chat keys are derived per message because the HKDF context
      // includes sender/receiver key versions.  A conversation-level preflight
      // cannot build a valid context until an encrypted payload exists.
      sessionKeys[convId] = true;
    }

    logToCryptoConsole(`[ECDH] Handshake completed for conversation ${convId}.`);
  } catch (err) {
    console.error('ECDH session key derivation failed:', err);
    logToCryptoConsole(`[ECDH Error] Derivation failed: ${err.message}`);
    sessionKeys[convId] = null;
  }
}

// ============================================================================
// T14 Helper: send read receipts for undelivered messages in active chat
// ============================================================================
function sendReadReceipts(conv, batch = messages) {
  if (!wsClient || !wsClient.sendPayload || document.hidden || !conv ||
      (conv.id != null && !isVisibleChatSelection(conv.id, chatSelectionVersion))) return;
  batch.forEach(function(msg) {
    if (msg.isSelf || msg.isDeleted || msg.decryptError) return;
    if (msg.status === 'delivered' || msg.status === 'sent' || msg.status === 'received') {
      wsClient.sendPayload({
        event: 'message.receipt.update',
        data: {
          conversation_type: conv.type === 'group' ? 'group' : 'single',
          message_id: msg.id,
          status: 'read',
          message_only: true
        }
      });
    }
  });
}

// ============================================================================
// T14 Helper: update chat header with online/last-seen presence
// ============================================================================
function updateHeaderPresence(conv) {
  var statusEl = document.getElementById('chat-header-status');
  if (!statusEl) return;

  // Check typing indicator first
  if (typingUsers[conv.id]) {
    var typingUserIds = typingUsers[conv.id];
    if (Object.keys(typingUserIds).length > 0) {
      var typingHtml = '<span class="text-brand-light dark:text-brand-dark font-medium">' +
        _t4('Typing', '正在输入', '正在輸入', '入力中') +
        '</span><span class="typing-indicator-dots">' +
        '<span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span></span>';
      statusEl.innerHTML = typingHtml;
      return;
    }
  }

  if (conv.type === 'group') {
    statusEl.textContent = _t4(
      (conv.member_count || 0) + ' members',
      (conv.member_count || 0) + ' 位成员',
      (conv.member_count || 0) + ' 位成員',
      (conv.member_count || 0) + ' メンバー'
    );
    return;
  }

  // Private chat: check presence
  if (conv.is_online) {
    statusEl.innerHTML = '<span class="inline-block w-2 h-2 rounded-full bg-green-500 mr-1.5 align-middle"></span>' +
      _t4('Online', '在线', '線上', 'オンライン');
  } else if (conv.last_seen) {
    var lastSeen = new Date(conv.last_seen);
    var now = new Date();
    var diffMs = now - lastSeen;
    var diffMin = Math.floor(diffMs / 60000);
    var diffHours = Math.floor(diffMs / 3600000);
    var diffDays = Math.floor(diffMs / 86400000);

    var timeStr = formatClockTime(lastSeen);
    var text;
    if (diffMin < 1) {
      text = _t4('Last seen just now', '刚刚在线', '剛剛上線', 'たった今オンライン');
    } else if (diffMin < 60) {
      text = _t4('Last seen ', '最后上线 ', '最後上線 ', '最終オンライン ') + diffMin + _t4(' min ago', ' 分钟前', ' 分鐘前', ' 分前');
    } else if (diffHours < 6) {
      text = _t4('Last seen ', '最后上线 ', '最後上線 ', '最終オンライン ') + diffHours + _t4(' hours ago', ' 小时前', ' 小時前', ' 時間前');
    } else if (diffDays === 0) {
      text = _t4('Last seen today at ', '最后上线今天 ', '最後上線今天 ', '本日最終オンライン ') + timeStr;
    } else if (diffDays === 1) {
      text = _t4('Last seen yesterday at ', '最后上线昨天 ', '最後上線昨天 ', '昨日最終オンライン ') + timeStr;
    } else {
      var dateStr = lastSeen.toLocaleDateString([], { month: 'short', day: 'numeric' });
      text = _t4('Last seen ', '最后上线 ', '最後上線 ', '最終オンライン ') + dateStr;
    }
    statusEl.textContent = text;
  } else {
    statusEl.textContent = _t4('Contact', '联系人', '聯絡人', '連絡先');
  }
}

// ============================================================================
// T14 Helper: update WebSocket connection status badge
// ============================================================================
function updateConnectionBadge(status) {
  connectionStatus = status;
  var badge = document.getElementById('connection-status-badge');

  if (!badge) {
    // Create the badge dynamically
    badge = document.createElement('div');
    badge.id = 'connection-status-badge';
    badge.className = 'connection-badge';
    document.body.appendChild(badge);
  }

  var icon, text, className;
  if (status === 'connected') {
    icon = 'wifi';
    text = _t4('Connected', '已连接', '已連線', '接続済み');
    className = 'connection-badge connected visible';
    // Auto-hide connected badge after 3s
    setTimeout(function() {
      if (connectionStatus === 'connected') {
        badge.classList.remove('visible');
      }
    }, 3000);
  } else if (status === 'connecting') {
    icon = 'wifi';
    text = _t4('Reconnecting...', '重连中...', '重新連線中...', '再接続中...');
    className = 'connection-badge reconnecting visible';
  } else if (status === 'auth_required') {
    icon = 'lock';
    text = _t4('Signed out - please log in again', '登录已失效，请重新登录', '登入已失效，請重新登入', 'ログインが失効しました');
    className = 'connection-badge disconnected visible';
  } else if (status === 'unsupported') {
    icon = 'alert-triangle';
    text = vaultText('reload_upgrade', 'Reload this page to use the updated encryption protocol.');
    className = 'connection-badge disconnected visible';
  } else {
    icon = 'wifi-off';
    text = _t4('Disconnected', '已断开', '已中斷連線', '切断されました');
    className = 'connection-badge disconnected visible';
  }

  badge.className = className;
  badge.innerHTML = '<i data-lucide="' + icon + '" class="w-3.5 h-3.5"></i><span>' + text + '</span>';
  if (status === 'unsupported') {
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.textContent = _t4('Reload', '重新加载', '重新載入', '再読み込み');
    reload.addEventListener('click', () => window.location.reload());
    badge.append(reload);
  }
  if (window.lucide) window.lucide.createIcons({ nodes: badge.querySelectorAll('[data-lucide]') });

  // Portrait Telegram iOS behavior: reflect connecting/offline cleanly in the centered Chats title
  const mobileTitle = document.getElementById('mobile-chat-title-text');
  if (mobileTitle) {
    if (status === 'connecting') {
      mobileTitle.dataset.connectionOverride = '1';
      mobileTitle.textContent = _t4('Connecting...', '连接中...', '連線中...', '接続中...');
    } else if (status === 'disconnected') {
      mobileTitle.dataset.connectionOverride = '1';
      mobileTitle.textContent = _t4('Waiting for network...', '等待网络...', '等待網路...', 'ネットワーク待機中...');
    } else {
      delete mobileTitle.dataset.connectionOverride;
      mobileTitle.textContent = _t4('Chats', '聊天', '聊天', 'チャット');
    }
  }
}

// ============================================================================
// T14 Helper: handle typing indicator from WebSocket events
// ============================================================================
function handleTypingEvent(data) {
  var payload = data.data || data;
  var convId = payload.conversation_id;
  var userId = payload.user_id;
  var action = payload.action; // 'typing' or 'stop'

  if (!typingUsers[convId]) typingUsers[convId] = {};

  if (action === 'typing') {
    // Set typing
    typingUsers[convId][userId] = true;
    // Auto-clear after 4 seconds
    if (typingUsers[convId]['_timeout_' + userId]) {
      clearTimeout(typingUsers[convId]['_timeout_' + userId]);
    }
    typingUsers[convId]['_timeout_' + userId] = setTimeout(function() {
      delete typingUsers[convId][userId];
      delete typingUsers[convId]['_timeout_' + userId];
      if (Object.keys(typingUsers[convId]).filter(function(k) { return k.indexOf('_timeout_') !== 0; }).length === 0) {
        // Update header to show normal status
        if (activeChatId === convId) {
          var conv = conversationsById[convId];
          if (conv) updateHeaderPresence(conv);
        }
      }
    }, 4000);
  } else if (action === 'stop') {
    delete typingUsers[convId][userId];
    if (typingUsers[convId]['_timeout_' + userId]) {
      clearTimeout(typingUsers[convId]['_timeout_' + userId]);
      delete typingUsers[convId]['_timeout_' + userId];
    }
  }

  // Update header if this is the active conversation
  if (activeChatId === convId) {
    var conv = conversationsById[convId];
    if (conv) updateHeaderPresence(conv);
  }
}

// ============================================================================
// T14 Helper: handle presence update from WebSocket
// ============================================================================
function handlePresenceEvent(data) {
  var payload = data.data || data;
  var userId = payload.user_id;

  // Update all conversations involving this user
  for (var convId in conversationsById) {
    var conv = conversationsById[convId];
    if (conv.type === 'single' && conv.peer_id === userId) {
      conv.is_online = payload.is_online;
      conv.last_seen = payload.last_seen;
      conv.status_text = payload.status;

      // Update online dot in sidebar
      var item = document.getElementById('chat-item-' + conv.id);
      var avatar = item ? item.querySelector('.avatar') : null;
      if (avatar) {
        if (payload.is_online) {
          avatar.classList.add('online');
        } else {
          avatar.classList.remove('online');
        }
      }

      // Update header if this is the active chat
      if (activeChatId === conv.id) {
        updateHeaderPresence(conv);
      }
    }
  }
}

// A group image is a protected reference independent of all person slots.
function clearGroupImageReferences() {
  fetchConversations.latest = Symbol();
  const known = new Set([...conversations, ...Object.values(conversationsById)]);
  for (const conv of known) if (conv.type === 'group') conv.avatar_url = '';
  if (groupManageState.group) groupManageState.group.avatar = '';
  for (const img of document.querySelectorAll('img[src^="/groups/image/"]')) {
    const parent = img.parentElement;
    if (!parent || parent.hasAttribute('data-peer-avatar')) continue;
    img.removeAttribute('src');
    parent.replaceChildren('G');
    parent.style.backgroundColor = '#5c6bc0';
  }
  if (vaultSocket?.canChat() && window.profileLoginCurrent?.()) void fetchConversations(false);
}

// Numeric IDs are the only link from a renderer to authorized peer reads.
function peerAvatarAttr(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? ' data-peer-avatar="' + id + '"' : '';
}

function bindConversationAvatar(node, conv) {
  node.removeAttribute('data-peer-avatar');
  if (conv.type === 'single' && !conv.is_ai_assistant && Number(conv.peer_id) > 0)
    node.setAttribute('data-peer-avatar', String(Number(conv.peer_id)));
}

// 6. Chat Selection & Rendering
function isVisibleChatSelection(conversationId, selectionVersion) {
  if (selectionVersion !== chatSelectionVersion || Number(activeChatId) !== Number(conversationId)) return false;
  if (document.getElementById('active-chat-window')?.classList.contains('hidden')) return false;
  return !(window.innerWidth < 768 &&
    (window.location.hash !== '#chat-open' || document.getElementById('chat-window-container')?.classList.contains('hidden')));
}

async function markRenderedConversationRead(conv, selectionVersion, history, retryIfStale = true) {
  if (!isVisibleChatSelection(conv.id, selectionVersion) || !history?.newestId ||
      messages.some(msg => !msg.isDeleted && msg.decryptError)) return;

  const response = await fetch('/api/conversations/' + conv.id + '/read/', {
    method: 'POST',
    headers: {
      ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
      'Content-Type': 'application/json',
      'X-CSRFToken': getCookie('csrftoken') || ''
    },
    body: JSON.stringify({ through_message_id: history.newestId })
  });
  if (!isVisibleChatSelection(conv.id, selectionVersion)) return;

  if (response.status === 409 && retryIfStale) {
    const refreshed = await fetchMessages(conv.id);
    if (refreshed && isVisibleChatSelection(conv.id, selectionVersion)) {
      renderMessages();
      await markRenderedConversationRead(conv, selectionVersion, refreshed, false);
    }
    return;
  }
  const latestVisible = messages.findLast(msg => !msg.isDeleted && isPositiveIntegerValue(msg.id));
  if (!response.ok || latestVisible?.id !== history.newestId) return;
  const badge = document.getElementById(`unread-badge-${conv.id}`);
  if (badge) { badge.classList.add('hidden'); badge.textContent = '0'; }
  conv.unread = 0;
  if (typeof syncMobileDockUnread === 'function') syncMobileDockUnread();
}

async function selectChat(chatId) {
  const conversationId = Number(chatId);
  const conv = conversationsById[conversationId];
  if (!conv) return;
  if (activeChatId !== conversationId) {
    if (typeof filePreviewCache !== 'undefined') filePreviewCache.clear();
    if (activeImageViewer) closeImagePreviewViewer();
  }
  saveActiveConversationDraftFromInput();
  closeChatSearch();
  activeSpecialChatId = null;
  if (activeChatId !== conversationId && replyToMessage) {
    replyToMessage = null;
    window.MessageActions?.cancelReply?.();
  }
  activeChatId = conversationId;
  window.iChatFileTransfer?.syncUploadProgress?.(conversationId);
  const selectionVersion = ++chatSelectionVersion;
  // Never leave the previous conversation's text editable during key loading.
  const composer = document.getElementById('chat-input-textarea');
  if (composer) {
    composer.readOnly = true;
    composer.value = '';
    composer.draftOwner = null;
    updateMarkdownPreview();
  }
  messages = [];
  window.iChatE2EEDetails?.reset?.();
  messagePage = 1;
  hasMoreMessages = false;
  document.getElementById('message-history-container')?.replaceChildren();

  // Highlight active chat
  document.querySelectorAll(".chat-item-btn").forEach(item => item.classList.remove("active"));
  const activeItem = document.getElementById(`chat-item-${chatId}`);
  if (activeItem) activeItem.classList.add("active");

  // Close header dropdown
  const headerDropdown = document.getElementById("chat-header-more-dropdown");
  const headerMoreBtn = document.getElementById("chat-header-more-btn");
  if (headerDropdown) headerDropdown.classList.add("hidden");
  if (headerMoreBtn) headerMoreBtn.classList.remove("bg-bgSearch", "text-textMain");

  // Derive session key
  if (!keyPreview) await Promise.all([deriveActiveSessionKey(conversationId), draftHydration]);
  if (selectionVersion !== chatSelectionVersion || activeChatId !== conversationId) return;

  // Populate header
  var headerAvatar = document.getElementById("chat-header-avatar");
  bindConversationAvatar(headerAvatar, conv);
  if (conv.type === "group" && conv.avatar_url) {
    headerAvatar.innerHTML = `<img src="${escapeHtml(conv.avatar_url)}" class="w-full h-full object-cover rounded-full">`;
    headerAvatar.style.backgroundColor = 'transparent';
  } else {
    headerAvatar.textContent = conv.initials || '??';
    headerAvatar.style.backgroundColor = conv.avatar_color || '#5c6bc0';
  }
  headerAvatar.className = `chat-header-avatar w-10 h-10 rounded-full text-white flex items-center justify-center font-bold text-sm shadow-sm overflow-hidden`;
  const headerNameEl = document.getElementById("chat-header-name");
  headerNameEl.innerHTML = `<span>${escapeHtml(conv.name || 'Unknown')}</span>`;
  if (conv.peer_user_type === 'agent') {
    headerNameEl.innerHTML += `<span class="user-role-badge badge-agent">${_t4('Agent', '智能代理', '智能代理', 'エージェント')}</span>`;
  } else if (conv.peer_user_type === 'bot') {
    headerNameEl.innerHTML += `<span class="user-role-badge badge-bot">${_t4('Bot', '机器人', '機器人', 'ボット')}</span>`;
  }

  // Update delete/leave text
  const leaveTextEl = document.getElementById("menu-delete-chat-text");
  if (leaveTextEl) {
    const isGroup = conv.type === 'group';
    leaveTextEl.setAttribute("data-i18n", isGroup ? "menu_leave_group" : "menu_delete_chat");
    leaveTextEl.textContent = isGroup
      ? _t4("Leave Group", "退出群聊", "離開群組", "退会する")
      : _t4("Delete Chat", "删除聊天", "刪除聊天", "チャットを削除");
  }
  const blockContactBtn = document.getElementById("menu-block-contact-btn");
  if (blockContactBtn) {
    blockContactBtn.classList.toggle("hidden", conv.type !== "single" || !conv.peer_id);
  }
  const blockContactText = document.getElementById("menu-block-contact-text");
  if (blockContactText) {
    blockContactText.textContent = _t4("Block", "拉黑", "封鎖", "ブロック");
  }
  
  // Header status
  const statusText = conv.type === 'group'
    ? _t4(`${conv.member_count || 0} members`, `${conv.member_count || 0} 位成员`, `${conv.member_count || 0} 位成員`, `${conv.member_count || 0} メンバー`)
    : _t4('Contact', '联系人', '聯絡人', '連絡先');
  if (conv.is_secure) {
    const e2eeText = window.t('e2ee_badge', 'Chat messages are end-to-end encrypted');
    document.getElementById("chat-header-status").innerHTML = `${statusText} &middot; <span class='text-brand-light dark:text-brand-dark font-semibold'>${e2eeText}</span>`;
  } else {
    document.getElementById("chat-header-status").textContent = statusText;
  }

  // E2EE UI
  const securityBanner = document.getElementById("chat-input-security-banner");
  if (securityBanner) securityBanner.classList.toggle("hidden", !conv.is_secure);
  if (!keyPreview) window.refreshE2EECompatibilityNotice?.(conv).catch(() => {});

  // Show chat, hide empty state
  document.getElementById("active-chat-window").classList.remove("hidden");
  const emptyState = document.getElementById("empty-state-window");
  if (emptyState) emptyState.classList.add("hidden");
  const aiWindow = document.getElementById("ai-assistant-window");
  if (aiWindow) aiWindow.classList.add("hidden");

  // Mobile layout
  if (window.innerWidth < 768) {
    const layout = document.querySelector(".chat-layout");
    if (layout) layout.classList.add("chat-window-active");
    document.getElementById("sidebar-container").classList.add("hidden");
    document.getElementById("chat-window-container").classList.remove("hidden");
    document.getElementById("chat-window-container").classList.add("w-full");
    if (window.location.hash !== '#chat-open') {
      window.location.hash = 'chat-open';
    }
    syncMobileDockState();
  }

  if (keyPreview) {
    const data = await apiFetch('/api/chat-preview/' + conversationId + '/').catch(() => null);
    if (!keyPreview || selectionVersion !== chatSelectionVersion || !data) return;
    const container = document.getElementById('message-history-container');
    for (const stamp of data.timestamps.reverse()) {
      const row = document.createElement('p');
      row.className = 'key-sync-placeholder';
      row.textContent = formatClockTime(new Date(stamp)) + ' · ' + vaultText('waiting_message', 'Waiting for keys');
      container.appendChild(row);
    }
    scrollToBottom();
    return;
  }
  if (composer) composer.readOnly = false;
  restoreDraftForActiveConversation();
  const history = await fetchMessages(conversationId);
  if (!isVisibleChatSelection(conversationId, selectionVersion)) return;
  renderMessages();
  scrollToBottom();
  showRightPanelMainView();
  await updateDetailsPanelRich(conv);
  if (!isVisibleChatSelection(conversationId, selectionVersion)) return;

  sendReadReceipts(conv);
  markRenderedConversationRead(conv, selectionVersion, history).catch(() => {});

  // Update header with presence data
  updateHeaderPresence(conv);
}

async function updateDetailsPanel(conv) {
  const requestId = ++detailsPanelRequestId;
  const avatar = document.getElementById("details-avatar");
  const name = document.getElementById("details-name");
  const status = document.getElementById("details-status");
  const fp = document.getElementById("details-fingerprint");
  const fpWrapper = document.getElementById("right-panel-fingerprint-wrapper");
  const groupSection = document.getElementById("right-panel-group-section");
  const protocol = document.getElementById("right-panel-protocol");
  const resetKeyBtn = document.getElementById("right-panel-reset-key-btn");
  const verificationStatus = document.getElementById("right-panel-verification-status");

  if (avatar) {
    bindConversationAvatar(avatar, conv);
    if (conv.type === "group" && conv.avatar_url) {
      avatar.innerHTML = `<img src="${escapeHtml(conv.avatar_url)}" class="w-full h-full object-cover rounded-full">`;
      avatar.style.backgroundColor = 'transparent';
    } else {
      avatar.textContent = conv.initials || '??';
      avatar.style.backgroundColor = conv.avatar_color || '#5c6bc0';
    }
    avatar.className = 'w-20 h-20 rounded-full text-white flex items-center justify-center font-bold text-2xl shadow-sm mb-3 overflow-hidden';
  }
  if (name) name.textContent = conv.name || '';
  if (status) status.textContent = getStatusTranslation(conv.type === 'group' ? `${conv.member_count || 0} members` : 'Contact');

  if (conv.is_secure) {
    if (fpWrapper) fpWrapper.classList.remove("hidden");
    if (protocol) protocol.textContent = "ECDH + HKDF + AES-GCM";
    if (resetKeyBtn) {
      resetKeyBtn.classList.remove("hidden");
      resetKeyBtn.title = currentLanguage === 'zh' ? "\u91cd\u7f6e\u672c\u673a\u52a0\u5bc6\u8eab\u4efd" : "Reset local encryption identity";
      const resetLabel = resetKeyBtn.querySelector("span");
      if (resetLabel) resetLabel.textContent = currentLanguage === 'zh' ? "\u91cd\u7f6e\u672c\u673a\u5bc6\u94a5" : "Reset Local Key";
    }
    if (verificationStatus) {
      verificationStatus.className = "font-semibold text-amber-500 flex items-center space-x-1";
      verificationStatus.innerHTML = '<i data-lucide="shield-question" class="w-3.5 h-3.5 mr-0.5 inline-block text-amber-500"></i><span>' + _t4('Unverified', '待验证', '待驗證', '未検証') + '</span>';
    }
    if (fp) {
      fp.textContent = _t4('Loading real fingerprint...', '正在加载真实指纹...', '正在載入真實指紋...', '実際の指紋を読み込み中...');
    }

    if (conv.type === "single" && conv.peer_id) {
      const contactStatus = await fetchContactKeyStatus(conv.peer_id);
      if (requestId !== detailsPanelRequestId) return;
      const activeKey = getActiveKeyStatus(contactStatus);
      const keyChanged = contactKeyHasChanged(contactStatus);
      if (fp) {
        fp.textContent = activeKey
          ? `v${activeKey.key_version}: ${formatFingerprint(activeKey.key_fingerprint)}`
          : formatFingerprint(null);
      }
      setVerificationStatus(verificationStatus, activeKey ? activeKey.trust_status : 'missing', keyChanged);
    } else if (fp) {
      fp.textContent = _t4(
        'Group messages are encrypted to each member public key.',
        '群聊使用每位成员的当前公钥加密。',
        '群組訊息使用每位成員的當前公鑰加密。',
        'グループメッセージは各メンバーの公開鍵で暗号化されます。'
      );
    }
    if (window.lucide) window.lucide.createIcons();
  } else {
    if (fpWrapper) fpWrapper.classList.add("hidden");
  }

  if (conv.type === 'group') {
    if (groupSection) groupSection.classList.remove("hidden");
    const mc = document.getElementById("right-panel-members-count");
    if (mc) mc.textContent = _t4(`Group Members (${conv.member_count || 0})`, `群组成员 (${conv.member_count || 0})`, `群組成員 (${conv.member_count || 0})`, `グループメンバー (${conv.member_count || 0})`);
    try {
      await fetchGroupMemberIds(conv.id);
      if (requestId !== detailsPanelRequestId) return;
      renderRightPanelMembers(conv);
    } catch (err) {
      logToCryptoConsole(`[API] Failed to load group members: ${err.message}`);
    }
  } else {
    if (groupSection) groupSection.classList.add("hidden");
  }
}

async function updateDetailsPanelRich(conv) {
  const requestId = ++detailsPanelRequestId;
  const kind = getConversationKind(conv);
  const avatar = document.getElementById("details-avatar");
  const name = document.getElementById("details-name");
  const status = document.getElementById("details-status");
  const fp = document.getElementById("details-fingerprint");
  const fpWrapper = document.getElementById("right-panel-fingerprint-wrapper");
  const groupSection = document.getElementById("right-panel-group-section");
  const protocol = document.getElementById("right-panel-protocol");
  const resetKeyBtn = document.getElementById("right-panel-reset-key-btn");
  const verificationStatus = document.getElementById("right-panel-verification-status");

  setDetailsText("right-panel-title", getConversationDetailTitle(kind));

  // Restore any AI details panel modifications
  setDetailsHidden("right-panel-username-row", false);
  setDetailsHidden("right-panel-summary-card", false);
  setDetailsHidden("right-panel-bio-row", false);
  setDetailsHidden("right-panel-notify-row", false);
  setDetailsHidden("right-panel-actions-card", false);
  setDetailsHidden("right-panel-qr-btn", kind === "group");
  setDetailsHidden("right-panel-ai-settings-card", true);
  setDetailsHidden("right-panel-encryption-card", false);

  const verifyFpBtn = document.querySelector("#right-panel-fingerprint-wrapper .chat-details-verify-btn");
  const hasPeerFingerprint = conv.is_secure && conv.type === "single" && !!conv.peer_id;
  if (verifyFpBtn) verifyFpBtn.classList.toggle("hidden", !hasPeerFingerprint);
  setDetailsHidden("right-panel-verification-row", !hasPeerFingerprint);

  const encTitle = document.querySelector("#right-panel-encryption-card .chat-details-section-title");
  if (encTitle) encTitle.textContent = currentLanguage === 'zh' ? '加密详情' : 'Encryption Details';

  const fpLabel = document.querySelector("#right-panel-fingerprint-wrapper span");
  if (fpLabel) {
    fpLabel.dataset.i18n = kind === "group" ? "group_message_encryption_label" : "cryptographic_fingerprint";
    fpLabel.textContent = window.t(fpLabel.dataset.i18n, "Encryption");
  }

  if (avatar) {
    bindConversationAvatar(avatar, conv);
    if (conv.type === "group" && conv.avatar_url) {
      avatar.innerHTML = `<img src="${escapeHtml(conv.avatar_url)}" class="w-full h-full object-cover rounded-full">`;
      avatar.style.backgroundColor = "transparent";
    } else {
      avatar.innerHTML = escapeHtml(conv.initials || "??");
      avatar.style.backgroundColor = conv.avatar_color || "#5c6bc0";
    }
    avatar.className = "chat-details-avatar";
  }

  if (name) {
    name.innerHTML = `<span>${escapeHtml(conv.name || 'Unknown')}</span>`;
    if (conv.peer_user_type === 'agent') {
      name.innerHTML += `<span class="user-role-badge badge-agent">${currentLanguage === 'zh' ? '智能代理' : 'Agent'}</span>`;
    } else if (conv.peer_user_type === 'bot') {
      name.innerHTML += `<span class="user-role-badge badge-bot">${currentLanguage === 'zh' ? '机器人' : 'Bot'}</span>`;
    }
  }
  if (status) status.textContent = getConversationStatusText(conv, kind);

  const username = getConversationUsername(conv);
  setDetailsText(
    "right-panel-username",
    username ? `@${username.replace(/^@/, "")}` : (kind === "group" ? `group-${conv.id}` : `user-${conv.peer_id || conv.id}`)
  );
  setDetailsText("right-panel-username-label", kind === "group" ? "群组标识" : "用户名");
  setDetailsText("right-panel-bio", getConversationBio(conv, kind));
  setDetailsText(
    "right-panel-bio-label",
    kind === "group" ? "群组简介" : (kind === "bot" ? "机器人简介" : (kind === "agent" ? "Agent 简介" : "个人简介"))
  );

  setDetailsHidden("right-panel-email-row", !conv.peer_email);
  setDetailsText("right-panel-email", conv.peer_email || "");

  setDetailsHidden("right-panel-phone-row", !conv.peer_phone_number);
  setDetailsText("right-panel-phone", conv.peer_phone_number || "");

  setDetailsHidden("right-panel-location-row", !conv.peer_location);
  setDetailsText("right-panel-location", conv.peer_location || "");

  const link = getConversationLink(conv, kind);
  setDetailsHidden("right-panel-link-row", !link);
  setDetailsText("right-panel-link", link);

  const notifyToggle = document.getElementById("right-panel-notify-toggle");
  if (notifyToggle) {
    const isMuted = conv.muted_until && new Date(conv.muted_until) > new Date();
    notifyToggle.classList.toggle("is-on", !isMuted);
  }

  if (protocol) protocol.textContent = conv.is_secure ? "ECDH + HKDF + AES-GCM" : "未启用";
  if (resetKeyBtn) {
    resetKeyBtn.classList.toggle("hidden", !conv.is_secure);
    resetKeyBtn.title = currentLanguage === 'zh' ? "\u91cd\u7f6e\u672c\u673a\u52a0\u5bc6\u8eab\u4efd" : "Reset local encryption identity";
    const resetLabel = resetKeyBtn.querySelector("span");
    if (resetLabel) resetLabel.textContent = currentLanguage === 'zh' ? "\u91cd\u7f6e\u672c\u673a\u5bc6\u94a5" : "Reset Local Key";
  }

  if (conv.is_secure) {
    if (fpWrapper) fpWrapper.classList.remove("hidden");
    if (verificationStatus) setVerificationStatus(verificationStatus, "untrusted");
    if (fp) fp.textContent = "正在加载真实指纹...";

    if (hasPeerFingerprint) {
      const contactStatus = await fetchContactKeyStatus(conv.peer_id);
      if (requestId !== detailsPanelRequestId) return;
      const activeKey = getActiveKeyStatus(contactStatus);
      const keyChanged = contactKeyHasChanged(contactStatus);
      if (fp) {
        fp.textContent = activeKey
          ? `v${activeKey.key_version}: ${formatFingerprint(activeKey.key_fingerprint)}`
          : formatFingerprint(null);
      }
      setVerificationStatus(verificationStatus, activeKey ? activeKey.trust_status : "missing", keyChanged);
    } else if (fp) {
      fp.textContent = window.t("group_message_encryption", "Group messages are encrypted separately for each recipient.");
    }
  } else if (fpWrapper) {
    fpWrapper.classList.add("hidden");
  }

  if (kind === "group") {
    if (groupSection) groupSection.classList.remove("hidden");
    setDetailsText("right-panel-members-count", `成员 (${conv.member_count || 0})`);
    try {
      await fetchGroupMemberIds(conv.id);
      if (requestId !== detailsPanelRequestId) return;
      renderRightPanelMembers(conv);
    } catch (err) {
      logToCryptoConsole(`[API] Failed to load group members: ${err.message}`);
    }
  } else {
    if (groupSection) groupSection.classList.add("hidden");
  }

  if (window.lucide) window.lucide.createIcons();
}

function renderMessages() {
  const container = document.getElementById("message-history-container");
  if (!container) return;
  container.innerHTML = "";
  const conv = conversationsById[activeChatId];
  messages.forEach((msg, index) => {
    if (msg.created_at) {
      msg.time = formatClockTime(new Date(msg.created_at));
    }
    const gm = getMessageGroupMetaNew(messages, index, conv);
    container.appendChild(createMessageBubbleElementNew(msg, gm, conv));
  });
  if (isChatSearchOpen()) {
    runChatSearch(false);
  }
}

/**
 * Incrementally append a single new message to the message history container.
 *
 * Unlike renderMessages() this does NOT clear the container — it only creates
 * one new DOM node and appends it.  When the new message is consecutive with
 * the previous one (same sender), the previous row is patched in-place so its
 * avatar/group styling is updated without touching its content (avoiding image
 * reloads for file/image messages).
 */
function appendMessageElement(newMsg) {
  const container = document.getElementById("message-history-container");
  if (!container) return;

  if (newMsg.created_at) {
    newMsg.time = formatClockTime(new Date(newMsg.created_at));
  }

  const conv = conversationsById[activeChatId];
  const idx = messages.indexOf(newMsg);
  if (idx < 0) return;

  // Recompute group-meta for every message so getMessageGroupMetaNew sees the
  // correct neighbours.  We only need the meta for the new message and the
  // previous one, but the helper reads index ± 1.
  const gm = getMessageGroupMetaNew(messages, idx, conv);

  // If the new message is consecutive with the previous one, patch the
  // previous row in-place so it no longer looks like "last in group".
  if (gm.isConsecutive) {
    const prevMsg = messages[idx - 1];
    const prevRow = prevMsg
      ? document.querySelector('[data-row-message-id="' + prevMsg.id + '"]')
      : null;
    if (prevRow) {
      prevRow.classList.remove("message-row-group-last");
      // Replace the avatar with a spacer on peer messages
      if (prevMsg && !prevMsg.isSelf && !prevMsg.isSystem) {
        const prevAvatar = prevRow.querySelector(".message-avatar");
        if (prevAvatar) {
          const spacer = document.createElement("div");
          spacer.className = "message-avatar-spacer";
          spacer.setAttribute("aria-hidden", "true");
          prevAvatar.replaceWith(spacer);
        }
      }
    }
  }

  const row = createMessageBubbleElementNew(newMsg, gm, conv);
  container.appendChild(row);

  // Trigger image preview for file/image messages
  const fileId = newMsg.file_id || (newMsg.file && newMsg.file.file_id);
  if (fileId) {
    applyImagePreviewToBubble(row, fileId, conv ? conv.type : null);
  }

  // Initialise Lucide icons inside the new row
  if (window.lucide && window.lucide.createIcons) {
    lucide.createIcons({ nodes: row.querySelectorAll("[data-lucide]") });
  }

  if (isChatSearchOpen()) {
    runChatSearch(false);
  }
}

/**
 * Patch the status icon of a single self-sent message in-place.
 *
 * Avoids a full renderMessages() cycle so existing images / file previews
 * in other bubbles are not reloaded.
 */
function patchMessageStatusInPlace(msg) {
  var bubble = document.querySelector('.message-bubble-custom[data-message-id="' + msg.id + '"]');
  if (!bubble) return;

  // File/image bubbles use .file-image-meta; text & regular file bubbles use .message-meta-line
  var metaLine = bubble.querySelector('.message-meta-line, .file-image-meta');
  if (!metaLine) return;

  // Remove any existing status icon (may be a Lucide-rendered SVG)
  var oldIcon = metaLine.querySelector('.msg-status-icon, .msg-status-sending, .msg-status-read, .msg-status-failed');
  if (oldIcon) oldIcon.remove();

  // Parse the shared HTML helper to get a new icon element
  var tmp = document.createElement('div');
  tmp.innerHTML = renderStatusIconHtml(msg);
  var newIcon = tmp.firstElementChild;
  if (!newIcon) return;

  metaLine.appendChild(newIcon);

  if (window.lucide && window.lucide.createIcons) {
    lucide.createIcons({ nodes: [newIcon] });
  }
}

/**
 * Replace a single message row in-place (used for recall / delete).
 *
 * Still isolated to one row — it will not cause other images to reload.
 */
/**
 * Replace a single message row in-place AND re-render its immediate neighbours.
 *
 * Recall / delete turn a message into a system row which changes the sender-key
 * chain, so the previous and next rows may need their group-meta recalculated
 * (avatar visibility, "last-in-group" / "first-in-group" classes, etc.).
 */
function patchMessageRowInPlace(msg) {
  var container = document.getElementById("message-history-container");
  if (!container) return;

  var conv = conversationsById[activeChatId];
  var idx = messages.indexOf(msg);
  if (idx < 0) return;

  var allRows = container.querySelectorAll(':scope > .message-row');
  var start = Math.max(0, idx - 1);
  var end = Math.min(messages.length - 1, idx + 1);

  for (var i = start; i <= end; i++) {
    var neighbor = messages[i];
    var oldRow = allRows[i];
    if (!oldRow) continue;

    var gm = getMessageGroupMetaNew(messages, i, conv);
    var newRow = createMessageBubbleElementNew(neighbor, gm, conv);
    oldRow.replaceWith(newRow);

    var fileId = neighbor.file_id || (neighbor.file && neighbor.file.file_id);
    if (fileId) {
      applyImagePreviewToBubble(newRow, fileId, conv ? conv.type : null);
    }
  }

  // Initialise any new Lucide icons in the replaced rows
  if (window.lucide && window.lucide.createIcons) {
    lucide.createIcons({
      nodes: container.querySelectorAll(
        '.message-row:nth-child(n+' + (start + 1) + '):nth-child(-n+' + (end + 1) + ') [data-lucide]'
      ),
    });
  }
}

function getChatSearchEls() {
  return {
    overlay: document.getElementById("chat-search-overlay"),
    input: document.getElementById("chat-search-input"),
    results: document.getElementById("chat-search-results"),
    prev: document.getElementById("chat-search-prev"),
    next: document.getElementById("chat-search-next"),
    close: document.getElementById("chat-search-close")
  };
}

function isChatSearchOpen() {
  const overlay = document.getElementById("chat-search-overlay");
  return !!overlay && !overlay.classList.contains("hidden");
}

function openChatSearch() {
  if (window.HistorySearch?.open) return window.HistorySearch.open('current');
  const els = getChatSearchEls();
  if (!els.overlay || !els.input) return;
  const header = document.getElementById("chat-header-normal");
  if (header) header.classList.add("chat-search-active");
  els.overlay.classList.remove("hidden");
  els.input.focus();
  els.input.select();
  runChatSearch(false);
  if (window.lucide) window.lucide.createIcons();
}

function closeChatSearch() {
  const els = getChatSearchEls();
  const header = document.getElementById("chat-header-normal");
  if (header) header.classList.remove("chat-search-active");
  clearChatSearchHighlight();
  chatSearchResults = [];
  chatSearchIndex = -1;
  if (els.input) els.input.value = "";
  if (els.results) {
    els.results.innerHTML = "";
    els.results.classList.add("hidden");
  }
  if (els.prev) els.prev.classList.add("hidden");
  if (els.next) els.next.classList.add("hidden");
  if (els.overlay) els.overlay.classList.add("hidden");
}

function getSearchableMessageText(msg) {
  const markdownPayload = getMarkdownPayload(msg && msg.text);
  return String(markdownPayload === null ? (msg && msg.text) : markdownPayload || "");
}

function formatSearchResultDate(msg) {
  if (!msg) return "";
  const raw = msg.created_at || msg.timestamp || msg.time;
  if (!raw) return "";
  const date = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(date.getTime())) return String(msg.time || raw || "");
  const now = new Date();
  if (date.getFullYear() !== now.getFullYear()) {
    return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")}`;
  }
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function getSearchResultAvatarHtml(msg, conv) {
  if (msg && msg.isSelf) {
    return `<div class="chat-search-result-avatar self"${peerAvatarAttr(myUserId)}>${escapeHtml((window.currentUserInitials || "我").slice(0, 2))}</div>`;
  }
  const senderName = getMessageSenderName(msg || {}, conv);
  const avatarInfo = getSenderAvatarInfo(senderName, msg || {}, conv);
  return `<div ${peerAvatarAttr(avatarInfo.userId)} class="chat-search-result-avatar ${escapeHtml(avatarInfo.colorClass || "")}"${avatarInfo.safeStyle || ""}>${escapeHtml(avatarInfo.initials || "?")}</div>`;
}

function getSearchResultAvatarHtmlRich(msg, conv) {
  if (msg && msg.isSelf) {
    const initials = currentUserProfile.initials || (currentUserProfile.username || "我").slice(0, 2);
    const color = /^#[0-9a-fA-F]{6}$/.test(currentUserProfile.avatarColor) ? currentUserProfile.avatarColor : "#3390ec";
    return `<div class="chat-search-result-avatar self"${peerAvatarAttr(myUserId)} style="background-color: ${color}">${escapeHtml(initials)}</div>`;
  }
  const senderName = getMessageSenderName(msg || {}, conv);
  const avatarInfo = getSenderAvatarInfo(senderName, msg || {}, conv);
  return `<div ${peerAvatarAttr(avatarInfo.userId)} class="chat-search-result-avatar ${escapeHtml(avatarInfo.colorClass || "")}"${avatarInfo.safeStyle || ""}>${escapeHtml(avatarInfo.initials || "?")}</div>`;
}

function renderSearchResultSnippet(msg) {
  const html = renderMessageContent(msg && msg.text);
  return html.replace(/<p>/g, '<span>').replace(/<\/p>/g, '</span>');
}

function renderAiSearchResultSnippet(msg) {
  const html = renderMessageMarkdown(msg && msg.text);
  return html.replace(/<p>/g, '<span>').replace(/<\/p>/g, '</span>');
}

function getSearchSnippet(text, query) {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const lower = normalized.toLowerCase();
  const needle = String(query || "").toLowerCase();
  const hit = needle ? lower.indexOf(needle) : -1;
  const start = hit > 18 ? hit - 18 : 0;
  const end = Math.min(normalized.length, (hit >= 0 ? hit + needle.length + 48 : 72));
  return (start > 0 ? "..." : "") + normalized.slice(start, end) + (end < normalized.length ? "..." : "");
}

function renderChatSearchResults(query) {
  const els = getChatSearchEls();
  if (!els.results || !els.prev || !els.next) return;
  const hasQuery = String(query || "").trim().length > 0;
  els.prev.classList.toggle("hidden", !hasQuery || chatSearchResults.length < 2);
  els.next.classList.toggle("hidden", !hasQuery || chatSearchResults.length < 2);

  if (!hasQuery) {
    els.results.innerHTML = "";
    els.results.classList.add("hidden");
    return;
  }

  els.results.classList.remove("hidden");
  if (!chatSearchResults.length) {
    els.results.innerHTML = `<div class="chat-search-empty">${_t4("No matching messages", "没有找到匹配消息", "沒有找到符合的訊息", "一致するメッセージはありません")}</div>`;
    return;
  }

  const conv = conversationsById[activeChatId];
  els.results.innerHTML = chatSearchResults.map(function(msg, index) {
    const senderName = msg.isSelf
      ? (currentLanguage === "zh" ? "我" : "You")
      : getMessageSenderName(msg, conv);
    const snippet = renderSearchResultSnippet(msg);
    return `<button type="button" class="chat-search-result-item${index === chatSearchIndex ? " is-active" : ""}" data-search-index="${index}">
      ${getSearchResultAvatarHtmlRich(msg, conv)}
      <span class="chat-search-result-main">
        <span class="chat-search-result-title">${escapeHtml(senderName)}</span>
        <span class="chat-search-result-snippet">${snippet}</span>
      </span>
      <span class="chat-search-result-date">${escapeHtml(formatSearchResultDate(msg))}</span>
    </button>`;
  }).join("");
}

function clearChatSearchHighlight() {
  document.querySelectorAll(".message-search-hit").forEach(function(el) {
    el.classList.remove("message-search-hit");
  });
}

function activateChatSearchResult(index) {
  if (!chatSearchResults.length) return;
  if (index < 0) index = chatSearchResults.length - 1;
  if (index >= chatSearchResults.length) index = 0;
  chatSearchIndex = index;
  clearChatSearchHighlight();

  const msg = chatSearchResults[chatSearchIndex];
  const bubbles = Array.from(document.querySelectorAll(".message-bubble-custom[data-message-id]"));
  const bubble = bubbles.find(function(el) {
    return String(el.dataset.messageId) === String(msg.id);
  });
  const row = bubble ? bubble.closest(".message-row") : null;
  if (row) row.classList.add("message-search-hit");
  if (bubble) {
    bubble.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  const els = getChatSearchEls();
  if (els.results) {
    els.results.querySelectorAll(".chat-search-result-item").forEach(function(item, itemIndex) {
      item.classList.toggle("is-active", itemIndex === chatSearchIndex);
    });
  }
}

function runChatSearch(activateFirst) {
  const els = getChatSearchEls();
  if (!els.input) return;
  const query = els.input.value.trim();
  clearChatSearchHighlight();
  chatSearchIndex = -1;

  if (!query) {
    chatSearchResults = [];
    renderChatSearchResults(query);
    return;
  }

  const lowerQuery = query.toLowerCase();
  chatSearchResults = messages.filter(function(msg) {
    if (!msg || msg.isSystem || msg.decryptError) return false;
    return getSearchableMessageText(msg).toLowerCase().includes(lowerQuery);
  });

  renderChatSearchResults(query);
  if (chatSearchResults.length && activateFirst) {
    activateChatSearchResult(0);
  }
}

// 6. Mobile Layout Back Button Handler & Unified Portrait State Machine
const MOBILE_DOCK_TABS = ['chat', 'contacts', 'groups', 'settings-home'];
const MOBILE_SETTINGS_SUBVIEWS = [
  'settings-profile',
  'notifications',
  'data-storage',
  'privacy-security',
  'general-settings',
  'chat-folders',
  'stickers-emoji',
  'language',
  'sessions-shortcuts'
];

function syncMobileDockUnread() {
  if (!window.iChatMobileDock || typeof window.iChatMobileDock.setUnreadCount !== 'function') return;
  let total = 0;
  if (Array.isArray(conversations) && conversations.length > 0) {
    for (let i = 0; i < conversations.length; i++) {
      const c = conversations[i];
      if (!c || c.archived_at) continue;
      total += Math.max(0, Number(c.unread || 0));
    }
  } else {
    document.querySelectorAll('#sidebar-chat-list .unread-badge:not(.hidden)').forEach(function(el) {
      total += Math.max(0, parseInt(el.textContent || '0', 10) || 0);
    });
  }
  window.iChatMobileDock.setUnreadCount(total);
}

function syncMobileDockState() {
  const dockWrap = document.getElementById('mobile-liquid-dock-nav');
  const layout = document.querySelector('.chat-layout');
  const isMobile = window.innerWidth < 768;
  const chatOpen = Boolean(layout && layout.classList.contains('chat-window-active'));
  const view = typeof lastSidebarView === 'string' ? lastSidebarView : 'chat';
  const isTopTab = MOBILE_DOCK_TABS.includes(view);
  const keyboardOpen = document.body.classList.contains('mobile-keyboard-open');
  const shouldShow = isMobile && !chatOpen && isTopTab && !keyboardOpen;

  if (dockWrap) {
    dockWrap.classList.toggle('mobile-dock-hidden', !shouldShow);
    dockWrap.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
  }
  if (window.iChatMobileDock) {
    if (isTopTab && typeof window.iChatMobileDock.setActiveView === 'function') {
      window.iChatMobileDock.setActiveView(view);
    }
    if (shouldShow && typeof window.iChatMobileDock.refreshGeometry === 'function') {
      window.iChatMobileDock.refreshGeometry();
    }
  }
}

function isStandaloneMobilePanel() {
  const chatWin = document.getElementById("chat-window-container");
  return Boolean(chatWin && !document.getElementById('active-chat-window') && !document.getElementById('ai-assistant-window'));
}

function clearMobileChatHashWithoutPush() {
  if (window.location.hash !== '#chat-open' && window.location.hash !== '#ai-assistant-open') return;
  if (window.history && typeof window.history.replaceState === 'function') {
    const cleanUrl = (window.location.pathname || '/') + (window.location.search || '');
    window.history.replaceState(null, '', cleanUrl);
    if (window.location.hash) {
      window.location.hash = '';
    }
  } else {
    window.location.hash = '';
  }
}

function backToSidebar() {
  if (typeof filePreviewCache !== 'undefined') filePreviewCache.clear();
  if (activeImageViewer) closeImagePreviewViewer();
  const layout = document.querySelector('.chat-layout');
  if (layout) layout.classList.remove('chat-window-active');
  clearMobileChatHashWithoutPush();
  const chatWin = document.getElementById("chat-window-container");
  const sidebar = document.getElementById("sidebar-container");
  const activeChatEl = document.getElementById('active-chat-window');
  const aiWinEl = document.getElementById('ai-assistant-window');
  if (activeChatEl) activeChatEl.classList.add('hidden');
  if (aiWinEl) aiWinEl.classList.add('hidden');
  if (chatWin) chatWin.classList.add("hidden");
  if (sidebar) {
    sidebar.classList.remove("hidden");
    sidebar.classList.add("w-full");
  }
  syncMobileDockState();
}

function handleMobileNavigation(restoreWideSelection = false) {
  if (window.innerWidth >= 768) return;
  const layout = document.querySelector('.chat-layout');
  const chatWin = document.getElementById("chat-window-container");
  const sidebar = document.getElementById("sidebar-container");
  const activeChatEl = document.getElementById('active-chat-window');
  const aiWinEl = document.getElementById('ai-assistant-window');

  // Preserve server-rendered standalone panels (/contacts/, /groups/, /groups/<id>/)
  // which render inside #chat-window-container without #active-chat-window/#ai-assistant-window.
  if (isStandaloneMobilePanel()) {
    if (layout && layout.classList.contains('chat-window-active')) {
      if (sidebar) sidebar.classList.add('hidden');
      chatWin.classList.remove('hidden');
      chatWin.classList.add('w-full');
    }
    syncMobileDockState();
    return;
  }

  if (restoreWideSelection) {
    const shownChat = activeChatId && activeChatEl && !activeChatEl.classList.contains('hidden');
    const shownAi = activeSpecialChatId && aiWinEl && !aiWinEl.classList.contains('hidden');
    const selectionHash = shownChat ? '#chat-open' : shownAi ? '#ai-assistant-open' : null;
    if (selectionHash && window.location.hash !== selectionHash) {
      window.location.hash = selectionHash;
    }
  }

  const hash = window.location.hash;
  const isChatHash = hash === '#chat-open' || hash === '#ai-assistant-open';
  const hasVisibleDetail =
    (hash === '#chat-open' && activeChatEl && !activeChatEl.classList.contains('hidden')) ||
    (hash === '#ai-assistant-open' && aiWinEl && !aiWinEl.classList.contains('hidden'));

  if (isChatHash && hasVisibleDetail) {
    if (layout) layout.classList.add('chat-window-active');
    if (sidebar) sidebar.classList.add('hidden');
    if (chatWin) {
      chatWin.classList.remove('hidden');
      chatWin.classList.add('w-full');
    }
  } else {
    if (layout?.classList.contains('chat-window-active')) {
      if (typeof filePreviewCache !== 'undefined') filePreviewCache.clear();
      if (activeImageViewer) closeImagePreviewViewer();
    }
    if (layout) layout.classList.remove('chat-window-active');
    if (chatWin) chatWin.classList.add("hidden");
    if (sidebar) {
      sidebar.classList.remove("hidden");
      sidebar.classList.add("w-full");
    }
  }
  syncMobileDockState();
}

function handleMobileBack() {
  if (document.documentElement?.hasAttribute?.('data-avatar-frozen')) return 'handled';
  // 1. E2EE Key Vault dialog guard: defer strictly to key-vault-ui.js close button visibility
  //    (never bypass locked/mandatory views via raw dialog.close(), and allow closing unlocked manage modal).
  const vault = document.getElementById('key-vault-dialog');
  if (vault && vault.open) {
    const vClose = vault.querySelector('[data-vault-action="close"]');
    if (vClose && !vClose.hidden) {
      vClose.click();
    }
    return 'handled';
  }

  if (window.closeActiveAvatarEditor?.()) return 'handled';

  // 2. Fullscreen image preview viewer
  const imgViewer = document.getElementById('image-preview-viewer');
  if (imgViewer && !imgViewer.classList.contains('hidden')) {
    if (typeof closeImagePreviewViewer === 'function') closeImagePreviewViewer();
    else imgViewer.classList.add('hidden');
    return 'handled';
  }
  if (window.iChatFileTransfer?.dismissImageUpload?.()) return 'handled';

  // 3. Context menu (conversation or message long-press menu)
  if (window.ContextMenu && typeof window.ContextMenu.isVisible === 'function' && window.ContextMenu.isVisible()) {
    window.ContextMenu.hide();
    return 'handled';
  }
  const ctxEl = document.getElementById('context-menu') || document.querySelector('.context-menu.context-menu-visible');
  if (ctxEl && ctxEl.classList.contains('context-menu-visible')) {
    if (window.ContextMenu && typeof window.ContextMenu.hide === 'function') window.ContextMenu.hide();
    else ctxEl.classList.remove('context-menu-visible');
    return 'handled';
  }

  // History search owns its dynamically mounted overlay and cancellation
  // state. Close it before falling through to generic menus or chat history.
  if (window.HistorySearch && typeof window.HistorySearch.isOpen === 'function'
      && window.HistorySearch.isOpen()) {
    if (typeof window.HistorySearch.close === 'function') {
      window.HistorySearch.close();
      return 'handled';
    }
    return 'unhandled';
  }

  // AI history search owns its overlay and highlights. Consume its return
  // before generic dropdowns so one back action clears only the active search.
  const aiSearch = document.getElementById('ai-search-overlay');
  if (aiSearch && !aiSearch.classList.contains('hidden')) {
    if (typeof closeAiSearch === 'function') closeAiSearch();
    else aiSearch.classList.add('hidden');
    return 'handled';
  }

  // 4. Dropdown menus, FAB menu, emoji picker, and in-chat search overlay
  const menuIds = [
    'main-menu-more-submenu',
    'main-menu-dropdown',
    'chat-header-more-dropdown',
    'ai-header-more-dropdown',
    'settings-home-more-dropdown',
    'contacts-fab-menu',
    'emoji-picker'
  ];
  for (let i = 0; i < menuIds.length; i++) {
    const el = document.getElementById(menuIds[i]);
    if (el && !el.classList.contains('hidden')) {
      el.classList.add('hidden');
      if (menuIds[i] === 'main-menu-more-submenu') {
        closeMainMenuMoreSubmenu();
      }
      if (menuIds[i] === 'main-menu-dropdown') {
        const db = document.getElementById('drawer-btn');
        if (db) db.classList.remove('active', 'bg-bgSearch', 'text-textMain');
      }
      return 'handled';
    }
  }
  const chatSearch = document.getElementById('chat-search-overlay');
  if (chatSearch && !chatSearch.classList.contains('hidden')) {
    if (typeof closeChatSearch === 'function') closeChatSearch();
    else chatSearch.classList.add('hidden');
    return 'handled';
  }
  // 5. Message multi-select mode
  if (typeof isSelectingMessages !== 'undefined' && isSelectingMessages) {
    if (typeof exitSelectMode === 'function') exitSelectMode();
    return 'handled';
  }

  // 6. Native <dialog> & backdrop modals
  const report = document.getElementById('report-modal');
  if (report && report.open && typeof report.close === 'function') {
    report.close();
    return 'handled';
  }
  const fp = document.getElementById('fingerprint-modal');
  if (fp && !fp.classList.contains('hidden')) {
    if (typeof closeFingerprintModal === 'function') closeFingerprintModal();
    else { fp.classList.add('hidden'); fp.classList.remove('flex'); }
    return 'handled';
  }
  const modals = document.querySelectorAll('.modal-backdrop:not(.hidden)');
  if (modals && modals.length > 0) {
    const top = modals[modals.length - 1];
    const cancel = top.querySelector('[id^="close-"], [id*="cancel"], [data-ichat-onclick*="close"]');
    if (cancel) cancel.click();
    else { top.classList.add('hidden'); top.classList.remove('flex'); }
    return 'handled';
  }

  // 7. Drawer & Right details panel
  const drawer = document.getElementById('drawer-menu-overlay');
  if (drawer && !drawer.classList.contains('hidden')) {
    if (typeof toggleDrawer === 'function') toggleDrawer();
    else drawer.classList.add('hidden');
    return 'handled';
  }
  const rightPanel = document.getElementById('right-panel');
  if (rightPanel && !rightPanel.classList.contains('collapsed') && rightPanel.offsetWidth > 0) {
    if (typeof window.toggleRightPanel === 'function') window.toggleRightPanel();
    else rightPanel.classList.add('collapsed');
    return 'handled';
  }

  // 8. Portrait chat / AI conversation window -> return to sidebar
  //    (Server-rendered standalone panels delegate back to WebView history cleanly.)
  if (window.innerWidth < 768 && isStandaloneMobilePanel()) {
    return 'unhandled';
  }
  const layout = document.querySelector('.chat-layout');
  const chatWin = document.getElementById('chat-window-container');
  const isChatOpen = window.innerWidth < 768 && chatWin &&
    (!chatWin.classList.contains('hidden') || (layout && layout.classList.contains('chat-window-active')));
  if (isChatOpen) {
    if (window.location.hash === '#chat-open' || window.location.hash === '#ai-assistant-open') {
      return 'unhandled';
    }
    backToSidebar();
    return 'handled';
  }

  // 9. Portrait sidebar subpages & non-chat Dock tabs
  if (window.innerWidth < 768) {
    const view = typeof lastSidebarView === 'string' ? lastSidebarView : 'chat';
    if (view === 'settings-birthday') {
      navigateSidebar('settings-profile');
      return 'handled';
    }
    if (view === 'privacy-keys' || view === 'privacy-status') {
      navigateSidebar('privacy-security');
      return 'handled';
    }
    if (MOBILE_SETTINGS_SUBVIEWS.includes(view)) {
      navigateSidebar('settings-home');
      return 'handled';
    }
    if (view === 'group-create-final') {
      navigateSidebar('group-add-members');
      return 'handled';
    }
    if (view === 'group-add-members') {
      navigateSidebar('groups');
      return 'handled';
    }
    if (view !== 'chat') {
      navigateSidebar('chat');
      return 'handled';
    }
  }

  return 'unhandled';
}

// A phone can cross the desktop breakpoint on rotation. Keep the last
// message visible only if the reader was following the end of the chat.
function followAndroidTimeline(timeline, currentSelection = () => 0) {
  if (!timeline) return;
  const composer = timeline.parentElement?.querySelector('.chat-footer');
  let following = true;
  let height = timeline.clientHeight;
  let width = timeline.clientWidth;
  let historyPosition = timeline.scrollTop;
  let historyClamped = false;
  let selection = currentSelection();
  const resetForSelection = () => {
    const next = currentSelection();
    if (selection === next) return;
    selection = next;
    historyClamped = false;
    historyPosition = timeline.scrollTop;
    following = true;
  };
  const maxScroll = () => Math.max(0, timeline.scrollHeight - timeline.clientHeight);
  const remember = () => {
    resetForSelection();
    if (!timeline.clientHeight || timeline.clientHeight !== height || timeline.clientWidth !== width) return;
    const end = maxScroll();
    if (historyClamped && end < historyPosition && timeline.scrollTop === end) return;
    historyClamped = false;
    historyPosition = timeline.scrollTop;
    following = end - historyPosition <= 4;
  };
  remember();
  timeline.addEventListener('scroll', remember, { passive: true });
  const followEnd = () => {
    resetForSelection();
    if (following && timeline.clientHeight) timeline.scrollTop = timeline.scrollHeight;
  };
  timeline.addEventListener('load', event => {
    if (event.target.matches?.('.file-image-preview-img, .file-bubble-preview img')) followEnd();
  }, true);
  if (window.ResizeObserver) {
    const observer = new window.ResizeObserver(() => {
      resetForSelection();
      if (composer) {
        const composerHeight = Math.ceil(composer.getBoundingClientRect().height);
        timeline.style.setProperty('--chat-composer-height', composerHeight + 'px');
      }
      height = timeline.clientHeight;
      width = timeline.clientWidth;
      if (!height) return;
      if (following) {
        followEnd();
      } else if (historyClamped || historyPosition > maxScroll()) {
        // A larger viewport can temporarily make the saved offset unreachable.
        timeline.scrollTop = Math.min(historyPosition, maxScroll());
        historyClamped = historyPosition > maxScroll();
      } else {
        historyPosition = timeline.scrollTop;
      }
    });
    observer.observe(timeline);
    if (composer) observer.observe(composer, { box: 'border-box' });
  }
  return followEnd;
}

function setupMobileViewportHandler() {
  if (window._ichatMobileViewportBound) return;
  window._ichatMobileViewportBound = true;
  const followEnd = window.iChatAndroid
    ? followAndroidTimeline(document.getElementById('message-history-container'), () => chatSelectionVersion)
    : scrollToBottom;

  let baselineHeight = window.innerHeight;
  const updateViewportMetrics = function() {
    if (window.innerWidth >= 768) {
      document.documentElement.style.removeProperty('--app-viewport-height');
      document.body.classList.remove('mobile-keyboard-open');
      syncMobileDockState();
      return;
    }

    const vv = window.visualViewport;
    const layoutH = window.innerHeight;
    if (layoutH > baselineHeight) baselineHeight = layoutH;

    let keyboardOpen = false;
    if (vv) {
      const vvDiff = layoutH - vv.height;
      if (vvDiff > 100) {
        // Browser overlays IME without shrinking layout viewport (e.g., iOS Safari)
        document.documentElement.style.setProperty('--app-viewport-height', Math.round(vv.height) + 'px');
        keyboardOpen = true;
      } else {
        // Android WebView (Capacitor SystemBars) shrinks layout viewport directly -> keep pure 100dvh
        document.documentElement.style.removeProperty('--app-viewport-height');
        const activeTag = document.activeElement && document.activeElement.tagName;
        const inputFocused = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || (document.activeElement && document.activeElement.isContentEditable);
        keyboardOpen = inputFocused && (baselineHeight - layoutH > 120);
      }
    }

    const wasKeyboardOpen = document.body.classList.contains('mobile-keyboard-open');
    document.body.classList.toggle('mobile-keyboard-open', keyboardOpen);
    syncMobileDockState();

    if (keyboardOpen && !wasKeyboardOpen) {
      const layout = document.querySelector('.chat-layout');
      if (layout && layout.classList.contains('chat-window-active')) {
        setTimeout(function() {
          if (!document.getElementById('active-chat-window')?.classList.contains('hidden')) {
            followEnd?.();
          } else if (!document.getElementById('ai-assistant-window')?.classList.contains('hidden')) {
            scrollAiToBottom();
          }
        }, 80);
      }
    }
  };

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateViewportMetrics);
    window.visualViewport.addEventListener('scroll', updateViewportMetrics);
  }
  window.addEventListener('resize', updateViewportMetrics);
  document.addEventListener('focusin', function(e) {
    if (window.innerWidth >= 768) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) {
      setTimeout(updateViewportMetrics, 120);
    }
  });
  document.addEventListener('focusout', function() {
    if (window.innerWidth >= 768) return;
    setTimeout(updateViewportMetrics, 120);
  });
  updateViewportMetrics();
}

window.handleMobileBack = handleMobileBack;
window.backToSidebar = backToSidebar;
window.syncMobileDockState = syncMobileDockState;
window.syncMobileDockUnread = syncMobileDockUnread;

// Helper to derive initials and background color for user avatars based on name
function getSenderAvatarInfo(senderName, msg, conv) {
  const member = conv ? getGroupMemberInfo(conv.id, msg && msg.sender) : null;
  let initials = (msg && msg.sender_initials) || (member && member.initials) || "";
  if (!initials && senderName) {
    const parts = senderName.split(" ");
    if (parts.length > 1) {
      initials = (parts[0][0] + parts[1][0]).toUpperCase();
    } else {
      initials = senderName.substring(0, 2).toUpperCase();
    }
  }
  initials = initials || "??";
  
  // Hash sender initials to select a background color class
  const colors = ["bg-red-500", "bg-orange-500", "bg-yellow-500", "bg-green-500", "bg-teal-500", "bg-blue-500", "bg-indigo-500", "bg-purple-500", "bg-pink-500"];
  let hash = 0;
  for (let i = 0; i < initials.length; i++) {
    hash = initials.charCodeAt(i) + ((hash << 5) - hash);
  }
  const colorClass = colors[Math.abs(hash) % colors.length];
  
  const avatarColor = (msg && msg.sender_avatar_color) || (member && member.avatar_color) || "";
  const safeStyle = /^#[0-9a-fA-F]{6}$/.test(avatarColor)
    ? ` style="background-color: ${avatarColor}"`
    : "";

  return { initials, colorClass, safeStyle, userId:msg?.sender ?? msg?.sender_id };
}

// Helper to look up member role in a group chat
function getGroupMemberRole(senderName) {
  return "Member";
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function sanitizeMarkdownUrl(url) {
  var value = String(url || "").trim();
  return /^(https?:\/\/|mailto:)/i.test(value) ? value : "";
}

function getMarkdownPayload(text) {
  var value = String(text || "");
  var match = value.match(/^\/md(?:[ \t]+|\r?\n|$)/i);
  if (!match) return null;
  return value.slice(match[0].length);
}

function ensureMarkdownPrefix(textarea) {
  if (!textarea) return 0;
  if (getMarkdownPayload(textarea.value) !== null) return 0;
  textarea.value = "/md " + textarea.value;
  return 4;
}

function renderPlainMessageText(text) {
  var lines = String(text || "").split(/\r?\n/).map(function(line) {
    return escapeHtml(line);
  });
  return "<p>" + lines.join("<br>") + "</p>";
}

function renderInlineMarkdown(text) {
  var html = escapeHtml(text);
  var codeTokens = [];

  html = html.replace(/`([^`\n]+)`/g, function(_, code) {
    var token = "\u0000CODE" + codeTokens.length + "\u0000";
    codeTokens.push('<code>' + code + '</code>');
    return token;
  });

  html = html.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/gi, function(_, label, url) {
    var safeUrl = sanitizeMarkdownUrl(url);
    if (!safeUrl) return label;
    return '<a href="' + escapeHtml(safeUrl) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
  });

  html = html
    .replace(/\|\|(.+?)\|\|/gs, '<span class="message-spoiler" tabindex="0">$1</span>')
    .replace(/\*\*(.+?)\*\*/gs, '<strong>$1</strong>')
    .replace(/\+\+(.+?)\+\+/gs, '<u>$1</u>')
    .replace(/~~(.+?)~~/gs, '<s>$1</s>')
    .replace(/(^|[^\*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');

  codeTokens.forEach(function(codeHtml, index) {
    html = html.replace("\u0000CODE" + index + "\u0000", codeHtml);
  });
  return html;
}

function renderCodeBlockMarkdown(code, language) {
  var safeLanguage = String(language || "").trim().replace(/[^a-z0-9_+.#-]/gi, "");
  var languageAttr = safeLanguage ? ' data-language="' + escapeHtml(safeLanguage) + '"' : "";
  return '<pre class="message-code-block"><code' + languageAttr + '>' + escapeHtml(code).replace(/\n$/, "") + '</code></pre>';
}

function splitMarkdownTableRow(line) {
  var value = String(line || "").trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|")) value = value.slice(0, -1);
  return value.split("|").map(function(cell) {
    return cell.trim();
  });
}

function isMarkdownTableSeparator(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(String(line || ""));
}

function renderMarkdownTable(headerLine, separatorLine, bodyLines) {
  var headers = splitMarkdownTableRow(headerLine);
  var alignments = splitMarkdownTableRow(separatorLine).map(function(cell) {
    if (/^:-+:$/.test(cell)) return "center";
    if (/-+:$/.test(cell)) return "right";
    return "";
  });
  var rows = bodyLines.map(splitMarkdownTableRow);
  var html = '<div class="message-table-wrap"><table class="message-markdown-table"><thead><tr>';
  headers.forEach(function(header, index) {
    var alignAttr = alignments[index] ? ' style="text-align: ' + alignments[index] + '"' : "";
    html += '<th' + alignAttr + '>' + renderInlineMarkdown(header) + '</th>';
  });
  html += '</tr></thead><tbody>';
  rows.forEach(function(row) {
    html += '<tr>';
    headers.forEach(function(_, index) {
      var alignAttr = alignments[index] ? ' style="text-align: ' + alignments[index] + '"' : "";
      html += '<td' + alignAttr + '>' + renderInlineMarkdown(row[index] || "") + '</td>';
    });
    html += '</tr>';
  });
  html += '</tbody></table></div>';
  return html;
}

function renderMarkdownList(items, ordered) {
  var tag = ordered ? "ol" : "ul";
  return '<' + tag + ' class="message-markdown-list">' + items.map(function(item) {
    return '<li>' + renderInlineMarkdown(item) + '</li>';
  }).join("") + '</' + tag + '>';
}

function renderToolBlockMarkdown(kind, lines) {
  var isResponse = kind === "response";
  var title = isResponse
    ? (currentLanguage === "zh" ? "工具结果" : "Tool result")
    : (currentLanguage === "zh" ? "工具调用" : "Tool call");
  var language = isResponse ? "json" : "xml";
  return '<details class="message-tool-block"><summary>' + escapeHtml(title) + '</summary>'
    + renderCodeBlockMarkdown(lines.join("\n"), language)
    + '</details>';
}

function renderMessageMarkdown(text) {
  var lines = String(text || "").split(/\r?\n/);
  var html = "";
  var paragraph = [];
  var codeFence = null;
  var codeLines = [];
  var toolBlock = null;
  var toolLines = [];

  function flushParagraph() {
    if (!paragraph.length) return;
    html += '<p>' + paragraph.map(renderInlineMarkdown).join('<br>') + '</p>';
    paragraph = [];
  }

  function flushCodeBlock() {
    if (codeFence === null) return;
    html += renderCodeBlockMarkdown(codeLines.join("\n"), codeFence);
    codeFence = null;
    codeLines = [];
  }

  function flushToolBlock() {
    if (toolBlock === null) return;
    html += renderToolBlockMarkdown(toolBlock, toolLines);
    toolBlock = null;
    toolLines = [];
  }

  for (var i = 0; i < lines.length; i += 1) {
    var line = lines[i];
    var fenceMatch = line.match(/^\s*```([a-z0-9_+.#-]*)\s*$/i);
    if (fenceMatch) {
      if (codeFence !== null) {
        flushCodeBlock();
      } else {
        flushParagraph();
        codeFence = fenceMatch[1] || "";
        codeLines = [];
      }
      continue;
    }
    if (codeFence !== null) {
      codeLines.push(line);
      continue;
    }

    if (toolBlock !== null) {
      var closeTag = toolBlock === "response" ? "</function_response>" : "</function_calls>";
      if (line.trim() === closeTag) {
        flushToolBlock();
      } else {
        toolLines.push(line);
      }
      continue;
    }

    if (line.trim() === "<function_calls>" || line.trim() === "<function_response>") {
      flushParagraph();
      toolBlock = line.trim() === "<function_response>" ? "response" : "call";
      toolLines = [];
      continue;
    }

    if (line.indexOf("|") !== -1 && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1])) {
      flushParagraph();
      var bodyLines = [];
      i += 2;
      while (i < lines.length && lines[i].indexOf("|") !== -1 && lines[i].trim() !== "") {
        bodyLines.push(lines[i]);
        i += 1;
      }
      i -= 1;
      html += renderMarkdownTable(line, lines[i - bodyLines.length], bodyLines);
      continue;
    }

    var headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      flushParagraph();
      html += '<h' + headingMatch[1].length + '>' + renderInlineMarkdown(headingMatch[2]) + '</h' + headingMatch[1].length + '>';
      continue;
    }

    if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
      flushParagraph();
      html += '<hr class="message-markdown-rule">';
      continue;
    }

    var listMatch = line.match(/^\s*([-*+])\s+(.+)$/);
    var orderedMatch = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (listMatch || orderedMatch) {
      flushParagraph();
      var ordered = Boolean(orderedMatch);
      var items = [];
      while (i < lines.length) {
        var current = lines[i];
        var currentMatch = ordered
          ? current.match(/^\s*\d+[.)]\s+(.+)$/)
          : current.match(/^\s*[-*+]\s+(.+)$/);
        if (!currentMatch) break;
        items.push(currentMatch[1]);
        i += 1;
      }
      i -= 1;
      html += renderMarkdownList(items, ordered);
      continue;
    }
    if (/^\s*&gt;/.test(escapeHtml(line))) {
      flushParagraph();
      html += '<blockquote>' + renderInlineMarkdown(line.replace(/^\s*>\s?/, "")) + '</blockquote>';
      continue;
    }
    if (line.trim() === "") {
      flushParagraph();
      continue;
    }
    paragraph.push(line);
  }
  flushCodeBlock();
  flushToolBlock();
  flushParagraph();
  return html || "<p></p>";
}

function renderMessageContent(text) {
  var markdownPayload = getMarkdownPayload(text);
  if (markdownPayload === null) {
    return renderPlainMessageText(text);
  }
  return renderMessageMarkdown(markdownPayload);
}

function findLoadedMessageById(messageId) {
  if (messageId === null || messageId === undefined || messageId === "") return null;
  return messages.find(function(candidate) {
    return String(candidate.id) === String(messageId);
  }) || null;
}

function getReplySenderName(replyMsg, conv) {
  if (!replyMsg) return "";
  if (replyMsg.isSelf) {
    return currentUserProfile.username || (currentLanguage === "zh" ? "我" : "You");
  }
  return getMessageSenderName(replyMsg, conv);
}

function getReplyPreviewHtml(replyMsg) {
  if (!replyMsg) return "";
  const text = getMessageReplyPreviewText(replyMsg);
  const preview = text.length > 120 ? text.slice(0, 120) + "..." : text;
  return renderInlineMarkdown(preview || (currentLanguage === "zh" ? "消息" : "Message"));
}

function renderInlineReplyQuote(msg, conv) {
  const replyId = msg && (msg.reply_to_message_id || msg.reply_to);
  const replyMsg = findLoadedMessageById(replyId);
  if (!replyMsg) return "";
  return '<button type="button" class="message-reply-quote" data-reply-message-id="' + escapeHtml(replyMsg.id) + '">'
    + '<span class="message-reply-sender">' + escapeHtml(getReplySenderName(replyMsg, conv)) + '</span>'
    + '<span class="message-reply-preview">' + getReplyPreviewHtml(replyMsg) + '</span>'
    + '</button>';
}

function getChatTextarea() {
  return document.getElementById("chat-input-textarea");
}

function textHasMarkdownSyntax(text) {
  return /(\*\*[^*]+\*\*|\*[^*\n]+\*|_[^_\n]+_|\+\+[^+]+\+\+|~~[^~]+~~|`[^`]+`|\|\|[^|]+\|\||^\s*>|\[[^\]]+\]\((https?:\/\/|mailto:))/m.test(String(text || ""));
}

function updateMarkdownPreview() {
  var textarea = getChatTextarea();
  var preview = document.getElementById("chat-markdown-preview");
  if (!textarea || !preview) return;

  var value = textarea.value || "";
  var markdownPayload = getMarkdownPayload(value);
  if (markdownPayload === null || !markdownPayload.trim()) {
    preview.classList.add("hidden");
    preview.innerHTML = "";
    return;
  }

  preview.innerHTML = renderMessageMarkdown(markdownPayload);
  preview.classList.remove("hidden");
}

function wrapTextareaSelection(format) {
  var textarea = getChatTextarea();
  if (!textarea || textarea.disabled) return;

  var originalStart = textarea.selectionStart || 0;
  var originalEnd = textarea.selectionEnd || 0;
  var prefixOffset = ensureMarkdownPrefix(textarea);
  var start = originalStart + prefixOffset;
  var end = originalEnd + prefixOffset;
  if (prefixOffset) {
    textarea.setSelectionRange(start, end);
  }
  var selected = textarea.value.slice(start, end);
  var hasSelection = end > start;
  var fallback = selected || (format === "link" ? "link text" : "text");
  var before = "";
  var after = "";
  var replacement = fallback;

  if (format === "bold") {
    before = "**"; after = "**";
  } else if (format === "italic") {
    before = "*"; after = "*";
  } else if (format === "underline") {
    before = "++"; after = "++";
  } else if (format === "strike") {
    before = "~~"; after = "~~";
  } else if (format === "code") {
    before = "`"; after = "`";
    replacement = fallback.replace(/\n/g, " ");
  } else if (format === "spoiler") {
    before = "||"; after = "||";
  } else if (format === "quote") {
    replacement = fallback.split(/\r?\n/).map(function(line) {
      return "> " + line;
    }).join("\n");
  } else if (format === "link") {
    var currentUrl = /^https?:\/\//i.test(selected) ? selected : "https://";
    var url = window.prompt(currentLanguage === "zh" ? "输入链接地址" : "Enter link URL", currentUrl);
    if (!url) return;
    url = sanitizeMarkdownUrl(url);
    if (!url) {
      window.showToast(currentLanguage === "zh" ? "链接必须以 http、https 或 mailto 开头" : "Links must start with http, https, or mailto.");
      return;
    }
    replacement = "[" + fallback + "](" + url + ")";
  }

  if (format !== "quote" && format !== "link") {
    replacement = before + replacement + after;
  }

  textarea.setRangeText(replacement, start, end, "end");
  var selectionStart = format === "link" || format === "quote" ? start : start + before.length;
  var selectionEnd = format === "link" || format === "quote"
    ? start + replacement.length
    : selectionStart + fallback.length;
  textarea.focus();
  if (hasSelection && format !== "link" && format !== "quote") {
    textarea.setSelectionRange(selectionStart, selectionEnd);
  }
  adjustTextareaHeight(textarea);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  updateMarkdownPreview();
  updateFormatToolbarVisibility();
}

function updateFormatToolbarVisibility() {
  var toolbar = document.getElementById("chat-format-toolbar");
  var textarea = getChatTextarea();
  if (!toolbar || !textarea) return;
  var hasSelection = document.activeElement === textarea && textarea.selectionEnd > textarea.selectionStart;
  toolbar.classList.toggle("hidden", !hasSelection);
}

function setupFormatToolbar() {
  var toolbar = document.getElementById("chat-format-toolbar");
  var textarea = getChatTextarea();
  if (!toolbar || !textarea || toolbar.dataset.bound === "true") return;
  toolbar.dataset.bound = "true";

  toolbar.addEventListener("mousedown", function(event) {
    event.preventDefault();
  });
  toolbar.addEventListener("click", function(event) {
    var button = event.target.closest("[data-format]");
    if (!button) return;
    wrapTextareaSelection(button.dataset.format);
  });
  ["select", "keyup", "mouseup", "focus", "input"].forEach(function(eventName) {
    textarea.addEventListener(eventName, updateFormatToolbarVisibility);
  });
  textarea.addEventListener("input", updateMarkdownPreview);
  textarea.addEventListener("blur", function() {
    setTimeout(updateFormatToolbarVisibility, 120);
  });
  updateMarkdownPreview();
}

function getTransferFiles(dataTransfer) {
  if (!dataTransfer) return [];
  if (dataTransfer.files && dataTransfer.files.length) {
    return Array.from(dataTransfer.files).filter(Boolean);
  }
  if (!dataTransfer.items || !dataTransfer.items.length) return [];
  return Array.from(dataTransfer.items)
    .filter(function(item) { return item && item.kind === "file"; })
    .map(function(item) { return item.getAsFile(); })
    .filter(Boolean);
}

function transferHasFiles(dataTransfer) {
  if (!dataTransfer) return false;
  if (dataTransfer.files && dataTransfer.files.length) return true;
  return Array.from(dataTransfer.items || []).some(function(item) {
    return item && item.kind === "file";
  });
}

async function sendComposerFiles(files) {
  var fileList = Array.from(files || []).filter(Boolean);
  if (!fileList.length) return false;

  if (!activeChatId) {
    window.showToast && window.showToast('Please select a conversation first.');
    return false;
  }

  if (!e2eeKeyReady) {
    var recovered = await recoverE2EEKeyForSending();
    if (!recovered) {
      window.showToast && window.showToast(e2eeKeyError || 'Local encryption key is unavailable.');
      return false;
    }
  }

  if (!window.iChatFileTransfer || typeof window.iChatFileTransfer.sendSelectedFiles !== "function") {
    window.showToast && window.showToast('File transfer is not ready yet.');
    return false;
  }

  var conv = conversationsById[activeChatId];
  var convType = conv ? conv.type : 'single';
  await window.iChatFileTransfer.sendSelectedFiles(fileList, activeChatId, convType, 'file', {
    promoteImages: false,
    showImageModal: false,
  });
  return true;
}

function setupComposerFileDropAndPaste(chatInput) {
  if (!chatInput || chatInput.dataset.fileDropPasteBound === "true") return;
  chatInput.dataset.fileDropPasteBound = "true";

  var composer = chatInput.closest(".chat-input-capsule") || chatInput;

  chatInput.addEventListener("paste", function(event) {
    var files = getTransferFiles(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    sendComposerFiles(files);
  });

  ["dragenter", "dragover"].forEach(function(eventName) {
    composer.addEventListener(eventName, function(event) {
      if (!transferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      composer.classList.add("is-file-drag-over");
    });
  });

  composer.addEventListener("dragleave", function(event) {
    if (event.relatedTarget && composer.contains(event.relatedTarget)) return;
    composer.classList.remove("is-file-drag-over");
  });

  composer.addEventListener("drop", function(event) {
    var files = getTransferFiles(event.dataTransfer);
    composer.classList.remove("is-file-drag-over");
    if (!files.length) return;
    event.preventDefault();
    sendComposerFiles(files);
  });
}

// 8. Create Message Bubble DOM Node

// 9. Encrypt & Send Message

// Helper: Handle Unread Message Badge increment

// 11. Add Contact Modal Logic

// 12. Create Group Modal Logic

// Populate contact list inside the Create Group modal

// ============================================================================
// Message sending
// ============================================================================

function recipientKeyChangedLabel() {
  return _t4(
    'A recipient changed their encryption key. Verify the new fingerprint and send again.',
    '接收方已更换加密密钥，请验证新指纹后重新发送。',
    '接收方已更換加密金鑰，請驗證新指紋後重新傳送。',
    '受信者の暗号鍵が変更されました。新しい指紋を確認してから再送してください。'
  );
}

function restoreRejectedDraft(conversationId, text) {
  if (!text || getConversationDraft(conversationId)) return;
  const textarea = Number(conversationId) === Number(activeChatId) ? document.getElementById('chat-input-textarea') : null;
  if (textarea && textarea.value) return;
  setConversationDraft(conversationId, text);
  if (textarea) {
    textarea.value = text;
    adjustTextareaHeight(textarea);
    updateMarkdownPreview();
  }
}

async function sendMessage() {
  const target = activeChatId;
  if (!e2eeKeyReady) {
    const recovered = await recoverE2EEKeyForSending();
    if (!recovered) {
      window.showToast(e2eeKeyError || 'Local encryption key is unavailable.');
      return;
    }
  }

  const textarea = document.getElementById("chat-input-textarea");
  if (!textarea || textarea.readOnly || target !== activeChatId ||
      textarea.draftOwner !== activeChatId) return;
  const text = textarea.value.trim();
  if (!text) return;

  const conv = conversationsById[activeChatId];
  if (!conv) return;

  const time = formatClockTime();
  const clientMsgId = `client-${Date.now()}-${Math.random().toString(16).slice(2)}`;

  // Capture reply info before clearing
  const replyInfo = replyToMessage;
  if (replyToMessage) {
    // Clear reply state
    replyToMessage = null;
    if (typeof MessageActions !== 'undefined' && MessageActions.cancelReply) {
      MessageActions.cancelReply();
    } else {
      var banner = document.getElementById('reply-quote-banner');
      if (banner) banner.style.display = 'none';
    }
  }

  // Optimistic render
  const tempMsg = {
    id: clientMsgId,
    text: text,
    created_at: new Date().toISOString(),
    time: time,
    isSelf: true,
    status: "sending",
    reply_to: replyInfo ? replyInfo.id : null,
  };
  messages.push(tempMsg);
  appendMessageElement(tempMsg);
  scrollToBottom();
  clearConversationDraft(conv.id);
  updateSidebarPreview(conv, text, time, myUserId, clientMsgId, tempMsg.created_at);

  textarea.value = "";
  adjustTextareaHeight(textarea);
  updateMarkdownPreview();

  try {
    const auth = window.iChatAuthenticatedE2EE;
    const buildEnvelope = async ({ requireV3 }) => {
      // ── Encrypt ──────────────────────────────────────────────
      let wsEvent, wsData;
      const replyToMessageId = tempMsg.reply_to == null ? null : Number(tempMsg.reply_to);
      const binding = { clientMessageId: clientMsgId, replyToMessageId, requireV3 };

      if (conv.type === "group") {
        if (!window.iChatGroupE2EE || !window.iChatGroupE2EE.encryptGroupMessage) {
          throw new Error("Group E2EE module is not loaded.");
        }
        const memberIds = await fetchGroupMemberIds(conv.id);
        const result = await encryptGroupMessageWithTrustRetry({
          plaintext: text,
          conv,
          membershipVersion: conv.membership_version || window.activeMembershipVersion || 1,
          memberIds, ...binding,
        });
        wsEvent = "message.group.send";
        wsData = result.algorithm === auth?.v3Algorithm ? result : {
          group_id: conv.id,
          membership_version: result.membership_version,
          sender_key_version: result.sender_key_version,
          message_type: "text",
          algorithm: result.algorithm,
          client_message_id: clientMsgId,
          recipients: result.recipients,
          sender_copy: result.sender_copy || undefined,
          reply_to_message_id: tempMsg.reply_to || undefined
        };
      } else {
        if (!window.iChatPrivateE2EE || !window.iChatPrivateE2EE.encryptPrivateMessage || !conv.peer_id) {
          throw new Error("Private E2EE module or peer information is missing.");
        }
        const result = await encryptPrivateMessageWithTrustRetry({ text, conv, ...binding });
        wsEvent = "message.single.send";
        wsData = result.algorithm === auth?.v3Algorithm ? result : {
          conversation_id: conv.id,
          receiver_id: conv.peer_id,
          ciphertext: result.ciphertext,
          nonce: result.nonce,
          auth_tag: result.auth_tag,
          sender_ephemeral_public_key: result.sender_ephemeral_public_key,
          sender_copy: result.sender_copy,
          algorithm: result.algorithm,
          sender_key_version: result.sender_key_version,
          receiver_key_version: result.receiver_key_version,
          client_message_id: clientMsgId,
          message_type: "text",
          reply_to_message_id: tempMsg.reply_to || undefined,
        };
      }
      return { event: wsEvent, request_id: clientMsgId, data: wsData };
    };
    const httpUrl = `/api/conversations/${conv.id}/messages/${conv.type === 'group' ? 'send-group' : 'send'}/`;
    const sendHttp = envelope => apiFetch(httpUrl, { method: "POST", body: JSON.stringify(envelope.data) });
    const retrySend = async rejection => {
      const entry = chatOutbox.get(clientMsgId);
      const accepted = await auth.retrySend(async options => {
        const envelope = await buildEnvelope(options);
        entry.envelope = envelope;
        entry.retryable = true;
        chatOutbox.track(clientMsgId, envelope);
        await chatOutbox.flush(clientMsgId);
        try {
          return await sendHttp(envelope);
        } catch (cause) {
          const retryable = (!cause.code && cause.status === undefined) || cause.code === 'storage_unavailable';
          chatOutbox.failed(clientMsgId, cause.message, retryable);
          throw cause;
        }
      }, rejection);
      handleMessageAccepted({ data: accepted });
    };

    // ── Send: WebSocket first, HTTP fallback ──────────────────
    // T20 review: the envelope enters the OUTBOX BEFORE any transport is
    // attempted - an offline send must survive for same-ID resend after
    // reconnect (previously only the ws-ok path was tracked, so offline
    // sends vanished when the HTTP fallback also failed).
    const envelope = auth?.retrySend ? await auth.retrySend(buildEnvelope) : await buildEnvelope({});
    chatOutbox.track(clientMsgId, envelope, {
      conversationId: conv.id,
      conversationType: conv.type,
    });
    // T34 crash durability: commit the encrypted envelope to the IndexedDB
    // journal (best-effort, bounded) BEFORE any transport is attempted, so a
    // crash after enqueue cannot lose the message even when the localStorage
    // disk flush is delayed.
    await chatOutbox.flush(clientMsgId);
    pendingOutgoingMessages[clientMsgId] = {
      conversationId: conv.id,
      conversationType: conv.type,
      text,
      retrySend
    };

    let accepted;
    const wsOk = wsClient && wsClient.sendPayload && wsClient.sendPayload(envelope);
    if (wsOk) {
      chatOutbox.armAck(clientMsgId);
      // WebSocket accepted — response arrives async via handleMessageAccepted
      return;
    }

    // WebSocket unavailable — fall back to HTTP
    logToCryptoConsole("[Send] WebSocket unavailable, falling back to HTTP");
    try {
      accepted = await sendHttp(envelope);
    } catch (cause) {
      if (!auth?.canRetrySend?.(cause)) {
        chatOutbox.failed(clientMsgId, cause.message, !cause.status || cause.status >= 500);
        throw cause;
      }
      chatOutbox.failed(clientMsgId, cause.message, false);
      await retrySend(cause);
      return;
    }
    chatOutbox.accepted(clientMsgId);
    handleMessageAccepted({ data: accepted });
  } catch (err) {
    if (['sent', 'delivered', 'read'].includes(chatOutbox?.get(clientMsgId)?.status)) return;
    if (err.code === 'recipient_key_changed' || err.code === 'v3_send_paused' ||
        err.code === 'unverified_upgrade' || window.iChatAuthenticatedE2EE?.canRetrySend?.(err)) {
      delete pendingOutgoingMessages[clientMsgId];
      chatOutbox.failed(clientMsgId, err.message, false);
      restoreRejectedDraft(conv.id, text);
    }
    if (err.code === 'peer_key_changed' || !chatOutbox.get(clientMsgId)) restoreRejectedDraft(conv.id, text);
    console.error("Send failed:", err);
    logToCryptoConsole("[Send Error] " + err.message);
    if (err.code === 'v3_send_paused') showV3SendPausedNotice();
    else window.showToast(err.message || "Send failed.");
    const idx = messages.findIndex(m => m.id === clientMsgId);
    if (idx >= 0) { messages[idx].status = "failed"; patchMessageStatusInPlace(messages[idx]); }
  }
}

// ============================================================================
// Add contact
// ============================================================================

async function handleAddContact(username) {
  try {
    const resp = await apiFetch("/contacts/search/?q=" + encodeURIComponent(username));
    const results = resp.results || [];
    const target = results.find(r => r.username === username || String(r.id) === username);
    if (!target) {
      window.showToast(currentLanguage === "zh" ? "未找到该用户" : "User not found");
      return;
    }

    if (target.is_contact) {
      const data = await apiFetch("/api/conversations/create/", {
        method: "POST",
        body: JSON.stringify({ peer_id: target.user_id || target.id })
      });
      logToCryptoConsole("[Contact] Conversation ready: " + data.conversation_id);
      await fetchConversations();
      if (data.conversation_id) {
        selectChat(data.conversation_id.toString());
      }
      window.showToast(currentLanguage === "zh" ? "会话已创建" : "Conversation ready");
      return;
    }

    if (target.has_pending_out) {
      window.showToast(currentLanguage === "zh" ? "好友请求已发送" : "Friend request already sent");
      return;
    }

    if (target.has_pending_in) {
      window.location.href = "/contacts/";
      return;
    }

    const formData = new URLSearchParams();
    formData.set("username", target.username);
    formData.set("user_id", String(target.id));
    const requestResp = await fetch("/contacts/request/send/", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-CSRFToken": getCookie("csrftoken")
      },
      body: formData.toString()
    });
    if (!requestResp.ok) {
      throw new Error("Friend request failed (" + requestResp.status + ")");
    }
    window.showToast(currentLanguage === "zh" ? "好友请求已发送" : "Friend request sent");
  } catch (err) {
    console.error("Add contact failed:", err);
    logToCryptoConsole("[Contact Error] " + err.message);
    window.showToast(currentLanguage === "zh" ? "添加联系人失败" : "Could not add contact");
  }
}

// ============================================================================
// Create group (Sidebar Redesign)
// ============================================================================

let selectedGroupAvatarBase64 = "";
let selectedMemberIds = new Set();
let groupDraftId = "";
let groupSelectionRevision = 0;
let groupReadyFile;
let groupSubmitSnapshot = null;
let groupSubmitInFlight = false;
let groupSubmitUnknown = false;

function newGroupDraftId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  return Array.from(b, (n, i) => ([4,6,8,10].includes(i) ? '-' : '') + n.toString(16).padStart(2,'0')).join('');
}

function setGroupDraftEditingLocked(locked) {
  const nameInput = document.getElementById("group-create-name-input");
  if (nameInput) nameInput.disabled = !!locked;
  document.querySelectorAll(".group-member-checkbox-custom").forEach(cb => {
    cb.disabled = !!locked;
  });
  document.querySelectorAll(".group-add-member-item").forEach(row => {
    row.classList.toggle("pointer-events-none", !!locked);
  });
  const avatarInput = document.getElementById("group-avatar-file-input");
  if (avatarInput) avatarInput.disabled = !!locked;
}

function resetGroupCreationFlow() {
  groupDraftGeneration++;
  groupDraftId = '';
  groupDraftReady = null;
  groupSelectionRevision++;
  groupSubmitSnapshot = null;
  groupSubmitInFlight = false;
  groupSubmitUnknown = false;
  setGroupDraftEditingLocked(false);
  clearGroupAvatar();
  const submit = document.getElementById('group-create-submit-btn');
  if (submit) submit.disabled = false;
  selectedMemberIds.clear();
  
  const searchInput = document.getElementById("group-add-search-input");
  if (searchInput) searchInput.value = "";
  
  const checkboxes = document.querySelectorAll(".group-member-checkbox-custom");
  checkboxes.forEach(cb => {
    cb.checked = false;
    const row = cb.closest(".group-add-member-item");
    if (row) row.classList.remove("bg-bgSearch/40");
  });
  
  const listCard = document.getElementById("group-add-members-list-card");
  if (listCard) listCard.classList.remove("hidden");
  const emptyState = document.getElementById("group-add-empty-state");
  if (emptyState) emptyState.classList.add("hidden");
  
  const nameInput = document.getElementById("group-create-name-input");
  if (nameInput) nameInput.value = "";
  
  filterGroupAddMembers("");
  updateGroupMemberCount();
}

function filterGroupAddMembers(query) {
  const trimmed = (query || "").toLowerCase().trim();
  const items = document.querySelectorAll(".group-add-member-item");
  let visibleCount = 0;
  
  items.forEach(item => {
    const username = (item.getAttribute("data-username") || "").toLowerCase();
    const nickname = (item.getAttribute("data-nickname") || "").toLowerCase();
    if (!trimmed || username.includes(trimmed) || nickname.includes(trimmed)) {
      item.classList.remove("hidden");
      visibleCount++;
    } else {
      item.classList.add("hidden");
    }
  });
  
  const listCard = document.getElementById("group-add-members-list-card");
  const emptyState = document.getElementById("group-add-empty-state");
  
  if (visibleCount === 0 && trimmed.length >= 2) {
    fetch('/contacts/search/?q=' + encodeURIComponent(trimmed))
      .then(r => r.json())
      .then(data => {
        if (data.results && data.results.length > 0) {
          if (emptyState) emptyState.classList.add("hidden");
          if (listCard) listCard.classList.remove("hidden");
          
          data.results.forEach(user => {
            let existing = document.querySelector(`.group-add-member-item[data-user-id="${user.id}"]`);
            if (!existing) {
              const row = document.createElement("div");
              row.className = "settings-template-row group-add-member-item cursor-pointer";
              row.setAttribute("data-user-id", user.id);
              row.setAttribute("data-username", user.username);
              row.setAttribute("data-nickname", user.nickname || "");
              
              const isChecked = selectedMemberIds.has(String(user.id)) ? "checked" : "";
              const initials = user.username.slice(0, 1).toUpperCase();
              
              row.innerHTML = `
                <div class="flex items-center justify-center group-member-checkbox-wrap">
                  <input type="checkbox" class="group-member-checkbox-custom w-5 h-5 rounded border-borderColor text-brand-light focus:ring-brand-light bg-transparent" value="${escapeHtml(user.id)}" ${isChecked}>
                </div>
                <div class="w-10 h-10 rounded-full text-white flex items-center justify-center font-bold text-sm bg-brand-light flex-shrink-0 overflow-hidden">
                  <span>${escapeHtml(initials)}</span>
                </div>
                <div class="settings-template-row-main">
                  <span class="settings-template-row-title">${escapeHtml(user.nickname || user.username)}</span>
                  <span class="settings-template-row-subtitle">${user.user_type === 'agent' ? '智能代理' : (user.user_type === 'bot' ? '机器人' : (user.username.toLowerCase().endsWith('bot') ? '机器人' : '未添加联系人'))}</span>
                </div>
              `;
              const checkboxWrap = row.querySelector(".group-member-checkbox-wrap");
              if (checkboxWrap) {
                checkboxWrap.addEventListener("click", (ev) => ev.stopPropagation());
              }
              const checkboxInput = row.querySelector(".group-member-checkbox-custom");
              if (checkboxInput) {
                checkboxInput.addEventListener("click", () => updateGroupMemberCount());
              }
              row.onclick = () => toggleGroupMemberSelection(row, user.id);
              if (listCard) listCard.appendChild(row);
            }
          });
        } else {
          if (listCard && listCard.children.length === 0) listCard.classList.add("hidden");
          if (emptyState) emptyState.classList.remove("hidden");
        }
      });
  } else {
    if (visibleCount === 0) {
      if (listCard) listCard.classList.add("hidden");
      if (emptyState) emptyState.classList.remove("hidden");
    } else {
      if (listCard) listCard.classList.remove("hidden");
      if (emptyState) emptyState.classList.add("hidden");
    }
  }
}

function toggleGroupMemberSelection(rowEl, userId) {
  if (groupSubmitInFlight || groupSubmitUnknown) return;
  const cb = rowEl.querySelector(".group-member-checkbox-custom");
  if (cb) {
    cb.checked = !cb.checked;
    if (cb.checked) {
      rowEl.classList.add("bg-bgSearch/40");
      selectedMemberIds.add(String(userId));
    } else {
      rowEl.classList.remove("bg-bgSearch/40");
      selectedMemberIds.delete(String(userId));
    }
    updateGroupMemberCount();
    groupSelectionRevision++;
  }
}

function updateGroupMemberCount() {
  if (groupSubmitInFlight || groupSubmitUnknown) return;
  const checkboxes = document.querySelectorAll(".group-member-checkbox-custom");
  checkboxes.forEach(cb => {
    const row = cb.closest(".group-add-member-item");
    if (cb.checked) {
      selectedMemberIds.add(String(cb.value));
      if (row) row.classList.add("bg-bgSearch/40");
    } else {
      selectedMemberIds.delete(String(cb.value));
      if (row) row.classList.remove("bg-bgSearch/40");
    }
  });

  groupSelectionRevision++;
  const nextBtn = document.getElementById("group-add-next-btn");
  if (nextBtn) {
    if (selectedMemberIds.size > 0) {
      nextBtn.classList.remove("opacity-50", "pointer-events-none");
    } else {
      nextBtn.classList.add("opacity-50", "pointer-events-none");
    }
  }
}

function goToGroupCreateFinalStep() {
  if (selectedMemberIds.size === 0) {
    window.showToast(_t4("Please select at least one member", "请选择至少一位成员", "請選擇至少一位成員", "メンバーを少なくとも1人選択してください"));
    return;
  }
  
  navigateSidebar('group-create-final');
  
  const countEl = document.getElementById("group-create-members-count");
  if (countEl) countEl.textContent = _t4(selectedMemberIds.size + " people", selectedMemberIds.size + " 人", selectedMemberIds.size + " 人", selectedMemberIds.size + " 人");
  
  const listEl = document.getElementById("group-create-selected-list");
  if (listEl) {
    listEl.innerHTML = "";
    selectedMemberIds.forEach(uid => {
      const row = document.querySelector(`.group-add-member-item[data-user-id="${uid}"]`);
      if (row) {
        const title = row.querySelector(".settings-template-row-title").textContent.trim();
        const avatarHtml = escapeHtml(title.slice(0, 2).toUpperCase());
        
        const item = document.createElement("div");
        item.className = "settings-template-row py-2";
        item.innerHTML = `
          <div${peerAvatarAttr(uid)} class="w-8 h-8 rounded-full text-white flex items-center justify-center font-bold text-xs flex-shrink-0 overflow-hidden bg-brand-light">
            ${avatarHtml}
          </div>
          <div class="settings-template-row-main">
            <span class="settings-template-row-title text-sm">${escapeHtml(title)}</span>
          </div>
          <button class="p-1 rounded-full text-textSecondary hover:text-red-500 transition-colors" data-ichat-onclick="removeSelectedMemberStep2('${escapeHtml(uid)}')">
            <i data-lucide="x" class="w-4 h-4"></i>
          </button>
        `;
        listEl.appendChild(item);
      }
    });
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }
}

function removeSelectedMemberStep2(uid) {
  if (groupSubmitInFlight || groupSubmitUnknown) return;
  selectedMemberIds.delete(String(uid));
  
  const cb = document.querySelector(`.group-member-checkbox-custom[value="${uid}"]`);
  if (cb) cb.checked = false;
  
  const row = document.querySelector(`.group-add-member-item[data-user-id="${uid}"]`);
  if (row) row.classList.remove("bg-bgSearch/40");
  
  goToGroupCreateFinalStep();
  if (selectedMemberIds.size === 0) {
    navigateSidebar('group-add-members');
  }
}

// Keep the draft file, preview and serializable value under one owner.
let groupDraftGeneration = 0;
let groupAvatarReader = null;
let groupAvatarFailed = false;

let groupSessionLeaving = false;
let groupSessionEnded = false;
window.addEventListener('ichat:session-leaving', () => {
  groupSessionLeaving = true;
  groupPageEpoch++;
});
window.addEventListener('ichat:session-kept', () => {
  groupSessionLeaving = false;
});
window.addEventListener('ichat:session-ended', () => {
  groupSessionEnded = true;
  groupPageEpoch++;
  resetGroupCreationFlow();
});

// A sidebar transition (including Back to member selection) keeps this draft.
// A document leaving the page must not let an old reader publish after restore.
window.addEventListener('beforeunload', event => {
  if (hasActiveGroupDraft() && !groupSubmitInFlight) {
    event.preventDefault();
    event.returnValue = '';
  }
});
window.addEventListener('pagehide', () => {
  groupPageEpoch++;
  const reader = groupAvatarReader;
  groupAvatarReader = null;
  if (reader) reader.abort();
});
window.addEventListener('ichat:profile-restored', () => {
  if (!isProfileOwnerCurrent()) return;
  const input = document.getElementById('group-avatar-file-input');
  if (input?.files.length && !selectedGroupAvatarBase64 && !groupAvatarReader) previewGroupAvatar(input);
  if (!input?.files.length && selectedGroupAvatarBase64) {
    clearGroupAvatar();
    groupAvatarFailed = true;
  }
});

function hasActiveGroupDraft() {
  return !!(selectedMemberIds.size || groupAvatarReader || selectedGroupAvatarBase64 ||
    document.getElementById('group-avatar-file-input')?.files?.length ||
    document.getElementById('group-create-name-input')?.value.trim());
}

function clearGroupAvatar() {
  groupReadyFile = undefined;
  const reader = groupAvatarReader;
  groupAvatarReader = null;
  if (reader) reader.abort();
  selectedGroupAvatarBase64 = '';
  groupAvatarFailed = false;
  const preview = document.getElementById('group-avatar-preview');
  if (preview) {
    preview.removeAttribute('src');
    preview.classList.add('hidden');
  }
  document.getElementById('group-avatar-placeholder')?.classList.remove('hidden');
  const input = document.getElementById('group-avatar-file-input');
  if (input) input.value = '';
}

function previewGroupAvatar(input) {
  if (groupSubmitInFlight || groupSubmitUnknown) return;
  if (input !== document.getElementById('group-avatar-file-input')) return;
  const file = input.files?.[0];
  if (!file) {
    const lost = !!(groupReadyFile || groupAvatarReader || groupAvatarFailed);
    clearGroupAvatar();
    groupAvatarFailed = lost;
    return;
  }
  groupSelectionRevision++;
  groupReadyFile = undefined;
  const draft = groupDraftGeneration;
  const previous = groupAvatarReader;
  const reader = new FileReader();
  groupAvatarReader = reader;
  if (previous) previous.abort();
  selectedGroupAvatarBase64 = '';
  groupAvatarFailed = false;
  const preview = document.getElementById('group-avatar-preview');
  const placeholder = document.getElementById('group-avatar-placeholder');
  preview.classList.add('hidden');
  preview.removeAttribute('src');
  placeholder.classList.remove('hidden');

  function current() {
    return reader === groupAvatarReader && draft === groupDraftGeneration &&
      input.isConnected && input.files[0] === file && preview.isConnected && placeholder.isConnected &&
      isProfileOwnerCurrent();
  }
  function fail() {
    if (!current()) return;
    clearGroupAvatar();
    groupAvatarFailed = true;
    window.showToast(_t4('Select the group photo again', '请重新选择群头像', '請重新選擇群組頭像', 'グループ画像を選び直してください'));
  }
  reader.onerror = reader.onabort = fail;
  reader.onload = function() {
    if (!current()) return;
    if (!reader.result) return fail();
    groupReadyFile = file;
    selectedGroupAvatarBase64 = reader.result;
    preview.src = reader.result;
    preview.classList.remove('hidden');
    placeholder.classList.add('hidden');
    groupAvatarReader = null;
  };
  try {
    reader.readAsDataURL(file);
  } catch {
    fail();
  }
}

// A document proof is issued at page render. Never refresh it from another login.
let groupPageEpoch = 0;
let groupSwitchPending = false;
const groupLoginCookie = getCookie('csrftoken');

function groupLoginCurrent() {
  // Login rotates CSRF even if the replacement account has the same user ID.
  // This is a late-response guard only. The server checks the actual session.
  return !groupSessionEnded && !groupSessionLeaving && !groupSwitchPending && !!groupLoginCookie && groupLoginCookie === getCookie('csrftoken') &&
    isProfileOwnerCurrent();
}
let groupDraftReady = null;

async function groupRequest(snapshot, action) {
  const headers = {
    'X-CSRFToken': getCookie('csrftoken'),
    'X-Group-Document': groupDocument,
    "X-Group-Draft": snapshot.draftId,
    "X-Group-Submit": snapshot.submitId,
    ...window.iChatAuthenticatedE2EE?.capabilityHeaders
  };
  if (!action) headers['Content-Type'] = 'application/json';
  const response = await fetch(action ? '/api/groups/commands/' : '/api/groups/', {
    method: 'POST', headers, cache: 'no-store', redirect: 'error', mode: 'same-origin',
    body: action ? new URLSearchParams({action}) : snapshot.body,
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json();
  if (!response.ok || data.command !== snapshot.draftId) {
    throw Object.assign(new Error('Group command rejected'), {status:response.status, code:data.error});
  }
  return data;
}

function bindGroupDraft() {
  groupDraftId = newGroupDraftId();
  const draftId = groupDraftId;
  groupDraftReady = groupRequest({draftId, submitId:draftId}, 'begin').catch(() => null);
}

function groupSnapshotCurrent(snapshot) {
  return snapshot === groupSubmitSnapshot && groupDraftId === snapshot.draftId &&
    snapshot.generation === groupDraftGeneration && groupLoginCurrent();
}

async function submitCreateGroupForm() {
  if (groupSubmitInFlight || !groupLoginCurrent() || lastSidebarView !== 'group-create-final') return;
  const checking = groupSubmitUnknown;
  if (!checking) {
    const input = document.getElementById('group-avatar-file-input');
    if (groupAvatarReader || groupAvatarFailed || input.files[0] !== groupReadyFile ||
        Boolean(groupReadyFile) !== Boolean(selectedGroupAvatarBase64)) {
      window.showToast(_t4('Wait or select the photo again', '请等待读取或重新选择群头像', '請等待讀取或重選群組頭像', '画像を選び直してください'));
      return;
    }
    const name = document.getElementById('group-create-name-input').value.trim();
    if (!name || !selectedMemberIds.size) {
      window.showToast(_t4('Enter a name and select members', '请输入群名并选择成员', '請輸入群名並選擇成員', '名前とメンバーを指定してください'));
      return;
    }
    if (!groupDraftReady) return;
    const snapshot = Object.freeze({
      draftId: groupDraftId, submitId: groupDraftId, generation: groupDraftGeneration,
      ready: groupDraftReady, body: JSON.stringify({
        name, selection: groupSelectionRevision, avatar: selectedGroupAvatarBase64,
        initial_member_ids: Array.from(selectedMemberIds, Number)
      })
    });
    groupSubmitSnapshot = snapshot;
  }
  const snapshot = groupSubmitSnapshot;
  const page = groupPageEpoch;
  const current = () => groupSnapshotCurrent(snapshot) && page === groupPageEpoch &&
    lastSidebarView === 'group-create-final';
  const button = document.getElementById('group-create-submit-btn');
  button.disabled = true;
  groupSubmitInFlight = true;
  setGroupDraftEditingLocked(true);
  try {
    let result;
    if (!checking) {
      let ready = await snapshot.ready;
      if (!current()) return;
      if (!ready) {
        groupDraftReady = groupRequest(snapshot, 'begin').catch(() => null);
        ready = await groupDraftReady;
      }
      if (!current()) return;
      if (ready?.state !== 'pending') {
        window.showToast(_t4('Draft unavailable. Check your login.', '草稿不可用，请核对登录状态', '草稿無法使用，請核對登入狀態', 'ログインを確認してください'));
        return;
      }
      groupSubmitUnknown = true;
      try {
        await groupRequest(snapshot);
      } catch (err) {
        if (!current()) return;
        if (err.status === 400 || (err?.status === 503 && err.code === 'group_avatar_unavailable')) {
          // Definitive validation failures still require a terminal receipt.
          result = await groupRequest(snapshot, 'cancel');
          if (current() && result.state === 'failed' && selectedGroupAvatarBase64) {
            clearGroupAvatar();
            groupAvatarFailed = true;
          }
        }
      }
      if (!current()) return;
    }
    // Check even a successful response under the current cookie before touching the UI.
    result ??= await groupRequest(snapshot, 'status');
    if (!current()) return;
    if (result.state === 'pending') result = await groupRequest(snapshot, 'cancel');
    if (!current()) return;
    if (result.state === 'committed' && result.id) {
      // Never hydrate an unrelated account's full conversation list from a late response.
      fetchConversations.latest = Symbol();
      if (!conversationsById[result.id]) {
        conversationsById[result.id] = result;
        conversations.unshift(result);
      }
      resetGroupCreationFlow();
      navigateSidebar('chat');
      renderChatList();
      selectChat(String(result.id));
      window.showToast(_t4('Group created', '群组已创建', '群組已建立', 'グループを作成しました'));
    } else if (['failed','cancelled','expired'].includes(result.state)) {
      groupSubmitUnknown = false;
      groupSubmitSnapshot = null;
      groupSubmitInFlight = false;
      setGroupDraftEditingLocked(false);
      button.disabled = false;
      bindGroupDraft();
      window.showToast(groupAvatarFailed
        ? _t4('Select the photo again', '请重新选择群头像', '請重新選擇群組頭像', '画像を選び直してください')
        : _t4('Not created. Draft kept.', '未建群，草稿已保留', '未建立群組，已保留下草稿', '未作成です。下書きを保持しました'));
    }
  } catch {
    // Keep the same ID. The next click checks status; it never repeats a POST to create.
  } finally {
    if (groupSubmitSnapshot === snapshot && groupDraftId === snapshot.draftId &&
        isProfileOwnerCurrent() && groupLoginCookie === getCookie('csrftoken')) {
      groupSubmitInFlight = false;
      button.disabled = false;
      setGroupDraftEditingLocked(groupSubmitUnknown);
      if (groupSubmitUnknown && current()) window.showToast(_t4(
        'Click again to check status', '结果待确认，再次点击仅查询状态', '再次點擊僅查詢狀態', '再度押すと状態を確認します'));
    }
  }
}

// ============================================================================
// Group Management Sidebar
// ============================================================================

function getManagedGroupId() {
  return activeGroupManageId || activeChatId;
}

function getManagedGroupConv() {
  const groupId = getManagedGroupId();
  return groupId ? conversationsById[groupId] : null;
}

function getMyGroupManageMember() {
  return groupManageState.members.find(function(member) {
    return Number(member.user_id) === Number(myUserId);
  }) || null;
}

function canManageGroupMembers() {
  const me = getMyGroupManageMember();
  return !!me && (me.role === "owner" || me.role === "admin");
}

function canOwnerManageGroup() {
  const me = getMyGroupManageMember();
  return !!me && me.role === "owner";
}

function getRoleTranslation(role) {
  const normalized = String(role || "member").toLowerCase();
  if (currentLanguage === "zh") {
    if (normalized === "owner") return "群主";
    if (normalized === "admin") return "管理员";
    return "成员";
  }
  if (normalized === "owner") return "Owner";
  if (normalized === "admin") return "Admin";
  return "Member";
}

function groupManageMemberAvatarHtml(member, sizeClass) {
  const classes = sizeClass || "chat-details-member-avatar";
  const color = member && /^#[0-9a-fA-F]{6}$/.test(member.avatar_color || "") ? member.avatar_color : "#5c6bc0";
  const initials = (member && (member.initials || member.display_name || member.username || "?")) || "?";
  return `<div${peerAvatarAttr(member?.user_id)} class="${classes} rounded-full text-white flex items-center justify-center font-bold text-sm flex-shrink-0" style="background-color:${color}">${escapeHtml(String(initials).slice(0, 2).toUpperCase())}</div>`;
}

async function fetchGroupManageState(groupId) {
  const membersData = await apiFetch(`/api/groups/${groupId}/members-advanced/`);
  let announcementData = { announcement: null };
  let inviteCandidatesData = { candidates: [] };
  try {
    announcementData = await apiFetch(`/api/groups/${groupId}/announcement/`);
  } catch (err) {
    console.warn("Failed to load group announcement", err);
  }
  try {
    inviteCandidatesData = await apiFetch(`/api/groups/${groupId}/invite-candidates/`);
  } catch (err) {
    console.warn("Failed to load group invite candidates", err);
  }
  groupManageState.group = membersData;
  groupManageState.members = membersData.members || [];
  groupManageState.pendingInvitations = membersData.pending_invitations || [];
  groupManageState.inviteCandidates = inviteCandidatesData.candidates || [];
  groupManageState.announcement = announcementData.announcement || null;
  groupMembersByConversation[groupId] = {};
  groupManageState.members.forEach(function(member) {
    groupMembersByConversation[groupId][member.user_id] = member;
  });
}

async function navigateToGroupManage(groupId) {
  const conv = conversationsById[groupId || activeChatId];
  if (!conv || conv.type !== "group") {
    window.showToast(currentLanguage === "zh" ? "请选择一个群聊" : "Select a group chat first.");
    return;
  }
  activeGroupManageId = conv.id;
  groupManageState.mode = "manage";
  groupManageState.inviteOpen = false;
  openGroupSubPanel("manage");
  await refreshGroupManageSidebar();
}

function showRightPanelMainView() {
  const mainView = document.getElementById("right-panel-main-view");
  const manageView = document.getElementById("right-panel-group-manage-view");
  const inviteView = document.getElementById("right-panel-group-invite-view");
  if (manageView) manageView.classList.add("hidden");
  if (inviteView) inviteView.classList.add("hidden");
  if (mainView) mainView.classList.remove("hidden");
}

async function openGroupInviteFromDetails(groupId) {
  const conv = conversationsById[groupId || activeChatId];
  if (!conv || conv.type !== "group") {
    window.showToast(currentLanguage === "zh" ? "请选择一个群聊" : "Select a group chat first.");
    return;
  }
  activeGroupManageId = conv.id;
  groupManageState.mode = "invite";
  groupManageState.inviteOpen = true;
  openGroupSubPanel("invite");
  await refreshGroupManageSidebar();
}

function openGroupManagePanel() {
  openGroupSubPanel(groupManageState.mode === "invite" ? "invite" : "manage");
}

function openGroupSubPanel(mode) {
  const mainView = document.getElementById("right-panel-main-view");
  const manageView = document.getElementById("right-panel-group-manage-view");
  const inviteView = document.getElementById("right-panel-group-invite-view");
  const rightPanel = document.getElementById("right-panel");
  if (mainView) mainView.classList.add("hidden");
  if (manageView) manageView.classList.toggle("hidden", mode !== "manage");
  if (inviteView) inviteView.classList.toggle("hidden", mode !== "invite");
  if (rightPanel) rightPanel.classList.remove("collapsed");
}

function closeGroupManagePanel() {
  showRightPanelMainView();
  groupManageState.inviteOpen = false;
  groupManageState.mode = "manage";
  if (activeChatId && conversationsById[activeChatId]) {
    updateDetailsPanelRich(conversationsById[activeChatId]);
  }
}

async function refreshGroupManageSidebar() {
  const groupId = getManagedGroupId();
  if (!groupId) return;
  const isInviteMode = groupManageState.mode === "invite";
  const loading = document.getElementById(isInviteMode ? "group-invite-loading" : "group-manage-loading");
  const loaded = document.getElementById(isInviteMode ? "group-invite-loaded" : "group-manage-loaded");
  if (loading) loading.classList.remove("hidden");
  if (loaded) loaded.classList.add("hidden");
  try {
    await fetchGroupManageState(groupId);
    renderGroupManageSidebar();
    renderGroupInviteSidebar();
  } catch (err) {
    console.error("Failed to load group management panel:", err);
    window.showToast(err.message || (currentLanguage === "zh" ? "加载群管理失败" : "Could not load group management."));
  } finally {
    if (loading) loading.classList.add("hidden");
    if (loaded) loaded.classList.remove("hidden");
  }
}

function renderGroupManageSidebar() {
  const conv = getManagedGroupConv();
  if (!conv) return;
  const group = groupManageState.group || {};
  const members = groupManageState.members || [];
  const me = getMyGroupManageMember();
  const canAdmin = canManageGroupMembers();
  const canOwner = canOwnerManageGroup();
  const panelTitle = document.getElementById("group-manage-panel-title");
  if (panelTitle) panelTitle.textContent = _t4('Group Management', '群组管理', '群組管理', 'グループ管理');

  const avatar = document.getElementById("group-manage-avatar");
  if (avatar) {
    if (conv.avatar_url || group.avatar) {
      avatar.innerHTML = `<img src="${escapeHtml(conv.avatar_url || group.avatar)}" alt="" class="w-full h-full rounded-full object-cover">`;
      avatar.style.backgroundColor = "transparent";
    } else {
      avatar.textContent = conv.initials || String(group.name || conv.name || "G").slice(0, 2).toUpperCase();
      avatar.style.backgroundColor = conv.avatar_color || "#5c6bc0";
    }
    avatar.classList.toggle("cursor-pointer", canOwner);
    avatar.title = canOwner ? _t4("Tap to change group avatar", "点击修改群头像", "點擊修改群頭像", "タップしてグループアバターを変更") : "";
  }

  const name = document.getElementById("group-manage-name");
  if (name) {
    name.textContent = group.name || conv.name || "";
    name.classList.toggle("cursor-pointer", canOwner);
    name.classList.toggle("hover:underline", canOwner);
    name.title = canOwner ? _t4("Tap to edit group name", "点击修改群名称", "點擊修改群名稱", "タップしてグループ名を編集") : "";
  }
  const count = document.getElementById("group-manage-member-count");
  if (count) count.textContent = (members.length || conv.member_count || 0) + " " + _t4("members", "位成员", "位成員", "メンバー");
  const myRole = document.getElementById("group-manage-my-role");
  if (myRole) myRole.textContent = me ? getRoleTranslation(me.role) : "";

  const settings = document.getElementById("group-manage-settings-section");
  if (settings) settings.classList.toggle("hidden", !canAdmin);
  const annActions = document.getElementById("group-announcement-actions");
  if (annActions) annActions.classList.toggle("hidden", !canAdmin);
  const disbandBtn = document.getElementById("group-manage-disband-btn");
  if (disbandBtn) disbandBtn.classList.toggle("hidden", !canOwner);

  renderGroupManageAnnouncement();
  renderGroupManagePendingInvitations();
  renderGroupManageMembers();
  if (window.lucide) window.lucide.createIcons();
}

function renderGroupInviteSidebar() {
  const conv = getManagedGroupConv();
  const content = document.getElementById("group-invite-content");
  if (!conv || !content) return;
  const group = groupManageState.group || {};
  const members = groupManageState.members || [];
  const me = getMyGroupManageMember();
  const avatar = document.getElementById("group-invite-avatar");
  if (avatar) {
    if (conv.avatar_url || group.avatar) {
      avatar.innerHTML = `<img src="${escapeHtml(conv.avatar_url || group.avatar)}" alt="" class="w-full h-full rounded-full object-cover">`;
      avatar.style.backgroundColor = "transparent";
    } else {
      avatar.textContent = conv.initials || String(group.name || conv.name || "G").slice(0, 2).toUpperCase();
      avatar.style.backgroundColor = conv.avatar_color || "#5c6bc0";
    }
  }
  const name = document.getElementById("group-invite-name");
  if (name) name.textContent = group.name || conv.name || "";
  const count = document.getElementById("group-invite-member-count");
  if (count) count.textContent = (members.length || conv.member_count || 0) + " " + _t4("members", "位成员", "位成員", "メンバー");
  const myRole = document.getElementById("group-invite-my-role");
  if (myRole) myRole.textContent = me ? getRoleTranslation(me.role) : "";
  renderGroupManageInviteList();
  if (window.lucide) window.lucide.createIcons();
}

function renderGroupManageAnnouncement() {
  const content = document.getElementById("group-announcement-content");
  if (!content) return;
  const ann = groupManageState.announcement;
  if (!ann || !ann.content) {
    content.innerHTML = `<span class="text-textSecondary italic">${_t4("No announcement", "暂无公告", "暫無公告", "公告はありません")}</span>`;
    return;
  }
  content.innerHTML = `<div class="whitespace-pre-wrap leading-relaxed">${escapeHtml(ann.content)}</div>
    <div class="text-[10px] text-textSecondary mt-2">${escapeHtml(ann.author_username || "")}</div>`;
}

function renderGroupManagePendingInvitations() {
  const section = document.getElementById("group-manage-pending-section");
  const list = document.getElementById("group-manage-pending-list");
  if (!section || !list) return;
  const invitations = groupManageState.pendingInvitations || [];
  section.classList.toggle("hidden", invitations.length === 0);
  list.innerHTML = invitations.map(function(inv) {
    const member = {
      display_name: inv.invitee_display_name,
      username: inv.invitee_username,
      initials: inv.invitee_initials,
      avatar_color: inv.invitee_avatar_color,
      user_id: inv.invitee_id,
    };
    return `<div class="group-manage-invite-row">
      ${groupManageMemberAvatarHtml(member)}
      <div class="chat-details-member-copy">
        <div class="chat-details-member-name">${escapeHtml(inv.invitee_display_name || inv.invitee_username || "Unknown")}</div>
        <div class="chat-details-member-status">${_t4("Invited by", "由", "由", "招待者:")} @${escapeHtml(inv.inviter_username || "")}</div>
      </div>
      <div class="group-manage-member-actions">
        <button data-ichat-onclick="groupManageApproveInvitation(${Number(inv.id)})" title="${_t4("Approve invitation", "同意邀请", "同意邀請", "招待を承認")}"><i data-lucide="check" class="w-4 h-4"></i></button>
        <button data-ichat-onclick="groupManageRejectInvitation(${Number(inv.id)})" title="${_t4("Reject invitation", "拒绝邀请", "拒絕邀請", "招待を拒否")}"><i data-lucide="x" class="w-4 h-4"></i></button>
      </div>
    </div>`;
  }).join("");
}

function renderGroupManageMembers() {
  const list = document.getElementById("group-manage-members-list");
  const header = document.getElementById("group-manage-members-header");
  if (!list) return;
  const members = (groupManageState.members || []).slice().sort(function(a, b) {
    const rank = { owner: 0, admin: 1, member: 2 };
    return (rank[a.role] || 3) - (rank[b.role] || 3) || String(a.display_name || a.username).localeCompare(String(b.display_name || b.username));
  });
  if (header) header.textContent = currentLanguage === "zh" ? `成员 (${members.length})` : `Members (${members.length})`;
  list.innerHTML = members.map(function(member) {
    const canAct = Number(member.user_id) !== Number(myUserId);
    const actions = groupManageMemberActions(member, canAct);
    return `<div class="group-manage-member-row"
        data-user-id="${escapeHtml(member.user_id)}"
        data-search="${escapeHtml((member.display_name || "") + " " + (member.username || "") + " " + getRoleTranslation(member.role))}">
      ${groupManageMemberAvatarHtml(member)}
      <div class="chat-details-member-copy">
        <div class="chat-details-member-name">${escapeHtml(member.display_name || member.username || "Unknown")}</div>
        <div class="chat-details-member-status">@${escapeHtml(member.username || "")}</div>
      </div>
      <div class="group-manage-member-actions-wrap">
        <span class="chat-details-member-role">${escapeHtml(getRoleTranslation(member.role))}</span>
        ${actions}
      </div>
    </div>`;
  }).join("") || `<div class="text-xs text-textSecondary text-center py-6">${currentLanguage === "zh" ? "暂无成员" : "No members"}</div>`;
}

async function groupManageApproveInvitation(invitationId) {
  if (!invitationId) return;
  try {
    await apiFetch(`/api/group-invitations/${invitationId}/approve/`, { method: "POST" });
    window.showToast(currentLanguage === "zh" ? "已批准，等待对方同意" : "Approved. Waiting for the invitee.");
    await refreshGroupManageAfterMutation();
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "批准失败" : "Approval failed."));
  }
}

async function groupManageRejectInvitation(invitationId) {
  if (!invitationId) return;
  try {
    await apiFetch(`/api/group-invitations/${invitationId}/reject/`, { method: "POST" });
    window.showToast(currentLanguage === "zh" ? "已拒绝邀请" : "Invitation rejected.");
    await refreshGroupManageAfterMutation();
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "拒绝失败" : "Reject failed."));
  }
}

function groupManageMemberActions(member, canAct) {
  if (!canAct) return "";
  const role = String(member.role || "member").toLowerCase();
  const buttons = [];
  if (canOwnerManageGroup()) {
    if (role === "member") {
      buttons.push(`<button data-ichat-onclick="groupManagePromoteMember(${Number(member.user_id)})" class="p-1.5 rounded-full hover:bg-bgSearch text-textSecondary hover:text-brand-light" title="${_t4('Set admin', '设为管理员', '設為管理員', '管理者に設定')}"><i data-lucide="shield-plus" class="w-4 h-4"></i></button>`);
    } else if (role === "admin") {
      buttons.push(`<button data-ichat-onclick="groupManageDemoteMember(${Number(member.user_id)})" class="p-1.5 rounded-full hover:bg-bgSearch text-textSecondary hover:text-amber-500" title="${_t4('Remove admin', '撤销管理员', '撤銷管理員', '管理者を削除')}"><i data-lucide="shield-minus" class="w-4 h-4"></i></button>`);
    }
    if (role !== "owner") {
      buttons.push(`<button data-ichat-onclick="groupManageTransferOwner(${Number(member.user_id)})" class="p-1.5 rounded-full hover:bg-bgSearch text-textSecondary hover:text-purple-500" title="${_t4('Transfer owner', '转让群主', '轉讓群主', 'オーナー権限を譲渡')}"><i data-lucide="crown" class="w-4 h-4"></i></button>`);
    }
  }
  if (canManageGroupMembers() && role !== "owner" && (canOwnerManageGroup() || role === "member")) {
    buttons.push(`<button data-ichat-onclick="groupManageRemoveMember(${Number(member.user_id)})" class="p-1.5 rounded-full hover:bg-bgSearch text-textSecondary hover:text-red-500" title="${_t4('Remove member', '移出群组', '移出群組', 'メンバーを削除')}"><i data-lucide="user-minus" class="w-4 h-4"></i></button>`);
  }
  return buttons.length ? `<div class="group-manage-member-actions">${buttons.join("")}</div>` : "";
}

function groupManageFilterMembers(query) {
  const cleaned = String(query || "").trim().toLowerCase();
  document.querySelectorAll(".group-manage-member-row").forEach(function(row) {
    const haystack = String(row.dataset.search || "").toLowerCase();
    row.classList.toggle("hidden", !!cleaned && !haystack.includes(cleaned));
  });
}

function getInviteCandidateAvatarHtml(contact) {
  const initials = String(contact.initials || contact.display_name || contact.username || "?").slice(0, 2).toUpperCase();
  return `<div class="chat-details-member-avatar"${peerAvatarAttr(contact.user_id)} style="background-color:${escapeHtml(contact.avatar_color || "#5c6bc0")}">${escapeHtml(initials)}</div>`;
}

function getContactCandidatesFromSidebar() {
  const map = new Map(groupInviteContactCache);
  (groupManageState.inviteCandidates || []).forEach(function(contact) {
    const id = Number(contact.user_id);
    if (!id) return;
    map.set(id, Object.assign({}, map.get(id) || {}, contact, {
      user_id: id,
      username: contact.username || "",
      display_name: contact.display_name || contact.username || "",
      can_invite: contact.can_invite !== false,
      reason_code: contact.reason_code || "available",
      reason: contact.reason || (currentLanguage === "zh" ? "可邀请" : "Available"),
      user_type: contact.user_type || "user",
    }));
  });
  document.querySelectorAll(".group-add-member-item[data-user-id]").forEach(function(row) {
    const id = Number(row.dataset.userId);
    if (!id || map.has(id)) return;
    const title = row.querySelector(".settings-template-row-title");
    map.set(id, {
      user_id: id,
      username: row.dataset.username || "",
      display_name: title ? title.textContent.trim() : (row.dataset.username || ""),
      can_invite: true,
      reason_code: "available",
      reason: currentLanguage === "zh" ? "可邀请" : "Available",
    });
  });
  document.querySelectorAll("#sidebar-contacts-content .avatar-clickable[data-user-id]").forEach(function(avatar) {
    const id = Number(avatar.dataset.userId);
    if (!id || map.has(id)) return;
    const row = avatar.closest("[data-contact-search]");
    const nameEl = row ? row.querySelector(".contacts-row-name, p.text-sm, .settings-template-row-title") : null;
    const username = row ? String(row.dataset.contactSearch || "").trim() : "";
    const displayName = nameEl ? nameEl.textContent.trim() : username;
    map.set(id, {
      user_id: id,
      username: username,
      display_name: displayName || username,
      can_invite: true,
      reason_code: "available",
      reason: currentLanguage === "zh" ? "可邀请" : "Available",
    });
  });
  groupInviteContactCache = map;
  return Array.from(map.values());
}

function renderGroupManageInviteList(query) {
  const list = document.getElementById("group-manage-invite-list");
  if (!list) return;
  const input = document.getElementById("group-manage-invite-search");
  const cleaned = String(query != null ? query : (input ? input.value : "")).trim().toLowerCase();
  const candidates = getContactCandidatesFromSidebar().filter(function(contact) {
    if (!cleaned) return true;
    const haystack = String((contact.display_name || "") + " " + (contact.username || "") + " " + (contact.reason || "")).toLowerCase();
    return haystack.includes(cleaned);
  });
  list.innerHTML = candidates.map(function(contact) {
    const canInvite = contact.can_invite !== false;
    const statusText = contact.reason || (canInvite ? _t4("Available", "可邀请", "可邀請", "招待可能") : "");
    const statusClass = canInvite ? "group-invite-status is-ready" : "group-invite-status is-disabled";
    const actionHtml = canInvite
      ? `<button type="button" data-ichat-onclick="groupManageInviteMember(${Number(contact.user_id)})" class="group-invite-check-btn" title="${_t4("Invite", "邀请", "邀請", "招待")}"><i data-lucide="check"></i></button>`
      : `<span class="group-invite-check-btn is-disabled" title="${escapeHtml(statusText)}"><i data-lucide="check"></i></span>`;
    return `<div class="group-manage-invite-row${canInvite ? "" : " is-disabled"}"
        data-search="${escapeHtml((contact.display_name || "") + " " + (contact.username || "") + " " + statusText)}">
      ${getInviteCandidateAvatarHtml(contact)}
      <div class="chat-details-member-copy">
        <div class="chat-details-member-name">${escapeHtml(contact.display_name || contact.username || "Unknown")}</div>
        <div class="chat-details-member-status">@${escapeHtml(contact.username || "")}</div>
        <div class="${statusClass}">${escapeHtml(statusText)}</div>
      </div>
      ${actionHtml}
    </div>`;
  }).join("") || `<div class="text-xs text-textSecondary text-center py-4">${cleaned ? _t4("No matching contacts", "没有匹配的联系人", "沒有符合的聯絡人", "一致する連絡先はありません") : _t4("No contacts to invite", "没有可邀请的联系人", "獲得可能な連絡先はありません", "招待できる連絡先はありません")}</div>`;
  if (window.lucide) window.lucide.createIcons();
}

function groupManageFilterInviteContacts(query) {
  renderGroupManageInviteList(query);
  const cleaned = String(query || "").trim();
  clearTimeout(groupInviteSearchTimer);
  if (cleaned.length < 1) return;
  groupInviteSearchTimer = setTimeout(function() {
    fetchGroupInviteSearchContacts(cleaned);
  }, 220);
}

async function fetchGroupInviteSearchContacts(query) {
  try {
    const data = await apiFetch("/contacts/search/?q=" + encodeURIComponent(query));
    const results = Array.isArray(data.results) ? data.results : [];
    results.forEach(function(user) {
      if (!user || !user.is_contact) return;
      const id = Number(user.id);
      if (!id || groupInviteContactCache.has(id)) return;
      groupInviteContactCache.set(id, {
        user_id: id,
        username: user.username || "",
        display_name: user.nickname || user.username || "",
        can_invite: true,
        reason_code: "available",
        reason: currentLanguage === "zh" ? "可邀请" : "Available",
      });
    });
    renderGroupManageInviteList(query);
  } catch (err) {
    console.warn("Failed to search invite contacts", err);
  }
}function groupManageToggleInvitePanel(forceOpen) {
  if (!getMyGroupManageMember()) return;
  if (forceOpen === false) {
    closeGroupManagePanel();
    return;
  }
  openGroupInviteFromDetails(getManagedGroupId());
}

async function groupManageInviteMember(userId) {
  const groupId = getManagedGroupId();
  if (!groupId || !userId) return;
  try {
    const data = await apiFetch(`/api/groups/${groupId}/invite/`, {
      method: "POST",
      body: JSON.stringify({ user_id: Number(userId) })
    });
    const status = data.status || "pending";
    window.showToast(currentLanguage === "zh"
      ? (status === "pending_invitee" ? "邀请已发送，等待对方同意" : "邀请已提交，等待管理员审核")
      : (status === "pending_invitee" ? "Invitation sent. Waiting for the invitee." : "Invitation submitted for admin approval."));
    await refreshGroupManageAfterMutation();
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "邀请失败" : "Invite failed."));
  }
}

async function refreshGroupManageAfterMutation() {
  const groupId = getManagedGroupId();
  await refreshGroupManageSidebar();
  await fetchConversations();
  if (groupId && conversationsById[groupId]) {
    updateDetailsPanelRich(conversationsById[groupId]);
  }
}

async function fetchPendingGroupInvitations() {
  try {
    const [data, keyData] = await Promise.all([
      apiFetch("/api/group-invitations/pending/"),
      apiFetch("/api/keys/verification-requests/")
    ]);
    pendingGroupInvitations = Array.isArray(data.invitations) ? data.invitations : [];
    pendingKeyVerificationRequests = Array.isArray(keyData.requests) ? keyData.requests : [];
    renderPendingGroupInvitations();
    renderPendingKeyVerifications();
  } catch (err) {
    console.warn("Failed to load pending notifications", err);
  }
}

function renderPendingGroupInvitations() {
  const tray = document.getElementById("group-invite-notification-tray");
  if (!tray) return;
  tray.classList.toggle("hidden", pendingGroupInvitations.length === 0);
  tray.innerHTML = pendingGroupInvitations.map(function(invitation) {
    const groupName = invitation.group_name || (currentLanguage === "zh" ? "群聊" : "Group");
    const avatarHtml = invitation.group_avatar
      ? `<img src="${escapeHtml(invitation.group_avatar)}" alt="">`
      : escapeHtml(invitation.group_initials || String(groupName).slice(0, 2).toUpperCase());
    const avatarColor = invitation.group_avatar ? "transparent" : (invitation.group_avatar_color || "#5c6bc0");
    const inviter = invitation.inviter_display_name || invitation.inviter_username || "";
    return `<section class="group-invite-notification-card" data-invitation-id="${Number(invitation.id)}">
      <div class="group-invite-notification-avatar" style="background-color:${escapeHtml(avatarColor)}">${avatarHtml}</div>
      <div class="group-invite-notification-main">
        <div class="group-invite-notification-title">${escapeHtml(groupName)}</div>
        <div class="group-invite-notification-text">${currentLanguage === "zh"
          ? `${escapeHtml(inviter)} 邀请你加入该群聊`
          : `${escapeHtml(inviter)} invited you to join this group`}</div>
        <div class="group-invite-notification-actions">
          <button type="button" data-ichat-onclick="respondToGroupInvitation(${Number(invitation.id)}, 'reject')">${currentLanguage === "zh" ? "拒绝" : "Decline"}</button>
          <button type="button" data-ichat-onclick="respondToGroupInvitation(${Number(invitation.id)}, 'accept')">${currentLanguage === "zh" ? "同意" : "Accept"}</button>
        </div>
      </div>
    </section>`;
  }).join("");
}

function renderPendingKeyVerifications() {
  const tray = document.getElementById("group-invite-notification-tray");
  if (!tray) return;
  const existing = tray.querySelectorAll("[data-key-verification-id]");
  existing.forEach(function(node) { node.remove(); });
  const cards = pendingKeyVerificationRequests.map(function(request) {
    const incoming = request.direction === "incoming";
    const otherName = incoming
      ? (request.requester_username || (currentLanguage === "zh" ? "联系人" : "Contact"))
      : (request.responder_username || (currentLanguage === "zh" ? "联系人" : "Contact"));
    const versionText = incoming
      ? `v${escapeHtml(request.requester_key_version)} / v${escapeHtml(request.responder_key_version)}`
      : `v${escapeHtml(request.responder_key_version)} / v${escapeHtml(request.requester_key_version)}`;
    return `<section class="group-invite-notification-card" data-key-verification-id="${Number(request.id)}">
      <div class="group-invite-notification-avatar" style="background-color:#10b981"><i data-lucide="shield-check" class="w-5 h-5 text-white"></i></div>
      <div class="group-invite-notification-main">
        <div class="group-invite-notification-title">${currentLanguage === "zh" ? "安全验证请求" : "Security verification"}</div>
        <div class="group-invite-notification-text">${incoming
          ? (currentLanguage === "zh"
            ? `${escapeHtml(otherName)} 请求与你确认当前加密密钥（${versionText}）`
            : `${escapeHtml(otherName)} wants to verify the current encryption keys (${versionText})`)
          : (currentLanguage === "zh"
            ? `已向 ${escapeHtml(otherName)} 发送安全验证请求，等待对方同意`
            : `Waiting for ${escapeHtml(otherName)} to accept your security request`)}</div>
        <div class="group-invite-notification-actions">
          ${incoming
            ? `<button type="button" data-ichat-onclick="respondToKeyVerification(${Number(request.id)}, 'decline')">${currentLanguage === "zh" ? "拒绝" : "Decline"}</button>
               <button type="button" data-ichat-onclick="respondToKeyVerification(${Number(request.id)}, 'accept')">${currentLanguage === "zh" ? "同意" : "Accept"}</button>`
            : `<button type="button" data-ichat-onclick="respondToKeyVerification(${Number(request.id)}, 'cancel')">${currentLanguage === "zh" ? "取消" : "Cancel"}</button>`}
        </div>
      </div>
    </section>`;
  });
  if (cards.length) {
    tray.insertAdjacentHTML("beforeend", cards.join(""));
  }
  tray.classList.toggle(
    "hidden",
    pendingGroupInvitations.length === 0 && pendingKeyVerificationRequests.length === 0
  );
  if (cards.length && tray.querySelector("[data-lucide]") && window.lucide) lucide.createIcons();
}

async function respondToGroupInvitation(invitationId, action) {
  if (!invitationId) return;
  const endpoint = action === "accept" ? "accept" : "reject";
  try {
    await apiFetch(`/api/group-invitations/${invitationId}/${endpoint}/`, { method: "POST" });
    pendingGroupInvitations = pendingGroupInvitations.filter(function(invitation) {
      return Number(invitation.id) !== Number(invitationId);
    });
    renderPendingGroupInvitations();
    await fetchConversations();
    window.showToast(action === "accept"
      ? (currentLanguage === "zh" ? "已加入群聊" : "Joined group")
      : (currentLanguage === "zh" ? "已拒绝邀请" : "Invitation declined"));
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "处理邀请失败" : "Could not update invitation"));
    await fetchPendingGroupInvitations();
  }
}

function startPendingGroupInvitationPolling() {
  if (pendingGroupInvitationTimer) clearInterval(pendingGroupInvitationTimer);
  fetchPendingGroupInvitations();
  pendingGroupInvitationTimer = setInterval(fetchPendingGroupInvitations, 20000);
}

function handleGroupInvitationNew(data) {
  var payload = data.data || {};
  // If the notification is for the current user as invitee, refresh the tray
  if (payload.invitation_id) {
    fetchPendingGroupInvitations();
  }
  // If the notification is for admins (pending_admin status), refresh the
  // group manage panel if open
  if (payload.status === 'pending_admin' && payload.group_id) {
    var managedGroupId = getManagedGroupId();
    if (managedGroupId === payload.group_id) {
      refreshGroupManageAfterMutation();
    }
  }
}

async function respondToKeyVerification(requestId, action) {
  if (!requestId) return;
  const actionKey = Number(requestId) + ":" + String(action);
  // A double click must not POST twice and race two contradictory toasts.
  if (keyVerificationResponsesInFlight[actionKey]) return;
  keyVerificationResponsesInFlight[actionKey] = true;
  // Recorded BEFORE the POST so an echo that overtakes the response is already
  // recognisable as this page's own action (see rememberLocallyAnswered).
  const answeredHere = rememberLocallyAnswered(requestId);
  // The snapshot the user actually saw and acted on. It is the ONLY source of
  // the authorisation object: a response body may confirm this request but must
  // never choose who is trusted, at which version, or with which fingerprint.
  const snapshot = pendingKeyVerificationRequests.find(function(item) {
    return Number(item.id) === Number(requestId);
  });
  try {
    const data = await apiFetch(`/api/keys/verification-requests/${requestId}/respond/`, {
      method: "POST",
      body: JSON.stringify({ action })
    });
    pendingKeyVerificationRequests = pendingKeyVerificationRequests.filter(function(request) {
      return Number(request.id) !== Number(requestId);
    });
    renderPendingGroupInvitations();
    renderPendingKeyVerifications();
    const confirmation = verificationConfirmation(snapshot, data);
    // Only an accept this client initiated, that the server confirmed for the
    // same request, may authorise trust -- and only for the fingerprint the
    // local snapshot pinned. Decline, cancel and expiry trust nothing.
    let authorisation = null;
    if (action === "accept" && snapshot) {
      if (confirmation === "accepted") {
        authorisation = Object.assign({}, snapshot, { status: "accepted" });
      } else if (confirmation === "mismatch") {
        // The server answered about a different request/peer than the one the
        // user approved. Refuse to act on it at all.
        window.showToast(currentLanguage === "zh"
          ? "服务端返回的验证请求与本地记录不一致，未授予信任"
          : "The server answered with a different verification request. No trust was granted.");
        return;
      }
    }
    const outcome = await refreshKeyVerificationAfterChange(
      keyVerificationOtherUserId(snapshot),
      authorisation ? { grantTrustFor: authorisation } : undefined
    );
    if (action === "accept" && !(outcome && outcome.granted)) {
      // The refresh reports WHY it did not grant: with no snapshot there was
      // never an authorisation object in this page (someone else answered it),
      // the endpoint may have been unreadable, or the key really did move.
      window.showToast(!snapshot
        ? keyVerificationRefusalMessage("no-authorisation")
        : keyVerificationRefusalMessage(outcome && outcome.reason));
      return;
    }
    window.showToast(action === "accept"
      ? (currentLanguage === "zh" ? "安全验证已完成" : "Security verification completed")
      : (currentLanguage === "zh" ? "安全验证请求已处理" : "Security request updated"));
  } catch (err) {
    // The POST did not land, so this page did not answer the request; a later
    // echo must not be silently swallowed by the self-echo guard.
    forgetLocallyAnswered(requestId);
    // Nothing is trusted until the server answered, so a failed authorisation
    // must not keep rendering a stale "verified" verdict either.
    contactKeyStatusCacheByUserId = {};
    keyTrustListCache = null;
    // A 204 No Content (or a proxy-stripped body) makes apiFetch() throw a raw
    // JSON parse error. That is safe -- nothing is granted -- but it is not a
    // message a user can act on, so name what happened instead.
    const raw = err && err.message ? String(err.message) : "";
    const unreadable = /Unexpected end of JSON input|JSON parse|Unexpected token/i.test(raw);
    window.showToast(
      unreadable
        ? (currentLanguage === "zh"
          ? "服务端未返回确认信息，本次未授予信任。请重新发起安全验证。"
          : "The server returned no confirmation, so nothing was trusted. Start verification again.")
        : (raw || (currentLanguage === "zh" ? "处理安全验证失败" : "Could not update security verification"))
    );
    await fetchPendingGroupInvitations();
  } finally {
    delete keyVerificationResponsesInFlight[actionKey];
  }
}

// ── self-echo bookkeeping ────────────────────────────────────────────────
// The server pushes `key.verification.new` to both parties, so this page also
// receives an `accepted` event for an accept it just performed over HTTP. By
// then the tray entry is gone, so without this record the echo would look like
// an unverifiable request and the user would be told "nothing was trusted"
// immediately after a real success.
function rememberLocallyAnswered(requestId) {
  const id = Number(requestId);
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  const now = Date.now();
  for (const key of Object.keys(locallyAnsweredVerificationIds)) {
    if (now - locallyAnsweredVerificationIds[key] > KEY_VERIFICATION_ECHO_TTL_MS) {
      delete locallyAnsweredVerificationIds[key];
    }
  }
  locallyAnsweredVerificationIds[id] = now;
  return true;
}

function forgetLocallyAnswered(requestId) {
  delete locallyAnsweredVerificationIds[Number(requestId)];
}

// True while an `accepted` event for this id is (or recently was) this page's
// own answer. Expired entries are treated as unknown so a stale id cannot
// suppress a genuine event forever.
function isLocallyAnswered(requestId) {
  const id = Number(requestId);
  const stamp = locallyAnsweredVerificationIds[id];
  if (!stamp) return false;
  if (Date.now() - stamp > KEY_VERIFICATION_ECHO_TTL_MS) {
    delete locallyAnsweredVerificationIds[id];
    return false;
  }
  return true;
}

// Interprets the respond response against the local snapshot.
//   "accepted" -- the server confirmed exactly the request the user approved
//   "mismatch" -- the server answered about a different request or peer
//   "rejected" -- 2xx but the request is not accepted, so nothing may be granted
// A body-less 2xx is treated as confirmation of the request we held.
function verificationConfirmation(snapshot, data) {
  if (!snapshot) return "rejected";
  const confirmed = data && data.request ? data.request : null;
  if (!confirmed) return "accepted";
  return verificationIdentifiesSameRequest(snapshot, confirmed)
    ? (confirmed.status === "accepted" ? "accepted" : "rejected")
    : "mismatch";
}

// True when two verification payloads describe the same request between the
// same two parties. Only identity is compared here; the runtime state of the
// keys is checked later, against the live fingerprint endpoint.
function verificationIdentifiesSameRequest(snapshot, candidate) {
  if (!snapshot || !candidate) return false;
  if (Number(candidate.id) !== Number(snapshot.id)) return false;
  if (Number(candidate.requester_id) !== Number(snapshot.requester_id)) return false;
  if (Number(candidate.responder_id) !== Number(snapshot.responder_id)) return false;
  return true;
}

function keyVerificationOtherUserId(verification) {
  if (!verification) return null;
  if (Number(verification.requester_id) === Number(myUserId)) return verification.responder_id;
  if (Number(verification.responder_id) === Number(myUserId)) return verification.requester_id;
  return null;
}

// The peer fingerprint a verification request pinned when it was created. Only
// an accepted request carries an authorisation; for every other status this
// returns null and no caller may use it to grant trust.
function acceptedVerificationPeer(verification) {
  if (!verification || verification.status !== "accepted") return null;
  const iAmRequester = Number(verification.requester_id) === Number(myUserId);
  const iAmResponder = Number(verification.responder_id) === Number(myUserId);
  if (!iAmRequester && !iAmResponder) return null;
  const peerId = iAmRequester ? verification.responder_id : verification.requester_id;
  const fingerprint = iAmRequester
    ? verification.responder_key_fingerprint
    : verification.requester_key_fingerprint;
  const keyVersion = iAmRequester
    ? verification.responder_key_version
    : verification.requester_key_version;
  if (!peerId || !fingerprint) return null;
  return {
    userId: Number(peerId),
    keyVersion: keyVersion === undefined || keyVersion === null ? null : Number(keyVersion),
    keyFingerprint: String(fingerprint)
  };
}

// The active key the server reports must still be the fingerprint the accepted
// request pinned; a rotation in between invalidates the authorisation.
function keyStatusMatchesAcceptedVerification(contactStatus, verification) {
  const peer = acceptedVerificationPeer(verification);
  if (!peer) return null;
  const active = getActiveKeyStatus(contactStatus);
  if (!active || !active.key_fingerprint) return null;
  if (String(active.key_fingerprint) !== peer.keyFingerprint) return null;
  if (peer.keyVersion !== null && Number(active.key_version) !== peer.keyVersion) return null;
  return active;
}

// Re-reads server state after a verification event. Passing `grantTrustFor` is
// the only way this function can extend local trust, so plain refreshes,
// declines, cancels and expiries never do.
//
// Resolves to { granted, reason } so a caller can report the truth instead of
// assuming that asking for a grant produced one, and can tell the three
// distinct failures apart:
//   'granted'       -- the pinned fingerprint was written to the trust store
//   'key-changed'   -- the live key no longer matches the pinned one
//   'lookup-failed' -- the fingerprint endpoint could not be read at all
//   'mismatch'      -- the authorisation names a different contact than userId
//   'not-authorised'-- no authorisation was requested (plain refresh)
// `fetchContactKeyStatus()` swallows its own errors and returns null, so a null
// read is the only signal that the lookup failed; without surfacing it the UI
// would report "keys changed" for what is really a transient network problem.
async function refreshKeyVerificationAfterChange(userId = null, options = {}) {
  contactKeyStatusCacheByUserId = {};
  keyTrustListCache = null;
  const grantTrustFor = options && options.grantTrustFor ? options.grantTrustFor : null;
  let granted = false;
  let reason = "not-authorised";
  if (userId) {
    const refreshed = await fetchContactKeyStatus(userId, { force: true });
    const peer = acceptedVerificationPeer(grantTrustFor);
    if (peer && peer.userId === Number(userId)) {
      if (refreshed === null || refreshed === undefined) {
        reason = "lookup-failed";
      } else {
        const verified = keyStatusMatchesAcceptedVerification(refreshed, grantTrustFor);
        if (verified && window.iChatPrivateE2EE && window.iChatPrivateE2EE.trustPeerKey) {
          window.iChatPrivateE2EE.trustPeerKey(verified);
          granted = true;
          reason = "granted";
        } else {
          reason = "key-changed";
        }
      }
    } else if (peer) {
      reason = "mismatch";
    }
  }
  const conv = activeChatId ? conversationsById[activeChatId] : null;
  if (conv && conv.type === "single" && conv.peer_id) {
    // Display only: having a conversation open is not a verification of it.
    const refreshed = await fetchContactKeyStatus(conv.peer_id, { force: true });
    const active = getActiveKeyStatus(refreshed);
    updateDetailsPanel(conv);
    const modal = document.getElementById("fingerprint-modal");
    if (modal && !modal.classList.contains("hidden")) {
      renderFingerprintModalState(conv, active, contactKeyHasChanged(refreshed));
      setSecurityVerificationModalCopy(conv);
    }
  }
  return { granted, reason };
}

// User-facing text for a refused verification, keyed by the reason the refresh
// reported. "Could not read the key" and "the key changed" are different facts
// and must not share a sentence.
function keyVerificationRefusalMessage(reason) {
  const zh = currentLanguage === "zh";
  if (reason === "lookup-failed") {
    return zh
      ? "无法确认对方当前密钥，本次未授予信任。请检查网络后重试。"
      : "Could not confirm the contact's current key, so nothing was trusted. Check your connection and try again.";
  }
  if (reason === "mismatch" || reason === "no-authorisation") {
    return zh
      ? "此验证请求已不在本页的待处理列表中，未授予信任。请重新发起安全验证。"
      : "This verification request is no longer in this page's pending list, so nothing was trusted. Start verification again.";
  }
  return zh
    ? "密钥已变化，本次验证未授予信任，请重新发起安全验证"
    : "Keys changed. Nothing was trusted. Start verification again.";
}

function handleKeyVerificationNew(data) {
  const payload = data.data || {};
  const verification = payload.verification;
  if (!verification) return;
  // Captured before the tray is updated: the accepted/expired branches need the
  // request the user actually saw, and the update below drops terminal entries.
  const snapshot = pendingKeyVerificationRequests.find(function(item) {
    return Number(item.id) === Number(verification.id);
  });
  if (verification.status === "pending") {
    const idx = pendingKeyVerificationRequests.findIndex(function(item) {
      return Number(item.id) === Number(verification.id);
    });
    if (idx >= 0) pendingKeyVerificationRequests[idx] = verification;
    else pendingKeyVerificationRequests.unshift(verification);
  } else {
    pendingKeyVerificationRequests = pendingKeyVerificationRequests.filter(function(item) {
      return Number(item.id) !== Number(verification.id);
    });
  }
  renderPendingGroupInvitations();
  renderPendingKeyVerifications();
  if (payload.event === "requested" && verification.direction === "incoming") {
    window.showToast(currentLanguage === "zh" ? "收到安全验证请求" : "Security verification request received");
  } else if (payload.event === "accepted") {
    // A socket event is a server statement, not a user authorisation. Local
    // trust may only be extended for the request this tab actually showed the
    // user, so the snapshot is the single source of the authorisation object:
    //   * snapshot present  -> the event must identify that same request;
    //   * snapshot absent   -> fail closed. The user never saw this request in
    //     this tab, so "the server accepted it" is not "the user approved it".
    // The pinned fingerprint and version are then re-checked against the live
    // endpoint by keyStatusMatchesAcceptedVerification(), which also fails shut.
    //
    // An echo of this page's own accept is neither a grant nor a refusal: the
    // HTTP path already granted (or already explained why it could not), and
    // saying anything here produces a duplicate success toast or, worse, a
    // "nothing was trusted" line right after a real success. Stay silent and
    // still clear the tray entry (done above).
    if (isLocallyAnswered(verification.id)) {
      return;
    }
    let authorisation = null;
    let refusal = null;
    if (snapshot) {
      if (verificationIdentifiesSameRequest(snapshot, verification)) {
        authorisation = Object.assign({}, snapshot, { status: "accepted" });
      } else {
        refusal = currentLanguage === "zh"
          ? "服务端返回的验证请求与本地记录不一致，未授予信任"
          : "The server answered with a different verification request. No trust was granted.";
      }
    } else {
      refusal = currentLanguage === "zh"
        ? "此验证请求已不在本页的待处理列表中，未授予信任。请重新发起安全验证。"
        : "This verification request is no longer in this page's pending list, so nothing was trusted. Start verification again.";
    }
    if (!authorisation) {
      // Nothing to grant: report the refusal and stop. No success toast may be
      // shown on this path.
      window.showToast(refusal);
      return;
    }
    refreshKeyVerificationAfterChange(
      keyVerificationOtherUserId(authorisation),
      { grantTrustFor: authorisation }
    ).then(function(outcome) {
      // The caller does not await this branch, so the toast is emitted here and
      // only a real grant may claim success.
      if (outcome && outcome.granted) {
        window.showToast(currentLanguage === "zh" ? "安全验证已完成" : "Security verification completed");
        return;
      }
      // The refresh reports WHY it did not grant. A transient failure to read
      // the fingerprint endpoint must not be described as "the key changed".
      window.showToast(keyVerificationRefusalMessage(outcome && outcome.reason));
    }).catch(function(err) {
      // An unawaited rejection here used to surface as a console error next to
      // a success toast (review m-2).
      window.showToast(err && err.message
        ? err.message
        : (currentLanguage === "zh" ? "处理安全验证失败" : "Could not update security verification"));
    });
  } else if (payload.event === "expired") {
    // Refresh only: an expiry is exactly the case where the fingerprints no
    // longer match, so it must never endorse the current key.
    refreshKeyVerificationAfterChange(keyVerificationOtherUserId(verification)).catch(function() {});
    window.showToast(currentLanguage === "zh" ? "密钥已变化，请重新发起安全验证" : "Keys changed. Start verification again.");
  }
}

function groupManageEditAnnouncement() {
  if (!canManageGroupMembers()) return;
  const content = document.getElementById("group-announcement-content");
  const editor = document.getElementById("group-announcement-editor");
  const textarea = document.getElementById("group-announcement-textarea");
  if (textarea) textarea.value = groupManageState.announcement ? groupManageState.announcement.content || "" : "";
  if (content) content.classList.add("hidden");
  if (editor) editor.classList.remove("hidden");
  if (textarea) textarea.focus();
}

function groupManageCancelEditAnnouncement() {
  const content = document.getElementById("group-announcement-content");
  const editor = document.getElementById("group-announcement-editor");
  if (content) content.classList.remove("hidden");
  if (editor) editor.classList.add("hidden");
}

async function groupManageSaveAnnouncement() {
  const groupId = getManagedGroupId();
  const textarea = document.getElementById("group-announcement-textarea");
  const content = textarea ? textarea.value.trim() : "";
  if (!content) {
    window.showToast(currentLanguage === "zh" ? "公告不能为空" : "Announcement cannot be empty.");
    return;
  }
  try {
    const data = await apiFetch(`/api/groups/${groupId}/announcement/`, {
      method: "POST",
      body: JSON.stringify({ content: content })
    });
    groupManageState.announcement = data.announcement || null;
    groupManageCancelEditAnnouncement();
    renderGroupManageAnnouncement();
    window.showToast(currentLanguage === "zh" ? "群公告已更新" : "Announcement updated.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "公告保存失败" : "Could not save announcement."));
  }
}

async function groupManageRemoveAnnouncement() {
  const groupId = getManagedGroupId();
  if (!groupManageState.announcement) return;
  if (!window.confirm(currentLanguage === "zh" ? "删除当前群公告？" : "Delete the current announcement?")) return;
  try {
    await apiFetch(`/api/groups/${groupId}/announcement/`, { method: "DELETE" });
    groupManageState.announcement = null;
    renderGroupManageAnnouncement();
    window.showToast(currentLanguage === "zh" ? "群公告已删除" : "Announcement deleted.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "删除失败" : "Delete failed."));
  }
}

async function groupManageEditName() {
  if (!canOwnerManageGroup()) return;
  const conv = getManagedGroupConv();
  const value = window.prompt(currentLanguage === "zh" ? "新的群聊名称" : "New group name", conv ? conv.name || "" : "");
  if (value === null) return;
  const name = value.trim();
  if (!name) return;
  await groupManageUpdateGroup({ name: name });
}

async function groupManageEditAvatar() {
  if (!canOwnerManageGroup()) return;
  const conv = getManagedGroupConv();
  const value = window.prompt(currentLanguage === "zh" ? "群头像 URL 或 base64" : "Group avatar URL or base64", conv ? conv.avatar_url || "" : "");
  if (value === null) return;
  await groupManageUpdateGroup({ avatar: value.trim() });
}

async function groupManageUpdateGroup(payload) {
  const groupId = getManagedGroupId();
  try {
    const data = await apiFetch(`/api/groups/${groupId}/`, {
      method: "PUT",
      body: JSON.stringify(payload)
    });
    if (conversationsById[groupId]) {
      if (data.name) conversationsById[groupId].name = data.name;
      if (data.avatar !== undefined) conversationsById[groupId].avatar_url = data.avatar;
    }
    await fetchConversations();
    await refreshGroupManageSidebar();
    renderChatList();
    if (activeChatId && conversationsById[activeChatId]) {
      updateDetailsPanelRich(conversationsById[activeChatId]);
      updateHeaderPresence(conversationsById[activeChatId]);
    }
    window.showToast(currentLanguage === "zh" ? "群资料已更新" : "Group updated.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "更新失败" : "Update failed."));
  }
}

async function groupManagePromoteMember(userId) {
  await groupManagePostMemberAction(`/api/groups/${getManagedGroupId()}/promote/${userId}/`, currentLanguage === "zh" ? "已设为管理员" : "Admin added.");
}

async function groupManageDemoteMember(userId) {
  await groupManagePostMemberAction(`/api/groups/${getManagedGroupId()}/demote/${userId}/`, currentLanguage === "zh" ? "已取消管理员" : "Admin removed.");
}

async function groupManageTransferOwner(userId) {
  if (!window.confirm(currentLanguage === "zh" ? "确认转让群主？" : "Transfer group ownership?")) return;
  await groupManagePostMemberAction(`/api/groups/${getManagedGroupId()}/transfer/`, currentLanguage === "zh" ? "群主已转让" : "Ownership transferred.", { user_id: Number(userId) });
}

async function groupManageRemoveMember(userId) {
  if (!window.confirm(currentLanguage === "zh" ? "移除该成员？" : "Remove this member?")) return;
  await groupManagePostMemberAction(`/api/groups/${getManagedGroupId()}/remove/`, currentLanguage === "zh" ? "成员已移除" : "Member removed.", { user_id: Number(userId) });
}

async function groupManagePostMemberAction(url, successMessage, payload) {
  try {
    await apiFetch(url, {
      method: "POST",
      body: JSON.stringify(payload || {})
    });
    window.showToast(successMessage);
    await refreshGroupManageAfterMutation();
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "操作失败" : "Action failed."));
  }
}

async function groupManageMuteGroup() {
  if (!canManageGroupMembers()) return;
  const input = window.prompt(currentLanguage === "zh" ? "禁言分钟数" : "Mute duration in minutes", "60");
  if (input === null) return;
  const minutes = parseInt(input, 10);
  if (!Number.isFinite(minutes) || minutes < 1) return;
  try {
    await apiFetch(`/api/groups/${getManagedGroupId()}/mute-group/`, {
      method: "POST",
      body: JSON.stringify({ duration_minutes: minutes })
    });
    window.showToast(currentLanguage === "zh" ? "群聊已禁言" : "Group muted.");
    await fetchConversations();
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "禁言失败" : "Mute failed."));
  }
}

function groupManageAutoDelete() {
  window.showToast(currentLanguage === "zh" ? "请在会话设置中配置自动删除" : "Use conversation settings to configure auto-delete.");
}

async function openLeaveGroupModal() {
  const groupId = getManagedGroupId();
  if (!groupId) return;
  if (!window.confirm(currentLanguage === "zh" ? "确认退出该群聊？" : "Leave this group?")) return;
  try {
    await apiFetch(`/api/groups/${groupId}/leave/`, { method: "POST" });
    conversations = conversations.filter(function(conv) { return Number(conv.id) !== Number(groupId); });
    conversationsById = {};
    conversations.forEach(function(conv) { conversationsById[conv.id] = conv; });
    renderChatList();
    if (Number(activeChatId) === Number(groupId)) {
      activeChatId = null;
      const emptyState = document.getElementById("empty-state-window");
      const activeChatWindow = document.getElementById("active-chat-window");
      if (emptyState) emptyState.classList.remove("hidden");
      if (activeChatWindow) activeChatWindow.classList.add("hidden");
    }
    closeGroupManagePanel();
    window.showToast(currentLanguage === "zh" ? "已退出群聊" : "Left group.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "退群失败" : "Could not leave group."));
  }
}

async function openDisbandGroupModal() {
  const groupId = getManagedGroupId();
  if (!groupId) return;
  if (!window.confirm(currentLanguage === "zh" ? "确认解散该群聊？此操作不可撤销。" : "Disband this group? This cannot be undone.")) return;
  try {
    await apiFetch(`/api/groups/${groupId}/disband/`, { method: "POST" });
    conversations = conversations.filter(function(conv) { return Number(conv.id) !== Number(groupId); });
    conversationsById = {};
    conversations.forEach(function(conv) { conversationsById[conv.id] = conv; });
    renderChatList();
    if (Number(activeChatId) === Number(groupId)) {
      activeChatId = null;
      const emptyState = document.getElementById("empty-state-window");
      const activeChatWindow = document.getElementById("active-chat-window");
      if (emptyState) emptyState.classList.remove("hidden");
      if (activeChatWindow) activeChatWindow.classList.add("hidden");
    }
    closeGroupManagePanel();
    window.showToast(currentLanguage === "zh" ? "群聊已解散" : "Group disbanded.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "解散失败" : "Could not disband group."));
  }
}

// ============================================================================
// Fingerprint modal
// ============================================================================

async function showFingerprintModal() {
  if (!activeChatId) return;
  const conv = conversationsById[activeChatId];
  if (!conv || !conv.is_secure) return;
  const keyEl = document.getElementById("fp-modal-key");
  const statusEl = document.getElementById("fp-modal-status");
  const actionBtn = document.getElementById("fp-modal-trust-btn");
  const untrustBtn = document.getElementById("fp-modal-untrust-btn");
  const warningEl = document.getElementById("fp-modal-warning");
  if (keyEl) {
    keyEl.textContent = currentLanguage === 'zh' ? '正在加载真实指纹...' : 'Loading real fingerprint...';
  }
  if (statusEl) {
    statusEl.className = 'security-status-chip security-status-loading';
    statusEl.textContent = currentLanguage === 'zh' ? '正在加载信任状态' : 'Loading trust status';
  }
  if (warningEl) warningEl.classList.add("hidden");
  if (actionBtn) {
    actionBtn.classList.add("hidden");
    actionBtn.disabled = true;
  }
  if (untrustBtn) {
    untrustBtn.classList.add("hidden");
    untrustBtn.disabled = true;
  }
  const modal = document.getElementById("fingerprint-modal");
  if (modal) { modal.classList.remove("hidden"); modal.classList.add("flex"); }
  if (conv.type === "single" && conv.peer_id) {
    const contactStatus = await fetchContactKeyStatus(conv.peer_id);
    if (String(activeChatId) !== String(conv.id) || !keyEl) return;
    const activeKey = getActiveKeyStatus(contactStatus);
    const keyChanged = contactKeyHasChanged(contactStatus);
    keyEl.textContent = activeKey
      ? `v${activeKey.key_version}: ${formatFingerprint(activeKey.key_fingerprint)}`
      : formatFingerprint(null);
    renderFingerprintModalState(conv, activeKey, keyChanged);
    setSecurityVerificationModalCopy(conv);
  } else if (keyEl) {
    keyEl.textContent = currentLanguage === 'zh'
      ? '群聊没有单一联系人指纹，请分别验证成员公钥。'
      : 'Group chats do not have one peer fingerprint; verify member keys individually.';
    if (statusEl) {
      statusEl.className = 'security-status-chip security-status-unverified';
      statusEl.textContent = currentLanguage === 'zh' ? '请在成员列表逐个验证' : 'Verify members individually';
    }
  }
}

function renderFingerprintModalState(conv, activeKey, keyChanged) {
  const statusEl = document.getElementById("fp-modal-status");
  const actionBtn = document.getElementById("fp-modal-trust-btn");
  const untrustBtn = document.getElementById("fp-modal-untrust-btn");
  const warningEl = document.getElementById("fp-modal-warning");
  const explainEl = document.getElementById("fp-modal-explain-container");

  if (warningEl) {
    warningEl.classList.toggle("hidden", !keyChanged);
    warningEl.textContent = currentLanguage === 'zh'
      ? '高风险警告：这个联系人当前公钥与此前已验证的指纹不同。请通过其他渠道确认后再重新验证。'
      : 'High risk: this contact active key differs from a previously verified fingerprint. Confirm out-of-band before re-verifying.';
  }

  if (explainEl) {
    explainEl.innerHTML = currentLanguage === 'zh'
      ? '请与 <strong id="fp-modal-name">' + escapeHtml(conv.name || 'this contact') + '</strong> 通过其他渠道核对下方真实指纹：'
      : 'Verify with <strong id="fp-modal-name">' + escapeHtml(conv.name || 'this contact') + '</strong> that the real fingerprint below matches:';
  }

  if (!activeKey) {
    if (statusEl) {
      statusEl.className = 'security-status-chip security-status-missing';
      statusEl.textContent = currentLanguage === 'zh' ? '缺少公钥' : 'No public key';
    }
    if (actionBtn) actionBtn.classList.add("hidden");
    if (untrustBtn) untrustBtn.classList.add("hidden");
    return;
  }

  const trusted = activeKey.trust_status === 'trusted' || activeKey.trust_status === 'verified';
  if (statusEl) {
    statusEl.className = 'security-status-chip ' + (keyChanged ? 'security-status-danger' : trusted ? 'security-status-verified' : 'security-status-unverified');
    statusEl.textContent = keyChanged
      ? (currentLanguage === 'zh' ? '密钥已变更' : 'Key changed')
      : trusted
        ? (currentLanguage === 'zh' ? '已验证' : 'Verified')
        : (currentLanguage === 'zh' ? '未验证' : 'Unverified');
  }

  if (actionBtn) {
    actionBtn.classList.remove("hidden");
    actionBtn.disabled = false;
    actionBtn.textContent = trusted && !keyChanged
      ? (currentLanguage === 'zh' ? '重新验证当前指纹' : 'Re-verify Current Fingerprint')
      : (currentLanguage === 'zh' ? '标记为已验证' : 'Mark as Verified');
  }
  if (untrustBtn) {
    untrustBtn.classList.toggle("hidden", !trusted);
    untrustBtn.disabled = !trusted;
  }
}

async function untrustActiveFingerprintFromModal() {
  const conv = conversationsById[activeChatId];
  if (!conv || conv.type !== "single" || !conv.peer_id) return;
  const untrustBtn = document.getElementById("fp-modal-untrust-btn");
  if (untrustBtn) untrustBtn.disabled = true;
  try {
    await clearContactKeyTrust(conv.peer_id);
    const refreshed = await fetchContactKeyStatus(conv.peer_id, { force: true });
    renderFingerprintModalState(conv, getActiveKeyStatus(refreshed), contactKeyHasChanged(refreshed));
    updateDetailsPanel(conv);
    window.showToast(currentLanguage === 'zh' ? '已撤销当前密钥信任' : 'Trust removed for the current key.');
  } catch (err) {
    window.showToast(err.message || (currentLanguage === 'zh' ? '撤销失败' : 'Could not remove trust'));
  } finally {
    if (untrustBtn) untrustBtn.disabled = false;
  }
}

function setSecurityVerificationModalCopy(conv) {
  const explainEl = document.getElementById("fp-modal-explain-container");
  const actionBtn = document.getElementById("fp-modal-trust-btn");
  const keyEl = document.getElementById("fp-modal-key");
  if (explainEl) {
    explainEl.innerHTML = currentLanguage === "zh"
      ? '向 <strong id="fp-modal-name">' + escapeHtml(conv.name || "联系人") + '</strong> 发送安全验证请求。对方同意后，系统会检查双方当前使用的密钥是否与请求一致。'
      : 'Send a security verification request to <strong id="fp-modal-name">' + escapeHtml(conv.name || "this contact") + '</strong>. When they accept, the system checks both current keys.';
  }
  if (actionBtn && !actionBtn.classList.contains("hidden")) {
    actionBtn.textContent = currentLanguage === "zh" ? "发送安全验证请求" : "Request security verification";
  }
  if (keyEl && keyEl.textContent && !/^(当前密钥|Current key)/.test(keyEl.textContent)) {
    keyEl.textContent = (currentLanguage === "zh" ? "当前密钥 " : "Current key ") + keyEl.textContent;
  }
}

async function trustActiveFingerprintFromModal() {
  const conv = conversationsById[activeChatId];
  if (!conv || conv.type !== "single" || !conv.peer_id) return;
  const actionBtn = document.getElementById("fp-modal-trust-btn");
  if (actionBtn) actionBtn.disabled = true;
  try {
    const data = await apiFetch("/api/keys/verification-requests/", {
      method: "POST",
      body: JSON.stringify({ user_id: conv.peer_id })
    });
    if (data.request) {
      const idx = pendingKeyVerificationRequests.findIndex(function(request) {
        return Number(request.id) === Number(data.request.id);
      });
      if (idx >= 0) pendingKeyVerificationRequests[idx] = data.request;
      else pendingKeyVerificationRequests.unshift(data.request);
      renderPendingGroupInvitations();
      renderPendingKeyVerifications();
    }
    window.showToast(currentLanguage === "zh" ? "安全验证请求已发送，等待对方同意" : "Security request sent. Waiting for the contact.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "发送安全验证失败" : "Verification request failed"));
  } finally {
    if (actionBtn) actionBtn.disabled = false;
  }
}

// ============================================================================
// Unread badge helper
// ============================================================================

function triggerUnreadCount(chatId) {
  const badge = document.getElementById("unread-badge-" + chatId);
  if (badge) {
    const conv = conversationsById[chatId];
    if (conv) {
      conv.unread = Number(conv.unread || 0) + 1;
      badge.textContent = conv.unread;
    } else {
      badge.textContent = parseInt(badge.textContent || "0", 10) + 1;
    }
    badge.classList.remove("hidden");
  }
  if (typeof syncMobileDockUnread === 'function') syncMobileDockUnread();
}

// ============================================================================
// Infinite scroll
// ============================================================================

function setupInfiniteScroll() {
  const container = document.getElementById("message-history-container");
  if (!container) return;
  container.addEventListener("scroll", () => {
    if (container.scrollTop < 100 && hasMoreMessages && !isLoadingMessages && activeChatId) {
      isLoadingMessages = true;
      const prevScrollHeight = container.scrollHeight;
      const selectionVersion = chatSelectionVersion;
      fetchMessages(activeChatId, messagePage + 1).then(loaded => {
        if (loaded && selectionVersion === chatSelectionVersion) {
          renderMessages();
          requestAnimationFrame(() => {
            if (selectionVersion === chatSelectionVersion) container.scrollTop = container.scrollHeight - prevScrollHeight;
          });
        }
        isLoadingMessages = false;
      });
    }
  });
}

// ============================================================================
// Message group meta & bubble rendering
// ============================================================================

function getMessageGroupMetaNew(msgs, index, conv) {
  const msg = msgs[index];
  if (!msg || msg.isSystem) return { isConsecutive: false, isFirstInGroup: true, isLastInGroup: true };
  const prev = msgs[index - 1];
  const next = msgs[index + 1];
  const key = msg.isSelf ? "self" : (msg.sender || "peer");
  const prevKey = prev && !prev.isSystem ? (prev.isSelf ? "self" : (prev.sender || "peer")) : null;
  const nextKey = next && !next.isSystem ? (next.isSelf ? "self" : (next.sender || "peer")) : null;
  return {
    isConsecutive: Boolean(prevKey && prevKey === key),
    isFirstInGroup: !prevKey || prevKey !== key,
    isLastInGroup: !nextKey || nextKey !== key,
  };
}

function loadFileImagePreview(cacheKey, fileId, convType, algorithm) {
  const cached = filePreviewCache.get(cacheKey);
  if (cached) {
    filePreviewCache.delete(cacheKey);
    filePreviewCache.set(cacheKey, cached);
    return cached.promise;
  }
  const entry = { bytes: null };
  entry.promise = window.iChatFileTransfer.fetchAndDecryptFile(Number(fileId), convType, algorithm).then(result => {
    if (!result?.blob?.type.startsWith('image/')) throw new Error('not_image');
    if (filePreviewCache.get(cacheKey) === entry) {
      entry.bytes = result.blob.size;
      const loaded = [...filePreviewCache].filter(([, item]) => item.bytes !== null);
      let bytes = loaded.reduce((sum, [, item]) => sum + item.bytes, 0);
      while (loaded.length > FILE_PREVIEW_CACHE_MAX_ENTRIES || bytes > FILE_PREVIEW_CACHE_MAX_BYTES) {
        const [oldKey, oldEntry] = loaded.shift();
        filePreviewCache.delete(oldKey);
        bytes -= oldEntry.bytes;
      }
    }
    return result;
  }).catch(error => {
    if (filePreviewCache.get(cacheKey) === entry) filePreviewCache.delete(cacheKey);
    throw error;
  });
  filePreviewCache.set(cacheKey, entry);
  return entry.promise;
}

function applyImagePreviewToBubble(div, fileId, convType) {
  var frame = div.querySelector('.file-image-frame');
  if (!frame || !fileId) return;
  var msgId = div.querySelector('.message-bubble-custom') && div.querySelector('.message-bubble-custom').getAttribute('data-message-id');
  var msg = findLoadedMessageById(msgId);

  function renderLoaded({ blob }) {
    if (!frame.isConnected) return;
    frame.classList.remove('is-loading', 'is-error');
    frame.classList.add('is-loaded');
    const img = document.createElement('img');
    img.className = 'file-image-preview-img';
    img.alt = '';
    const url = URL.createObjectURL(blob);
    const release = () => URL.revokeObjectURL(url);
    img.addEventListener('load', release, { once: true });
    img.addEventListener('error', release, { once: true });
    frame.replaceChildren(img);
    img.src = url;
  }

  function renderError(message) {
    frame.onclick = null;
    frame.classList.remove('is-loading');
    frame.classList.add('is-error');
    frame.innerHTML =
      '<button type="button" class="file-image-retry">' +
        '<i data-lucide="download" class="w-4 h-4"></i>' +
        '<span>' + escapeHtml(message || 'Download') + '</span>' +
      '</button>';
    var retry = frame.querySelector('.file-image-retry');
    if (retry) {
      retry.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        applyImagePreviewToBubble(div, fileId, convType);
      });
    }
    if (window.lucide && window.lucide.createIcons) lucide.createIcons({ nodes: frame.querySelectorAll('[data-lucide]') });
  }

  var expectedAlgorithm = div.dataset?.fileKeyAlgorithm;
  var cacheKey = expectedAlgorithm ? String(fileId) + ':' + expectedAlgorithm : String(fileId);
  frame.classList.add('is-loading');
  frame.innerHTML =
    '<div class="file-image-loading">' +
      '<i data-lucide="loader-2" class="w-6 h-6 animate-spin"></i>' +
    '</div>';
  if (window.lucide && window.lucide.createIcons) lucide.createIcons({ nodes: frame.querySelectorAll('[data-lucide]') });

  if (!window.iChatFileTransfer || !window.iChatFileTransfer.fetchAndDecryptFile) {
    renderError('Download');
    return;
  }

  frame.onclick = async function (event) {
    if (!frame.classList.contains('is-loaded')) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      const { blob, metadata } = await loadFileImagePreview(cacheKey, fileId, convType, expectedAlgorithm);
      if (frame.isConnected && !frame.closest('#chat-window-container.hidden, #active-chat-window.hidden')) {
        openImagePreviewViewer({ fileId, blob, metadata, message: msg });
      }
    } catch (error) {
      if (frame.isConnected) renderError('Retry');
    }
  };
  loadFileImagePreview(cacheKey, fileId, convType, expectedAlgorithm).then(renderLoaded).catch(error => {
    console.error('Image preview failed:', error);
    if (frame.isConnected) renderError('Retry');
  });
}

function ensureImagePreviewViewer() {
  var viewer = document.getElementById('image-preview-viewer');
  if (viewer) return viewer;

  viewer = document.createElement('div');
  viewer.id = 'image-preview-viewer';
  viewer.className = 'image-preview-viewer hidden';
  viewer.innerHTML =
    '<div class="image-preview-scrim" data-image-viewer-close></div>' +
    '<div class="image-preview-toolbar" role="toolbar" aria-label="Image actions">' +
      '<button type="button" class="image-preview-action" data-image-viewer-share title="Share"><i data-lucide="forward" class="w-5 h-5"></i></button>' +
      '<button type="button" class="image-preview-action" data-image-viewer-download title="Download"><i data-lucide="download" class="w-5 h-5"></i></button>' +
      '<button type="button" class="image-preview-action" data-image-viewer-rotate title="Rotate"><i data-lucide="rotate-ccw" class="w-5 h-5"></i></button>' +
      '<button type="button" class="image-preview-action" data-image-viewer-zoom title="Zoom"><i data-lucide="zoom-in" class="w-5 h-5"></i></button>' +
      '<button type="button" class="image-preview-action" data-image-viewer-close title="Close"><i data-lucide="x" class="w-5 h-5"></i></button>' +
    '</div>' +
    '<div class="image-preview-stage">' +
      '<img class="image-preview-full" alt="">' +
    '</div>' +
    '<div class="image-preview-zoom-panel hidden">' +
      '<i data-lucide="zoom-out" class="w-5 h-5"></i>' +
      '<input type="range" min="1" max="3" step="0.01" value="1" class="image-preview-zoom-range" data-image-viewer-zoom-range>' +
      '<i data-lucide="zoom-in" class="w-5 h-5"></i>' +
    '</div>';
  document.body.appendChild(viewer);

  viewer.addEventListener('click', function (event) {
    if (event.target.closest('[data-image-viewer-close]')) {
      closeImagePreviewViewer();
      return;
    }
    if (event.target.closest('[data-image-viewer-download]')) {
      downloadActiveImageViewer();
      return;
    }
    if (event.target.closest('[data-image-viewer-rotate]')) {
      rotateActiveImageViewer();
      return;
    }
    if (event.target.closest('[data-image-viewer-zoom]')) {
      toggleImageViewerZoomPanel();
      return;
    }
    if (event.target.closest('[data-image-viewer-share]')) {
      shareActiveImageViewer();
    }
  });

  var zoomRange = viewer.querySelector('[data-image-viewer-zoom-range]');
  if (zoomRange) {
    zoomRange.addEventListener('input', function () {
      setActiveImageViewerScale(parseFloat(zoomRange.value) || 1);
    });
  }

  var previewStage = viewer.querySelector('.image-preview-stage');
  if (previewStage) {
    previewStage.addEventListener('wheel', handleImageViewerWheel, { passive: false });
  }

  var previewImage = viewer.querySelector('.image-preview-full');
  if (previewImage) {
    previewImage.setAttribute('draggable', 'false');
    previewImage.addEventListener('pointerdown', startImageViewerPan);
    previewImage.addEventListener('dragstart', function (event) {
      event.preventDefault();
    });
  }

  document.addEventListener('keydown', function (event) {
    if (!activeImageViewer) return;
    if (event.key === 'Escape') closeImagePreviewViewer();
    if (event.key === '+' || event.key === '=') bumpActiveImageViewerScale(0.2);
    if (event.key === '-' || event.key === '_') bumpActiveImageViewerScale(-0.2);
    if (event.key === 'r' || event.key === 'R') rotateActiveImageViewer();
  });

  return viewer;
}

function updateImageViewerTransform() {
  if (!activeImageViewer) return;
  var viewer = document.getElementById('image-preview-viewer');
  var image = viewer && viewer.querySelector('.image-preview-full');
  if (!image) return;
  var offsetX = Number(activeImageViewer.offsetX) || 0;
  var offsetY = Number(activeImageViewer.offsetY) || 0;
  image.style.transform = 'translate(' + offsetX + 'px, ' + offsetY + 'px) rotate(' + activeImageViewer.rotation + 'deg) scale(' + activeImageViewer.scale + ')';
  viewer.classList.toggle('is-zoomed', activeImageViewer.scale > 1);
  viewer.classList.toggle('is-panning', Boolean(activeImageViewer.isPanning));
  var zoomRange = viewer.querySelector('[data-image-viewer-zoom-range]');
  if (zoomRange && document.activeElement !== zoomRange) {
    zoomRange.value = String(activeImageViewer.scale);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function startImageViewerPan(event) {
  if (!activeImageViewer || event.button > 0) return;
  var image = event.currentTarget;
  event.preventDefault();
  activeImageViewer.isPanning = true;
  activeImageViewer.panStartX = event.clientX;
  activeImageViewer.panStartY = event.clientY;
  activeImageViewer.panOriginX = Number(activeImageViewer.offsetX) || 0;
  activeImageViewer.panOriginY = Number(activeImageViewer.offsetY) || 0;
  if (image.setPointerCapture) {
    image.setPointerCapture(event.pointerId);
  }
  image.addEventListener('pointermove', moveImageViewerPan);
  image.addEventListener('pointerup', stopImageViewerPan);
  image.addEventListener('pointercancel', stopImageViewerPan);
  updateImageViewerTransform();
}

function moveImageViewerPan(event) {
  if (!activeImageViewer || !activeImageViewer.isPanning) return;
  event.preventDefault();
  activeImageViewer.offsetX = activeImageViewer.panOriginX + event.clientX - activeImageViewer.panStartX;
  activeImageViewer.offsetY = activeImageViewer.panOriginY + event.clientY - activeImageViewer.panStartY;
  updateImageViewerTransform();
}

function stopImageViewerPan(event) {
  var image = event.currentTarget;
  if (activeImageViewer) {
    activeImageViewer.isPanning = false;
    activeImageViewer.panStartX = 0;
    activeImageViewer.panStartY = 0;
    activeImageViewer.panOriginX = 0;
    activeImageViewer.panOriginY = 0;
  }
  if (image && image.hasPointerCapture && image.hasPointerCapture(event.pointerId)) {
    image.releasePointerCapture(event.pointerId);
  }
  if (image) {
    image.removeEventListener('pointermove', moveImageViewerPan);
    image.removeEventListener('pointerup', stopImageViewerPan);
    image.removeEventListener('pointercancel', stopImageViewerPan);
  }
  updateImageViewerTransform();
}

function handleImageViewerWheel(event) {
  if (!activeImageViewer) return;
  if (event.target.closest('.image-preview-toolbar, .image-preview-zoom-panel')) return;
  event.preventDefault();
  var factor = Math.pow(1.0015, -event.deltaY);
  setActiveImageViewerScale(activeImageViewer.scale * factor);
}

function imageViewerFilename() {
  if (!activeImageViewer) return 'image';
  var name = activeImageViewer.metadata && activeImageViewer.metadata.original_name;
  return name || ('image-' + activeImageViewer.fileId + '.png');
}

function openImagePreviewViewer(payload) {
  var viewer = ensureImagePreviewViewer();
  var image = viewer.querySelector('.image-preview-full');
  var zoomPanel = viewer.querySelector('.image-preview-zoom-panel');
  var zoomRange = viewer.querySelector('[data-image-viewer-zoom-range]');
  if (activeImageViewer?.url) URL.revokeObjectURL(activeImageViewer.url);
  const url = URL.createObjectURL(payload.blob);
  activeImageViewer = {
    fileId: payload.fileId,
    url,
    blob: payload.blob,
    metadata: payload.metadata || {},
    message: payload.message || null,
    rotation: 0,
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    isPanning: false,
  };
  image.src = url;
  if (zoomPanel) zoomPanel.classList.add('hidden');
  if (zoomRange) zoomRange.value = '1';
  viewer.classList.remove('hidden');
  document.body.classList.add('image-preview-open');
  updateImageViewerTransform();
  if (window.lucide && window.lucide.createIcons) {
    window.lucide.createIcons({ nodes: viewer.querySelectorAll('[data-lucide]') });
  }
}

function closeImagePreviewViewer() {
  var viewer = document.getElementById('image-preview-viewer');
  if (viewer) {
    viewer.classList.add('hidden');
    viewer.classList.remove('is-panning');
    viewer.querySelector('.image-preview-full')?.removeAttribute('src');
  }
  if (activeImageViewer?.url) URL.revokeObjectURL(activeImageViewer.url);
  document.body.classList.remove('image-preview-open');
  activeImageViewer = null;
}

// P4 T19: inside the desktop shell an <a download> is bound to the app origin,
// so where the file lands (or whether it lands at all) is up to the browser
// download manager. Both call sites already hold the decrypted Blob, so no
// re-fetch happens: the bytes are handed to the native save path when it is
// available, and the previous anchor is kept for browser builds.
// Returns {status: 'saved'|'canceled'|'unsupported'} and never rejects for the
// expected failures - the caller decides what to tell the user.
function saveOrDownloadBlob(blob, filename, url, metadata) {
  var ft = window.iChatFileTransfer;
  var native = ft && typeof ft.nativeSaveAvailable === 'function' && ft.nativeSaveAvailable();
  // A 0-byte file is legitimate and must take the native path too; only a
  // missing blob falls back to the anchor.
  if (native && blob && typeof blob.size === 'number') {
    return ft.saveBlobToDisk(blob, Object.assign({ original_name: filename }, metadata || {}))
      .then(function (save) {
        if (save && save.status === 'saved' && window.showToast) {
          window.showToast('已保存到：' + (save.fileName || filename));
        }
        return save || { status: 'canceled' };
      })
      .catch(function (err) {
        window.showToast && window.showToast(err.message || '保存失败');
        return { status: 'failed' };
      });
  }
  var a = document.createElement('a');
  var temporaryUrl = url ? null : URL.createObjectURL(blob);
  a.href = url || temporaryUrl;
  a.download = filename;
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    document.body.removeChild(a);
    if (temporaryUrl) setTimeout(() => URL.revokeObjectURL(temporaryUrl), 1000);
  }
  return Promise.resolve({ status: 'unsupported' });
}

// After a successful native save, swap the "Done" label for an opener bound to
// the saved file. Opening is addressed by the grant token from that save, so
// the renderer cannot ask the shell to open an arbitrary path. For file types
// the shell refuses to execute (installers, scripts) the hint is shown and the
// plain "Done" label stays.
function offerOpenSavedFile(btn, save) {
  btn.classList.remove('downloading');
  var previousOpen = btn.parentNode && btn.parentNode.querySelector('[data-file-open]');
  if (previousOpen) previousOpen.remove();
  // Review round 1 (BLOCKER): "Done" may only mean the bytes are on disk. A
  // canceled dialog leaves nothing behind, and a failed save must be retryable
  // rather than looking successful next to an error toast.
  if (!save || save.status !== 'saved') {
    btn.classList.remove('downloaded');
    btn.innerHTML = save && save.status === 'failed'
      ? '<i data-lucide="alert-circle" class="w-4 h-4"></i> Retry'
      : '<i data-lucide="download" class="w-4 h-4"></i> Download';
    lucide.createIcons();
    return;
  }
  btn.classList.add('downloaded');
  btn.innerHTML = '<i data-lucide="check" class="w-4 h-4"></i> Done';
  if (!save.token) {
    lucide.createIcons();
    return;
  }
  var open = document.createElement('button');
  open.type = 'button';
  open.className = 'file-open-btn';
  open.setAttribute('data-file-open', '');
  open.innerHTML = '<i data-lucide="external-link" class="w-4 h-4"></i> 打开';
  open.addEventListener('click', function (event) {
    event.preventDefault();
    event.stopPropagation();
    open.disabled = true;
    window.iChatFileTransfer.openSavedFile(save.token).then(function (result) {
      open.disabled = false;
      if (result.status === 'opened' || result.status === 'unsupported') return;
      window.showToast && window.showToast(result.reason || '打开失败');
    }).catch(function () {
      open.disabled = false;
      window.showToast && window.showToast('打开失败');
    });
  });
  btn.parentNode && btn.parentNode.appendChild(open);
  lucide.createIcons();
}

// Round 3 review (MAJOR): the "browser build keeps its Done state" rule lived
// inline inside renderFileMessageBubble, where no test could reach it. It is a
// separate function now so the branch is directly covered.
// 'unsupported' means the browser anchor already fired and the download
// manager owns the file: the button must keep the pre-T19 Done state instead of
// being reset by offerOpenSavedFile.
function applySaveResultToDownloadButton(btn, save) {
  if (save && save.status === 'unsupported') {
    btn.classList.remove('downloading');
    btn.classList.add('downloaded');
    btn.innerHTML = '<i data-lucide="check" class="w-4 h-4"></i> Done';
    lucide.createIcons();
    return;
  }
  offerOpenSavedFile(btn, save);
}

// One download path for every MIME type.
//
// Round 5 review (F2/P2): this used to live inline inside
// renderFileMessageBubble and only ran the save for non-images, so an image
// above AUTO_IMAGE_PREVIEW_LIMIT_BYTES (which renders the plain bubble rather
// than the viewer) fetched the bytes, rendered a thumbnail and reported "Done"
// without ever asking the shell to write the file. Fetch -> preview -> save,
// unconditionally; the preview is presentation, the save is the action.
// Named so the behaviour can be driven directly from tests.
function runFileDownload(btn, container, conv, fileId) {
  var fid = (btn && btn.getAttribute ? btn.getAttribute('data-file-id') : null) || fileId;
  var convType = conv ? conv.type : 'single';
  if (!window.iChatFileTransfer || !window.iChatFileTransfer.fetchAndDecryptFile) {
    window.showToast && window.showToast('File transfer module not loaded.');
    return Promise.resolve(null);
  }
  if (btn.classList.contains?.('downloading')) return Promise.resolve(null);
  btn.classList.add('downloading');
  btn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> Downloading...';
  lucide.createIcons();
  return window.iChatFileTransfer.fetchAndDecryptFile(parseInt(fid, 10), convType, container?.dataset?.fileKeyAlgorithm).then(function (result) {
    if (!result || !result.blob) throw new Error('empty download');
    var previewEl = container && container.querySelector('.file-bubble-preview');
    if (previewEl && result.blob.type.indexOf('image/') === 0) {
      var img = document.createElement('img');
      var imageUrl = URL.createObjectURL(result.blob);
      img.addEventListener('load', () => URL.revokeObjectURL(imageUrl), { once: true });
      img.addEventListener('error', () => URL.revokeObjectURL(imageUrl), { once: true });
      img.src = imageUrl;
      previewEl.innerHTML = '';
      previewEl.appendChild(img);
      previewEl.classList.remove('hidden');
    }
    return saveOrDownloadBlob(
      result.blob,
      (result.metadata && result.metadata.original_name) || 'file',
      null,
      { fileId: parseInt(fid, 10) }
    ).then(function (save) {
      applySaveResultToDownloadButton(btn, save);
      return save;
    });
  }).catch(function (err) {
    btn.classList.remove('downloading');
    btn.innerHTML = '<i data-lucide="alert-circle" class="w-4 h-4"></i> Failed';
    lucide.createIcons();
    const status = err?.status ?? err?.details?.status;
    if (status === 401 || status === 403 || status === 404 || status === 410) {
      btn.textContent = '附件不可用';
      window.showToast?.(status === 401 ? '登录状态已失效，请重新登录。'
        : status === 403 ? '当前无权下载此附件。' : '此附件已不可用。');
      return null;
    }
    if (err?.code === 'download_resume_failed') {
      btn.textContent = '继续下载';
      window.showToast?.('下载中断，点击继续下载可复用已验证的分块。');
      return null;
    }
    console.error('File download failed:', err);
    window.showToast && window.showToast('Download failed: ' + ((err && err.message) || 'Unknown error'));
    return null;
  });
}

function downloadActiveImageViewer() {
  if (!activeImageViewer) return;
  // Round 2 review (MINOR): the earlier version appended the "open" button to
  // a detached div, so it never appeared. Round 3 (MINOR): saveOrDownloadBlob
  // already shows the "saved to" toast, so doing it again here doubled it.
  // The viewer only reports failures; the success toast is shared.
  return saveOrDownloadBlob(
    activeImageViewer.blob,
    imageViewerFilename(),
    null,
    { fileId: activeImageViewer.fileId }
  );
}

function rotateActiveImageViewer() {
  if (!activeImageViewer) return;
  activeImageViewer.rotation = (activeImageViewer.rotation - 90) % 360;
  updateImageViewerTransform();
}

function toggleImageViewerZoomPanel() {
  if (!activeImageViewer) return;
  var viewer = document.getElementById('image-preview-viewer');
  var panel = viewer && viewer.querySelector('.image-preview-zoom-panel');
  var range = viewer && viewer.querySelector('[data-image-viewer-zoom-range]');
  if (!panel) return;
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden') && range) {
    range.value = String(activeImageViewer.scale);
    range.focus();
  }
}

function setActiveImageViewerScale(scale) {
  if (!activeImageViewer) return;
  activeImageViewer.scale = Math.min(3, Math.max(1, Number(scale) || 1));
  if (activeImageViewer.scale === 1) {
    activeImageViewer.offsetX = 0;
    activeImageViewer.offsetY = 0;
  }
  updateImageViewerTransform();
}

function bumpActiveImageViewerScale(delta) {
  if (!activeImageViewer) return;
  setActiveImageViewerScale(activeImageViewer.scale + delta);
}

async function shareActiveImageViewer() {
  if (!activeImageViewer) return;
  try {
    if (activeImageViewer.blob && navigator.share) {
      var file = new File([activeImageViewer.blob], imageViewerFilename(), {
        type: activeImageViewer.blob.type || 'image/png',
      });
      if (!navigator.canShare || navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: imageViewerFilename() });
        return;
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(imageViewerFilename());
      window.showToast && window.showToast('Image name copied. Download to share this file.');
      return;
    }
    window.showToast && window.showToast('Sharing is not supported in this browser.');
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    console.error('Image share failed:', err);
    window.showToast && window.showToast('Share failed.');
  }
}

/**
 * Return the HTML for a message status icon (<i data-lucide="…">).
 * Used by both text and file bubble renderers so the DOM is consistent,
 * and by patchMessageStatusInPlace() for in-place updates.
 */
function renderStatusIconHtml(msg) {
  var iconName = 'check';
  var iconClass = 'msg-status-icon';
  var tooltip = '';
  var extraClass = '';

  if (msg.status === 'sending') {
    iconName = 'clock';
    iconClass += ' msg-status-sending';
    tooltip = currentLanguage === 'zh' ? '发送中...' : 'Sending...';
  } else if (msg.status === 'sent') {
    iconName = 'check';
    tooltip = currentLanguage === 'zh' ? '已发送' : 'Sent';
  } else if (msg.status === 'delivered') {
    iconName = 'check-check';
    tooltip = currentLanguage === 'zh' ? '已送达' : 'Delivered';
  } else if (msg.status === 'read') {
    iconName = 'check-check';
    iconClass += ' msg-status-read';
    extraClass = 'text-brand-light dark:text-brand-dark';
    tooltip = currentLanguage === 'zh' ? '已读' : 'Read';
  } else if (msg.status === 'failed' || msg.client_status === 'failed') {
    iconName = 'alert-circle';
    iconClass += ' msg-status-failed';
    tooltip = currentLanguage === 'zh' ? '发送失败' : 'Failed to send';
  }

  return '<i data-lucide="' + iconName + '" class="w-3.5 h-3.5 ' + iconClass + (extraClass ? ' ' + extraClass : '') + '" title="' + tooltip + '"></i>';
}

function senderAuthWarningLabel(warning) {
  if (warning?.includes('historical_master') || warning?.includes('revoked_device_history')) {
    const labels = [];
    if (warning.includes('historical_master')) labels.push(vaultText('historical_master', 'Sent by this contact’s previously verified identity'));
    if (warning.includes('revoked_device_history')) labels.push(vaultText('revoked_history', 'Historical message from a removed device'));
    return labels.join(' · ');
  }
  if (warning === 'historical_key') {
    return _t4(
      'Historical sender key unverified', '历史发件人密钥未经验证',
      '歷史寄件者金鑰未經驗證', '過去の送信者鍵は未認証'
    );
  }
  return _t4(
    'Legacy · sender unverified', '旧版 · 发件人未认证',
    '舊版 · 寄件者未驗證', '旧形式 · 送信者未認証'
  );
}

function renderSenderAuthWarning(msg) {
  return '<span>' + escapeHtml(senderAuthWarningLabel(msg.senderAuthWarning)) + '</span>';
}

function renderFileMessageBubble(div, msg, conv, groupMeta) {
  var _a = groupMeta || {}, isConsecutive = _a.isConsecutive, isFirstInGroup = _a.isFirstInGroup, isLastInGroup = _a.isLastInGroup;
  var messageType = msg.message_type || 'file';
  var fileData = msg.file || {};
  var fileId = msg.file_id || fileData.file_id;
  if (msg.fileKeyAlgorithm) div.dataset.fileKeyAlgorithm = msg.fileKeyAlgorithm;
  var kindLabel = messageType === 'image' ? 'Image' : messageType === 'sticker' ? 'Sticker' : 'File';

  var bubbleClass = msg.isSelf ? 'bubble-self' : 'bubble-peer';
  var messageTime = escapeHtml(msg.time || '');

  var avatarHtml = '';
  var senderName = msg.isSelf ? 'You' : getMessageSenderName(msg, conv);
  var senderNameHtml = '';
  if (!msg.isSelf && isFirstInGroup) {
    senderNameHtml = '<div class="message-sender-line"><span class="message-sender-name">' + escapeHtml(senderName) + '</span></div>';
  }
  if (!msg.isSelf) {
    if (isLastInGroup) {
      var avatarInfo = getSenderAvatarInfo(senderName, msg, conv);
      avatarHtml = '<div' + peerAvatarAttr(avatarInfo.userId) + ' class="message-avatar ' + avatarInfo.colorClass + '" title="' + escapeHtml(senderName) + '"' + avatarInfo.safeStyle + '>' + escapeHtml(avatarInfo.initials) + '</div>';
    } else {
      avatarHtml = '<div class="message-avatar-spacer" aria-hidden="true"></div>';
    }
  }

  var replyQuoteHtml = typeof renderInlineReplyQuote === 'function' ? renderInlineReplyQuote(msg, conv) : '';
  var checkboxHtml = '<div class="message-select-checkbox select-none ' + (isSelectingMessages ? '' : 'hidden') + '" id="msg-select-check-' + msg.id + '"><i data-lucide="' + (selectedMessageIds.includes(msg.id) ? 'check-circle-2' : 'circle') + '" class="w-5 h-5 text-textSecondary"></i></div>';

  var iconName = messageType === 'image' ? 'image' : messageType === 'sticker' ? 'sticker' : 'file-text';
  var fileSizeText = fileData.total_size_bytes ? formatFileSize(fileData.total_size_bytes) : '';
  var isAutoPreviewImage = messageType === 'image'
    && fileId
    && fileData.total_size_bytes
    && Number(fileData.total_size_bytes) <= AUTO_IMAGE_PREVIEW_LIMIT_BYTES;
  var captionText = String(msg.text || '').trim();
  var placeholderTexts = ['[image]', '[file]', '[sticker]', '[Image]', '[File]', '[Sticker]'];
  var captionHtml = captionText && placeholderTexts.indexOf(captionText) === -1 && captionText.indexOf('[无法解密') !== 0
    ? '<div class="file-bubble-caption">' + renderMessageContent(captionText) + '</div>'
    : '';

  if (isAutoPreviewImage) {
    div.innerHTML = checkboxHtml + avatarHtml +
      '<div class="message-bubble-custom file-bubble file-image-bubble ' + bubbleClass + '" data-message-id="' + msg.id + '" data-file-id="' + (fileId || '') + '">' +
      senderNameHtml +
      replyQuoteHtml +
      '<div class="file-image-frame is-loading" data-file-id="' + (fileId || '') + '">' +
        '<div class="file-image-loading"><i data-lucide="loader-2" class="w-6 h-6 animate-spin"></i></div>' +
      '</div>' +
      captionHtml +
      '<div class="file-image-meta">' +
        '<span>' + escapeHtml(fileSizeText) + '</span>' +
        (msg.senderAuthWarning ? renderSenderAuthWarning(msg) : '') +
        '<span>' + messageTime + '</span>' +
        (msg.isSelf ? renderStatusIconHtml(msg) : '') +
      '</div>' +
      '</div>';
    setTimeout(function () {
      applyImagePreviewToBubble(div, fileId, conv ? conv.type : 'single');
      if (div.querySelector('[data-lucide]')) lucide.createIcons();
    }, 0);
  } else {
    div.innerHTML = checkboxHtml + avatarHtml +
      '<div class="message-bubble-custom file-bubble ' + bubbleClass + '" data-message-id="' + msg.id + '" data-file-id="' + (fileId || '') + '">' +
      senderNameHtml +
      replyQuoteHtml +
      '<div class="file-bubble-content">' +
        '<div class="file-bubble-icon"><i data-lucide="' + iconName + '" class="w-8 h-8"></i></div>' +
        '<div class="file-bubble-info">' +
          '<div class="file-bubble-kind">' + escapeHtml(kindLabel) + '</div>' +
          '<div class="file-bubble-size">' + escapeHtml(fileSizeText) + '</div>' +
          '<button class="file-download-btn" data-file-id="' + (fileId || '') + '">' +
            '<i data-lucide="download" class="w-4 h-4"></i> Download' +
          '</button>' +
        '</div>' +
      '</div>' +
      '<div class="file-bubble-preview hidden"></div>' +
      captionHtml +
      '<div class="message-meta-line">' + (msg.senderAuthWarning ? renderSenderAuthWarning(msg) : '') +
      '<span>' + messageTime + '</span>' + (msg.isSelf ? renderStatusIconHtml(msg) : '') + '</div>' +
      '</div>';
  }

  // Attach download click handler
  var downloadBtn = div.querySelector('.file-download-btn');
  if (downloadBtn && fileId) {
    downloadBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      return runFileDownload(this, div, conv, fileId);
    });
  }

  div.onclick = function(e) {
    if (isSelectingMessages) { e.stopPropagation(); toggleMessageSelection(msg.id); }
  };
  div.oncontextmenu = function(e) {
    e.preventDefault();
    e.stopPropagation();
    if (typeof MessageActions !== 'undefined' && MessageActions.showMenu) {
      MessageActions.showMenu(e, msg, conv || conversationsById[activeChatId]);
    }
  };

  setTimeout(function() { if (div.querySelector('[data-lucide]')) lucide.createIcons(); }, 0);
  return div;
}

function formatFileSize(bytes) {
  if (!bytes || bytes === 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function createMessageBubbleElementNew(msg, groupMeta, conv) {
  if (typeof groupMeta === "boolean") {
    groupMeta = { isConsecutive: groupMeta, isFirstInGroup: !groupMeta, isLastInGroup: true };
  } else if (!groupMeta) {
    groupMeta = { isConsecutive: false, isFirstInGroup: true, isLastInGroup: true };
  }
  var _a = groupMeta, isConsecutive = _a.isConsecutive, isFirstInGroup = _a.isFirstInGroup, isLastInGroup = _a.isLastInGroup;
  var div = document.createElement("div");
  div.className = "message-row " + (isConsecutive ? "message-row-grouped " : "") + (isFirstInGroup ? "message-row-group-first " : "") + (isLastInGroup ? "message-row-group-last" : "");
  if (msg && msg.id != null) div.dataset.rowMessageId = String(msg.id);

  if (msg.isSystem || msg.decryptError) {
    div.className += " message-row-system";
    var text = msg.decryptError ? msg.text : getSystemMessageTranslation(msg.text);
    var canVerifyPeerKey = Boolean(msg.decryptError && msg.decryptErrorCode === "peer_key_changed" && msg.decryptErrorKey);
    var verifyBtnHtml = canVerifyPeerKey
      ? ' <button type="button" class="ichat-verify-peer-key-btn" style="margin-left:8px;padding:2px 8px;border-radius:999px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;font-size:12px;font-weight:600;">'
        + escapeHtml(currentLanguage === "zh" ? "核对新指纹" : "Verify New Fingerprint")
        + '</button>'
      : '';
    div.innerHTML = '<div class="system-capsule"><span>' + escapeHtml(text) + '</span>' + verifyBtnHtml + '</div>';
    if (msg.upgradeTrust) {
      addRecoveryButton(div, currentLanguage === 'zh' ? '核对 v3 指纹' : 'Verify v3 fingerprint', async () => {
        const { peerId, master } = msg.upgradeTrust;
        await window.iChatAuthenticatedE2EE.confirmMessageUpgrade(peerId, master);
        await retryFailedDecrypt(msg, msg.rawPayload);
        await syncCatchUp();
      });
    }
    if (msg.decryptErrorCode === 'local_key_missing' && msg.missing_legacy_key_version && window.iChatKeyVault?.current?.()) {
      addLegacyKeyRecoveryButtons(div);
    }
    if (canVerifyPeerKey) {
      var verifyBtn = div.querySelector(".ichat-verify-peer-key-btn");
      if (verifyBtn) {
        verifyBtn.addEventListener("click", function(e) {
          e.preventDefault();
          e.stopPropagation();
          verifyAndRetryPeerKeyMessages(msg);
        });
      }
    }
    setTimeout(function() { if (div.querySelector("[data-lucide]")) lucide.createIcons(); }, 0);
    return div;
  }

  // ── File / image / sticker message ───────────────────────────────
  if (msg.isFile || msg.file || msg.message_type === 'image' || msg.message_type === 'file' || msg.message_type === 'sticker') {
    div.className += msg.isSelf ? " message-row-self" : " message-row-peer";
    if (isSelectingMessages) div.className += " message-row-selecting";
    return renderFileMessageBubble(div, msg, conv, groupMeta);
  }

  if (!msg.isSystem) {
    div.onclick = function(e) {
      if (isSelectingMessages) { e.stopPropagation(); toggleMessageSelection(msg.id); }
    };
    div.oncontextmenu = function(e) {
      e.preventDefault();
      e.stopPropagation();
      if (typeof MessageActions !== 'undefined' && MessageActions.showMenu) {
        MessageActions.showMenu(e, msg, conv || conversationsById[activeChatId]);
      }
    };
  }

  var checkboxHtml = '<div class="message-select-checkbox select-none ' + (isSelectingMessages ? "" : "hidden") + '" id="msg-select-check-' + msg.id + '"><i data-lucide="' + (selectedMessageIds.includes(msg.id) ? "check-circle-2" : "circle") + '" class="w-5 h-5 text-textSecondary"></i></div>';

  var isGroup = conv && conv.type === "group";
  var senderName = msg.isSelf ? "You" : getMessageSenderName(msg, conv);
  var replyQuoteHtml = renderInlineReplyQuote(msg, conv);
  var messageText = renderMessageContent(msg.text);
  var messageTime = escapeHtml(msg.time || "");

  if (msg.isSelf) {
    div.className += " message-row-self";
    if (isSelectingMessages) div.className += " message-row-selecting";
    var statusIconHtml = renderStatusIconHtml(msg);
    div.innerHTML = checkboxHtml
      + '<div class="message-bubble-custom bubble-self" data-message-id="' + msg.id + '">'
      + replyQuoteHtml
      + '<div class="message-text-content">' + messageText + '</div>'
      + '<div class="message-meta-line">'
      + (msg.senderAuthWarning ? renderSenderAuthWarning(msg) : '')
      + '<span>' + messageTime + '</span>'
      + statusIconHtml
      + '</div></div>';
  } else {
    div.className += " message-row-peer";
    if (isSelectingMessages) div.className += " message-row-selecting";
    var avatarHtml = "";
    if (isLastInGroup) {
      var avatarInfo = getSenderAvatarInfo(senderName, msg, conv);
      avatarHtml = '<div' + peerAvatarAttr(avatarInfo.userId) + ' class="message-avatar ' + avatarInfo.colorClass + '" title="' + escapeHtml(senderName) + '"' + avatarInfo.safeStyle + '>' + escapeHtml(avatarInfo.initials) + '</div>';
    } else {
      avatarHtml = '<div class="message-avatar-spacer" aria-hidden="true"></div>';
    }
    var senderNameHtml = "";
    if (isFirstInGroup) {
      senderNameHtml = '<div class="message-sender-line"><span class="message-sender-name">' + escapeHtml(senderName) + '</span></div>';
    }
    div.innerHTML = checkboxHtml + avatarHtml
      + '<div class="message-bubble-custom bubble-peer" data-message-id="' + msg.id + '">'
      + senderNameHtml
      + replyQuoteHtml
      + '<div class="message-text-content">' + messageText + '</div>'
      + '<div class="message-meta-line">' + (msg.senderAuthWarning ? renderSenderAuthWarning(msg) : '')
      + '<span>' + messageTime + '</span></div>'
      + '</div>';
  }
  div.querySelectorAll(".message-reply-quote").forEach(function(replyQuote) {
    replyQuote.addEventListener("click", function(event) {
      event.preventDefault();
      event.stopPropagation();
      const targetId = replyQuote.dataset.replyMessageId;
      const targetBubble = Array.from(document.querySelectorAll(".message-bubble-custom[data-message-id]")).find(function(el) {
        return String(el.dataset.messageId) === String(targetId);
      });
      if (targetBubble) {
        targetBubble.scrollIntoView({ behavior: "smooth", block: "center" });
        targetBubble.classList.add("message-reply-jump-highlight");
        setTimeout(function() {
          targetBubble.classList.remove("message-reply-jump-highlight");
        }, 1600);
      }
    });
  });
  div.querySelectorAll(".message-spoiler").forEach(function(spoiler) {
    spoiler.addEventListener("click", function(event) {
      event.stopPropagation();
      spoiler.classList.add("is-revealed");
    });
    spoiler.addEventListener("keydown", function(event) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        spoiler.classList.add("is-revealed");
      }
    });
  });
  setTimeout(function() { if (div.querySelector("[data-lucide]")) lucide.createIcons(); }, 0);
  return div;
}

function addLegacyKeyRecoveryButtons(row) {
  addRecoveryButton(row, vaultText('import_legacy', 'Import an old key backup (JSON)'), () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = async () => {
      if (!input.files[0]) return;
      try {
        const { record } = await window.iChatKeyManager.readCompatibilityBackup(input.files[0]);
        await window.iChatKeyVault.current().importCompatibilityBackup(record);
        await retryCurrentVaultFailures({ legacyOnly: true });
      } catch (error) {
        window.showToast?.(vaultText(error.code === 'invalid_legacy_backup' ? error.code : 'operation_failed', error.message));
      }
    };
    input.click();
  });
  addRecoveryButton(row, vaultText('rotate_compat', 'Rotate roaming compatibility key'), async () => {
    if (!window.confirm(vaultText('rotate_confirm',
      'Rotate the compatibility key for future messages? Import the matching old key to recover this message.'))) return;
    await window.iChatKeyVault.current().rotateCompatKey();
    clearE2EEKeyError();
    window.showToast?.(vaultText('rotate_done', 'Compatibility key rotated.'));
  });
}

function addRecoveryButton(row, label, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ichat-verify-peer-key-btn ml-2 underline';
  button.textContent = label;
  button.addEventListener('click', async event => {
    event.stopPropagation();
    button.disabled = true;
    try {
      await action();
    } catch (cause) {
      if (cause.code !== 'unverified_upgrade') window.showToast?.(cause.message);
    } finally {
      button.disabled = false;
    }
  });
  row.querySelector('.system-capsule').appendChild(button);
}

// 13. UI Setup & Listeners
function setupEventListeners() {
  // Search filtering
  const searchInput = document.getElementById("sidebar-search");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      filterChatList(e.target.value.trim());
    });
    searchInput.addEventListener("focus", () => {
      navigateSidebar("search");
      if (typeof showSearchEmpty === "function") {
        const si0 = document.getElementById("search-sidebar-input");
        if (!si0 || !si0.value.trim()) showSearchEmpty();
      }
      setTimeout(() => {
        const si = document.getElementById("search-sidebar-input");
        if (si) si.focus();
      }, 100);
    });
  }

  const chatHeaderSearchBtn = document.getElementById("chat-header-search-btn");
  const chatSearchInput = document.getElementById("chat-search-input");
  const chatSearchClose = document.getElementById("chat-search-close");
  const chatSearchPrev = document.getElementById("chat-search-prev");
  const chatSearchNext = document.getElementById("chat-search-next");
  const chatSearchResultsEl = document.getElementById("chat-search-results");
  if (chatHeaderSearchBtn) {
    chatHeaderSearchBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openChatSearch();
    });
  }
  if (chatSearchInput) {
    chatSearchInput.addEventListener("input", () => runChatSearch(false));
    chatSearchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeChatSearch();
      } else if (e.key === "Enter") {
        e.preventDefault();
        activateChatSearchResult(chatSearchIndex < 0 ? 0 : chatSearchIndex + (e.shiftKey ? -1 : 1));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        activateChatSearchResult(chatSearchIndex < 0 ? 0 : chatSearchIndex + 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        activateChatSearchResult(chatSearchIndex < 0 ? chatSearchResults.length - 1 : chatSearchIndex - 1);
      }
    });
  }
  if (chatSearchClose) {
    chatSearchClose.addEventListener("click", (e) => {
      e.preventDefault();
      closeChatSearch();
    });
  }
  if (chatSearchPrev) {
    chatSearchPrev.addEventListener("click", (e) => {
      e.preventDefault();
      activateChatSearchResult(chatSearchIndex < 0 ? chatSearchResults.length - 1 : chatSearchIndex - 1);
    });
  }
  if (chatSearchNext) {
    chatSearchNext.addEventListener("click", (e) => {
      e.preventDefault();
      activateChatSearchResult(chatSearchIndex < 0 ? 0 : chatSearchIndex + 1);
    });
  }
  if (chatSearchResultsEl) {
    chatSearchResultsEl.addEventListener("click", (e) => {
      const item = e.target.closest(".chat-search-result-item");
      if (!item) return;
      activateChatSearchResult(Number(item.dataset.searchIndex || 0));
    });
  }

  // Enter to send message
  const chatInput = document.getElementById("chat-input-textarea");
  if (chatInput) {
    setupFormatToolbar();
    setupComposerFileDropAndPaste(chatInput);
    chatInput.addEventListener("input", () => {
      if (!activeChatId || chatInput.readOnly || chatInput.disabled) return;
      chatInput.draftOwner = activeChatId;
      setConversationDraft(activeChatId, chatInput.value);
      refreshConversationDraftPreview(activeChatId);
    });
    chatInput.addEventListener("keydown", (e) => {
      var key = e.key.toLowerCase();
      var handledFormat = null;
      if (e.ctrlKey && !e.shiftKey && key === "b") handledFormat = "bold";
      else if (e.ctrlKey && !e.shiftKey && key === "i") handledFormat = "italic";
      else if (e.ctrlKey && !e.shiftKey && key === "u") handledFormat = "underline";
      else if (e.ctrlKey && e.shiftKey && key === "x") handledFormat = "strike";
      else if (e.ctrlKey && e.shiftKey && key === "m") handledFormat = "code";
      else if (e.ctrlKey && e.shiftKey && key === "h") handledFormat = "spoiler";
      else if (e.ctrlKey && e.shiftKey && (key === "9" || e.key === "(")) handledFormat = "quote";
      else if (e.ctrlKey && !e.shiftKey && key === "k") handledFormat = "link";

      if (handledFormat) {
        e.preventDefault();
        wrapTextareaSelection(handledFormat);
        return;
      }

      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });
    // T14: Send typing.start / typing.stop via WebSocket
    let typingTimer = null;
    let typingSent = false;
    chatInput.addEventListener("input", () => {
      if (!activeChatId || !wsClient || !wsClient.sendPayload) return;
      if (!typingSent) {
        wsClient.sendPayload({
          event: "typing.start",
          data: { conversation_id: activeChatId }
        });
        typingSent = true;
      }
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => {
        if (wsClient && wsClient.sendPayload) {
          wsClient.sendPayload({
            event: "typing.stop",
            data: { conversation_id: activeChatId }
          });
        }
        typingSent = false;
      }, 2500);
    });
  }

  // Left Hamburger Drawer toggles
  const drawerBtn = document.getElementById("drawer-btn");
  const drawerOverlay = document.getElementById("drawer-menu-overlay");
  if (drawerOverlay) {
    drawerOverlay.addEventListener("click", toggleDrawer);
  }

  // Profile/Settings toggles
  const menuSettings = document.getElementById("menu-settings-btn");
  const menuProfile = document.getElementById("menu-profile-btn");
  const settingsBack = document.getElementById("settings-back-btn");
  if (menuSettings) {
    menuSettings.addEventListener("click", () => {
      navigateSidebar('settings-home');
      toggleDrawer();
    });
  }
  if (menuProfile) {
    menuProfile.addEventListener("click", () => {
      navigateSidebar('settings-home');
      toggleDrawer();
    });
  }
  if (settingsBack) {
    settingsBack.addEventListener("click", hideSettingsPanel);
  }

  // Theme switch checkbox
  const themeSwitch = document.getElementById("theme-toggle-switch");
  if (themeSwitch) {
    themeSwitch.addEventListener("change", () => {
      window.toggleTheme();
    });
  }

  // Right Profile Details Panel Toggles
  window.toggleRightPanel = function(e) {
    if (e) e.stopPropagation();
    const rightDetailsPanel = document.getElementById("right-panel");
    if (!rightDetailsPanel) return;
    rightDetailsPanel.classList.toggle("collapsed");
    if (typeof window.syncLandscapeSidebarWidth === "function") {
      window.syncLandscapeSidebarWidth();
    }
    if (window.lucide) {
      window.lucide.createIcons();
    }
  };

  const chatHeaderDetails = document.getElementById("chat-header-details");
  const chatHeaderInfoBtn = document.getElementById("chat-header-info-btn");
  const closeDetailsBtn = document.querySelector("[data-ichat-onclick='window.toggleRightPanel()'].chat-details-close, #close-details-btn");

  [chatHeaderDetails, chatHeaderInfoBtn].forEach((btn) => {
    if (btn) btn.addEventListener("click", window.toggleRightPanel);
  });
  if (closeDetailsBtn) {
    closeDetailsBtn.addEventListener("click", window.toggleRightPanel);
  }

  const chatHeaderMoreBtn = document.getElementById("chat-header-more-btn");
  if (chatHeaderMoreBtn) {
    chatHeaderMoreBtn.addEventListener("click", window.toggleMoreMenu);
  }

  // Close dropdowns on outside click
  document.addEventListener("click", (e) => {
    // 1. More menu
    const moreDropdown = document.getElementById("chat-header-more-dropdown");
    const moreBtn = document.getElementById("chat-header-more-btn");
    if (moreDropdown && !moreDropdown.classList.contains("hidden")) {
      if (moreBtn && !moreBtn.contains(e.target) && !moreDropdown.contains(e.target)) {
        moreDropdown.classList.add("hidden");
        moreBtn.classList.remove("bg-bgSearch", "text-textMain");
      }
    }
    // AI More menu
    const aiMoreDropdown = document.getElementById("ai-header-more-dropdown");
    const aiMoreBtn = document.getElementById("ai-header-more-btn");
    if (aiMoreDropdown && !aiMoreDropdown.classList.contains("hidden")) {
      if (aiMoreBtn && !aiMoreBtn.contains(e.target) && !aiMoreDropdown.contains(e.target)) {
        aiMoreDropdown.classList.add("hidden");
      }
    }
    // 2. Main menu
    const mainDropdown = document.getElementById("main-menu-dropdown");
    const mainBtn = document.getElementById("drawer-btn");
    const mainSubmenu = document.getElementById("main-menu-more-submenu");
    if (mainDropdown && !mainDropdown.classList.contains("hidden")) {
      if (
        mainBtn
        && !mainBtn.contains(e.target)
        && !mainDropdown.contains(e.target)
        && !(mainSubmenu && mainSubmenu.contains(e.target))
      ) {
        mainDropdown.classList.add("hidden");
        mainBtn.classList.remove("bg-bgSearch", "text-textMain");
        const menuMoreBtn = document.getElementById("menu-more-btn");
        if (mainSubmenu) {
          mainSubmenu.classList.add("hidden");
          mainSubmenu.style.left = "";
          mainSubmenu.style.top = "";
        }
        if (menuMoreBtn) menuMoreBtn.classList.remove("is-open");
      }
    }
    if (mainSubmenu && !mainSubmenu.classList.contains("hidden")
        && (!mainDropdown || mainDropdown.classList.contains("hidden"))) {
      closeMainMenuMoreSubmenu();
    }
    // 3. Settings home more menu
    const settingsMoreDropdown = document.getElementById("settings-home-more-dropdown");
    const settingsMoreBtn = document.getElementById("settings-home-more-btn");
    if (settingsMoreDropdown && !settingsMoreDropdown.classList.contains("hidden")) {
      if (settingsMoreBtn && !settingsMoreBtn.contains(e.target) && !settingsMoreDropdown.contains(e.target)) {
        settingsMoreDropdown.classList.add("hidden");
        settingsMoreBtn.classList.remove("active");
      }
    }
    // 4. Contacts FAB menu (P2 T09)
    const fabMenu = document.getElementById("contacts-fab-menu");
    const fabBtn = document.getElementById("contacts-fab-btn");
    if (fabMenu && !fabMenu.classList.contains("hidden")) {
      if (fabBtn && !fabBtn.contains(e.target) && !fabMenu.contains(e.target)) {
        closeContactsFab();
      }
    }
    // 5. Collapse overlay right panel on outside click in narrow/medium landscape (768px–1279px)
    if (window.innerWidth >= 768 && window.innerWidth < 1280) {
      const rightPanel = document.getElementById("right-panel");
      if (rightPanel && !rightPanel.classList.contains("collapsed")) {
        const path = typeof e.composedPath === "function" ? e.composedPath() : null;
        const targetEl = e.target instanceof Element
          ? e.target
          : (e.target && e.target.parentElement) || null;
        const clickedInsidePanel = path
          ? path.includes(rightPanel)
          : Boolean(targetEl && rightPanel.contains(targetEl));
        const triggerSelector = "#chat-header-details, #chat-header-info-btn, [data-ichat-onclick*='toggleAiRightPanel']";
        const clickedHeaderTrigger = path
          ? path.some((node) => node instanceof Element && node.matches(triggerSelector))
          : Boolean(targetEl && targetEl.closest(triggerSelector));
        if (!clickedInsidePanel && !clickedHeaderTrigger) {
          rightPanel.classList.add("collapsed");
        }
      }
    }
  });

  // Handle ESC key press to close dropdowns and modals
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const moreDropdown = document.getElementById("chat-header-more-dropdown");
      const moreBtn = document.getElementById("chat-header-more-btn");
      if (moreDropdown && !moreDropdown.classList.contains("hidden")) {
        moreDropdown.classList.add("hidden");
        if (moreBtn) moreBtn.classList.remove("bg-bgSearch", "text-textMain");
      }
      const mainDropdown = document.getElementById("main-menu-dropdown");
      const mainBtn = document.getElementById("drawer-btn");
      if (mainDropdown && !mainDropdown.classList.contains("hidden")) {
        mainDropdown.classList.add("hidden");
        if (mainBtn) mainBtn.classList.remove("bg-bgSearch", "text-textMain");
      }
      closeMainMenuMoreSubmenu();
      const settingsMoreDropdown = document.getElementById("settings-home-more-dropdown");
      const settingsMoreBtn = document.getElementById("settings-home-more-btn");
      if (settingsMoreDropdown && !settingsMoreDropdown.classList.contains("hidden")) {
        settingsMoreDropdown.classList.add("hidden");
        if (settingsMoreBtn) settingsMoreBtn.classList.remove("active");
      }
      closeReportModal();
      closeDeleteConfirmModal();
      closeLogoutConfirmModal();
      closeQRCodeModal();
      closeFingerprintModal();
      if (typeof closeBirthdayModal === 'function') closeBirthdayModal();
      ["group-modal", "contacts-modal"].forEach((modalId) => {
        const m = document.getElementById(modalId);
        if (m && !m.classList.contains("hidden")) {
          m.classList.remove("flex");
          m.classList.add("hidden");
        }
      });
      if (typeof closeClearAllModal === 'function') closeClearAllModal();
      closeVisibilityPicker();
      closeAutoDeletePicker();
      closeBlockedUsersList();
      closePrivacyConfirmModal();
      closeContactsFab();
      if (window.innerWidth >= 768 && window.innerWidth < 1280) {
        const rightPanel = document.getElementById("right-panel");
        if (rightPanel && !rightPanel.classList.contains("collapsed")) {
          rightPanel.classList.add("collapsed");
        }
      }
    }
  });

  // Close workspace modals when clicking directly on their backdrop
  [
    ["delete-conversation-modal", () => closeDeleteConfirmModal()],
    ["logout-confirm-modal", () => closeLogoutConfirmModal()],
    ["qr-code-modal", () => closeQRCodeModal()],
    ["fingerprint-modal", () => closeFingerprintModal()],
    ["birthday-modal", () => { if (typeof closeBirthdayModal === "function") closeBirthdayModal(); }],
    ["group-modal", () => {
      const m = document.getElementById("group-modal");
      if (m) { m.classList.remove("flex"); m.classList.add("hidden"); }
    }],
    ["contacts-modal", () => {
      const m = document.getElementById("contacts-modal");
      if (m) { m.classList.remove("flex"); m.classList.add("hidden"); }
    }],
    ["privacy-blocked-modal", () => closeBlockedUsersList()],
  ].forEach(([modalId, closeFn]) => {
    const modalEl = document.getElementById(modalId);
    if (modalEl) {
      modalEl.addEventListener("click", (ev) => {
        if (ev.target === modalEl) closeFn();
      });
    }
  });

  // Close main dropdown when scrolling sidebar list
  const sidebarScrollContainer = document.querySelector('#sidebar-chat-view .overflow-y-auto');
  if (sidebarScrollContainer) {
    sidebarScrollContainer.addEventListener("scroll", () => {
      const mainDropdown = document.getElementById("main-menu-dropdown");
      const mainBtn = document.getElementById("drawer-btn");
      if (mainDropdown && !mainDropdown.classList.contains("hidden")) {
        mainDropdown.classList.add("hidden");
        if (mainBtn) mainBtn.classList.remove("bg-bgSearch", "text-textMain");
      }
    });
  }

  // Close header dropdown when scrolling message window
  const msgHistoryContainer = document.getElementById("message-history-container");
  if (msgHistoryContainer) {
    msgHistoryContainer.addEventListener("scroll", () => {
      const moreDropdown = document.getElementById("chat-header-more-dropdown");
      const moreBtn = document.getElementById("chat-header-more-btn");
      if (moreDropdown && !moreDropdown.classList.contains("hidden")) {
        moreDropdown.classList.add("hidden");
        if (moreBtn) moreBtn.classList.remove("bg-bgSearch", "text-textMain");
      }
    });
  }

  // Clear Crypto Console Log
  const clearConsoleBtn = document.getElementById("clear-crypto-console-btn");
  if (clearConsoleBtn) {
    clearConsoleBtn.addEventListener("click", () => {
      const logEl = document.getElementById("crypto-console-log");
      if (logEl) {
        logEl.textContent = "[Crypto Console Cleared]";
      }
    });
  }

  // Group Modal / Sidebar Listeners
  const newGroupButtons = document.querySelectorAll("#menu-new-group-btn, [data-action='new-group']");
  newGroupButtons.forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      // Close drawer if open
      const overlay = document.getElementById("drawer-menu-overlay");
      const content = document.getElementById("drawer-menu-content");
      if (overlay && content) {
        overlay.classList.add("hidden");
        content.classList.add("-translate-x-full");
      }
      // Close hamburger menu dropdown if open
      const dropdown = document.getElementById("main-menu-dropdown");
      if (dropdown) dropdown.classList.add("hidden");
      
      startGroupCreationFromGroups();
    });
  });

  // Contacts Modal Listeners
  const contactsModal = document.getElementById("contacts-modal");
  const menuContactsBtn = document.getElementById("menu-contacts-btn");
  const closeContactsModalBtn = document.getElementById("close-contacts-modal-btn");
  const submitContactsModalBtn = document.getElementById("submit-contacts-modal-btn");
  const contactUsernameInput = document.getElementById("contact-username");

  if (menuContactsBtn) {
    menuContactsBtn.addEventListener("click", () => {
      toggleDrawer();
      if (contactsModal) {
        contactsModal.classList.remove("hidden");
        contactsModal.classList.add("flex");
      }
    });
  }
  if (closeContactsModalBtn) {
    closeContactsModalBtn.addEventListener("click", () => {
      if (contactsModal) {
        contactsModal.classList.add("hidden");
        contactsModal.classList.remove("flex");
      }
    });
  }
  if (submitContactsModalBtn) {
    submitContactsModalBtn.addEventListener("click", async () => {
      const username = contactUsernameInput.value.trim();
      if (!username) return alert("Please enter a username.");
      await handleAddContact(username);
      contactUsernameInput.value = "";
      if (contactsModal) {
        contactsModal.classList.add("hidden");
        contactsModal.classList.remove("flex");
      }
    });
  }

  // Window resize to restore desktop sidebar layout
  let wasWide = window.innerWidth >= 768;
  window.addEventListener("resize", () => {
    const wide = window.innerWidth >= 768;
    const returningToPortrait = wasWide && !wide;
    wasWide = wide;
    if (wide) {
      const standalone = isStandaloneMobilePanel();
      const layout = document.querySelector(".chat-layout");
      if (layout && !standalone) layout.classList.remove("chat-window-active");
      document.getElementById("sidebar-container").classList.remove("hidden", "w-full");
      document.getElementById("chat-window-container").classList.remove("w-full");
      if (!standalone) {
        const activeChatEl = document.getElementById("active-chat-window");
        const aiWinEl = document.getElementById("ai-assistant-window");
        const emptyStateEl = document.getElementById("empty-state-window");
        if (activeChatId) {
          document.getElementById("chat-window-container").classList.remove("hidden");
          if (activeChatEl) activeChatEl.classList.remove("hidden");
          if (aiWinEl) aiWinEl.classList.add("hidden");
          if (emptyStateEl) emptyStateEl.classList.add("hidden");
        } else if (activeSpecialChatId) {
          document.getElementById("chat-window-container").classList.remove("hidden");
          if (aiWinEl) aiWinEl.classList.remove("hidden");
          if (activeChatEl) activeChatEl.classList.add("hidden");
          if (emptyStateEl) emptyStateEl.classList.add("hidden");
        } else {
          document.getElementById("chat-window-container").classList.remove("hidden");
          if (activeChatEl) activeChatEl.classList.add("hidden");
          if (aiWinEl) aiWinEl.classList.add("hidden");
          if (emptyStateEl) emptyStateEl.classList.remove("hidden");
        }
      } else {
        document.getElementById("chat-window-container").classList.remove("hidden");
      }
      syncMobileDockState();
    } else {
      handleMobileNavigation(returningToPortrait && Boolean(window.iChatAndroid));
    }
  });

  window.addEventListener("hashchange", () => handleMobileNavigation());
  setupMobileViewportHandler();
  syncMobileDockState();
  syncMobileDockUnread();

  // P2 T10: Search sidebar input with debounce
  var searchSidebarInput = document.getElementById('search-sidebar-input');
  if (searchSidebarInput) {
    searchSidebarInput.addEventListener('input', function() {
      clearTimeout(searchDebounceTimer);
      var clearBtn = document.getElementById('search-sidebar-clear');
      if (clearBtn) clearBtn.classList.toggle('hidden', !this.value.trim());
      searchDebounceTimer = setTimeout(performSearch, 300);
    });
    searchSidebarInput.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') {
        clearSearchSidebar();
      }
    });
  }

  // AI Assistant Search & Action Hooks
  const aiSearchInput = document.getElementById("ai-search-input");
  const aiSearchClose = document.getElementById("ai-search-close");
  const aiSearchPrev = document.getElementById("ai-search-prev");
  const aiSearchNext = document.getElementById("ai-search-next");
  const aiSearchResultsEl = document.getElementById("ai-search-results");
  if (aiSearchInput) {
    aiSearchInput.addEventListener("input", () => runAiSearch(false));
    aiSearchInput.addEventListener("keydown", (e) => {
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
  if (aiSearchClose) {
    aiSearchClose.addEventListener("click", (e) => {
      e.preventDefault();
      closeAiSearch();
    });
  }
  if (aiSearchPrev) {
    aiSearchPrev.addEventListener("click", (e) => {
      e.preventDefault();
      activateAiSearchResult(aiSearchIndex < 0 ? aiSearchResults.length - 1 : aiSearchIndex - 1);
    });
  }
  if (aiSearchNext) {
    aiSearchNext.addEventListener("click", (e) => {
      e.preventDefault();
      activateAiSearchResult(aiSearchIndex < 0 ? 0 : aiSearchIndex + 1);
    });
  }
  if (aiSearchResultsEl) {
    aiSearchResultsEl.addEventListener("click", (e) => {
      const item = e.target.closest(".chat-search-result-item");
      if (!item) return;
      activateAiSearchResult(Number(item.dataset.searchIndex || 0));
    });
  }

  // Right Details Panel Search Button Hook
  const rightPanelSearchBtn = document.getElementById("right-panel-action-search");
  if (rightPanelSearchBtn) {
    rightPanelSearchBtn.addEventListener("click", () => {
      const aiWindow = document.getElementById("ai-assistant-window");
      if (aiWindow && !aiWindow.classList.contains("hidden")) {
        openAiSearch();
      } else {
        openChatSearch();
      }
    });
  }
}

// 14. Additional Interface Utilities
function scrollToBottom() {
  const container = document.getElementById("message-history-container");
  if (container) {
    container.scrollTop = container.scrollHeight;
  }
}

function filterChatList(query) {
  const cleaned = query.toLowerCase();
  conversations.forEach(chat => {
    const el = document.getElementById(`chat-item-wrapper-${chat.id}`);
    if (!el) return;
    if (chat.name.toLowerCase().includes(cleaned)) {
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
  });
}

function toggleDrawer() {
  // Close main menu dropdown popover
  const mainDropdown = document.getElementById("main-menu-dropdown");
  const mainBtn = document.getElementById("drawer-btn");
  if (mainDropdown) {
    mainDropdown.classList.add("hidden");
    if (mainBtn) mainBtn.classList.remove("bg-bgSearch", "text-textMain");
  }

  // Fallback drawer overlay if exists
  const overlay = document.getElementById("drawer-menu-overlay");
  const content = document.getElementById("drawer-menu-content");
  if (overlay && content) {
    overlay.classList.add("hidden");
    content.classList.add("-translate-x-full");
  }
}

// Phase 2 sidebar navigation — supports chat/settings/contacts/search and settings subpages.
let lastSidebarView = 'chat';

function navigateSidebar(viewName) {
  if (viewName !== lastSidebarView) groupPageEpoch++;
  if (viewName === 'group-add-members' && !groupDraftReady && isProfileOwnerCurrent()) bindGroupDraft();
  lastSidebarView = viewName;
  var views = [
    'chat',
    'settings-home',
    'settings-profile',
    'contacts',
    'groups',
    'search',
    'notifications',
    'data-storage',
    'privacy-security',
    'privacy-keys',
    'privacy-status',
    'general-settings',
    'chat-folders',
    'stickers-emoji',
    'language',
    'sessions-shortcuts',
    'accounts-switcher',
    'settings-birthday',
    'group-add-members',
    'group-create-final'
  ];
  views.forEach(function(name) {
    var el = name === 'chat'
      ? document.getElementById('sidebar-chat-view')
      : document.getElementById('sidebar-view-' + name);
    if (el) el.classList.toggle('hidden', name !== viewName);
  });
  // On mobile, return to sidebar shell when navigating sidebar views
  if (window.innerWidth < 768) {
    var layoutEl = document.querySelector('.chat-layout');
    if (layoutEl) layoutEl.classList.remove('chat-window-active');
    var sidebarEl = document.getElementById('sidebar-container');
    var chatWinEl = document.getElementById('chat-window-container');
    var activeChatEl = document.getElementById('active-chat-window');
    var aiWinEl = document.getElementById('ai-assistant-window');
    if (sidebarEl) sidebarEl.classList.remove('hidden');
    if (activeChatEl) activeChatEl.classList.add('hidden');
    if (aiWinEl) aiWinEl.classList.add('hidden');
    if (chatWinEl) chatWinEl.classList.add('hidden');
    if (window.location.hash === '#chat-open' || window.location.hash === '#ai-assistant-open') {
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', (window.location.pathname || '/') + (window.location.search || ''));
        if (window.location.hash) window.location.hash = '';
      } else {
        window.location.hash = '';
      }
    }
  }
  if (typeof window.syncMobileDockState === 'function') {
    window.syncMobileDockState();
  }
  // Refresh data-storage stats when navigating to that view
  if (viewName === 'data-storage' && typeof renderStorageUsage === 'function') {
    setTimeout(function() { renderStorageUsage(); }, 150);
  }
  if (viewName === 'privacy-keys') refreshKeyUI();
  if (viewName === 'privacy-status') refreshSecurityStatus();
  // Refresh privacy settings when navigating to that view
  if (viewName === 'privacy-security' && typeof refreshPrivacySecurity === 'function') {
    setTimeout(function() { refreshPrivacySecurity(); }, 150);
  }
  if (viewName === 'general-settings' && typeof refreshGeneralSettings === 'function') {
    setTimeout(function() { refreshGeneralSettings(); }, 150);
  }
  if (viewName === 'chat-folders' && typeof refreshChatFoldersSettings === 'function') {
    setTimeout(function() { refreshChatFoldersSettings(); }, 150);
  }
  // Refresh account switcher list when navigating to it (P2 T11)
  if (viewName === 'accounts-switcher') {
    setTimeout(function() { renderAccountsSwitcher(); }, 50);
  }
  if (viewName === 'groups') {
    setTimeout(function() { renderGroupsSidebar(); }, 50);
  }
  // Re-render lucide icons after view switch
  if (window.lucide) setTimeout(function() { lucide.createIcons(); }, 50);
}

// Backward-compatible wrappers
function showSettingsPanel() {
  navigateSidebar('settings-home');
}

function hideSettingsPanel() {
  navigateSidebar('chat');
}

// ============================================================================
// P2 T11: Multi-Account Add & Switch
// ============================================================================

function getSavedAccounts() {
  try {
    return JSON.parse(localStorage.getItem('ichat_accounts') || '[]');
  } catch (e) {
    return [];
  }
}

function saveAccountToLocalList(user) {
  if (!user || !user.username) return;
  var accounts = getSavedAccounts();
  // Remove existing entry for this username (dedup)
  accounts = accounts.filter(function(a) { return a.username !== user.username; });
  // Add to front
  accounts.unshift({
    username: user.username,
    initials: user.initials || user.username[0].toUpperCase(),
    email: user.email || '',
    addedAt: Date.now()
  });
  // Keep max 10 accounts
  if (accounts.length > 10) accounts = accounts.slice(0, 10);
  try {
    localStorage.setItem('ichat_accounts', JSON.stringify(accounts));
  } catch (e) {
    // localStorage full or unavailable
  }
}

function removeSavedAccount(username) {
  var accounts = getSavedAccounts().filter(function(a) { return a.username !== username; });
  try {
    localStorage.setItem('ichat_accounts', JSON.stringify(accounts));
  } catch (e) {}
}

function autoSaveCurrentAccount() {
  var keyScript = document.getElementById('ichat-key-manager-script');
  if (!keyScript) return;
  var username = keyScript.dataset.username;
  if (!username) return;
  var initials = username[0].toUpperCase();
  var email = keyScript.dataset.email || '';
  saveAccountToLocalList({ username: username, initials: initials, email: email });

  // If coming from 'add account' flow, clear the URL param
  var params = new URLSearchParams(window.location.search);
  if (params.get('add_account') === '1') {
    params.delete('add_account');
    var newUrl = window.location.pathname + (params.toString() ? '?' + params.toString() : '');
    if (window.history && window.history.replaceState) {
      window.history.replaceState({}, '', newUrl);
    }
  }
}

function renderAccountsSwitcher() {
  var list = document.getElementById('accounts-switcher-list');
  if (!list) return;
  var accounts = getSavedAccounts();
  var keyScript = document.getElementById('ichat-key-manager-script');
  var currentUsername = keyScript ? keyScript.dataset.username : '';

  list.innerHTML = '';

  if (!accounts.length) {
    list.innerHTML = '<div class="text-xs text-textSecondary text-center py-8">' +
      (currentLanguage === 'zh' ? '暂无已保存的账号。点击下方按钮添加新账号。' : 'No saved accounts. Tap below to add one.') +
      '</div>';
    return;
  }

  accounts.forEach(function(acc) {
    var isCurrent = acc.username === currentUsername;
    var card = document.createElement('div');
    card.className = 'account-card' + (isCurrent ? ' account-card-current' : '');
    card.innerHTML =
      '<div class="account-card-avatar">' + escapeHtml(acc.initials) + '</div>' +
      '<div class="flex-1 min-w-0">' +
        '<div class="text-sm font-semibold text-textMain truncate">' + escapeHtml(acc.username) +
          (isCurrent ? ' <span class="text-[10px] text-brand-light dark:text-brand-dark font-medium ml-1">' + (currentLanguage === 'zh' ? '当前' : 'Current') + '</span>' : '') +
        '</div>' +
        '<div class="text-[11px] text-textSecondary truncate">' + (acc.email ? escapeHtml(acc.email) : '') + '</div>' +
      '</div>';

    if (!isCurrent) {
      var btn = document.createElement('button');
      btn.className = 'text-xs font-semibold text-brand-light dark:text-brand-dark hover:underline flex-shrink-0 ml-2';
      btn.textContent = currentLanguage === 'zh' ? '切换' : 'Switch';
      btn.onclick = function(e) {
        e.stopPropagation();
        switchToAccount(acc.username);
      };
      card.appendChild(btn);
    }

    // Long-press or right-click to remove
    card.addEventListener('contextmenu', function(e) {
      e.preventDefault();
      if (isCurrent) {
        window.showToast(currentLanguage === 'zh' ? '不能移除当前账号' : 'Cannot remove current account');
        return;
      }
      var confirmMsg = currentLanguage === 'zh'
        ? '确定从列表中移除账号 "' + acc.username + '" ？'
        : 'Remove "' + acc.username + '" from the account list?';
      if (window.confirm(confirmMsg)) {
        removeSavedAccount(acc.username);
        renderAccountsSwitcher();
      }
    });

    list.appendChild(card);
  });

  if (window.lucide) window.lucide.createIcons();
}

function switchGroupSession(url) {
  if (groupSwitchPending) return;
  groupPageEpoch++;
  if (!window.iChatKeyVault?.switchAccount) {
    window.location.href = url;
    return;
  }
  groupSwitchPending = true;
  return window.iChatKeyVault.switchAccount(url).catch(error => {
    window.showToast(error.message);
  }).finally(() => {
    // The backup dialog may also cancel a switch without an exception.
    groupSwitchPending = false;
  });
}

function switchToAccount(username) {
  var msg = currentLanguage === 'zh'
    ? '切换到账号 "' + username + '" ？当前会话将退出。'
    : 'Switch to "' + username + '"? You will be logged out of the current account.';
  if (!window.confirm(msg)) return;
  // T11: logout then redirect to login to switch accounts
  const url = '/logout/?mode=switch&next=' + encodeURIComponent('/login/?next=/');
  switchGroupSession(url);
}

function addNewAccount() {
  // T11: logout first so login_view won't redirect authenticated users away
  const url = '/logout/?mode=switch&next=' + encodeURIComponent('/login/?next=' + encodeURIComponent('/?add_account=1'));
  switchGroupSession(url);
}

// ============================================================================
// P2 T09: Contacts FAB (Floating Action Button) & header search
// ============================================================================

function toggleContactsFab(event) {
  event.stopPropagation();
  const btn = document.getElementById('contacts-fab-btn');
  const menu = document.getElementById('contacts-fab-menu');
  if (!btn || !menu) return;
  const isOpen = !menu.classList.contains('hidden');
  if (isOpen) {
    menu.classList.add('hidden');
    btn.classList.remove('expanded');
  } else {
    menu.classList.remove('hidden');
    btn.classList.add('expanded');
    if (window.lucide) lucide.createIcons();
  }
}

function fabNewPrivateChat(event) {
  event.stopPropagation();
  closeContactsFab();
  // Open the existing contacts modal for adding a contact to start a private chat
  const contactsModal = document.getElementById('contacts-modal');
  if (contactsModal) {
    contactsModal.classList.remove('hidden');
    contactsModal.classList.add('flex');
  }
}

function fabNewGroup(event) {
  event.stopPropagation();
  closeContactsFab();
  startGroupCreationFromGroups();
}

function fabNewChannel(event) {
  event.stopPropagation();
  closeContactsFab();
  window.showToast(_t4('Channels are not yet available', '频道功能暂未开放', '頻道功能暫未開放', 'チャンネル機能はまだ利用できません'));
}

function closeContactsFab() {
  const btn = document.getElementById('contacts-fab-btn');
  const menu = document.getElementById('contacts-fab-menu');
  if (menu) menu.classList.add('hidden');
  if (btn) btn.classList.remove('expanded');
}

function filterContactsInSidebar(query) {
  const trimmed = (query || '').toLowerCase().trim();
  const sections = document.querySelectorAll('#sidebar-contacts-content .contacts-section-block, #sidebar-contacts-content > .divide-y > div');
  const contactItems = document.querySelectorAll('#sidebar-contacts-content [data-contact-search]');

  if (!trimmed) {
    // Show all sections, all items
    if (sections.length) sections.forEach(function(s) { s.style.display = ''; });
    contactItems.forEach(function(el) { el.style.display = ''; });
    return;
  }

  contactItems.forEach(function(el) {
    const searchText = (el.getAttribute('data-contact-search') || '').toLowerCase();
    el.style.display = searchText.includes(trimmed) ? '' : 'none';
  });

  // Hide section headers when searching (simplifies view)
  if (sections.length) {
    sections.forEach(function(s) {
      // Keep visible if it contains visible contact items
      const visibleItems = s.querySelectorAll('[data-contact-search]');
      let hasVisible = false;
      visibleItems.forEach(function(item) {
        if (item.style.display !== 'none') hasVisible = true;
      });
      s.style.display = hasVisible ? '' : 'none';
    });
  }
}

// ============================================================================
// P2 T10: Search Sidebar
// ============================================================================

function switchSearchTab(tab) {
  currentSearchTab = tab;
  // Update active tab styling
  document.querySelectorAll('.search-type-tab').forEach(function(btn) {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tab);
  });
  // Show/hide scope bar (only for chats)
  const scopeBar = document.getElementById('search-scope-bar');
  if (scopeBar) {
    scopeBar.style.display = (tab === 'chats') ? '' : 'none';
  }
  // Show placeholder for non-chats tabs
  if (tab !== 'chats') {
    showSearchPlaceholder(tab);
  } else {
    // Re-run search if input has text
    const input = document.getElementById('search-sidebar-input');
    if (input && input.value.trim()) {
      performSearch();
    } else {
      showSearchEmpty();
    }
  }
}

function onSearchScopeChange() {
  const input = document.getElementById('search-sidebar-input');
  if (input && input.value.trim()) {
    performSearch();
  } else {
    showSearchEmpty();
  }
}

function clearSearchSidebar() {
  const input = document.getElementById('search-sidebar-input');
  const clearBtn = document.getElementById('search-sidebar-clear');
  if (input) input.value = '';
  if (clearBtn) clearBtn.classList.add('hidden');
  showSearchEmpty();
}

function performSearch() {
  var input = document.getElementById('search-sidebar-input');
  var clearBtn = document.getElementById('search-sidebar-clear');
  var query = input ? input.value.trim() : '';

  // Toggle clear button
  if (clearBtn) {
    clearBtn.classList.toggle('hidden', !query);
  }

  if (!query) {
    showSearchEmpty();
    return;
  }

  if (currentSearchTab !== 'chats') {
    showSearchPlaceholder(currentSearchTab);
    return;
  }

  // Show loading
  var emptyState = document.getElementById('search-empty-state');
  var resultsCard = document.getElementById('search-results-card');
  var resultsContent = document.getElementById('search-results-content');
  var loading = document.getElementById('search-loading');
  if (emptyState) emptyState.classList.add('hidden');
  if (resultsCard) resultsCard.classList.add('hidden');
  if (resultsContent) resultsContent.classList.add('hidden');
  if (loading) loading.classList.remove('hidden');

  var scope = document.getElementById('search-scope-select');
  var scopeValue = scope ? scope.value : 'all';

  var url = '/api/search/?q=' + encodeURIComponent(query) + '&scope=' + encodeURIComponent(scopeValue);

  // Race-condition guard: only render if the input hasn't changed since request
  var sentQuery = query;
  fetch(url)
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (loading) loading.classList.add('hidden');
      var currentInput = document.getElementById('search-sidebar-input');
      var currentQuery = currentInput ? currentInput.value.trim() : '';
      if (currentQuery !== sentQuery) return; // stale response, discard
      renderSearchResults(data, currentQuery);
    })
    .catch(function(err) {
      if (loading) loading.classList.add('hidden');
      console.error('Search failed:', err);
      showSearchEmpty();
      window.showToast(_t4('Search failed. Please retry.', '搜索失败，请重试', '搜尋失敗，請重試', '検索に失敗しました。再試行してください。'));
    });
}

function renderSearchResults(data, query) {
  var emptyState = document.getElementById('search-empty-state');
  var resultsCard = document.getElementById('search-results-card');
  var headerLabel = document.getElementById('search-results-header-label');
  var resultsContent = document.getElementById('search-results-content');
  if (!resultsContent) return;

  resultsContent.innerHTML = '';
  var hasContent = false;
  var firstGroupTitle = '';

  // Group: Contacts
  var contacts = (data.results && data.results.contacts) ? data.results.contacts : [];
  if (contacts.length > 0) {
    hasContent = true;
    var contactsLabel = _t4('Contacts', '联系人', '聯絡人', '連絡先');
    if (!firstGroupTitle) firstGroupTitle = contactsLabel;
    resultsContent.appendChild(createResultGroupLabel(contactsLabel));
    contacts.forEach(function(c) {
      resultsContent.appendChild(createSearchResultItem({
        initials: (c.username || '?')[0].toUpperCase(),
        name: c.nickname || c.username || 'Unknown',
        subtitle: (function() {
          let subText = '@' + (c.username || '');
          if (c.user_type === 'agent') {
            subText = (currentLanguage === 'zh' ? '智能代理' : 'Agent') + ' · ' + subText;
          } else if (c.user_type === 'bot') {
            subText = (currentLanguage === 'zh' ? '机器人' : 'Bot') + ' · ' + subText;
          }
          if (c.is_contact) {
            subText = _t4('Already a contact', '已是联系人', '已是聯絡人', '既に連絡先です') + ' · ' + subText;
          }
          return subText;
        })(),
        color: '#5c6bc0',
        peer_id: c.is_contact ? c.id : null,
        onclick: function() {
          if (c.is_contact) {
            // Navigate to chat with this contact
            apiFetch('/api/conversations/create/', {
              method: 'POST',
              body: JSON.stringify({ peer_id: c.id })
            }).then(function(resp) {
              navigateSidebar('chat');
              fetchConversations().then(function() {
                if (resp.conversation_id) selectChat(resp.conversation_id.toString());
              });
            }).catch(function(err) {
              window.showToast(err.message);
            });
          } else {
            // Open add-contact flow — fill the Add Contact form in contacts view
            clearSearchSidebar();
            navigateSidebar('contacts');
            setTimeout(function() {
              var addInput = document.getElementById('contact-search-input');
              if (addInput) { addInput.value = c.username; addInput.focus(); }
            }, 150);
          }
        }
      }));
    });
  }

  // Group: Groups
  var groups = (data.results && data.results.groups) ? data.results.groups : [];
  if (groups.length > 0) {
    hasContent = true;
    var groupsLabel = _t4('Groups', '群组', '群組', 'グループ');
    if (!firstGroupTitle) firstGroupTitle = groupsLabel;
    resultsContent.appendChild(createResultGroupLabel(groupsLabel));
    groups.forEach(function(g) {
      resultsContent.appendChild(createSearchResultItem({
        initials: (g.name || 'G')[0].toUpperCase(),
        name: g.name || 'Unnamed Group',
        subtitle: (g.is_member ? '' : _t4('Not joined · ', '未加入 · ', '未加入 · ', '未参加 · ')) + (g.member_count || 0) + ' members',
        color: '#6f42c1',
        onclick: function() {
          if (g.is_member) {
            navigateSidebar('chat');
            // Match group by Conversation ID (g.id === Conversation.id)
            fetchConversations().then(function() {
              var conv = conversationsById[g.id];
              if (!conv) {
                // Fallback: id-based scan
                conv = conversations.find(function(c) { return c.type === 'group' && c.id === g.id; });
              }
              if (conv) selectChat(conv.id.toString());
            });
          } else {
            window.showToast(_t4('You are not a member of this group', '你尚未加入该群组', '你尚未加入該群組', 'このグループのメンバーではありません'));
          }
        }
      }));
    });
  }

  // Group: Conversations
  var conversations_ = (data.results && data.results.conversations) ? data.results.conversations : [];
  if (conversations_.length > 0) {
    hasContent = true;
    var convsLabel = _t4('Messages & Chats', '聊天', '聊天', 'チャット');
    if (!firstGroupTitle) firstGroupTitle = convsLabel;
    resultsContent.appendChild(createResultGroupLabel(convsLabel));
    conversations_.forEach(function(conv) {
      resultsContent.appendChild(createSearchResultItem({
        initials: (conv.peer_display_name || conv.peer_username || '?')[0].toUpperCase(),
        name: conv.peer_display_name || conv.peer_username || 'Unknown',
        subtitle: '@' + (conv.peer_username || ''),
        color: '#3390ec',
        peer_id: conv.type === "group" ? null : conv.peer_id,
        avatar_url: conv.type === "group" ? conv.avatar_url : "",
        onclick: function() {
          navigateSidebar('chat');
          if (conv.conversation_id) {
            selectChat(conv.conversation_id.toString());
          }
        }
      }));
    });
  }

  if (!hasContent) {
    if (emptyState) emptyState.classList.remove('hidden');
    if (resultsCard) {
      if (currentSearchTab === 'chats') {
        if (headerLabel) headerLabel.textContent = _t4('Chats', '聊天', '聊天', 'チャット');
        resultsCard.classList.remove('hidden');
      } else {
        resultsCard.classList.add('hidden');
      }
    }
    resultsContent.classList.add('hidden');
    var emptyP = emptyState ? emptyState.querySelector('p') : null;
    if (emptyP) emptyP.textContent = _t4(
      'No results found for "' + query + '"',
      '未找到与 "' + query + '" 相关的结果',
      '未找到與 "' + query + '" 相關的結果',
      '"' + query + '" の検索結果はありません'
    );
  } else {
    if (headerLabel && firstGroupTitle) headerLabel.textContent = firstGroupTitle;
    if (emptyState) emptyState.classList.add('hidden');
    if (resultsCard) resultsCard.classList.remove('hidden');
    resultsContent.classList.remove('hidden');
  }
}

function createResultGroupLabel(text) {
  var div = document.createElement('div');
  div.className = 'search-result-group-label';
  div.textContent = text;
  return div;
}

function createSearchResultItem(opts) {
  var btn = document.createElement('button');
  btn.className = 'search-result-item';
  btn.onclick = opts.onclick;
  var safeColor = /^#[0-9a-fA-F]{6}$/.test(opts.color || '') ? opts.color : '#5c6bc0';
  var avatarInner = opts.avatar_url
    ? '<img src="' + escapeHtml(opts.avatar_url) + '" class="w-full h-full object-cover rounded-full">'
    : escapeHtml(opts.initials || '?');
  var avatarBgStyle = opts.avatar_url
    ? 'background-color: transparent; overflow: hidden;'
    : 'background-color:' + safeColor;
  var timeHtml = opts.time ? '<span class="result-time">' + escapeHtml(opts.time) + '</span>' : '';
  btn.innerHTML = '<div' + peerAvatarAttr(opts.peer_id) + ' class="result-avatar" style="' + avatarBgStyle + '">'
    + avatarInner
    + '</div>'
    + '<div class="result-info">'
    + '<div class="result-topline"><div class="result-name">' + escapeHtml(opts.name || '') + '</div>' + timeHtml + '</div>'
    + '<div class="result-subtitle">' + escapeHtml(opts.subtitle || '') + '</div>'
    + '</div>';
  return btn;
}

function showSearchEmpty() {
  var emptyState = document.getElementById('search-empty-state');
  var resultsCard = document.getElementById('search-results-card');
  var headerLabel = document.getElementById('search-results-header-label');
  var resultsContent = document.getElementById('search-results-content');
  var loading = document.getElementById('search-loading');
  if (loading) loading.classList.add('hidden');

  // Mirror Telegram Web: when on the Chats tab with an empty query, show recent chats/groups immediately inside floating cards
  var scopeEl = document.getElementById('search-scope-select');
  var scopeValue = scopeEl ? scopeEl.value : 'all';
  var recentList = (typeof conversations !== 'undefined' && Array.isArray(conversations))
    ? conversations.filter(function(c) {
        if (!c || c.is_ai_assistant) return false;
        if (scopeValue === 'private_chats') return c.type === 'single' || c.type === 'private';
        if (scopeValue === 'group_chats') return c.type === 'group';
        if (scopeValue === 'channels') return c.type === 'channel';
        return true;
      })
    : [];

  var recentTitle = _t4('Recent Chats', '最近聊天', '最近聊天', '最近のチャット');
  if (currentSearchTab === 'chats' && resultsCard && resultsContent && recentList.length > 0) {
    resultsContent.innerHTML = '';
    if (headerLabel) headerLabel.textContent = recentTitle;
    resultsContent.appendChild(createResultGroupLabel(recentTitle));
    recentList.slice(0, 12).forEach(function(conv) {
      var timeStr = '';
      if (conv.last_message_at) {
        try {
          var d = new Date(conv.last_message_at);
          if (!isNaN(d.getTime())) {
            timeStr = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
          }
        } catch (_e) {}
      }
      var previewText = conv.last_message_preview || (conv.type === 'group'
        ? _t4('Group chat', '群聊', '群聊', 'グループ')
        : (conv.peer_username ? '@' + conv.peer_username : _t4('Contact', '联系人', '聯絡人', '連絡先')));
      resultsContent.appendChild(createSearchResultItem({
        initials: conv.initials || (conv.name || '?')[0].toUpperCase(),
        name: conv.name || 'Unknown',
        subtitle: previewText,
        time: timeStr,
        color: conv.avatar_color || '#3390ec',
        peer_id: conv.type === "group" ? null : conv.peer_id,
        avatar_url: conv.type === "group" ? conv.avatar_url : "",
        onclick: function() {
          navigateSidebar('chat');
          if (conv.id != null) selectChat(conv.id.toString());
        }
      }));
    });
    if (emptyState) emptyState.classList.add('hidden');
    resultsCard.classList.remove('hidden');
    resultsContent.classList.remove('hidden');
    return;
  }

  if (emptyState) {
    emptyState.classList.remove('hidden');
    var p = emptyState.querySelector('p');
    if (p) {
      p.textContent = (currentSearchTab === 'chats' && scopeValue !== 'all')
        ? _t4(
            'No chats in this filter',
            '当前筛选范围内暂无会话',
            '目前篩選範圍內暫無對話',
            'このフィルターに一致するチャットはありません'
          )
        : _t4(
            'Search for chats, contacts, and messages',
            '搜索聊天、联系人和消息',
            '搜尋聊天、聯絡人與訊息',
            'チャット、連絡先、メッセージを検索'
          );
    }
  }
  if (resultsCard) {
    if (currentSearchTab === 'chats') {
      if (headerLabel) headerLabel.textContent = recentTitle;
      resultsCard.classList.remove('hidden');
    } else {
      resultsCard.classList.add('hidden');
    }
  }
  if (resultsContent) resultsContent.classList.add('hidden');
}

function showSearchPlaceholder(tab) {
  var emptyState = document.getElementById('search-empty-state');
  var resultsCard = document.getElementById('search-results-card');
  var resultsContent = document.getElementById('search-results-content');
  var loading = document.getElementById('search-loading');
  if (resultsCard) resultsCard.classList.add('hidden');
  if (resultsContent) resultsContent.classList.add('hidden');
  if (loading) loading.classList.add('hidden');
  if (emptyState) {
    emptyState.classList.remove('hidden');
    var labels = {
      channels: _t4('Channel search is not yet available', '频道搜索暂未开放', '頻道搜尋暫未開放', 'チャンネル検索はまだ利用できません'),
      apps: _t4('Apps search is not yet available', '应用搜索暂未开放', '應用搜尋暫未開放', 'アプリ検索はまだ利用できません'),
      posts: _t4('Posts search is not yet available', '动态搜索暂未开放', '動態搜尋暫未開放', '投稿検索はまだ利用できません')
    };
    var p = emptyState.querySelector('p');
    if (p) p.textContent = labels[tab] || labels.channels;
  }
}

function _kmgr() {
  return window.iChatKeyManager;
}

function setTextById(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function chooseKeyBackup() {
  document.getElementById('key-import-input').click();
}

function displayKeyFingerprint(value) {
  const groups = formatFingerprint(value).split(' ');
  return groups.map((group, index) => (index && index % 4 === 0 ? '\n' : index ? ' ' : '') + group).join('');
}

async function refreshKeyUI() {
  const kmgr = _kmgr();
  const record = kmgr ? kmgr.loadCurrentRecord() : null;
  const fpEl = document.getElementById('key-fingerprint-display');
  const statusText = document.getElementById('key-status-text');
  const genBtn = document.getElementById('btn-key-generate');
  const uploadBtn = document.getElementById('btn-key-upload');

  const infoCard = document.getElementById('key-info-card');
  const session = window.iChatKeyVault?.sessionState?.();
  if (session && !session.unlocked && !session.legacyAllowed) {
    if (statusText) statusText.textContent = session.ready ? window.t('vault_locked_device') : '…';
    if (infoCard) infoCard.hidden = true;
    if (fpEl) fpEl.textContent = '';
    if (genBtn) genBtn.disabled = true;
    if (uploadBtn) uploadBtn.disabled = true;
    return;
  }
  if (infoCard) infoCard.hidden = !record?.key_fingerprint;
  if (fpEl) fpEl.textContent = record?.key_fingerprint ? displayKeyFingerprint(record.key_fingerprint) : '';
  if (record && record.key_fingerprint) {
    if (statusText) statusText.textContent = window.t('privacy_ready');
    if (genBtn) {
      genBtn.disabled = false;
      genBtn.textContent = window.t('privacy_reinit');
    }
    if (uploadBtn) uploadBtn.disabled = false;
    window.iChatKeyVault?.renderSyncStatus?.(null, statusText);
  } else {
    if (statusText) statusText.textContent = window.t('privacy_empty');
    if (genBtn) {
      genBtn.disabled = false;
      genBtn.textContent = window.t('privacy_init');
    }
    if (uploadBtn) uploadBtn.disabled = true;
  }

  try {
    const data = await apiFetch('/api/keys/fingerprints/');
    const activeKey = (data.keys || []).find(key => key.is_active);
    if (activeKey) {
      if (infoCard) infoCard.hidden = false;
      if (record?.key_fingerprint && activeKey.key_fingerprint !== record.key_fingerprint && statusText) {
        statusText.textContent = window.t('key_mismatch');
      }
      setTextById('key-version-display', `v${activeKey.key_version}`);
      if (fpEl) fpEl.textContent = displayKeyFingerprint(activeKey.key_fingerprint);
    } else {
      setTextById('key-version-display', '-');
    }
    setTextById('key-trusted-by-display', String(data.trusted_by_count || 0));
  } catch (err) {
    setTextById('key-version-display', '-');
    setTextById('key-trusted-by-display', '-');
  }
}

function _showKeyMsg(text, isError = false) {
  const el = document.getElementById('key-mgmt-message');
  if (!el) return;
  el.textContent = text;
  el.className = 'text-xs p-2.5 rounded-custom-md border';
  el.classList.add(
    isError ? 'bg-red-50' : 'bg-green-50',
    isError ? 'border-red-200' : 'border-green-200',
    isError ? 'text-red-700' : 'text-green-700',
    isError ? 'dark:bg-red-950/20' : 'dark:bg-green-950/20',
    isError ? 'dark:border-red-900/50' : 'dark:border-green-900/50',
    isError ? 'dark:text-red-400' : 'dark:text-green-400'
  );
  setTimeout(() => el.classList.add('hidden'), 5000);
}

async function keyMgrGenerate() {
  const btn = document.getElementById('btn-key-generate');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Initializing...';
  }
  try {
    const kmgr = _kmgr();
    if (!kmgr) throw new Error('Key manager is not available.');
    const record = await kmgr.initialize();
    _showKeyMsg(`ECDH P-256 keys initialized and synced. Version: ${record.key_version}`);
    await refreshKeyUI();
    await refreshSecurityStatus();
  } catch (err) {
    _showKeyMsg(`Initialization failed: ${err.message}`, true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = window.t('privacy_init');
    }
  }
}

async function keyMgrUpload() {
  const btn = document.getElementById('btn-key-upload');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Uploading...';
  }
  try {
    const kmgr = _kmgr();
    if (!kmgr) throw new Error('Key manager is not available.');
    await kmgr.uploadCurrentRecord();
    _showKeyMsg('Public key re-synced to server.');
    await refreshKeyUI();
  } catch (err) {
    _showKeyMsg(`Upload failed: ${err.message}`, true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Upload to Server';
    }
  }
}

let keyMgrExportInFlight = false;

async function keyMgrExport() {
  const btn = document.getElementById('btn-key-export');
  const label = btn ? btn.textContent.trim() : '';
  if (keyMgrExportInFlight) return;
  keyMgrExportInFlight = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Exporting…';
  }
  try {
    const kmgr = _kmgr();
    if (!kmgr || typeof kmgr.exportBackup !== 'function') {
      _showKeyMsg('Key manager is not available on this page. Reload and try again.', true);
      return;
    }
    await kmgr.exportBackup();
    _showKeyMsg('Backup downloaded. Keep it safe!');
  } catch (err) {
    const reason = err && err.message ? err.message : String(err);
    _showKeyMsg(
      'Export failed: ' + reason +
      ' No backup file was created. Keep this device signed in, or use the backup you saved when the key was created.',
      true,
    );
  } finally {
    keyMgrExportInFlight = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = label || 'Export Backup';
    }
  }
}

async function keyMgrImport(event) {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const kmgr = _kmgr();
    if (!kmgr) throw new Error('Key manager is not available.');
    const record = await kmgr.importBackup(file);
    _showKeyMsg(`Keys restored. Fingerprint: ${record.key_fingerprint.slice(0, 16)}...`);
    await refreshKeyUI();
    await refreshSecurityStatus();
  } catch (err) {
    _showKeyMsg(`Import failed: ${err.message}`, true);
  } finally {
    event.target.value = '';
  }
}

async function fetchKeyTrustList({ force = false } = {}) {
  if (!force && keyTrustListCache) return keyTrustListCache;
  const data = await apiFetch('/api/keys/trust/');
  keyTrustListCache = data.trusts || [];
  return keyTrustListCache;
}

function trustRowLabel(trust) {
  // A changed row must still say what the current verdict is; "Changed" alone
  // hid the fact that the new fingerprint is untrusted.
  const status = trust.trust_status || 'untrusted';
  const statusText = isEndorsedTrustStatus(status)
    ? _t4('Verified', '已验证', '已驗證', '検証済み')
    : _t4('Unverified', '未验证', '未驗證', '未検証');
  if (!trust.key_changed) return statusText;
  const changed = _t4('Changed', '已变更', '已變更', '変更あり');
  return changed + ' · ' + statusText;
}

function trustRowChipClass(trust) {
  // The chip colour must follow the verdict, not just the change flag: an
  // unchanged but unverified contact was rendered with the green verified chip.
  if (trust.key_changed) return 'security-status-chip security-status-danger';
  return isEndorsedTrustStatus(trust.trust_status || 'untrusted')
    ? 'security-status-chip security-status-verified'
    : 'security-status-chip security-status-unverified';
}

function trustRowVersionLabel(trust) {
  // The warning is about the last endorsed fingerprint, which can be older
  // than the immediately preceding version after consecutive rotations.
  const changed = Boolean(trust.key_changed);
  const warnedVersion = trust.last_endorsed_key_version;
  const previousVersion = trust.previous_key_version;
  const fromVersion = changed && warnedVersion != null ? warnedVersion : previousVersion;
  if (changed && fromVersion != null && fromVersion !== trust.key_version) {
    return 'v' + fromVersion + ' → v' + trust.key_version;
  }
  return 'v' + trust.key_version;
}

function renderTrustList(trusts) {
  const list = document.getElementById('security-trust-list');
  if (!list) return;
  list.innerHTML = '';
  if (!trusts.length) {
    list.innerHTML = '<div class="crypto-empty">' + window.t('privacy_no_contacts') + '</div>';
    return;
  }
  trusts.forEach(trust => {
    const row = document.createElement('div');
    row.className = 'security-trust-row';
    row.innerHTML =
      '<div class="min-w-0">' +
        '<div class="text-xs font-semibold text-textMain truncate">' + escapeHtml(trust.contact_username || 'Unknown') + '</div>' +
        '<div class="text-[10px] text-textSecondary font-mono truncate">' + escapeHtml(trustRowVersionLabel(trust)) + ' ' + escapeHtml(formatFingerprint(trust.key_fingerprint)) + '</div>' +
      '</div>' +
      '<span class="' + trustRowChipClass(trust) + '">' +
        escapeHtml(trustRowLabel(trust)) +
      '</span>';
    list.appendChild(row);
  });
}

async function refreshSecurityStatus() {
  const keysEl = document.getElementById('sec-keys-status');
  const serverEl = document.getElementById('sec-server-status');
  const trustEl = document.getElementById('sec-trust-status');
  const kmgr = _kmgr();
  const record = kmgr ? kmgr.loadCurrentRecord() : null;
  const local = record?.key_fingerprint;
  if (keysEl) {
    keysEl.textContent = window.t(local ? 'privacy_ready' : 'privacy_empty');
    keysEl.classList.toggle('crypto-ok', Boolean(local));
  }
  if (serverEl) {
    serverEl.textContent = '…';
    serverEl.classList.remove('crypto-ok');
  }

  try {
    const data = await apiFetch('/api/keys/fingerprints/');
    const activeKey = (data.keys || []).find(key => key.is_active);
    if (serverEl) {
      const matches = local && activeKey?.key_fingerprint === local;
      serverEl.textContent = window.t(matches ? 'key_match' : local && activeKey ? 'key_mismatch' : 'key_not_synced');
      serverEl.classList.toggle('crypto-ok', Boolean(matches));
    }
    if (activeKey) {
      setTextById('key-version-display', `v${activeKey.key_version}`);
      setTextById('key-trusted-by-display', String(data.trusted_by_count || 0));
    }
  } catch (err) {
    if (serverEl) serverEl.textContent = window.t('key_unknown');
  }

  try {
    const trusts = await fetchKeyTrustList({ force: true });
    const changedCount = trusts.filter(trust => trust.key_changed).length;
    if (trustEl) {
      trustEl.textContent = changedCount > 0 ? '!' : String(trusts.filter(t => isEndorsedTrustStatus(t.trust_status)).length);
      trustEl.classList.remove('text-green-500', 'text-red-400', 'text-gray-400', 'text-amber-500');
      trustEl.classList.add(changedCount > 0 ? 'text-amber-500' : trusts.length > 0 ? 'text-green-500' : 'text-gray-400');
    }
    renderTrustList(trusts);
  } catch (err) {
    if (trustEl) {
      trustEl.textContent = '-';
      trustEl.classList.remove('text-green-500', 'text-red-400', 'text-amber-500');
      trustEl.classList.add('text-gray-400');
    }
  }
}

function setupSidebarResizer() {
  const sidebar = document.getElementById("sidebar-container");
  if (!sidebar) return;
  const handle = document.getElementById("sidebar-resize-handle");

  let startX = 0;
  let startWidth = 0;
  let latestWidth = 0;
  let animationFrame = null;

  const readSavedSidebarWidth = () => {
    try {
      const raw = localStorage.getItem("ichat-sidebar-width");
      if (raw === null || raw === "") return null;
      const saved = Number(raw);
      return Number.isFinite(saved) && saved >= 260 ? saved : null;
    } catch (_err) {
      return null;
    }
  };

  const writeSavedSidebarWidth = (width) => {
    try {
      localStorage.setItem("ichat-sidebar-width", String(width));
    } catch (_err) {
      // Ignore storage errors in restricted WebViews / private mode.
    }
  };

  const getPreferredWidth = () => {
    const saved = readSavedSidebarWidth();
    if (saved !== null) return saved;
    if (window.innerWidth >= 1600) return 400;
    if (window.innerWidth >= 1280) return 390;
    if (window.innerWidth >= 1024) return 368;
    return 310;
  };

  const clampWidth = (width) => {
    const vw = window.innerWidth;
    if (vw < 768) return Math.min(Math.max(width, 280), 440);
    if (vw < 1024) {
      const maxNarrow = Math.max(264, Math.min(328, Math.floor(vw * 0.34)));
      return Math.min(Math.max(width, 264), maxNarrow);
    }
    if (vw < 1280) {
      const maxMedium = Math.max(280, Math.min(380, Math.floor(vw * 0.33)));
      return Math.min(Math.max(width, 280), maxMedium);
    }
    const rightPanel = document.getElementById("right-panel");
    const isRightDocked = Boolean(rightPanel && !rightPanel.classList.contains("collapsed"));
    const rightReserve = isRightDocked ? (vw >= 1600 ? 388 : vw >= 1440 ? 372 : 356) : 0;
    const minCenter = 460;
    const maxAllowed = vw >= 1600 ? 440 : 420;
    const maxByViewport = Math.max(280, vw - minCenter - rightReserve);
    return Math.min(Math.max(width, 280), Math.min(maxAllowed, maxByViewport));
  };

  const applyWidth = (width) => {
    const nextWidth = clampWidth(width);
    document.documentElement.style.setProperty("--sidebar-user-width", `${nextWidth}px`);
    document.documentElement.style.setProperty("--sidebar-width", `${nextWidth}px`);
    latestWidth = nextWidth;
    return nextWidth;
  };

  window.syncLandscapeSidebarWidth = () => {
    if (window.innerWidth < 768) return;
    applyWidth(getPreferredWidth());
  };

  window.syncLandscapeSidebarWidth();

  const onPointerMove = (event) => {
    latestWidth = startWidth + event.clientX - startX;
    if (animationFrame) return;
    animationFrame = requestAnimationFrame(() => {
      applyWidth(latestWidth);
      animationFrame = null;
    });
  };

  const stopResize = (event) => {
    if (animationFrame) {
      cancelAnimationFrame(animationFrame);
      animationFrame = null;
    }
    const nextWidth = applyWidth(latestWidth || sidebar.getBoundingClientRect().width);
    writeSavedSidebarWidth(nextWidth);
    if (handle && event?.pointerId && handle.hasPointerCapture?.(event.pointerId)) {
      handle.releasePointerCapture(event.pointerId);
    }
    document.body.classList.remove("sidebar-resizing");
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", stopResize);
    window.removeEventListener("pointercancel", stopResize);
  };

  if (handle) {
    handle.addEventListener("pointerdown", (event) => {
      if (window.innerWidth < 768) return;
      event.preventDefault();
      startX = event.clientX;
      startWidth = sidebar.getBoundingClientRect().width;
      latestWidth = startWidth;
      handle.setPointerCapture?.(event.pointerId);
      document.body.classList.add("sidebar-resizing");
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", stopResize);
      window.addEventListener("pointercancel", stopResize);
    });
  }

  window.addEventListener("resize", () => {
    if (window.innerWidth < 768) return;
    applyWidth(getPreferredWidth());
  });
}

function closeFingerprintModal() {
  const modal = document.getElementById("fingerprint-modal");
  if (modal) {
    modal.classList.remove("flex");
    modal.classList.add("hidden");
  }
}

// QR Code modal (P2 T03)
function showQRCodeModal() {
  const modal = document.getElementById("qr-code-modal");
  if (modal) { modal.classList.remove("hidden"); modal.classList.add("flex"); }
}
function closeQRCodeModal() {
  const modal = document.getElementById("qr-code-modal");
  if (modal) { modal.classList.remove("flex"); modal.classList.add("hidden"); }
}
function copyQRCode() {
  const fb = document.getElementById("qr-copy-feedback");
  const btn = document.querySelector("[data-qr-username]");
  const username = btn ? btn.getAttribute("data-qr-username") : "";
  const inviteUrl = window.location.origin + "/contacts/add/" + (username ? "?ref=" + encodeURIComponent(username) : "");
  navigator.clipboard.writeText(inviteUrl).then(function() {
    if (fb) { fb.classList.remove("hidden"); setTimeout(function() { fb.classList.add("hidden"); }, 2000); }
  }).catch(function() {
    window.showToast("Failed to copy QR code link");
  });
}
window.showQRCodeModal = showQRCodeModal;
window.closeQRCodeModal = closeQRCodeModal;
window.copyQRCode = copyQRCode;

function adjustTextareaHeight(textarea) {
  const minHeight = 24;
  const maxHeight = 160;
  textarea.style.height = "auto";
  textarea.style.height = Math.min(Math.max(textarea.scrollHeight, minHeight), maxHeight) + "px";
  textarea.style.overflowY = textarea.scrollHeight > maxHeight ? "auto" : "hidden";
}

function toggleEmojiDropdown() {
  const picker = document.getElementById("emoji-picker");
  if (picker) {
    picker.classList.toggle("hidden");
  }
}

// Ensure toggleTheme is also exposed for direct HTML calls
window.toggleTheme = function() {
  const htmlEl = document.documentElement;
  const isDark = htmlEl.getAttribute("data-theme") === "dark";
  const nextTheme = isDark ? "light" : "dark";

  htmlEl.setAttribute("data-theme", nextTheme);
  localStorage.setItem("ichat-theme", nextTheme);

  if (nextTheme === "dark") {
    document.body.classList.add("dark");
  } else {
    document.body.classList.remove("dark");
  }

  const switchEl = document.getElementById("theme-toggle-switch");
  if (switchEl) {
    switchEl.checked = (nextTheme === "dark");
  }

  if (typeof window.syncChatWallpaperWithTheme === "function") {
    window.syncChatWallpaperWithTheme(nextTheme);
  }

  // Dispatch custom theme event
  const event = new CustomEvent("themeChanged", { detail: { theme: nextTheme } });
  window.dispatchEvent(event);
};

  // ── File transfer: paperclip / attach button ─────────────────────
  const attachBtn = document.querySelector('.telegram-composer-action[data-i18n-title="attach_document"]');
  if (attachBtn) {
    attachBtn.addEventListener('click', function (e) {
      e.preventDefault();
      if (!activeChatId) {
        window.showToast && window.showToast('Please select a conversation first.');
        return;
      }
      if (!e2eeKeyReady) {
        window.showToast && window.showToast('Encryption key not ready. Please import or create your key first.');
        return;
      }
      if (window.iChatFileTransfer && window.iChatFileTransfer.showFilePicker) {
        const conv = conversationsById[activeChatId];
        const convType = conv ? conv.type : 'single';
        window.iChatFileTransfer.showFilePicker(activeChatId, convType, 'file');
      }
    });
  }
function insertEmoji(emoji) {
  const textarea = document.getElementById("chat-input-textarea");
  if (textarea) {
    textarea.value += emoji;
    adjustTextareaHeight(textarea);
    textarea.focus();
  }
  toggleEmojiDropdown();
}

// Initialize on DOM load
document.addEventListener("DOMContentLoaded", async () => {
  window.addEventListener('ichat:key-missing', () => {
    window.showToast('Local private key is missing. Import your key backup to decrypt messages.');
  });

  var keyScript = document.getElementById('ichat-key-manager-script');
  myUserId = keyScript ? parseInt(keyScript.dataset.currentUserId) : null;
  if (keyScript) {
    currentUserProfile = {
      username: keyScript.dataset.username || "",
      initials: keyScript.dataset.initials || "",
      avatarColor: keyScript.dataset.avatarColor || ""
    };
  }

  // T11: Auto-save current account to multi-account list
  autoSaveCurrentAccount();

  setupEventListeners();
  setupSidebarResizer();

  connectWebSocket();
  try {
    const vaultState = await window.iChatKeyVault?.beforeChat?.();
    if (vaultState === 'preview' && !window.iChatKeyVault.current()) {
      keyPreview = true;
      e2eeKeyReady = false;
      document.body.classList.add('keys-pending');
      document.querySelectorAll('[data-key-preview]').forEach(el => { el.hidden = false; });
      // Install the listener before the first preview fetch: pairing may finish mid-request.
      const unlocked = new Promise(resolve => window.addEventListener('ichat:vault-unlocked', resolve, { once: true }));
      applyLanguage();
      void fetchConversations();
      await unlocked;
      keyPreview = false;
      document.body.classList.remove('keys-pending');
      document.querySelectorAll('[data-key-preview]').forEach(el => { el.hidden = true; });
      clearE2EEKeyError();
    } else if (window.iChatKeyManager && (!vaultState || vaultState === 'legacy_v2')) {
      await window.iChatKeyManager.initialize();
    }
  } catch (err) {
    console.error('Key init failed:', err);
    setE2EEKeyError(err.message);
  }

  const previewChat = activeChatId;
  await fetchConversations();
  if (previewChat && activeChatId === previewChat && conversationsById[previewChat] &&
      !document.getElementById('active-chat-window')?.classList.contains('hidden')) {
    await selectChat(previewChat);
  }
  startPendingGroupInvitationPolling();
  loadChatNotificationSettings();
  setupDesktopNotificationBridge();

  chatStartupComplete = true;
  resumeVaultChat(false);
  setupInfiniteScroll();

  applyLanguage();
});

// Translation Dictionary
// translations dictionary is loaded globally from translations_data.js

// Literal text translations: canonical_key → { en, zh, zh-TW, ja }
// Used by TreeWalker to translate hardcoded text in templates
const literalTextTranslations = {
  notifications_sounds: { en: "Notifications and Sounds", zh: "通知与声音", 'zh-TW': "通知與音效", ja: "通知とサウンド" },
  data_and_storage: { en: "Data and Storage", zh: "数据和存储", 'zh-TW': "資料與儲存", ja: "データとストレージ" },
  privacy_and_security: { en: "Privacy and Security", zh: "隐私和安全", 'zh-TW': "隱私與安全", ja: "プライバシーとセキュリティ" },
  chat_folders: { en: "Chat Folders", zh: "聊天文件夹", 'zh-TW': "聊天資料夾", ja: "チャットフォルダー" },
  customize_folder_appearance: { en: "Customize folder appearance", zh: "自定义文件夹显示", 'zh-TW': "自訂資料夾顯示", ja: "フォルダーの外観をカスタマイズ" },
  n_chats: { en: "5 chats", zh: "5 个聊天", 'zh-TW': "5 個聊天", ja: "5 チャット" },
  stickers_and_emoji: { en: "Stickers and Emoji", zh: "贴纸与表情", 'zh-TW': "貼圖與表情", ja: "スタンプと絵文字" },
  speakers_and_camera: { en: "Speakers and Camera", zh: "扬声器和摄像头", 'zh-TW': "喇叭與相機", ja: "スピーカーとカメラ" },
  devices: { en: "Devices", zh: "设备", 'zh-TW': "裝置", ja: "デバイス" },
  n_active: { en: "3 active", zh: "3 个活跃", 'zh-TW': "3 個活躍", ja: "3 アクティブ" },
  language_slash: { en: "Language / 语言", zh: "语言", 'zh-TW': "語言", ja: "言語" },
  keyboard_shortcuts: { en: "Keyboard Shortcuts", zh: "快捷键", 'zh-TW': "鍵盤快速鍵", ja: "キーボードショートカット" },
  manage_crypto_keys: { en: "Manage Cryptographic Keys", zh: "管理加密密钥", 'zh-TW': "管理加密金鑰", ja: "暗号鍵の管理" },
  checking: { en: "Checking...", zh: "检查中...", 'zh-TW': "檢查中...", ja: "確認中..." },
  key_fingerprint: { en: "Key Fingerprint (SHA-256)", zh: "密钥指纹 (SHA-256)", 'zh-TW': "金鑰指紋 (SHA-256)", ja: "鍵指紋 (SHA-256)" },
  generate_keys: { en: "Generate Keys", zh: "生成密钥", 'zh-TW': "產生金鑰", ja: "鍵を生成" },
  upload_to_server: { en: "Upload to Server", zh: "上传到服务器", 'zh-TW': "上傳到伺服器", ja: "サーバーにアップロード" },
  export_backup: { en: "Export Backup", zh: "导出备份", 'zh-TW': "匯出備份", ja: "バックアップをエクスポート" },
  import_backup: { en: "Import Backup", zh: "导入备份", 'zh-TW': "匯入備份", ja: "バックアップをインポート" },
  security_status: { en: "Security Status", zh: "安全状态", 'zh-TW': "安全狀態", ja: "セキュリティ状態" },
  e2ee_key_setup: { en: "E2EE key setup and contact verification", zh: "端到端加密密钥和联系人验证状态", 'zh-TW': "端對端加密金鑰和聯絡人驗證狀態", ja: "E2EE 鍵設定と連絡先検証" },
  local_keys: { en: "Local Keys", zh: "本地密钥", 'zh-TW': "本機金鑰", ja: "ローカル鍵" },
  server_synced: { en: "Server Synced", zh: "服务器同步", 'zh-TW': "伺服器同步", ja: "サーバー同期済み" },
  refresh_status: { en: "Refresh Status", zh: "刷新状态", 'zh-TW': "重新整理狀態", ja: "状態を更新" },
  storage_usage: { en: "Storage Usage", zh: "存储用量", 'zh-TW': "儲存用量", ja: "ストレージ使用量" },
  images: { en: "Images", zh: "图片", 'zh-TW': "圖片", ja: "画像" },
  video_files: { en: "Video files", zh: "视频文件", 'zh-TW': "影片檔案", ja: "動画ファイル" },
  stickers_and_emojis: { en: "Stickers and emojis", zh: "贴纸和表情", 'zh-TW': "貼圖和表情", ja: "スタンプと絵文字" },
  other: { en: "Other", zh: "其他", 'zh-TW': "其他", ja: "その他" },
  cached_video_stream_chunks: { en: "Cached video stream chunks", zh: "缓存的视频流片段", 'zh-TW': "快取的視訊串流片段", ja: "キャッシュされた動画ストリーム" },
  calculating: { en: "Calculating…", zh: "计算中…", 'zh-TW': "計算中…", ja: "計算中…" },
  auto_download: { en: "Auto-Download", zh: "自动下载", 'zh-TW': "自動下載", ja: "自動ダウンロード" },
  reset_auto_download_settings: { en: "Reset Auto-Download Settings", zh: "重置自动下载设置", 'zh-TW': "重設自動下載設定", ja: "自動ダウンロード設定をリセット" },
  on_mobile_data: { en: "On Mobile Data", zh: "使用移动数据时", 'zh-TW': "使用行動數據時", ja: "モバイルデータ使用時" },
  on_wifi: { en: "On Wi-Fi", zh: "使用 Wi-Fi 时", 'zh-TW': "使用 Wi-Fi 時", ja: "Wi-Fi 使用時" },
  on_roaming: { en: "On Roaming", zh: "漫游时", 'zh-TW': "漫遊時", ja: "ローミング時" },
  photos: { en: "Photos", zh: "照片", 'zh-TW': "照片", ja: "写真" },
  files: { en: "Files", zh: "文件", 'zh-TW': "檔案", ja: "ファイル" },
  files_documents: { en: "Files / Documents", zh: "文件 / 文档", 'zh-TW': "檔案 / 文件", ja: "ファイル / ドキュメント" },
  all_on: { en: "All on", zh: "全部开启", 'zh-TW': "全部開啟", ja: "すべてオン" },
  all_off: { en: "All off", zh: "全部关闭", 'zh-TW': "全部關閉", ja: "すべてオフ" },
  max_file_size_auto_download: { en: "Maximum File Size for Auto-Download", zh: "自动下载文件大小限制", 'zh-TW': "自動下載檔案大小限制", ja: "自動ダウンロードの最大ファイルサイズ" },
  cache_management: { en: "Cache Management", zh: "缓存管理", 'zh-TW': "快取管理", ja: "キャッシュ管理" },
  cache_retention_period: { en: "Cache retention period", zh: "缓存保留时间", 'zh-TW': "快取保留時間", ja: "キャッシュ保持期間" },
  one_week: { en: "1 week", zh: "1 周", 'zh-TW': "1 週", ja: "1 週間" },
  one_month: { en: "1 month", zh: "1 个月", 'zh-TW': "1 個月", ja: "1 ヶ月" },
  three_months: { en: "3 months", zh: "3 个月", 'zh-TW': "3 個月", ja: "3 ヶ月" },
  forever: { en: "Forever", zh: "永久", 'zh-TW': "永久", ja: "永久的" },
  max_cache_size: { en: "Maximum cache size", zh: "最大缓存大小", 'zh-TW': "最大快取大小", ja: "最大キャッシュサイズ" },
  clear_images: { en: "Clear Images", zh: "清除图片", 'zh-TW': "清除圖片", ja: "画像を消去" },
  clear_video_files: { en: "Clear Video files", zh: "清除视频文件", 'zh-TW': "清除影片檔案", ja: "動画ファイルを消去" },
  clear_stickers_emojis: { en: "Clear Stickers & Emojis", zh: "清除贴纸和表情", 'zh-TW': "清除貼圖和表情", ja: "スタンプと絵文字を消去" },
  clear_other_cached: { en: "Clear Other Cached Data", zh: "清除其他缓存数据", 'zh-TW': "清除其他快取資料", ja: "その他のキャッシュデータを消去" },
  clear_cached_video: { en: "Clear Cached Video Stream Chunks", zh: "清除缓存的视频流片段", 'zh-TW': "清除快取的視訊串流片段", ja: "キャッシュされた動画ストリームを消去" },
  clear_all_cache: { en: "Clear All Cache", zh: "清除所有缓存", 'zh-TW': "清除所有快取", ja: "すべてのキャッシュを消去" },
  clear_local_cache: { en: "Clear Local Cache", zh: "清理本地缓存", 'zh-TW': "清理本機快取", ja: "ローカルキャッシュを消去" },
  clear_all_cache_settings: { en: "Clear All Cache Settings", zh: "清除所有缓存设置", 'zh-TW': "清除所有快取設定", ja: "すべてのキャッシュ設定を消去" },
  privacy_label: { en: "Privacy", zh: "隐私", 'zh-TW': "隱私", ja: "プライバシー" },
  last_seen_online: { en: "Last Seen & Online", zh: "最后在线与在线状态", 'zh-TW': "最後上線與線上狀態", ja: "最終オンラインとオンライン状態" },
  everybody: { en: "Everybody", zh: "所有人", 'zh-TW': "所有人", ja: "全員" },
  profile_photo: { en: "Profile Photo", zh: "头像", 'zh-TW': "大頭貼", ja: "プロフィール写真" },
  phone_number_label: { en: "Phone Number", zh: "电话号码", 'zh-TW': "電話號碼", ja: "電話番号" },
  my_contacts: { en: "My Contacts", zh: "我的联系人", 'zh-TW': "我的聯絡人", ja: "自分の連絡先" },
  security: { en: "Security", zh: "安全", 'zh-TW': "安全", ja: "セキュリティ" },
  two_step_verification: { en: "Two-Step Verification", zh: "两步验证", 'zh-TW': "雙步驟驗證", ja: "2 段階認証" },
  off_label: { en: "Off", zh: "关闭", 'zh-TW': "關閉", ja: "オフ" },
  active_sessions_label: { en: "Active Sessions", zh: "活跃会话", 'zh-TW': "活躍工作階段", ja: "アクティブセッション" },
  n_devices: { en: "3 devices", zh: "3 台设备", 'zh-TW': "3 台裝置", ja: "3 台のデバイス" },
  blocked_users_label: { en: "Blocked Users", zh: "已屏蔽用户", 'zh-TW': "已封鎖使用者", ja: "ブロックしたユーザー" },
  data_label: { en: "Data", zh: "数据", 'zh-TW': "資料", ja: "データ" },
  delete_synced_contacts: { en: "Delete Synced Contacts", zh: "删除已同步联系人", 'zh-TW': "刪除已同步聯絡人", ja: "同期した連絡先を削除" },
  delete_account: { en: "Delete Account", zh: "删除账号", 'zh-TW': "刪除帳號", ja: "アカウントを削除" },
  folders_description: { en: "Create folders for different groups of chats to easily access them.", zh: "为不同类型的聊天创建文件夹，方便快速访问。", 'zh-TW': "為不同類型的聊天建立資料夾，方便快速存取。", ja: "異なるグループのチャット用にフォルダーを作成して簡単にアクセス。" },
  create_new_folder: { en: "Create New Folder", zh: "创建新文件夹", 'zh-TW': "建立新資料夾", ja: "新しいフォルダーを作成" },
  team_chats: { en: "Team Chats", zh: "团队聊天", 'zh-TW': "團隊聊天", ja: "チームチャット" },
  demo: { en: "Demo", zh: "演示", 'zh-TW': "示範", ja: "デモ" },
  stickers_emoji_label: { en: "Stickers & Emoji", zh: "贴纸与表情", 'zh-TW': "貼圖與表情", ja: "スタンプと絵文字" },
  sticker_sets: { en: "Sticker Sets", zh: "贴纸包", 'zh-TW': "貼圖包", ja: "スタンプセット" },
  n_installed: { en: "0 installed", zh: "已安装 0 个", 'zh-TW': "已安裝 0 個", ja: "0 インストール済み" },
  suggest_emoji_label: { en: "Suggest Emoji", zh: "表情建议", 'zh-TW': "表情建議", ja: "絵文字を提案" },
  replace_text_emoji: { en: "Replace text like :) with emoji", zh: "将 :) 等文本替换为表情", 'zh-TW': "將 :) 等文字替換為表情", ja: ":) などのテキストを絵文字に置換" },
  custom_emoji: { en: "Custom Emoji", zh: "自定义表情", 'zh-TW': "自訂表情", ja: "カスタム絵文字" },
  devices_logged_in: { en: "Devices currently logged into your account.", zh: "当前登录此账号的设备。", 'zh-TW': "目前已登入此帳號的裝置。", ja: "現在このアカウントにログインしているデバイス。" },
  windows_chrome: { en: "Windows / Chrome", zh: "Windows / Chrome", 'zh-TW': "Windows / Chrome", ja: "Windows / Chrome" },
  this_browser_active: { en: "This browser / Active now / IP: not exposed", zh: "此浏览器 / 当前活跃 / IP：前端不展示", 'zh-TW': "此瀏覽器 / 目前活躍 / IP：前端不顯示", ja: "このブラウザ / 現在アクティブ / IP：非表示" },
  session_api_not_connected: { en: "Session management API not connected", zh: "会话管理接口未接入", 'zh-TW': "工作階段管理介面未接入", ja: "セッション管理 API 未接続" },
  only_current_browser: { en: "Only the current browser can be shown right now", zh: "当前只能显示本浏览器", 'zh-TW': "目前只能顯示本瀏覽器", ja: "現在は現在のブラウザのみ表示可能" },
  terminate_label: { en: "Terminate", zh: "终止", 'zh-TW': "終止", ja: "終了" },
  terminate_all_other: { en: "Terminate All Other Sessions", zh: "终止其它所有会话", 'zh-TW': "終止其他所有工作階段", ja: "他のすべてのセッションを終了" },
  language_label: { en: "Language", zh: "语言", 'zh-TW': "語言", ja: "言語" },
  search_chats: { en: "Search chats", zh: "搜索聊天", 'zh-TW': "搜尋聊天", ja: "チャットを検索" },
  new_chat: { en: "New chat", zh: "新建聊天", 'zh-TW': "新增聊天", ja: "新しいチャット" },
  toggle_mute: { en: "Toggle mute", zh: "切换静音", 'zh-TW': "切換靜音", ja: "ミュート切り替え" },
  send_message: { en: "Send message", zh: "发送消息", 'zh-TW': "傳送訊息", ja: "メッセージを送信" },
  new_line: { en: "New line", zh: "换行", 'zh-TW': "換行", ja: "改行" },
  settings_label: { en: "Settings", zh: "设置", 'zh-TW': "設定", ja: "設定" },
  edit_profile_label: { en: "Edit Profile", zh: "编辑资料", 'zh-TW': "編輯個人檔案", ja: "プロフィールを編集" },
  search_label: { en: "Search", zh: "搜索", 'zh-TW': "搜尋", ja: "検索" },
  devices_and_shortcuts: { en: "Devices and Shortcuts", zh: "设备与快捷键", 'zh-TW': "裝置與快速鍵", ja: "デバイスとショートカット" },
  // Additional settings page literal text
  chats: { en: "Chats", zh: "聊天", 'zh-TW': "聊天", ja: "チャット" },
  channels: { en: "Channels", zh: "频道", 'zh-TW': "頻道", ja: "チャンネル" },
  posts: { en: "Posts", zh: "动态", 'zh-TW': "動態", ja: "投稿" },
  apps_label: { en: "Apps", zh: "应用", 'zh-TW': "應用", ja: "アプリ" },
  private_chats: { en: "Private Chats", zh: "私聊", 'zh-TW': "私聊", ja: "プライベートチャット" },
  group_chats: { en: "Group Chats", zh: "群聊", 'zh-TW': "群組聊天", ja: "グループチャット" },
  all_chats: { en: "All Chats", zh: "全部聊天", 'zh-TW': "所有聊天", ja: "すべてのチャット" },
  search_chats_contacts: { en: "Search for chats, contacts, and messages", zh: "搜索聊天、联系人和消息", 'zh-TW': "搜尋聊天、聯絡人和訊息", ja: "チャット、連絡先、メッセージを検索" },
  new_private_chat: { en: "New Private Chat", zh: "新建私聊", 'zh-TW': "新增私聊", ja: "新しいプライベートチャット" },
  new_group: { en: "New Group", zh: "新建群组", 'zh-TW': "新增群組", ja: "新しいグループ" },
  new_channel: { en: "New Channel", zh: "新建频道", 'zh-TW': "新增頻道", ja: "新しいチャンネル" },
  soon: { en: "Soon", zh: "即将推出", 'zh-TW': "即將推出", ja: "近日公開" },
  add_another_account: { en: "Add Another Account", zh: "添加其他账号", 'zh-TW': "新增其他帳號", ja: "別のアカウントを追加" },
  loading_accounts: { en: "Loading accounts...", zh: "正在加载账号...", 'zh-TW': "正在載入帳號...", ja: "アカウントを読み込み中..." },
  groups_label: { en: "Groups", zh: "群组", 'zh-TW': "群組", ja: "グループ" },
  accounts: { en: "Accounts", zh: "账号", 'zh-TW': "帳號", ja: "アカウント" },
  add: { en: "Add", zh: "添加", 'zh-TW': "新增", ja: "追加" },
  back_to_settings: { en: "Back to Settings", zh: "返回设置", 'zh-TW': "返回設定", ja: "設定に戻る" },
  // Right panel labels
  members_tab: { en: "Members", zh: "成员", 'zh-TW': "成員", ja: "メンバー" },
  media: { en: "Media", zh: "媒体", 'zh-TW': "媒體", ja: "メディア" },
  links_label: { en: "Links", zh: "链接", 'zh-TW': "連結", ja: "リンク" },
  manage: { en: "Manage", zh: "管理", 'zh-TW': "管理", ja: "管理" },
  location_label: { en: "Location", zh: "位置", 'zh-TW': "位置", ja: "場所" },
  notifications_label: { en: "Notifications", zh: "通知", 'zh-TW': "通知", ja: "通知" },
  bio_label: { en: "Bio", zh: "个人简介", 'zh-TW': "個人簡介", ja: "自己紹介" }
};

// Build a reverse index: text → { key, lang }
// This allows the TreeWalker to match text in ANY language and replace with the target language
const literalTextReverseIndex = {};
Object.entries(literalTextTranslations).forEach(([key, langs]) => {
  Object.entries(langs).forEach(([lang, text]) => {
    if (!literalTextReverseIndex[text]) {
      literalTextReverseIndex[text] = { key, lang };
    }
  });
});

function applyLiteralTextTranslations() {
  const root = document.getElementById('sidebar-container');
  if (!root) return;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest('script, style, textarea, input')) {
        return NodeFilter.FILTER_REJECT;
      }
      const text = node.nodeValue.trim();
      return text && literalTextReverseIndex[text] ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    }
  });

  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  nodes.forEach(node => {
    const original = node.nodeValue;
    const leading = original.match(/^\s*/)[0];
    const trailing = original.match(/\s*$/)[0];
    const match = literalTextReverseIndex[original.trim()];
    if (match && literalTextTranslations[match.key] && literalTextTranslations[match.key][currentLanguage]) {
      node.nodeValue = `${leading}${literalTextTranslations[match.key][currentLanguage]}${trailing}`;
    }
  });
}



const LANG_CYCLE = ['en', 'zh', 'zh-TW', 'ja'];

window.toggleLanguage = function(targetLang) {
  if (targetLang && LANG_CYCLE.includes(targetLang)) {
    currentLanguage = targetLang;
  } else {
    const idx = LANG_CYCLE.indexOf(currentLanguage);
    currentLanguage = LANG_CYCLE[(idx + 1) % LANG_CYCLE.length];
  }
  localStorage.setItem('ichat_lang', currentLanguage);
  applyLanguage();
  if (window.iChatMobileDock && typeof window.iChatMobileDock.updateLabels === 'function') {
    window.iChatMobileDock.updateLabels();
  }
};

function getStatusTranslation(status) {
  if (!status) return "";
  const statusStr = String(status).toLowerCase();
  if (currentLanguage === 'zh' || currentLanguage === 'zh-TW') {
    if (statusStr === 'online') return currentLanguage === 'zh-TW' ? '線上' : '在线';
    if (statusStr === 'offline') return currentLanguage === 'zh-TW' ? '離線' : '离线';
    const match = statusStr.match(/^(\d+)\s+members$/);
    if (match) {
      return currentLanguage === 'zh-TW' ? `${match[1]} 位成員` : `${match[1]} 位成员`;
    }
    return status;
  }
  if (currentLanguage === 'ja') {
    if (statusStr === 'online') return 'オンライン';
    if (statusStr === 'offline') return 'オフライン';
    const match = statusStr.match(/^(\d+)\s+members$/);
    if (match) return `${match[1]} メンバー`;
    return status;
  }
  return status;
}

function getRoleTranslation(role) {
  if (!role) return "";
  const roleStr = String(role).toLowerCase();
  if (currentLanguage === 'zh') {
    if (roleStr === 'creator') return '所有者';
    if (roleStr === 'admin') return '管理员';
    if (roleStr === 'member') return '普通成员';
    return role;
  }
  if (currentLanguage === 'zh-TW') {
    if (roleStr === 'creator') return '擁有者';
    if (roleStr === 'admin') return '管理員';
    if (roleStr === 'member') return '一般成員';
    return role;
  }
  if (currentLanguage === 'ja') {
    if (roleStr === 'creator') return '作成者';
    if (roleStr === 'admin') return '管理者';
    if (roleStr === 'member') return 'メンバー';
    return role;
  }
  return role;
}

getRoleTranslation = function(role) {
  if (!role) return "";
  const roleStr = String(role).toLowerCase();
  if (currentLanguage === "zh") {
    if (roleStr === "creator" || roleStr === "owner") return "群主";
    if (roleStr === "admin") return "管理员";
    if (roleStr === "member") return "成员";
    return role;
  }
  if (currentLanguage === "zh-TW") {
    if (roleStr === "creator" || roleStr === "owner") return "群主";
    if (roleStr === "admin") return "管理員";
    if (roleStr === "member") return "成員";
    return role;
  }
  if (currentLanguage === "ja") {
    if (roleStr === "creator" || roleStr === "owner") return "オーナー";
    if (roleStr === "admin") return "管理者";
    if (roleStr === "member") return "メンバー";
    return role;
  }
  if (roleStr === "creator" || roleStr === "owner") return "Owner";
  if (roleStr === "admin") return "Admin";
  if (roleStr === "member") return "Member";
  return role;
};

function getSystemMessageTranslation(text) {
  if (!text) return "";
  const trimmed = text.trim();
  const isZh = currentLanguage === 'zh' || currentLanguage === 'zh-TW';
  const isTW = currentLanguage === 'zh-TW';
  const isJa = currentLanguage === 'ja';

  if (trimmed.includes("Channel secured with ECDH + HKDF")) {
    return window.t("e2ee_banner", "Chat messages are end-to-end encrypted.");
  }

  if (isZh || isJa) {
    if (trimmed === 'Today') return isJa ? '今日' : (isTW ? '今天' : '今天');
    if (trimmed === 'Yesterday') return isJa ? '昨日' : (isTW ? '昨天' : '昨天');
    if (trimmed === 'Monday') return isJa ? '月曜日' : (isTW ? '星期一' : '星期一');
    if (trimmed === 'Tuesday') return isJa ? '火曜日' : (isTW ? '星期二' : '星期二');
    if (trimmed === 'Wednesday') return isJa ? '水曜日' : (isTW ? '星期三' : '星期三');
    if (trimmed === 'Thursday') return isJa ? '木曜日' : (isTW ? '星期四' : '星期四');
    if (trimmed === 'Friday') return isJa ? '金曜日' : (isTW ? '星期五' : '星期五');
    if (trimmed === 'Saturday') return isJa ? '土曜日' : (isTW ? '星期六' : '星期六');
    if (trimmed === 'Sunday') return isJa ? '日曜日' : (isTW ? '星期日' : '星期日');
  }

  if (isZh) {
    let match = trimmed.match(/^(.+?)\s+created group\s+\"(.+?)\"$/);
    if (match) {
      const creator = match[1] === "You" ? (isTW ? "你" : "你") : match[1];
      return isTW ? `${creator} 建立了群組 "${match[2]}"` : `${creator} 创建了群组 "${match[2]}"`;
    }

    match = trimmed.match(/^(.+?)\s+added\s+(.+?)\s+to the group$/);
    if (match) {
      const adder = match[1] === "You" ? (isTW ? "你" : "你") : match[1];
      const addee = match[2] === "You" ? (isTW ? "你" : "你") : match[2];
      return isTW ? `${adder} 將 ${addee} 加入群組` : `${adder} 将 ${addee} 添加到群组`;
    }

    match = trimmed.match(/^(.+?)\s+removed\s+(.+?)\s+from the group$/);
    if (match) {
      const remover = match[1] === "You" ? (isTW ? "你" : "你") : match[1];
      const removee = match[2] === "You" ? (isTW ? "你" : "你") : match[2];
      return isTW ? `${remover} 將 ${removee} 移出了群組` : `${remover} 将 ${removee} 移出了群组`;
    }

    const timeMatch = trimmed.match(/^(\d{1,2}):(\d{2})\s*([AP]M)$/i);
    if (timeMatch) {
      const period = timeMatch[3].toUpperCase() === 'AM' ? (isTW ? '上午' : '上午') : (isTW ? '下午' : '下午');
      return `${period} ${timeMatch[1]}:${timeMatch[2]}`;
    }
  }

  if (isJa) {
    let match = trimmed.match(/^(.+?)\s+created group\s+\"(.+?)\"$/);
    if (match) {
      const creator = match[1] === "You" ? "あなた" : match[1];
      return `${creator} がグループ "${match[2]}" を作成しました`;
    }

    match = trimmed.match(/^(.+?)\s+added\s+(.+?)\s+to the group$/);
    if (match) {
      const adder = match[1] === "You" ? "あなた" : match[1];
      const addee = match[2] === "You" ? "あなた" : match[2];
      return `${adder} が ${addee} をグループに追加しました`;
    }

    match = trimmed.match(/^(.+?)\s+removed\s+(.+?)\s+from the group$/);
    if (match) {
      const remover = match[1] === "You" ? "あなた" : match[1];
      const removee = match[2] === "You" ? "あなた" : match[2];
      return `${remover} が ${removee} をグループから削除しました`;
    }

    const timeMatch = trimmed.match(/^(\d{1,2}):(\d{2})\s*([AP]M)$/i);
    if (timeMatch) {
      const period = timeMatch[3].toUpperCase() === 'AM' ? '午前' : '午後';
      return `${period} ${timeMatch[1]}:${timeMatch[2]}`;
    }
  }

  return text;
}

window.toggleMoreMenu = function(e) {
  if (e) e.stopPropagation();
  const dropdown = document.getElementById("chat-header-more-dropdown");
  const btn = document.getElementById("chat-header-more-btn");
  if (!dropdown) return;
  
  const isHidden = dropdown.classList.contains("hidden");
  if (isHidden) {
    dropdown.classList.remove("hidden");
    btn.classList.add("active");
    if (window.lucide && window.lucide.createIcons) {
      window.lucide.createIcons({ nodes: dropdown.querySelectorAll('[data-lucide]') });
    }
  } else {
    dropdown.classList.add("hidden");
    btn.classList.remove("active");
  }
};

window.toggleSettingsHomeMoreMenu = function(e, forceClose) {
  if (e) e.stopPropagation();
  const dropdown = document.getElementById("settings-home-more-dropdown");
  const btn = document.getElementById("settings-home-more-btn");
  if (!dropdown) return;

  const shouldOpen = !forceClose && dropdown.classList.contains("hidden");
  if (shouldOpen) {
    dropdown.classList.remove("hidden");
    if (btn) btn.classList.add("active");
    if (window.lucide && window.lucide.createIcons) {
      window.lucide.createIcons({ nodes: dropdown.querySelectorAll('[data-lucide]') });
    }
  } else {
    dropdown.classList.add("hidden");
    if (btn) btn.classList.remove("active");
  }
};

function closeMainMenuMoreSubmenu() {
  const submenu = document.getElementById("main-menu-more-submenu");
  if (submenu) {
    submenu.classList.add("hidden");
    submenu.style.left = "";
    submenu.style.top = "";
  }
  const moreBtn = document.getElementById("menu-more-btn");
  if (moreBtn) moreBtn.classList.remove("is-open");
}

window.toggleMainMenu = function(e) {
  if (e) e.stopPropagation();
  const dropdown = document.getElementById("main-menu-dropdown");
  const btn = document.getElementById("drawer-btn");
  if (!dropdown) return;
  
  const isHidden = dropdown.classList.contains("hidden");
  if (isHidden) {
    dropdown.classList.remove("hidden");
    btn.classList.add("active");
    if (window.lucide && window.lucide.createIcons) {
      window.lucide.createIcons({ nodes: dropdown.querySelectorAll('[data-lucide]') });
    }
  } else {
    dropdown.classList.add("hidden");
    btn.classList.remove("active");
    // Also close submenu if open
    closeMainMenuMoreSubmenu();
  }
};

window.toggleMoreSubmenu = function(e) {
  if (e) e.stopPropagation();
  const submenu = document.getElementById("main-menu-more-submenu");
  const moreBtn = document.getElementById("menu-more-btn");
  if (!submenu) return;
  const isOpening = submenu.classList.contains("hidden");
  if (isOpening && submenu.parentElement !== document.body) {
    document.body.appendChild(submenu);
  }
  submenu.classList.toggle("hidden", !isOpening);
  if (moreBtn) moreBtn.classList.toggle("is-open", isOpening);
  if (isOpening && moreBtn) {
    const rect = moreBtn.getBoundingClientRect();
    const menuWidth = 190;
    const gap = 8;
    const viewportPadding = 12;
    let left = rect.right + gap;
    let top = rect.top - 2;

    if (left + menuWidth + viewportPadding > window.innerWidth) {
      left = Math.max(viewportPadding, rect.left - menuWidth - gap);
    }

    const estimatedHeight = 238;
    if (top + estimatedHeight + viewportPadding > window.innerHeight) {
      top = Math.max(viewportPadding, window.innerHeight - estimatedHeight - viewportPadding);
    }

    submenu.style.left = left + "px";
    submenu.style.top = top + "px";
  }
  if (window.lucide) {
    window.lucide.createIcons();
  }
};

window.showToast = function(message) {
  const container = document.getElementById("toast-container");
  if (!container) return;
  
  const toast = document.createElement("div");
  toast.className = "px-4 py-2.5 bg-black/80 dark:bg-zinc-800/90 text-white text-xs font-semibold rounded-full shadow-lg backdrop-blur-md border border-white/10 animate-fadeIn pointer-events-auto transition-all duration-300 transform translate-y-0 opacity-100 flex items-center space-x-2";
  toast.innerHTML = `<i data-lucide="info" class="w-4 h-4 text-brand-light dark:text-brand-dark"></i><span>${escapeHtml(message)}</span>`;
  
  container.appendChild(toast);
  if (window.lucide) {
    window.lucide.createIcons();
  }
  
  setTimeout(() => {
    toast.classList.add("opacity-0", "translate-y-[-10px]");
    setTimeout(() => {
      toast.remove();
    }, 300);
  }, 2500);
};

window.triggerBoostGroupAction = function(e) {
  if (e) e.stopPropagation();
  const dropdown = document.getElementById("chat-header-more-dropdown");
  if (dropdown) dropdown.classList.add("hidden");
  const btn = document.getElementById("chat-header-more-btn");
  if (btn) btn.classList.remove("active");
  
  const msg = _t4("Boost Group feature is not yet available", "助力群组功能暂未开放", "強化群組功能暫未開放", "グループブースト機能はまだ利用できません");
  window.showToast(msg);
};

window.triggerBlockContactAction = async function(e) {
  if (e) e.stopPropagation();
  const dropdown = document.getElementById("chat-header-more-dropdown");
  if (dropdown) dropdown.classList.add("hidden");
  const btn = document.getElementById("chat-header-more-btn");
  if (btn) btn.classList.remove("active");

  const chat = conversationsById[activeChatId];
  if (!chat || chat.type !== "single" || !chat.peer_id) {
    window.showToast(currentLanguage === "zh" ? "当前会话不能拉黑" : "This conversation cannot be blocked.");
    return;
  }

  try {
    const response = await fetch("/api/privacy/block/", {
      method: "POST",
      headers: {
        ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
        "Content-Type": "application/json",
        "X-CSRFToken": getCookie("csrftoken") || ""
      },
      body: JSON.stringify({ user_id: chat.peer_id })
    });
    if (!response.ok) {
      const data = await response.json().catch(function() { return {}; });
      throw new Error(data.error || "block_failed");
    }
  } catch (err) {
    window.showToast(currentLanguage === "zh" ? "拉黑失败" : "Failed to block user.");
    return;
  }

  window.showToast(currentLanguage === "zh" ? "已拉黑该联系人" : "User blocked.");
  conversations = conversations.filter(function(c) { return c.id !== activeChatId; });
  conversationsById = {};
  conversations.forEach(function(c) { conversationsById[c.id] = c; });
  renderChatList();
  const emptyState = document.getElementById("empty-state-window");
  const activeChatWindow = document.getElementById("active-chat-window");
  if (emptyState) emptyState.classList.remove("hidden");
  if (activeChatWindow) activeChatWindow.classList.add("hidden");
  activeChatId = null;
  loadBlockedUsersCount();
};

window.triggerMuteAction = async function(e) {
  if (e) e.stopPropagation();
  const dropdown = document.getElementById("chat-header-more-dropdown");
  if (dropdown) dropdown.classList.add("hidden");
  const btn = document.getElementById("chat-header-more-btn");
  if (btn) btn.classList.remove("active");
  
  const chat = conversationsById[activeChatId];
  if (!chat) return;
  
  const isMuted = chat.muted_until && new Date(chat.muted_until) > new Date();
  const nextMuted = !isMuted;
  try {
    const response = await fetch(`/api/conversations/${activeChatId}/mute/`, {
      method: nextMuted ? 'POST' : 'DELETE',
      headers: {
        ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
        'Content-Type': 'application/json',
        'X-CSRFToken': getCookie('csrftoken') || ''
      },
      body: nextMuted ? JSON.stringify({ duration_minutes: 10080 }) : undefined
    });
    if (!response.ok) {
      throw new Error('mute_endpoint_unavailable');
    }
    const data = await response.json();
    chat.muted_until = data.muted_until || null;
    chat.is_muted = !!chat.muted_until;
  } catch (err) {
    window.showToast(currentLanguage === 'zh'
      ? '静音接口尚未接入，未保存更改'
      : 'Mute API is not available yet. No change was saved.');
    return;
  }
  
  // Update UI mute text and icons
  const muteTextEl = document.getElementById("menu-mute-group-text");
  const muteIconEl = document.getElementById("menu-mute-group-icon");
  if (muteTextEl) {
    if (chat.muted_until) {
      muteTextEl.setAttribute("data-i18n", "menu_unmute_group");
      muteTextEl.textContent = _t4("Unmute", "取消静音", "取消靜音", "ミュート解除");
      if (muteIconEl) {
        muteIconEl.setAttribute("data-lucide", "bell");
      }
    } else {
      muteTextEl.setAttribute("data-i18n", "menu_mute_group");
      muteTextEl.textContent = _t4("Mute...", "静音免打扰", "靜音免打擾", "ミュート...");
      if (muteIconEl) {
        muteIconEl.setAttribute("data-lucide", "bell-off");
      }
    }
    if (window.lucide) window.lucide.createIcons();
  }
  
  const toastMsg = chat.muted_until 
    ? _t4("Mute notifications enabled", "已开启群聊免打扰", "已開啟群組免打擾", "ミュート通知を有効にしました")
    : _t4("Mute notifications disabled", "已取消群聊免打扰", "已取消群組免打擾", "ミュート通知を無効にしました");
  window.showToast(toastMsg);
};

window.triggerSelectMessagesAction = function(e) {
  if (e) e.stopPropagation();
  const dropdown = document.getElementById("chat-header-more-dropdown");
  if (dropdown) dropdown.classList.add("hidden");
  const btn = document.getElementById("chat-header-more-btn");
  if (btn) btn.classList.remove("active");
  
  isSelectingMessages = true;
  selectedMessageIds = [];
  
  // Keep the normal chat header visible; selection controls live in the footer.
  const headerNormal = document.getElementById("chat-header-normal");
  const headerSelect = document.getElementById("chat-header-select-mode");
  if (headerNormal && headerSelect) {
    headerNormal.classList.remove("hidden");
    headerSelect.classList.add("hidden");
    headerSelect.classList.remove("flex");
  }
  
  // Toggle input footer
  const inputNormal = document.getElementById("chat-input-normal-wrapper");
  const inputSelect = document.getElementById("chat-input-select-mode-banner");
  if (inputNormal && inputSelect) {
    inputNormal.classList.add("hidden");
    inputSelect.classList.remove("hidden");
    inputSelect.classList.add("flex");
  }
  
  // Refresh bubbles to render checkbox
  renderMessages();
  window.updateSelectModeCount();
};

window.exitSelectMode = function() {
  isSelectingMessages = false;
  selectedMessageIds = [];
  
  const headerNormal = document.getElementById("chat-header-normal");
  const headerSelect = document.getElementById("chat-header-select-mode");
  if (headerNormal && headerSelect) {
    headerNormal.classList.remove("hidden");
    headerSelect.classList.add("hidden");
    headerSelect.classList.remove("flex");
  }
  
  const inputNormal = document.getElementById("chat-input-normal-wrapper");
  const inputSelect = document.getElementById("chat-input-select-mode-banner");
  if (inputNormal && inputSelect) {
    inputNormal.classList.remove("hidden");
    inputSelect.classList.add("hidden");
    inputSelect.classList.remove("flex");
  }
  
  renderMessages();
};

window.updateSelectModeCount = function() {
  const count = selectedMessageIds.length;
  const text = currentLanguage === 'zh'
    ? `已选择 ${count} 条消息`
    : `Selected ${count} messages`;
  const countEl = document.getElementById("select-mode-count");
  if (countEl) {
    countEl.textContent = text;
  }
  const footerCountEl = document.getElementById("select-mode-footer-count");
  if (footerCountEl) footerCountEl.textContent = text;
  const deleteBtn = document.getElementById("select-mode-delete-btn");
  const forwardBtn = document.getElementById("select-mode-forward-btn");
  if (deleteBtn) deleteBtn.disabled = count === 0;
  if (forwardBtn) forwardBtn.disabled = count === 0;
};

window.toggleMessageSelection = function(msgId) {
  const index = selectedMessageIds.indexOf(msgId);
  const checkboxEl = document.getElementById(`msg-select-check-${msgId}`);
  
  if (index === -1) {
    selectedMessageIds.push(msgId);
    if (checkboxEl) {
      checkboxEl.innerHTML = `<i data-lucide="check-circle-2" class="w-5 h-5 text-brand-light dark:text-brand-dark"></i>`;
    }
  } else {
    selectedMessageIds.splice(index, 1);
    if (checkboxEl) {
      checkboxEl.innerHTML = `<i data-lucide="circle" class="w-5 h-5 text-textSecondary"></i>`;
    }
  }
  
  if (window.lucide) {
    window.lucide.createIcons();
  }
  window.updateSelectModeCount();
};

function getSelectedMessagesForAction() {
  const ids = new Set(selectedMessageIds.map(String));
  return (messages || []).filter(function(msg) {
    return msg && ids.has(String(msg.id)) && !msg.isSystem && !msg.decryptError;
  });
}

window.deleteSelectedMessages = async function() {
  const selected = getSelectedMessagesForAction();
  if (!selected.length || !activeChatId) return;
  const failed = [];
  for (const msg of selected) {
    try {
      await apiFetch('/api/conversations/' + activeChatId + '/messages/' + msg.id + '/', {
        method: 'DELETE',
      });
      msg.isDeleted = true;
      msg.text = currentLanguage === 'zh' ? '消息已删除' : 'message deleted';
      msg.isSystem = true;
    } catch (err) {
      failed.push(msg.id);
    }
  }
  exitSelectMode();
  renderMessages();
  if (failed.length) {
    window.showToast(currentLanguage === 'zh' ? '部分消息删除失败' : 'Some messages could not be deleted');
  } else {
    window.showToast(currentLanguage === 'zh' ? '已删除所选消息' : 'Selected messages deleted');
  }
};

window.forwardSelectedMessages = function() {
  const selected = getSelectedMessagesForAction();
  if (!selected.length) return;
  if (window.MessageActions && typeof window.MessageActions.forward === 'function') {
    window.MessageActions.forward(selected);
  }
};

window.triggerReportAction = function(e) {
  if (e) e.stopPropagation();
  const dropdown = document.getElementById("chat-header-more-dropdown");
  if (dropdown) dropdown.classList.add("hidden");
  const btn = document.getElementById("chat-header-more-btn");
  if (btn) btn.classList.remove("active");
  const modal = document.getElementById("report-modal");
  const submit = document.getElementById("report-submit");
  if (!modal || modal.open || !activeChatId || submit.disabled) return;

  modal.dataset.conversationId = activeChatId;
  modal.querySelector("form").reset();
  document.getElementById("report-error").classList.add("hidden");
  modal.addEventListener("close", () => btn?.focus(), { once: true });
  modal.showModal();
};

window.closeReportModal = function() {
  document.getElementById("report-modal")?.close();
};

window.submitReport = async function(event) {
  event.preventDefault();
  const modal = document.getElementById("report-modal");
  const submit = document.getElementById("report-submit");
  if (!modal.open || submit.disabled) return;

  const fields = new FormData(event.target);
  const error = document.getElementById("report-error");
  error.classList.add("hidden");
  submit.disabled = true;
  try {
    const response = await fetch('/api/reports/', {
      method: 'POST',
      headers: {
        ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
        'Content-Type': 'application/json',
        'X-CSRFToken': getCookie('csrftoken') || ''
      },
      body: JSON.stringify({
        conversation_id: modal.dataset.conversationId,
        reason: fields.get("report-reason"),
        details: fields.get("details").trim()
      })
    });
    if (response.status !== 201) throw new Error('Report was not created');
    modal.close();
    window.showToast(window.t("report_submitted", "Report submitted"));
  } catch (_) {
    if (modal.open) {
      error.classList.remove("hidden");
    } else {
      window.showToast(error.textContent);
    }
  } finally {
    submit.disabled = false;
  }
};

window.triggerDeleteChatAction = function(e) {
  if (e) e.stopPropagation();
  const dropdown = document.getElementById("chat-header-more-dropdown");
  if (dropdown) dropdown.classList.add("hidden");
  const btn = document.getElementById("chat-header-more-btn");
  if (btn) btn.classList.remove("active");
  
  const modal = document.getElementById("delete-conversation-modal");
  if (modal) {
    modal.classList.remove("hidden");
    modal.classList.add("flex");
  }
};

window.closeDeleteConfirmModal = function() {
  const modal = document.getElementById("delete-conversation-modal");
  if (modal) {
    modal.classList.remove("flex");
    modal.classList.add("hidden");
  }
};

window.confirmDeleteChat = async function() {
  if (!activeChatId) return;
  
  const chatIdToDelete = activeChatId;
  const chat = conversationsById[chatIdToDelete];
  const isGroup = chat && chat.type === "group";
  
  try {
    const response = await fetch(isGroup ? `/api/groups/${chatIdToDelete}/leave/` : `/api/conversations/${chatIdToDelete}/`, {
      method: isGroup ? 'POST' : 'DELETE',
      headers: {
        ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
        'Content-Type': 'application/json',
        'X-CSRFToken': getCookie('csrftoken') || ''
      }
    });
    if (!response.ok) {
      throw new Error('hide_endpoint_unavailable');
    }
  } catch (err) {
    window.closeDeleteConfirmModal();
    window.showToast(currentLanguage === 'zh'
      ? '删除/隐藏会话接口尚未接入，未移除会话'
      : 'Delete/hide conversation API is not available yet. No chat was removed.');
    return;
  }
  
  // Local deletion
  conversations = conversations.filter(c => c.id !== chatIdToDelete); conversationsById = {}; conversations.forEach(c => { conversationsById[c.id] = c; });
    
  window.closeDeleteConfirmModal();
  
  // Reset active chat ID
  activeChatId = null;
  
  // Reload sidebar
  renderChatList();
  
  // Reset UI
  const emptyState = document.getElementById("empty-state-window");
  const activeChatWindow = document.getElementById("active-chat-window");
  if (emptyState) emptyState.classList.remove("hidden");
  if (activeChatWindow) activeChatWindow.classList.add("hidden");
  
  // Close details panel
  const rightDetailsPanel = document.getElementById("right-panel");
  if (rightDetailsPanel) rightDetailsPanel.classList.add("collapsed");
  
  const toastMsg = _t4("Conversation deleted", "会话已删除", "會話已刪除", "会話を削除しました");
  window.showToast(isGroup
    ? (currentLanguage === "zh" ? "已退出群聊" : "Left group")
    : (currentLanguage === "zh" ? "会话已删除" : "Conversation deleted"));
};

window.showLogoutConfirmModal = function(e) {
  if (e) e.stopPropagation();
  // Close main dropdown if open
  const mainDropdown = document.getElementById("main-menu-dropdown");
  const mainBtn = document.getElementById("drawer-btn");
  if (mainDropdown) mainDropdown.classList.add("hidden");
  if (mainBtn) mainBtn.classList.remove("active");
  closeMainMenuMoreSubmenu();
  
  const modal = document.getElementById("logout-confirm-modal");
  if (modal) {
    modal.classList.remove("hidden");
    modal.classList.add("flex");
  }
};

window.closeLogoutConfirmModal = function() {
  const modal = document.getElementById("logout-confirm-modal");
  if (modal) {
    modal.classList.remove("flex");
    modal.classList.add("hidden");
  }
};

window.triggerMyProfileFromInfo = function(e) {
  if (e) e.stopPropagation();
  const mainDropdown = document.getElementById("main-menu-dropdown");
  const mainBtn = document.getElementById("drawer-btn");
  if (mainDropdown) mainDropdown.classList.add("hidden");
  if (mainBtn) mainBtn.classList.remove("active");
  closeMainMenuMoreSubmenu();
  
  navigateSidebar('settings-home');
};

window.showAboutInfo = function(e) {
  if (e) e.stopPropagation();
  const mainDropdown = document.getElementById("main-menu-dropdown");
  const mainBtn = document.getElementById("drawer-btn");
  if (mainDropdown) mainDropdown.classList.add("hidden");
  if (mainBtn) mainBtn.classList.remove("active");
  closeMainMenuMoreSubmenu();
  
  const msg = currentLanguage === 'zh' 
    ? "关于 iChat Pro：端到端安全加密聊天客户端 v1.0.0" 
    : "About iChat Pro: Secure E2EE Chat Client v1.0.0";
  window.showToast(msg);
};

window.showHelpFeedback = function(e) {
  if (e) e.stopPropagation();
  const mainDropdown = document.getElementById("main-menu-dropdown");
  const mainBtn = document.getElementById("drawer-btn");
  if (mainDropdown) mainDropdown.classList.add("hidden");
  if (mainBtn) mainBtn.classList.remove("active");
  closeMainMenuMoreSubmenu();
  
  const msg = currentLanguage === 'zh' 
    ? "关于 iChat Pro 帮助：当前暂无可用的在线文档" 
    : "Help guide is not yet available";
  window.showToast(msg);
};

window.checkForUpdates = function(e) {
  if (e) e.stopPropagation();
  const mainDropdown = document.getElementById("main-menu-dropdown");
  const mainBtn = document.getElementById("drawer-btn");
  if (mainDropdown) mainDropdown.classList.add("hidden");
  if (mainBtn) mainBtn.classList.remove("active");
  closeMainMenuMoreSubmenu();
  
  const msg = _t4("Already the latest version", "当前已是最新版本", "目前已是最新版本", "既に最新バージョンです");
  window.showToast(msg);
};

// ============================================================================
// P2 T06: Privacy & Security Settings
// ============================================================================

var _privacySettingsCache = null;

var _visibilityLabelMap = {
  'everyone': 'Everyone',
  'contacts': 'My Contacts',
  'nobody': 'Nobody'
};

var _visibilityLabelMapZh = {
  'everyone': '所有人',
  'contacts': '我的联系人',
  'nobody': '无人'
};

var _autoDeleteLabelMap = {
  0: 'Off',
  1: '1 Day',
  7: '7 Days',
  30: '30 Days'
};

var _autoDeleteLabelMapZh = {
  0: '关闭',
  1: '1 天',
  7: '7 天',
  30: '30 天'
};

function _privacyVisLabel(value) {
  var map = currentLanguage === 'zh' ? _visibilityLabelMapZh : _visibilityLabelMap;
  return map[value] || value;
}

function _privacyBoolLabel(value) {
  if (currentLanguage === 'zh') {
    return value ? '开启' : '关闭';
  }
  return value ? 'On' : 'Off';
}

async function loadPrivacySettings() {
  try {
    var data = await apiFetch('/api/privacy/settings/');
    _privacySettingsCache = data.settings;

    // Update visibility labels
    ['last_seen_visibility', 'profile_photo_visibility', 'phone_number_visibility',
     'bio_visibility', 'forward_link_visibility', 'who_can_send_messages',
     'who_can_voice_video_call'].forEach(function(key) {
      var el = document.getElementById('privacy-label-' + key);
      if (el && _privacySettingsCache[key] !== undefined) {
        el.textContent = _privacyVisLabel(_privacySettingsCache[key]);
      }
    });

    // Update boolean toggles
    ['two_step_verification_enabled', 'passcode_lock_enabled',
     'sensitive_content_filter'].forEach(function(key) {
      var el = document.getElementById('privacy-label-' + key);
      if (el && _privacySettingsCache[key] !== undefined) {
        el.textContent = _privacyBoolLabel(_privacySettingsCache[key]);
      }
    });

    // Update login email input
    var emailInput = document.getElementById('privacy-input-login_email');
    if (emailInput && _privacySettingsCache.login_email !== undefined) {
      emailInput.value = _privacySettingsCache.login_email || '';
    }

    // Update auto-delete
    var autoDeleteEl = document.getElementById('privacy-label-auto_delete_messages_days');
    if (autoDeleteEl && _privacySettingsCache.auto_delete_messages_days !== undefined) {
      var days = _privacySettingsCache.auto_delete_messages_days;
      var labelMap = currentLanguage === 'zh' ? _autoDeleteLabelMapZh : _autoDeleteLabelMap;
      autoDeleteEl.textContent = labelMap[days] || (days + ' days');
    }

    // Load blocked users count
    loadBlockedUsersCount();
  } catch (err) {
    console.error('Failed to load privacy settings:', err);
    window.showToast(currentLanguage === 'zh'
      ? '加载隐私设置失败'
      : 'Failed to load privacy settings');
  }
}

var _P2_T28_PLACEHOLDER_FIELDS = [
  'passcode_lock_enabled',
  'two_step_verification_enabled',
  'login_email',
];

async function savePrivacySetting(key, value) {
  // T28 placeholder fields — not yet implemented server-side
  if (_P2_T28_PLACEHOLDER_FIELDS.indexOf(key) >= 0) {
    window.showToast(currentLanguage === 'zh'
      ? '此功能尚未开放 (P2 T28)'
      : 'This feature is not yet available (P2 T28)');
    return;
  }
  var payload = {};
  payload[key] = value;
  return savePrivacySettings(payload);
}

async function savePrivacySettings(settings) {
  try {
    var data = await apiFetch('/api/privacy/settings/', {
      method: 'POST',
      body: JSON.stringify(settings)
    });
    _privacySettingsCache = data.settings;
    // Reload UI to reflect changes
    loadPrivacySettings();
    var lang = currentLanguage;
    window.showToast(lang === 'zh' ? '隐私设置已保存' : 'Privacy settings saved');
  } catch (err) {
    console.error('Failed to save privacy settings:', err);
    window.showToast(currentLanguage === 'zh'
      ? '保存隐私设置失败'
      : 'Failed to save privacy settings');
  }
}

// ── Visibility Picker (bottom sheet) ──

var _visibilityPickerKey = null;
var _visibilityPickerIsPermission = false;

function showVisibilityPicker(rowEl, key, isPermission) {
  _visibilityPickerKey = key;
  _visibilityPickerIsPermission = !!isPermission;

  var picker = document.getElementById('privacy-visibility-picker');
  if (!picker) return;
  picker.classList.remove('hidden');

  var title = document.getElementById('privacy-picker-title');
  var optionsEl = document.getElementById('privacy-picker-options');
  if (!title || !optionsEl) return;

  // Set title based on the row's text
  var rowTitle = rowEl.querySelector('.text-sm') || rowEl.querySelector('.font-medium');
  if (title && rowTitle) {
    title.textContent = rowTitle.textContent.trim();
  }

  // Determine which options to show
  var options;
  if (_visibilityPickerIsPermission) {
    options = [
      { value: 'everyone', label: _visibilityLabelMap['everyone'], labelZh: _visibilityLabelMapZh['everyone'] },
      { value: 'contacts', label: _visibilityLabelMap['contacts'], labelZh: _visibilityLabelMapZh['contacts'] },
    ];
  } else {
    options = [
      { value: 'everyone', label: _visibilityLabelMap['everyone'], labelZh: _visibilityLabelMapZh['everyone'] },
      { value: 'contacts', label: _visibilityLabelMap['contacts'], labelZh: _visibilityLabelMapZh['contacts'] },
      { value: 'nobody', label: _visibilityLabelMap['nobody'], labelZh: _visibilityLabelMapZh['nobody'] },
    ];
  }

  var currentValue = _privacySettingsCache ? _privacySettingsCache[key] : null;

  var html = '';
  options.forEach(function(opt) {
    var isSelected = currentValue === opt.value;
    var label = currentLanguage === 'zh' ? opt.labelZh : opt.label;
    html += '<button data-ichat-onclick="selectVisibilityOption(\'' + escapeHtml(opt.value) + '\')" class="w-full py-3 px-4 text-left text-sm text-textMain hover:bg-bgSearch rounded-custom-md transition-colors flex items-center justify-between">';
    html += '<span>' + label + '</span>';
    html += '<i data-lucide="check" class="w-4 h-4 text-brand-light' + (isSelected ? '' : ' hidden') + '"></i>';
    html += '</button>';
  });

  optionsEl.innerHTML = html;
  if (window.lucide) setTimeout(function() { lucide.createIcons(); }, 50);
}

function selectVisibilityOption(value) {
  if (_visibilityPickerKey) {
    savePrivacySetting(_visibilityPickerKey, value);
  }
  closeVisibilityPicker();
}

function closeVisibilityPicker() {
  var picker = document.getElementById('privacy-visibility-picker');
  if (picker) picker.classList.add('hidden');
  _visibilityPickerKey = null;
}

// ── Auto-Delete Picker ──

function showAutoDeletePicker(rowEl) {
  var picker = document.getElementById('privacy-autodelete-picker');
  if (!picker) return;
  picker.classList.remove('hidden');

  // Highlight current value
  var currentDays = _privacySettingsCache ? _privacySettingsCache.auto_delete_messages_days : 0;
  [0, 1, 7, 30].forEach(function(d) {
    var check = document.getElementById('autodelete-check-' + d);
    if (check) {
      if (d === currentDays) {
        check.classList.remove('hidden');
      } else {
        check.classList.add('hidden');
      }
    }
  });
  if (window.lucide) setTimeout(function() { lucide.createIcons(); }, 50);
}

function closeAutoDeletePicker() {
  var picker = document.getElementById('privacy-autodelete-picker');
  if (picker) picker.classList.add('hidden');
}

// ── Boolean toggle ──

async function togglePrivacySwitch(key) {
  if (!_privacySettingsCache) return;
  var currentValue = _privacySettingsCache[key];
  var newValue = !currentValue;
  await savePrivacySetting(key, newValue);
}

// ── Blocked Users ──

async function loadBlockedUsersCount() {
  try {
    var data = await apiFetch('/api/privacy/blocked/');
    var count = data.blocked_users ? data.blocked_users.length : 0;
    var el = document.getElementById('privacy-blocked-count');
    if (el) el.textContent = String(count);
    _blockedUsersCache = data.blocked_users || [];
  } catch (err) {
    console.error('Failed to load blocked users:', err);
  }
}

var _blockedUsersCache = [];

async function openBlockedUsersList() {
  var modal = document.getElementById('privacy-blocked-modal');
  if (!modal) return;

  try {
    var data = await apiFetch('/api/privacy/blocked/');
    _blockedUsersCache = data.blocked_users || [];

    var listEl = document.getElementById('privacy-blocked-list');
    if (!listEl) return;

    if (_blockedUsersCache.length === 0) {
      var emptyMsg = currentLanguage === 'zh' ? '没有被屏蔽的用户' : 'No blocked users';
      listEl.innerHTML = '<p class="text-sm text-textSecondary text-center py-8">' + emptyMsg + '</p>';
    } else {
      var html = '<div class="space-y-2">';
      _blockedUsersCache.forEach(function(user) {
        var displayName = user.nickname || user.username;
        html += '<div class="flex items-center justify-between py-2 px-2 hover:bg-bgSearch/50 rounded-custom-md">';
        html += '<div class="flex items-center space-x-3">';
        html += '<div class="w-9 h-9 rounded-full bg-brand-light dark:bg-brand-dark text-white flex items-center justify-center font-bold text-sm">' + (displayName[0] || '?').toUpperCase() + '</div>';
        html += '<div>';
        html += '<div class="text-sm font-medium text-textMain">' + escapeHtml(displayName) + '</div>';
        html += '<div class="text-[10px] text-textSecondary">@' + escapeHtml(user.username) + '</div>';
        html += '</div></div>';
        html += '<button data-ichat-onclick="unblockUser(' + Number(user.id) + ')" class="px-3 py-1.5 text-xs font-semibold text-red-500 hover:bg-red-500/10 rounded-custom-md transition-colors">';
        html += (currentLanguage === 'zh' ? '解除屏蔽' : 'Unblock');
        html += '</button></div>';
      });
      html += '</div>';
      listEl.innerHTML = html;
    }

    modal.classList.remove('hidden');
    modal.classList.add('flex');
    if (window.lucide) setTimeout(function() { lucide.createIcons(); }, 50);

    // Update count
    var countEl = document.getElementById('privacy-blocked-count');
    if (countEl) countEl.textContent = String(_blockedUsersCache.length);
  } catch (err) {
    console.error('Failed to load blocked users:', err);
    window.showToast(currentLanguage === 'zh'
      ? '加载已屏蔽用户失败'
      : 'Failed to load blocked users');
  }
}

function closeBlockedUsersList() {
  var modal = document.getElementById('privacy-blocked-modal');
  if (modal) {
    modal.classList.remove('flex');
    modal.classList.add('hidden');
  }
}

async function unblockUser(userId) {
  try {
    await apiFetch('/api/privacy/unblock/', {
      method: 'POST',
      body: JSON.stringify({ user_id: userId })
    });
    window.showToast(currentLanguage === 'zh'
      ? '已解除屏蔽'
      : 'User unblocked');
    // Refresh the list
    openBlockedUsersList();
    loadBlockedUsersCount();
  } catch (err) {
    console.error('Failed to unblock user:', err);
    window.showToast(currentLanguage === 'zh'
      ? '解除屏蔽失败'
      : 'Failed to unblock user');
  }
}

// ── Delete Synced Contacts ──

function deleteSyncedContacts() {
  var title = currentLanguage === 'zh' ? '删除同步联系人' : 'Delete Synced Contacts';
  var desc = currentLanguage === 'zh'
    ? '确定要删除所有同步的联系人吗？此操作不可撤销。'
    : 'Are you sure you want to delete all synced contacts? This cannot be undone.';
  showPrivacyConfirmModal(title, desc, async function() {
    try {
      var data = await apiFetch('/api/privacy/delete-contacts/', { method: 'POST' });
      window.showToast(currentLanguage === 'zh'
        ? '已删除 ' + data.deleted_count + ' 个联系人'
        : 'Deleted ' + data.deleted_count + ' contacts');
      closePrivacyConfirmModal();
    } catch (err) {
      console.error('Failed to delete contacts:', err);
      window.showToast(currentLanguage === 'zh'
        ? '删除联系人失败'
        : 'Failed to delete contacts');
    }
  });
}

// ── Delete Account ──

function deleteAccount() {
  var title = currentLanguage === 'zh' ? '删除账号' : 'Delete Account';
  var desc = currentLanguage === 'zh'
    ? '确定要永久删除您的账号吗？所有数据将被清除，此操作不可撤销。'
    : 'Are you sure you want to permanently delete your account? All data will be lost. This cannot be undone.';
  showPrivacyConfirmModal(title, desc, async function() {
    try {
      await apiFetch('/api/privacy/delete-account/', { method: 'POST' });
      window.location.href = '/login/';
    } catch (err) {
      console.error('Failed to delete account:', err);
      window.showToast(currentLanguage === 'zh'
        ? '删除账号失败'
        : 'Failed to delete account');
    }
  });
}

// ── Generic Confirm Modal ──

var _privacyConfirmCallback = null;

function showPrivacyConfirmModal(title, desc, callback) {
  var modal = document.getElementById('privacy-confirm-modal');
  if (!modal) return;
  document.getElementById('privacy-confirm-title').textContent = title;
  document.getElementById('privacy-confirm-desc').textContent = desc;
  _privacyConfirmCallback = callback;
  var btn = document.getElementById('privacy-confirm-btn');
  if (btn) {
    btn.onclick = function() {
      if (_privacyConfirmCallback) _privacyConfirmCallback();
    };
  }
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closePrivacyConfirmModal() {
  var modal = document.getElementById('privacy-confirm-modal');
  if (modal) {
    modal.classList.remove('flex');
    modal.classList.add('hidden');
  }
  _privacyConfirmCallback = null;
}


// ── Phase 3: AI Assistant GUI Handlers ─────────────────────────────────────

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

function getAiAssistantSessions() {
  let sessions = [];
  try {
    sessions = JSON.parse(localStorage.getItem(AI_ASSISTANTS_KEY) || '[]');
  } catch (err) {
    sessions = [];
  }
  if (!Array.isArray(sessions)) sessions = [];
  if (!sessions.some(session => session.id === AI_CONVERSATION_ID)) {
    sessions.unshift({
      id: AI_CONVERSATION_ID,
      title: 'AI Assistant',
      created_at: new Date().toISOString(),
    });
  }
  localStorage.setItem(AI_ASSISTANTS_KEY, JSON.stringify(sessions));
  return sessions;
}

function getAiAssistantSession(sessionId = activeAiAssistantId) {
  return getAiAssistantSessions().find(session => session.id === sessionId) || getAiAssistantSessions()[0];
}

function getAiStorageSuffix(sessionId = activeAiAssistantId) {
  return sessionId === AI_CONVERSATION_ID ? '' : `:${sessionId}`;
}

function getAiHistoryKey(sessionId = activeAiAssistantId) {
  return `${AI_HISTORY_KEY}${getAiStorageSuffix(sessionId)}`;
}

function getAiModelSettingsKey(sessionId = activeAiAssistantId) {
  return `${AI_MODEL_SETTINGS_KEY}${getAiStorageSuffix(sessionId)}`;
}

function getAiHistory(sessionId = activeAiAssistantId) {
  // T21: served from the secure-KV cache (hydrated at startup, encrypted at
  // rest on desktop builds) - AI history may contain user prompts.
  const cached = secureKvCache[getAiHistoryKey(sessionId)];
  return Array.isArray(cached) ? cached : [];
}

function setAiHistory(history, sessionId = activeAiAssistantId) {
  secureKvWrite(getAiHistoryKey(sessionId), history || []);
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
      body: JSON.stringify({ model_config: getAiRequestConfigForSend() }),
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
      : "",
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
  const sessions = getAiAssistantSessions();
  const id = `ai-assistant-${Date.now()}`;
  const count = sessions.length + 1;
  sessions.push({
    id,
    title: `AI Assistant ${count}`,
    created_at: new Date().toISOString(),
  });
  localStorage.setItem(AI_ASSISTANTS_KEY, JSON.stringify(sessions));
  setAiModelSettings(AI_DEFAULT_MODEL_SETTINGS, id);
  renderChatList();
  openAiAssistant(id);
}

function deleteAiAssistantSession(sessionId) {
  if (sessionId === AI_CONVERSATION_ID) {
    clearAiAssistantSession(sessionId);
    return;
  }
  if (!confirm(currentLanguage === 'zh' ? '确定删除这个 AI Assistant 吗？' : 'Delete this AI Assistant?')) return;
  const sessions = getAiAssistantSessions().filter(session => session.id !== sessionId);
  localStorage.setItem(AI_ASSISTANTS_KEY, JSON.stringify(sessions));
  delete secureKvCache[getAiHistoryKey(sessionId)];
  secureKvClear(getAiHistoryKey(sessionId));
  localStorage.removeItem(getAiModelSettingsKey(sessionId));
  if (activeAiAssistantId === sessionId) {
    activeAiAssistantId = AI_CONVERSATION_ID;
    renderChatList();
    openAiAssistant(AI_CONVERSATION_ID);
    return;
  }
  renderChatList();
}

function clearAiAssistantSession(sessionId = activeAiAssistantId) {
  delete secureKvCache[getAiHistoryKey(sessionId)];
  secureKvClear(getAiHistoryKey(sessionId));
  if (activeAiAssistantId === sessionId) {
    syncAiMessagesForActions([]);
    renderAiHistory([]);
  }
  renderChatList();
}

function renameAiAssistantSession(sessionId) {
  const sessions = getAiAssistantSessions();
  const session = sessions.find(item => item.id === sessionId);
  if (!session) return;
  const nextTitle = prompt(currentLanguage === 'zh' ? '输入新的 Assistant 名称' : 'Enter a new Assistant name', session.title || 'AI Assistant');
  if (!nextTitle || !nextTitle.trim()) return;
  session.title = nextTitle.trim();
  localStorage.setItem(AI_ASSISTANTS_KEY, JSON.stringify(sessions));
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
  try {
    const saved = JSON.parse(localStorage.getItem(getAiModelSettingsKey(sessionId)) || '{}');
    const result = Object.assign({}, AI_DEFAULT_MODEL_SETTINGS, saved || {});
    // Migrate legacy plaintext apiKey: if apiKey has a value, mark configured and clear it
    if (result.apiKey && !result.apiKeyConfigured) {
      result.apiKeyConfigured = true;
      result.apiKey = '';
      localStorage.setItem(getAiModelSettingsKey(sessionId), JSON.stringify(result));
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
  localStorage.setItem(getAiModelSettingsKey(sessionId), JSON.stringify(normalized));
  return normalized;
}

function normalizeAiEndpoint(value) {
  return String(value || '').trim();
}

function getAiEndpointHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(AI_ENDPOINT_HISTORY_KEY) || '[]');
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
  localStorage.setItem(AI_ENDPOINT_HISTORY_KEY, JSON.stringify(unique.slice(0, 8)));
  return unique.slice(0, 8);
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

  localStorage.removeItem(getAiModelSettingsKey(sessionId));
  if (sessionId === activeSpecialChatId) {
    syncAiModelSettingsForm();
    refreshAiServiceStatus();
  }
  window.showToast(window.t("ai_cleared", "Model settings cleared."));
}

function getAiRequestConfigForSend() {
  const settings = getAiModelSettings();
  // Only send endpoint + model; API key is resolved server-side from UserLLMConfig.
  return {
    assistant_id: activeAiAssistantId,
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
    if (window._aiEnterListener) {
      textarea.removeEventListener("keydown", window._aiEnterListener);
    }
    window._aiEnterListener = function(e) {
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
    secureKvClear(getAiHistoryKey(activeAiAssistantId));
    syncAiMessagesForActions([]);
    renderAiHistory([]);
    refreshAiConversationListItem();
  }
}

function renderMarkdownText(text) {
  return renderMessageMarkdown(text);
}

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

async function sendAiMessage() {
  const textarea = document.getElementById("ai-input-textarea");
  if (!textarea) return;
  const text = textarea.value.trim();
  if (!text) return;
  const sessionId = activeAiAssistantId;

  // Clear text input
  textarea.value = "";
  textarea.style.height = "auto";

  const container = document.getElementById("ai-history-container");
  if (!container) return;

  const now = new Date();
  const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const userMsgId = 'ai-msg-user-' + Date.now();

  // 1. Append user message bubble
  const userHtml = `
    <div class="message-row message-row-self">
      <div class="message-bubble-custom bubble-self" data-message-id="${userMsgId}"><div class="message-text-content">${escapeHtml(text)}</div><div class="message-meta-line"><span>${timeStr}</span></div></div>
    </div>
  `;
  container.insertAdjacentHTML('beforeend', userHtml);
  scrollAiToBottom();

  // 2. Fetch history and update local history
  const aiHistory = getAiHistory(sessionId);
  aiHistory.push({ role: 'user', content: text, id: userMsgId, created_at: now.toISOString() });
  setAiHistory(aiHistory, sessionId);
  syncAiMessagesForActions(aiHistory);
  refreshAiConversationListItem();

  // 3. Append temporary typing bubble
  const typingId = "ai-typing-" + Date.now();
  const typingHtml = `
    <div class="message-row message-row-peer" id="${typingId}">
      ${renderAiAvatarHtml('message-avatar')}
      <div class="message-bubble-custom bubble-peer"><div class="message-text-content flex items-center space-x-1.5 py-1"><span class="w-1.5 h-1.5 bg-textSecondary rounded-full animate-bounce" style="animation-delay: 0ms"></span><span class="w-1.5 h-1.5 bg-textSecondary rounded-full animate-bounce" style="animation-delay: 150ms"></span><span class="w-1.5 h-1.5 bg-textSecondary rounded-full animate-bounce" style="animation-delay: 300ms"></span></div></div>
    </div>
  `;
  container.insertAdjacentHTML('beforeend', typingHtml);
  scrollAiToBottom();

  try {
    const requestMode = currentAiMode || 'chat';
    currentAiMode = 'chat';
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
        history: aiHistory.slice(-11, -1).map(h => ({ role: h.role, content: h.content })),
        model_config: getAiRequestConfigForSend(),
        stream: true
      })
    });

    const typingBubble = document.getElementById(typingId);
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

      const replyBubble = document.querySelector(`.message-bubble-custom[data-message-id="${replyMsgId}"] .message-text-content`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let done = false;
      let renderScheduled = false;

      const scheduleRender = async () => {
        if (renderScheduled) return;
        renderScheduled = true;
        try {
          while (replyBubble?.isConnected && displayedReply.length < reply.length) {
            const remaining = reply.length - displayedReply.length;
            const step = remaining > 120 ? 6 : remaining > 40 ? 3 : 1;
            displayedReply = reply.slice(0, displayedReply.length + step);
            replyBubble.innerHTML = renderMarkdownText(displayedReply);
            scrollAiToBottom();
            await sleep(18);
          }
        } finally {
          renderScheduled = false;
          // If new data arrived while we were finishing, re-schedule immediately
          if (replyBubble?.isConnected && displayedReply.length < reply.length) {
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

      while (replyBubble?.isConnected && (displayedReply.length < reply.length || renderScheduled)) {
        await sleep(18);
      }
      if (replyBubble) {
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
      if (activeSpecialChatId === sessionId) {
        if (container.querySelector(`[data-message-id="${replyMsgId}"]`)) {
          syncAiMessagesForActions(history);
        } else {
          renderAiHistory(history);
        }
      }
      refreshAiConversationListItem();
    }
  } catch (err) {
    console.error("AI Assistant service failed:", err);
    const typingBubble = document.getElementById(typingId);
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
}

window.forwardMessagesToAiAssistant = async function(items, targetAiId) {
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

  openAiAssistant(targetAiId || AI_CONVERSATION_ID);
  await sleep(30);
  const textarea = document.getElementById("ai-input-textarea");
  if (!textarea) return false;
  textarea.value = forwardedText;
  adjustTextareaHeight(textarea);
  currentAiMode = 'chat';
  await sendAiMessage();
  return true;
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

