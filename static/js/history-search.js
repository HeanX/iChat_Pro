// ============================================================================
// iChat Pro — E2EE History Search (history-search.js)
// ----------------------------------------------------------------------------
// Loads BEFORE chat.js (script tag order is handled in the template). All
// chat.js state is read lazily at runtime through window.* / classic-script
// globals, so nothing here may run at module-eval time except wiring the
// namespace.
//
// Privacy contract:
//   * Search terms NEVER leave the client. The only network traffic is the
//     existing paged history endpoints (GET .../messages/?page=N&per_page=M),
//     which return the same encrypted envelopes the chat already renders.
//   * Matching runs on plaintext that was decrypted client-side by the
//     existing E2EE modules (iChatPrivateE2EE / iChatGroupE2EE /
//     iChatAuthenticatedE2EE) via chat.js's decryptConversationPayload.
//   * Recalled / deleted / expired messages are excluded (recalled rows are
//     skipped; deleted and read-expired rows are omitted by the server and
//     are additionally re-checked when opening a match).
//   * Messages whose keys are missing are counted and reported as a partial
//     result instead of blocking the search.
//
// Cancellation: every run owns a token + AbortController. A new search, the
// Stop button, or closing the overlay aborts in-flight fetches and stops all
// worker loops. Dedup: one `conversationId:messageId` key set per run guards
// against overlapping pages and the already-loaded in-memory rows.
// ============================================================================

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Tunables
  // ---------------------------------------------------------------------------
  const PER_PAGE = 30;              // same page size chat.js uses


  const SEARCH_POOL_WIDTH = 2;      // conversations fetched concurrently
  const SNIPPET_CONTEXT = 48;       // chars of context around a match

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  let runToken = 0;                 // increments on every search; stale guards
  let activeController = null;      // AbortController of the live run
  let running = false;
  let lastSummary = null;
  let ui = null;                    // lazily built overlay refs

  // ---------------------------------------------------------------------------
  // i18n — inline 4-language fallbacks so translations_data.js stays untouched
  // ---------------------------------------------------------------------------
  function t4(en, zh, zhTW, ja) {
    const lang = String(window.currentLanguage || 'en');
    if (lang === 'zh') return zh;
    if (lang === 'zh-TW') return zhTW;
    if (lang === 'ja') return ja;
    return en;
  }

  function toast(message) {
    try {
      if (typeof window.showToast === 'function') window.showToast(message);
    } catch (_) { /* toast is best-effort */ }
  }

  // ---------------------------------------------------------------------------
  // Pure helpers (exported through HistorySearch._internals for tests)
  // ---------------------------------------------------------------------------
  function resultKey(conversationId, messageId) {
    return Number(conversationId) + ':' + Number(messageId);
  }

  function matchText(text, query) {
    const haystack = String(text == null ? '' : text).toLowerCase();
    const needle = String(query == null ? '' : query).toLowerCase();
    return needle.length > 0 && haystack.indexOf(needle) !== -1;
  }

  // Split `text` around the first case-insensitive occurrence of `query`.
  // Returns plain parts; the caller renders them via textContent (never
  // innerHTML) so decrypted plaintext can never inject markup.
  function buildSnippet(text, query, context) {
    const max = Math.max(8, Number(context) || SNIPPET_CONTEXT);
    const raw = String(text == null ? '' : text);
    const lower = raw.toLowerCase();
    const idx = lower.indexOf(String(query || '').toLowerCase());
    if (idx < 0) {
      const head = raw.length > max * 2 ? raw.slice(0, max * 2) : raw;
      return { before: head, match: '', after: head.length < raw.length ? '…' : '' };
    }
    const start = Math.max(0, idx - max);
    const end = Math.min(raw.length, idx + query.length + max);
    return {
      before: (start > 0 ? '…' : '') + raw.slice(start, idx),
      match: raw.slice(idx, idx + query.length),
      after: raw.slice(idx + query.length, end) + (end < raw.length ? '…' : ''),
    };
  }

  // Mirrors chat.js isPlainSystemMessage(): system notices carry no envelope.
  function isPlainSystemMessage(payload) {
    return Boolean(payload) && payload.message_type === 'system' && !payload.algorithm;
  }

  // Mirrors chat.js isLegacyMessageEnvelope().
  function isLegacyMessageEnvelope(payload) {
    return Boolean(payload) && (!payload.algorithm || payload.algorithm === 'AES-256-GCM');
  }

  function isPositiveIntegerValue(value) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0;
  }

  // Local replica of chat.js canDecryptMessagePayload(): decides whether an
  // envelope is decryptable at all BEFORE spending crypto work on it.
  function canDecryptPayload(payload, conversationType) {
    if (!payload || isPlainSystemMessage(payload)) return true;
    const auth = window.iChatAuthenticatedE2EE;
    if (auth && auth.v3Algorithm && payload.algorithm === auth.v3Algorithm) {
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
    if (conversationType === 'group') required.push(payload.membership_version);
    return required.every(isPositiveIntegerValue);
  }

  // Decrypt one history envelope with the existing E2EE stack. When chat.js is
  // present its canonical dispatcher is reused; otherwise the same routing is
  // reproduced here (v3 payloads are passed UNCOPIED so the messageAuthority
  // WeakMap keyed on the original server object stays reachable).
  async function decryptHistoryPayload(payload, conv, lookupMeta) {
    if (typeof window.decryptConversationPayload === 'function') {
      return window.decryptConversationPayload(payload, conv, lookupMeta);
    }
    const auth = window.iChatAuthenticatedE2EE;
    if (auth && auth.v3Algorithm && payload.algorithm === auth.v3Algorithm) {
      return auth.decryptV3Message(payload, lookupMeta);
    }
    if (conv.type === 'group') {
      const group = window.iChatGroupE2EE;
      if (!group || typeof group.decryptGroupMessage !== 'function') {
        throw Object.assign(new Error('Group crypto unavailable.'), { code: 'local_key_missing' });
      }
      return group.decryptGroupMessage(Object.assign({}, payload, { group_id: conv.id }));
    }
    const priv = window.iChatPrivateE2EE;
    if (!priv || typeof priv.decryptPrivateMessage !== 'function') {
      throw Object.assign(new Error('Private crypto unavailable.'), { code: 'local_key_missing' });
    }
    return priv.decryptPrivateMessage(Object.assign({}, payload, { conversation_id: conv.id }));
  }

  // Prefetch the v3 sender device directory for one page (same pattern as
  // chat.js fetchMessages). Returns a Map keyed by sender_id, or null.
  async function prefetchV3Directory(messages) {
    const auth = window.iChatAuthenticatedE2EE;
    if (!auth || !auth.v3Algorithm || typeof auth.lookupDevices !== 'function') return null;
    const v3Senders = [];
    for (const msg of messages || []) {
      if (msg && msg.algorithm === auth.v3Algorithm && isPositiveIntegerValue(msg.sender_id) &&
          v3Senders.indexOf(msg.sender_id) === -1) {
        v3Senders.push(msg.sender_id);
      }
    }
    if (!v3Senders.length) return null;
    try {
      const directory = await auth.lookupDevices(v3Senders);
      return directory instanceof Map ? directory : null;
    } catch (_) {
      return null; // decrypt will fail per-message with a recorded code
    }
  }

  function sortResults(results) {
    return (results || []).slice().sort(function (a, b) {
      const ta = Date.parse(a.createdAt || '') || 0;
      const tb = Date.parse(b.createdAt || '') || 0;
      if (tb !== ta) return tb - ta;           // newest first
      return Number(b.messageId) - Number(a.messageId);
    });
  }

  function normalizeResultRef(result) {
    if (!result || typeof result !== 'object') return null;
    const conversationId = Number(result.conversationId);
    const messageId = Number(result.messageId != null ? result.messageId : result.id);
    if (!Number.isSafeInteger(conversationId) || !Number.isSafeInteger(messageId)) return null;
    return { conversationId: conversationId, messageId: messageId };
  }

  // ---------------------------------------------------------------------------
  // Conversation discovery
  // ---------------------------------------------------------------------------
  function getTargetConversations(scope) {
    const byId = (window.conversationsById && typeof window.conversationsById === 'object')
      ? window.conversationsById : {};
    const raw = Array.isArray(window.conversations)
      ? window.conversations
      : Object.keys(byId).map(function (k) { return byId[k]; });
    const activeId = window.activeChatId != null ? Number(window.activeChatId) : null;

    const list = [];
    function push(c) {
      if (!c || c.id == null) return;
      const id = Number(c.id);
      if (!Number.isSafeInteger(id)) return;
      for (let i = 0; i < list.length; i++) {
        if (list[i].id === id) return; // dedup conversations too
      }
      list.push({
        id: id,
        type: c.type === 'group' ? 'group' : 'single',
        name: c.name || c.peer_username || '',
      });
    }

    if (scope === 'current') {
      const conv = activeId != null
        ? (byId[activeId] || raw.find(function (c) { return Number(c.id) === activeId; }))
        : null;
      if (conv) push(conv);
      return list;
    }

    const active = activeId != null
      ? raw.find(function (c) { return Number(c.id) === activeId; }) : null;
    if (active) push(active);       // current chat is searched first
    raw.forEach(push);
    return list;
  }

  // ---------------------------------------------------------------------------
  // Run bookkeeping
  // ---------------------------------------------------------------------------
  function createRun(token, controller, query, scope, onProgress) {
    return {
      token: token,
      controller: controller,
      query: query,
      scope: scope,
      onProgress: onProgress,
      seen: new Set(),              // "convId:msgId" dedup keys
      matches: [],
      pagesFetched: 0,
      messagesScanned: 0,
      undecryptable: 0,
      decryptErrorCodes: {},        // code -> count
      recalled: 0,
      conversationsTotal: 0,
      conversationsDone: 0,         // settled (ok or failed)
      failedConversations: [],      // {id, name, message}
      activeNames: [],              // conversations currently being paged
    };
  }

  function recordDecryptFailure(run, code) {
    run.undecryptable++;
    const key = (code && typeof code === 'string') ? code : 'unknown';
    run.decryptErrorCodes[key] = (run.decryptErrorCodes[key] || 0) + 1;
  }

  function recordConversationFailure(run, conv, err) {
    run.failedConversations.push({
      id: conv.id,
      name: conv.name || String(conv.id),
      message: (err && err.message) ? String(err.message) : 'request failed',
    });
  }

  function isAbortError(err) {
    return Boolean(err) && (err.name === 'AbortError' || err.code === 'abort' || err.code === 20);
  }

  function cancelledError() {
    const err = new Error('history search cancelled');
    err.name = 'HistorySearchCancelled';
    return err;
  }

  function isCancelledError(err) {
    return Boolean(err) && err.name === 'HistorySearchCancelled';
  }

  function ensureLive(run) {
    if (run.token !== runToken) throw cancelledError();
  }

  function progressSnapshot(run) {
    return {
      query: run.query,
      scope: run.scope,
      done: false,
      conversationsTotal: run.conversationsTotal,
      conversationsDone: run.conversationsDone,
      conversationsFailed: run.failedConversations.length,
      active: run.activeNames.slice(),
      pagesFetched: run.pagesFetched,
      messagesScanned: run.messagesScanned,
      matches: run.matches.length,
      undecryptable: run.undecryptable,
      decryptErrorCodes: Object.assign({}, run.decryptErrorCodes),
      recalled: run.recalled,
    };
  }

  function emitProgress(run) {
    if (run.token !== runToken || typeof run.onProgress !== 'function') return;
    try { run.onProgress(progressSnapshot(run)); } catch (_) { /* UI only */ }
  }

  function finishRun(run, cancelled) {
    const summary = {
      cancelled: Boolean(cancelled),
      query: run.query,
      scope: run.scope,
      results: sortResults(run.matches),
      stats: {
        conversationsTotal: run.conversationsTotal,
        conversationsDone: run.conversationsDone,
        conversationsFailed: run.failedConversations.length,
        failedConversations: run.failedConversations.slice(),
        pagesFetched: run.pagesFetched,
        messagesScanned: run.messagesScanned,
        matches: run.matches.length,
        undecryptable: run.undecryptable,
        decryptErrorCodes: Object.assign({}, run.decryptErrorCodes),
        recalled: run.recalled,
        partial: run.failedConversations.length > 0 || run.undecryptable > 0,
      },
    };
    if (typeof run.onProgress === 'function') {
      const done = progressSnapshot(run);
      done.done = true;
      done.cancelled = summary.cancelled;
      try { run.onProgress(done); } catch (_) { /* UI only */ }
    }
    return summary;
  }

  // ---------------------------------------------------------------------------
  // Network — ONLY the existing paged history endpoints, page params only
  // ---------------------------------------------------------------------------
  function historyPageUrl(conv, page) {
    const base = conv.type === 'group'
      ? '/api/groups/' + conv.id + '/messages/'
      : '/api/conversations/' + conv.id + '/messages/';
    return base + '?page=' + page + '&per_page=' + PER_PAGE;
  }

  async function fetchHistoryPage(conv, page, signal) {
    if (typeof window.apiFetch !== 'function') {
      throw new Error('apiFetch unavailable');
    }
    // apiFetch(url, options) spreads options into fetch(), so the abort signal
    // propagates and stale requests die immediately. The URL carries page
    // parameters only — the query never reaches the server.
    const data = await window.apiFetch(historyPageUrl(conv, page), { signal: signal });
    if (!data || !Array.isArray(data.messages)) {
      throw Object.assign(new Error('Malformed history page.'), { code: 'invalid_history_page' });
    }
    return data;
  }

  // ---------------------------------------------------------------------------
  // Message pipeline
  // ---------------------------------------------------------------------------
  function makeResult(conv, msg, plaintext) {
    return {
      conversationId: conv.id,
      conversationType: conv.type,
      messageId: Number(msg.id),
      text: String(plaintext == null ? '' : plaintext),
      senderId: msg.sender_id,
      senderName: msg.sender_name || conv.name || '',
      isSelf: Number(msg.sender_id) === Number(window.myUserId),
      createdAt: msg.created_at || '',
      algorithm: msg.algorithm || null,
      message_type: msg.message_type || 'text',
    };
  }

  // Mirror of chat.js's fetch-time envelope normalization, applied in place on
  // the server object so v3 authority records stay attached.
  function normalizeEnvelopeInPlace(msg, conv) {
    if (conv.type === 'group') {
      if (msg.group_id === undefined) msg.group_id = conv.id;
    } else if (msg.conversation_id === undefined) {
      msg.conversation_id = Number(conv.id);
    }
    if (msg.message_id === undefined) msg.message_id = msg.id;
  }

  async function processHistoryMessage(msg, conv, run, directory) {
    const key = resultKey(conv.id, msg.id);
    if (run.seen.has(key)) return;          // dedup across pages / memory rows
    run.seen.add(key);
    run.messagesScanned++;

    // Recalled: the sender withdrew the content — never searchable.
    if (msg.read_expires_at && Date.parse(msg.read_expires_at) <= Date.now()) return;
    if (msg.recalled_at || msg.status === 'recalled') {
      run.recalled++;
      return;
    }
    // System notices carry no user text.
    if (isPlainSystemMessage(msg)) return;

    const isFileMsg = Boolean(msg.file_id || (msg.file && msg.file.file_id));
    const legacy = isLegacyMessageEnvelope(msg);
    // Undecryptable legacy file caption: chat.js renders "[file]" for these;
    // they carry no searchable plaintext and are NOT a key failure.
    if (isFileMsg && legacy && !canDecryptPayload(msg, conv.type)) return;

    if (!canDecryptPayload(msg, conv.type)) {
      recordDecryptFailure(run, 'invalid_metadata');
      return;
    }

    normalizeEnvelopeInPlace(msg, conv);
    try {
      const plaintext = await decryptHistoryPayload(msg, conv,
        directory ? directory.get(msg.sender_id) : undefined);
      ensureLive(run);
      if (matchText(plaintext, run.query)) {
        if (msg.read_expires_at && typeof window.readExpired === 'function' &&
            window.readExpired(conv.id, msg.id, msg.read_expires_at)) return;
        run.matches.push(makeResult(conv, msg, plaintext));
        emitProgress(run); // surface new matches immediately
      }
    } catch (err) {
      if (isCancelledError(err)) throw err;
      recordDecryptFailure(run, (err && err.code) || 'unknown');
    }
  }

  async function searchConversation(conv, run) {
    ensureLive(run);
    run.activeNames.push(conv.name || String(conv.id));
    emitProgress(run);
    try {
      for (let page = 1; ; page++) {
        ensureLive(run);
        let data;
        try {
          data = await fetchHistoryPage(conv, page, run.controller.signal);
        } catch (err) {
          if (isCancelledError(err) || isAbortError(err)) throw cancelledError();
          recordConversationFailure(run, conv, err);
          return; // partial failure: keep the results collected so far
        }
        if (data.has_next && (!data.messages.length || data.messages.every(msg => run.seen.has(resultKey(conv.id, msg.id))))) {
          recordConversationFailure(run, conv, new Error('history did not advance'));
          return;
        }
        run.pagesFetched++;
        const directory = await prefetchV3Directory(data.messages);
        for (const msg of data.messages) {
          ensureLive(run);
          await processHistoryMessage(msg, conv, run, directory);
        }
        emitProgress(run);
        if (!data.has_next) break;
      }
    } finally {
      const idx = run.activeNames.indexOf(conv.name || String(conv.id));
      if (idx !== -1) run.activeNames.splice(idx, 1);
      run.conversationsDone++;
      emitProgress(run);
    }
  }

  async function runPool(items, width, worker) {
    let index = 0;
    const runners = [];
    const lanes = Math.max(1, Math.min(width, items.length));
    for (let lane = 0; lane < lanes; lane++) {
      runners.push((async function () {
        while (index < items.length) {
          const item = items[index++];
          await worker(item);
        }
      })());
    }
    await Promise.all(runners);
  }

  // ---------------------------------------------------------------------------
  // Search engine
  // ---------------------------------------------------------------------------
  function cancelActiveRun() {
    if (activeController) {
      try { activeController.abort(); } catch (_) { /* already dead */ }
      activeController = null;
    }
    runToken++; // invalidates any worker still holding an old token
  }

  async function search(options) {
    const opts = options || {};
    const query = String(opts.query == null ? '' : opts.query).trim();
    const scope = opts.scope === 'current' ? 'current' : 'all';
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    cancelActiveRun(); // supersede whatever is running
    const token = ++runToken;
    const controller = new AbortController();
    activeController = controller;
    const run = createRun(token, controller, query, scope, onProgress);
    running = true;

    try {
      const conversations = getTargetConversations(scope);
      run.conversationsTotal = conversations.length;

      if (query && conversations.length) {
        emitProgress(run);

        await runPool(conversations, SEARCH_POOL_WIDTH, function (conv) {
          return searchConversation(conv, run).catch(function (err) {
            if (isCancelledError(err) || isAbortError(err)) throw cancelledError();
            recordConversationFailure(run, conv, err);
          });
        }).catch(function (err) {
          if (!isCancelledError(err)) throw err;
        });
      }
    } finally {
      if (token === runToken) {
        running = false;
        if (activeController === controller) activeController = null;
      }
    }
    const summary = finishRun(run, token !== runToken);
    if (!summary.cancelled) lastSummary = summary;
    return summary;
  }

  function cancel() {
    if (running || activeController) {
      cancelActiveRun();
      running = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Opening a match — including messages far beyond the loaded history
  // ---------------------------------------------------------------------------
  function findLoadedRow(messageId) {
    const rows = Array.isArray(window.messages) ? window.messages : [];
    const target = Number(messageId);
    for (const row of rows) {
      if (row && Number(row.id) === target) return row;
    }
    return null;
  }

  // chat.js exposes its script-scoped pagination state as read-only window
  // getters (see chat.js state bridge); other embedders simply omit them.
  function readChatGlobal(name) {
    const value = window[name];
    return value === undefined ? undefined : value;
  }

  async function loadUntilMessageVisible(conversationId, messageId) {
    const isSwitchedAway = function () {
      return window.activeChatId == null || Number(window.activeChatId) !== Number(conversationId);
    };
    while (true) {
      if (isSwitchedAway()) return { found: false, reason: 'switched_away' };
      const row = findLoadedRow(messageId);
      if (row) {
        if (row.isRecalled || row.isDeleted || row.status === 'recalled') {
          return { found: false, reason: 'recalled_or_deleted' };
        }
        return { found: true };
      }
      const hasMore = readChatGlobal('hasMoreMessages');
      if (hasMore === false) return { found: false, reason: 'exhausted' };

      const currentPage = Number(readChatGlobal('messagePage'));
      const page = (Number.isSafeInteger(currentPage) && currentPage > 0 ? currentPage : 1) + 1;
      const before = (Array.isArray(window.messages) ? window.messages : []).length;
      let ok = true;
      try {
        const res = await window.fetchMessages(conversationId, page);
        if (res === false) ok = false;
      } catch (_) {
        ok = false;
      }
      if (!ok) return { found: false, reason: 'exhausted' };
      if (typeof window.renderMessages === 'function') {
        try { window.renderMessages(); } catch (_) { /* keep going */ }
      }
      const loaded = findLoadedRow(messageId);
      if (loaded) {
        if (loaded.isRecalled || loaded.isDeleted || loaded.status === 'recalled') {
          return { found: false, reason: 'recalled_or_deleted' };
        }
        return { found: true };
      }
      const grew = (Array.isArray(window.messages) ? window.messages : []).length > before;
      if (!grew) return { found: false, reason: 'exhausted' };
    }

  }

  function revealMessage(messageId) {
    if (typeof window.renderMessages === 'function') {
      try { window.renderMessages(); } catch (_) { /* rendering is best effort */ }
    }
    const selector = '.message-bubble-custom[data-message-id="' + Number(messageId) + '"]';
    let bubble = null;
    try { bubble = document.querySelector(selector); } catch (_) { bubble = null; }
    const row = bubble && typeof bubble.closest === 'function' ? bubble.closest('.message-row') : null;
    if (row && row.classList) row.classList.add('message-search-hit');
    if (bubble && typeof bubble.scrollIntoView === 'function') {
      bubble.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    return Boolean(bubble);
  }

  async function openResult(result) {
    const ref = normalizeResultRef(result);
    if (!ref) return false;
    const byId = window.conversationsById;
    const conv = byId && typeof byId === 'object' ? byId[ref.conversationId] : null;
    if (!conv) {
      toast(t4('This conversation is no longer available',
        '该会话已不存在', '該會話已不存在', 'この会話は利用できなくなりました'));
      return false;
    }
    if (window.activeChatId == null || Number(window.activeChatId) !== ref.conversationId) {
      if (typeof window.selectChat !== 'function') return false;
      await window.selectChat(ref.conversationId);
      if (window.activeChatId == null || Number(window.activeChatId) !== ref.conversationId) {
        return false;
      }
    }
    const outcome = await loadUntilMessageVisible(ref.conversationId, ref.messageId);
    if (!outcome.found) {
      toast(t4('Message is no longer available — it may have been deleted, recalled, or expired',
        '消息已不可查看，可能已被删除、撤回或过期',
        '訊息已不可查看，可能已被刪除、收回或過期',
        'メッセージは表示できません。削除・取り消し・期限切れの可能性があります'));
      return false;
    }
    revealMessage(ref.messageId);
    close();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Overlay UI (built dynamically; templates stay untouched)
  // ---------------------------------------------------------------------------
  const HS_CSS = [
    '#history-search-overlay{position:fixed;inset:0;z-index:120;display:flex;align-items:flex-start;',
    'justify-content:center;padding:8vh 16px 16px;background:rgba(0,0,0,.35);backdrop-filter:blur(2px);}',
    '#history-search-overlay.hs-hidden{display:none;}',
    '.hs-panel{width:100%;max-width:560px;max-height:72vh;display:flex;flex-direction:column;',
    'background:var(--color-bg,#fff);color:var(--color-text-main,#0f0f0f);',
    'border:1px solid var(--color-border,#e6e8eb);border-radius:var(--radius-lg,20px);',
    'box-shadow:var(--shadow-menu,0 8px 24px rgba(0,0,0,.15));overflow:hidden;}',
    '.hs-header{display:flex;align-items:center;gap:8px;padding:14px 16px 8px;}',
    '.hs-title{flex:1;font-size:15px;font-weight:600;}',
    '.hs-close{border:0;background:transparent;color:var(--color-text-secondary,#707579);cursor:pointer;',
    'font-size:18px;line-height:1;padding:4px 8px;border-radius:8px;}',
    '.hs-close:hover{background:var(--color-hover-state,#f5f5f5);}',
    '.hs-scope{display:flex;gap:6px;padding:0 16px 10px;}',
    '.hs-scope-btn{flex:1;border:1px solid var(--color-border,#e6e8eb);background:transparent;',
    'color:var(--color-text-secondary,#707579);padding:7px 10px;border-radius:var(--radius-md,12px);',
    'cursor:pointer;font-size:13px;}',
    '.hs-scope-btn.hs-active{background:var(--color-primary-light,#e7f3ff);',
    'color:var(--color-primary,#3390ec);border-color:var(--color-primary,#3390ec);font-weight:600;}',
    '.hs-input-row{display:flex;gap:8px;padding:0 16px 10px;}',
    '.hs-input{flex:1;border:1px solid var(--color-border,#e6e8eb);background:var(--color-search-bg,#f1f3f6);',
    'color:var(--color-text-main,#0f0f0f);padding:9px 12px;border-radius:var(--radius-md,12px);',
    'font-size:14px;outline:none;}',
    '.hs-input:focus{background:var(--color-search-focus-bg,#fff);',
    'border-color:var(--color-primary,#3390ec);}',
    '.hs-btn{border:0;border-radius:var(--radius-md,12px);padding:9px 16px;font-size:13px;font-weight:600;',
    'cursor:pointer;background:var(--color-primary,#3390ec);color:#fff;}',
    '.hs-btn:disabled{opacity:.55;cursor:default;}',
    '.hs-btn-stop{background:transparent;color:var(--color-error,#e53935);',
    'border:1px solid var(--color-border,#e6e8eb);}',
    '.hs-progress{padding:0 16px 8px;font-size:12px;color:var(--color-text-secondary,#707579);min-height:18px;}',
    '.hs-progress-bar{height:3px;margin:0 16px 8px;border-radius:2px;',
    'background:var(--color-search-bg,#f1f3f6);overflow:hidden;}',
    '.hs-progress-bar-fill{height:100%;width:0%;background:var(--color-primary,#3390ec);transition:width .2s;}',
    '.hs-summary{padding:0 16px 8px;font-size:12px;color:var(--color-warning,#fb8c00);display:none;}',
    '.hs-results{flex:1;overflow-y:auto;border-top:1px solid var(--color-border,#e6e8eb);',
    'padding:6px 8px;}',
    '.hs-empty{padding:24px 16px;text-align:center;font-size:13px;',
    'color:var(--color-text-secondary,#707579);}',
    '.hs-result{display:block;width:100%;text-align:left;border:0;background:transparent;cursor:pointer;',
    'padding:8px 10px;border-radius:var(--radius-md,12px);color:inherit;}',
    '.hs-result:hover,.hs-result.hs-active{background:var(--color-hover-state,#f5f5f5);}',
    '.hs-result-meta{display:flex;gap:6px;align-items:baseline;font-size:12px;',
    'color:var(--color-text-secondary,#707579);margin-bottom:3px;}',
    '.hs-result-conv{font-weight:600;color:var(--color-text-main,#0f0f0f);}',
    '.hs-result-text{font-size:13px;line-height:1.45;word-break:break-word;}',
    '.hs-mark{background:var(--color-primary-light,#e7f3ff);color:var(--color-primary,#3390ec);',
    'border-radius:3px;padding:0 1px;}',
  ].join('');

  const HS_MARKUP = [
    '<div class="hs-panel" role="dialog" aria-label="Search message history">',
    '  <div class="hs-header">',
    '    <div class="hs-title"></div>',
    '    <button type="button" class="hs-close" title="Close">✕</button>',
    '  </div>',
    '  <div class="hs-scope">',
    '    <button type="button" class="hs-scope-btn" data-scope="current"></button>',
    '    <button type="button" class="hs-scope-btn" data-scope="all"></button>',
    '  </div>',
    '  <div class="hs-input-row">',
    '    <input type="text" class="hs-input" autocomplete="off" spellcheck="false">',
    '    <button type="button" class="hs-btn hs-go"></button>',
    '    <button type="button" class="hs-btn hs-btn-stop hs-stop"></button>',
    '  </div>',
    '  <div class="hs-progress"></div>',
    '  <div class="hs-progress-bar"><div class="hs-progress-bar-fill"></div></div>',
    '  <div class="hs-summary"></div>',
    '  <div class="hs-results"></div>',
    '</div>',
  ].join('');

  function labels() {
    return {
      title: t4('Search message history', '搜索历史消息', '搜尋歷史訊息', '履歴メッセージを検索'),
      current: t4('This chat', '当前会话', '當前會話', 'このチャット'),
      all: t4('All chats', '所有会话', '所有會話', 'すべてのチャット'),
      go: t4('Search', '搜索', '搜索', '検索'),
      stop: t4('Stop', '停止', '停止', '停止'),
      emptyIdle: t4('Type to search decrypted message history.',
        '输入关键词搜索已解密的历史消息。', '輸入關鍵字搜尋已解密的歷史訊息。', 'キーワードを入力して検索します。'),
      emptyNone: t4('No matches found.', '未找到匹配的消息。', '未找到符合的訊息。', '一致するメッセージはありません。'),
      searchingCurrent: function (p) {
        return t4('Searching this chat… ' + p.pagesFetched + ' pages · ' +
          p.messagesScanned + ' messages · ' + p.matches + ' matches',
          '正在搜索当前会话… ' + p.pagesFetched + ' 页 · ' + p.messagesScanned + ' 条 · ' +
          p.matches + ' 条匹配',
          '正在搜尋當前會話… ' + p.pagesFetched + ' 頁 · ' + p.messagesScanned + ' 條 · ' +
          p.matches + ' 條符合',
          'このチャットを検索中… ' + p.pagesFetched + 'ページ · ' + p.messagesScanned + '件 · ' +
          p.matches + '件一致');
      },
      searchingAll: function (p) {
        return t4('Searching all chats… ' + p.conversationsDone + '/' + p.conversationsTotal +
          ' chats · ' + p.messagesScanned + ' messages · ' + p.matches + ' matches',
          '正在搜索所有会话… ' + p.conversationsDone + '/' + p.conversationsTotal +
          ' 个会话 · ' + p.messagesScanned + ' 条 · ' + p.matches + ' 条匹配',
          '正在搜尋所有會話… ' + p.conversationsDone + '/' + p.conversationsTotal +
          ' 個會話 · ' + p.messagesScanned + ' 條 · ' + p.matches + ' 條符合',
          'すべてのチャットを検索中… ' + p.conversationsDone + '/' + p.conversationsTotal +
          '件 · ' + p.messagesScanned + '件 · ' + p.matches + '件一致');
      },
      done: function (p) {
        return t4('Done — ' + p.matches + ' match(es) · ' + p.messagesScanned + ' messages scanned',
          '完成 — ' + p.matches + ' 条匹配 · 已扫描 ' + p.messagesScanned + ' 条消息',
          '完成 — ' + p.matches + ' 條符合 · 已掃描 ' + p.messagesScanned + ' 條訊息',
          '完了 — ' + p.matches + '件一致 · ' + p.messagesScanned + '件走査');
      },
      cancelled: t4('Search cancelled', '搜索已取消', '搜尋已取消', '検索を中止しました'),
      partialUndecryptable: function (n, codes) {
        const top = Object.keys(codes || {}).sort(function (a, b) { return codes[b] - codes[a]; })[0];
        const suffix = top ? ' (' + top + ')' : '';
        return t4(n + ' message(s) could not be decrypted — keys are missing' + suffix,
          n + ' 条消息无法解密（缺少密钥' + suffix + '）',
          n + ' 條訊息無法解密（缺少金鑰' + suffix + '）',
          n + '件のメッセージを復号できません（鍵が不足' + suffix + '）');
      },
      partialFailedChats: function (n) {
        return t4(n + ' chat(s) could not be loaded',
          n + ' 个会话加载失败', n + ' 個會話載入失敗', n + '件のチャットを読み込めませんでした');
      },
      recalledNote: function (n) {
        return t4(n + ' recalled message(s) skipped',
          '已跳过 ' + n + ' 条已撤回消息', '已跳過 ' + n + ' 條已收回訊息',
          '取り消し済み ' + n + '件をスキップ');
      },
    };
  }

  function ensureUi() {
    if (ui) return ui;
    if (typeof document === 'undefined' || !document.body) return null;

    let style = document.getElementById('history-search-style');
    if (!style) {
      style = document.createElement('style');
      style.id = 'history-search-style';
      style.textContent = HS_CSS;
      document.head.appendChild(style);
    }

    const overlay = document.createElement('div');
    overlay.id = 'history-search-overlay';
    overlay.className = 'hs-hidden';
    overlay.innerHTML = HS_MARKUP; // static markup only — no user data
    document.body.appendChild(overlay);

    const refs = {
      overlay: overlay,
      panel: overlay.querySelector('.hs-panel'),
      title: overlay.querySelector('.hs-title'),
      close: overlay.querySelector('.hs-close'),
      scopeBtns: Array.prototype.slice.call(overlay.querySelectorAll('.hs-scope-btn')),
      input: overlay.querySelector('.hs-input'),
      go: overlay.querySelector('.hs-go'),
      stop: overlay.querySelector('.hs-stop'),
      progress: overlay.querySelector('.hs-progress'),
      progressBar: overlay.querySelector('.hs-progress-bar-fill'),
      summary: overlay.querySelector('.hs-summary'),
      results: overlay.querySelector('.hs-results'),
    };

    const state = { scope: 'current', results: [], raf: 0, pendingSnapshot: null, lastQuery: '' };

    function setScope(scope) {
      state.scope = scope === 'all' ? 'all' : 'current';
      refs.scopeBtns.forEach(function (btn) {
        const isActive = btn.dataset.scope === state.scope;
        if (btn.classList) btn.classList.toggle('hs-active', isActive);
      });
    }

    function renderProgress(snapshot) {
      const L = labels();
      if (!snapshot) {
        refs.progress.textContent = '';
        refs.progressBar.style.width = '0%';
        return;
      }
      if (snapshot.done) {
        refs.progress.textContent = snapshot.cancelled
          ? L.cancelled
          : (snapshot.scope === 'all' ? L.searchingAll(snapshot) : L.searchingCurrent(snapshot));
        refs.progressBar.style.width = '100%';
      } else if (snapshot.scope === 'all' && snapshot.conversationsTotal > 0) {
        refs.progress.textContent = L.searchingAll(snapshot);
        refs.progressBar.style.width =
          Math.round(100 * snapshot.conversationsDone / snapshot.conversationsTotal) + '%';
      } else {
        refs.progress.textContent = L.searchingCurrent(snapshot);
        refs.progressBar.style.width = '0%';
      }
      // Partial failure summary
      const notes = [];
      if (snapshot.undecryptable > 0) {
        notes.push(L.partialUndecryptable(snapshot.undecryptable, snapshot.decryptErrorCodes));
      }
      if (snapshot.conversationsFailed > 0) {
        notes.push(L.partialFailedChats(snapshot.conversationsFailed));
      }
      if (!snapshot.done && snapshot.recalled > 0) {
        notes.push(L.recalledNote(snapshot.recalled));
      }
      refs.summary.style.display = notes.length ? 'block' : 'none';
      refs.summary.textContent = notes.join(' · ');
      refs.stop.style.display = snapshot.done ? 'none' : '';
      refs.go.disabled = !snapshot.done;
    }

    function buildResultRow(result, index) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'hs-result';
      row.dataset.index = String(index);

      const meta = document.createElement('div');
      meta.className = 'hs-result-meta';
      const conv = document.createElement('span');
      conv.className = 'hs-result-conv';
      const convRef = window.conversationsById &&
        window.conversationsById[Number(result.conversationId)];
      const convTitle = (convRef && convRef.name) || result.senderName || String(result.conversationId || '');
      const senderLabel = result.senderName || (result.isSelf ? t4('You', '我', '我', '自分') : '');
      const isCurrentPrivate = state.scope === 'current' && convRef && convRef.type !== 'group';
      const hideRedundantConv = isCurrentPrivate && senderLabel && (convTitle === senderLabel || result.isSelf);
      conv.textContent = convTitle;
      const sender = document.createElement('span');
      sender.textContent = senderLabel;
      const date = document.createElement('span');
      const parsed = Date.parse(result.createdAt || '');
      date.textContent = Number.isNaN(parsed) ? '' : new Date(parsed).toLocaleString();
      if (!hideRedundantConv) meta.appendChild(conv);
      if (sender.textContent && (hideRedundantConv || sender.textContent !== conv.textContent || (convRef && convRef.type === 'group'))) {
        meta.appendChild(sender);
      }
      if (date.textContent) meta.appendChild(date);

      const textEl = document.createElement('div');
      textEl.className = 'hs-result-text';
      const snippet = buildSnippet(result.text, state.lastQuery);
      if (snippet.before) textEl.appendChild(document.createTextNode(snippet.before));
      if (snippet.match) {
        const mark = document.createElement('mark');
        mark.className = 'hs-mark';
        mark.textContent = snippet.match;
        textEl.appendChild(mark);
      }
      if (snippet.after) textEl.appendChild(document.createTextNode(snippet.after));

      row.appendChild(meta);
      row.appendChild(textEl);
      return row;
    }

    function renderResults() {
      refs.results.replaceChildren();
      const L = labels();
      if (!state.results.length) {
        const empty = document.createElement('div');
        empty.className = 'hs-empty';
        empty.textContent = state.lastQuery ? L.emptyNone : L.emptyIdle;
        refs.results.appendChild(empty);
        return;
      }
      state.results.forEach(function (result, index) {
        refs.results.appendChild(buildResultRow(result, index));
      });
    }

    function scheduleRender(snapshot) {
      state.pendingSnapshot = snapshot;
      if (state.raf || typeof window.requestAnimationFrame !== 'function') {
        if (typeof window.requestAnimationFrame !== 'function') {
          renderProgress(state.pendingSnapshot);
          renderResults();
          state.pendingSnapshot = null;
        }
        return;
      }
      state.raf = window.requestAnimationFrame(function () {
        state.raf = 0;
        if (state.pendingSnapshot) {
          renderProgress(state.pendingSnapshot);
          renderResults();
          state.pendingSnapshot = null;
        }
      });
    }

    function resetResults() {
      cancel();
      lastSummary = null;
      state.pendingSnapshot = null;
      state.results = [];
      state.lastQuery = '';
      refs.go.disabled = false;
      refs.stop.style.display = 'none';
      refs.summary.textContent = '';
      renderProgress(null);
      renderResults();
    }
    refs.input.addEventListener('input', resetResults);
    async function runFromUi() {
      resetResults();
      const query = refs.input.value.trim();
      state.lastQuery = query;
      if (!query) {
        state.results = [];
        renderResults();
        renderProgress(null);
        return;
      }
      refs.go.disabled = true;
      refs.stop.style.display = '';
      renderResults(); // clear old list immediately
      const summary = await search({
        query: query,
        scope: state.scope,
        onProgress: function (snapshot) { if (!snapshot.cancelled) scheduleRender(snapshot); },
      });
      if (summary && !summary.cancelled) {
        state.results = summary.results;
        renderResults();
      } else if (summary && summary.cancelled) {
        // keep whatever streamed in so far
      }
    }

    refs.go.addEventListener('click', function () { runFromUi(); });
    refs.stop.addEventListener('click', resetResults);
    refs.close.addEventListener('click', function () { close(); });
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) close();
    });
    var hsImeComposing = false;
    refs.input.addEventListener('compositionstart', function () { hsImeComposing = true; });
    refs.input.addEventListener('compositionend', function () { hsImeComposing = false; });
    refs.input.addEventListener('keydown', function (event) {
      if (hsImeComposing || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        runFromUi();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    });
    refs.scopeBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        setScope(btn.dataset.scope);
        if (refs.input.value.trim()) runFromUi();
      });
    });
    refs.results.addEventListener('click', function (event) {
      const row = event.target && event.target.closest
        ? event.target.closest('.hs-result') : null;
      if (!row || row.dataset.index == null) return;
      const result = state.results[Number(row.dataset.index)];
      if (result) openResult(result);
    });

    ui = { resetResults, refs: refs, state: state, setScope: setScope, renderResults: renderResults, scheduleRender: scheduleRender };
    return ui;
  }

  function isOpen() {
    return Boolean(ui && ui.refs && !ui.refs.overlay.classList.contains('hs-hidden'));
  }

  function open(scope) {
    const u = ensureUi();
    if (!u) return null;
    u.setScope(scope === 'all' ? 'all'
      : (scope === 'current' ? 'current'
        : (window.activeChatId != null ? 'current' : 'all')));
    const L = labels();
    u.refs.title.textContent = L.title;
    u.refs.go.textContent = L.go;
    u.refs.stop.textContent = L.stop;
    u.refs.scopeBtns.forEach(function (btn) {
      btn.textContent = btn.dataset.scope === 'all' ? L.all : L.current;
    });
    u.refs.overlay.classList.remove('hs-hidden');
    u.renderResults();
    try { u.refs.input.focus(); } catch (_) { /* not focusable in tests */ }
    return u;
  }

  function close() {
    if (!ui) return;
    ui.resetResults();
    ui.refs.input.value = '';
    ui.refs.overlay.classList.add('hs-hidden');
  }

  // ---------------------------------------------------------------------------
  // Integration: keyboard shortcuts + header menu entry
  // ---------------------------------------------------------------------------
  function injectMenuButton() {
    if (typeof document === 'undefined') return;
    const menu = document.getElementById('chat-header-more-dropdown');
    if (!menu || document.getElementById('history-search-menu-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'history-search-menu-btn';
    btn.type = 'button';
    btn.className = 'menu-item-custom';
    const icon = document.createElement('i');
    icon.setAttribute('data-lucide', 'history');
    const label = document.createElement('span');
    label.textContent = t4('Search message history', '搜索历史消息', '搜尋歷史訊息', '履歴メッセージを検索');
    btn.appendChild(icon);
    btn.appendChild(label);
    btn.addEventListener('click', function () { open(); });
    const divider = menu.querySelector('.h-px');
    menu.insertBefore(btn, divider || null);
    try {
      if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
      }
    } catch (_) { /* icon rendering is cosmetic */ }
  }

  function installKeyBindings() {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    document.addEventListener('keydown', function (event) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (String(event.key || '').toLowerCase() !== 'f') return;
      // Only take over the browser find on chat pages.
      if (typeof document.getElementById !== 'function' ||
          !document.getElementById('message-history-container')) return;
      event.preventDefault();
      open(event.shiftKey ? 'all' : 'current');
    });
  }

  function onReady(fn) {
    if (typeof document === 'undefined') return;
    if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', function () { fn(); }, { once: true });
    } else {
      fn();
    }
  }

  onReady(function () {
    installKeyBindings();
    injectMenuButton();
    document.getElementById('history-global-btn')?.addEventListener('click', function () { open('all'); });
  });

  // ---------------------------------------------------------------------------
  // Public namespace
  // ---------------------------------------------------------------------------
  window.HistorySearch = {
    open: open,
    invalidate: function () { if (ui) ui.resetResults(); else cancel(); lastSummary = null; },
    close: close,
    isOpen: isOpen,
    search: search,
    cancel: cancel,
    openResult: openResult,
    isRunning: function () { return running; },
    getLastSummary: function () { return lastSummary; },
    // Exposed for tests and diagnostics only — not part of the UI contract.
    _internals: {
      PER_PAGE: PER_PAGE,
      resultKey: resultKey,
      matchText: matchText,
      buildSnippet: buildSnippet,
      canDecryptPayload: canDecryptPayload,
      isPlainSystemMessage: isPlainSystemMessage,
      isLegacyMessageEnvelope: isLegacyMessageEnvelope,
      decryptHistoryPayload: decryptHistoryPayload,
      prefetchV3Directory: prefetchV3Directory,
      getTargetConversations: getTargetConversations,
      normalizeResultRef: normalizeResultRef,
      sortResults: sortResults,
      historyPageUrl: historyPageUrl,
    },
  };
})();
