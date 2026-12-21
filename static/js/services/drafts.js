// Draft Storage Service (extracted from static/js/chat.js)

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
