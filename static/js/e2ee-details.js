/* Encrypted-details sheet for iChat Pro Web chat.
 *
 * Opened from the end-to-end encryption hint above the composer.
 * Shows, for one message of the ACTIVE conversation only:
 *   - the real algorithm recorded on the server envelope,
 *   - a short server-ciphertext fragment (first characters + length only),
 *   - the server-side message number,
 *   - an authentication verdict the client can actually justify.
 * Never shows keys, plaintext or the full ciphertext.
 */
(function () {
  'use strict';

  const V3_ALGORITHM = 'HPKE-Auth-P256-MEK-v3';
  const HPKE_ALGORITHM = 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM';
  const LEGACY_ALGORITHM = 'AES-256-GCM';
  const MAX_FRAGMENT_CHARS = 16;

  // ── small helpers ───────────────────────────────────────────────────────

  function isPositiveInt(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0;
  }

  function base64AlphabetCheck(value) {
    if (typeof value !== 'string' || !value) return false;
    if (/\s/.test(value) || value.length % 4 !== 0) return false;
    return /^[A-Za-z0-9+/]+={0,2}$/.test(value);
  }

  // Never show more than half of any ciphertext, capped at 16 characters,
  // and always mark it as truncated when something is left out.
  function truncatedFragment(value) {
    const chars = Array.from(String(value || ''));
    const shown = Math.min(Math.floor(chars.length / 2), MAX_FRAGMENT_CHARS);
    const fragment = chars.slice(0, shown).join('');
    return { fragment, chars: chars.length, truncated: shown < chars.length };
  }

  function isValidDeadline(value) {
    if (value == null || value === '') return false;
    const time = Date.parse(value);
    return Number.isFinite(time);
  }

  /**
   * Which ciphertext field does the server projection use for this message?
   * v3: shared body (AES-256-GCM under a per-message MEK).
   * HPKE (v2): per-recipient HPKE envelope (ciphertext, nonce, auth_tag).
   * legacy: AES-256-GCM envelope (ciphertext, nonce, auth_tag).
   * A legacy group copy may also carry `recipient_copy` when the sender's own
   * copy differs from the recipient copy; that is still the same record.
   */
  function pickCipherField(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.algorithm === V3_ALGORITHM) {
      return { field: 'body_ciphertext', value: raw.body_ciphertext, authField: 'body_auth_tag', nonceField: 'body_nonce' };
    }
    return { field: 'ciphertext', value: raw.ciphertext, authField: 'auth_tag', nonceField: 'nonce' };
  }

  /** The ciphertext string this envelope carries, or '' when none is usable.
   * R3: no cross-field fallback. A v3 envelope only ever reads
   * body_ciphertext; a v2/legacy envelope only ever reads ciphertext. When
   * both columns are present the algorithm decides which one is used, and a
   * missing column is never silently replaced by the other one. */
  function cipherSource(raw) {
    if (!raw || typeof raw !== 'object') return '';
    const cipher = pickCipherField(raw);
    return cipher && typeof cipher.value === 'string' ? cipher.value : '';
  }

  /**
   * Is this message listed in the picker at all? Only messages with a known
   * algorithm AND a queryable (well-formed) ciphertext are offered, so a
   * picked entry can never mismatch the detail view it opens.
   */
  function pickable(msg) {
    if (!msg || typeof msg !== 'object') return false;
    const raw = msg.raw_payload || msg.rawPayload || null;
    const algorithm = msg.algorithm || (raw && raw.algorithm) || null;
    if (!algorithm) return false;
    return base64AlphabetCheck(cipherSource(raw));
  }

  // ── state validation ────────────────────────────────────────────────────

  /**
   * Returns null when the message may be inspected, otherwise a short
   * machine-readable reason (used for the "not available" state).
   */
  function blockedReason(msg, conv) {
    if (!conv || !conv.id) return 'no_conversation';
    if (!msg || typeof msg !== 'object') return 'no_message';
    if (!isPositiveInt(msg.id)) return 'no_message';
    if (msg.isDeleted) return 'deleted';
    if (msg.isRecalled || msg.status === 'recalled') return 'recalled';
    if (msg.isSystem) return 'system';
    if (msg.decryptError) return 'undecryptable';
    if (isValidDeadline(msg.read_expires_at)) {
      const deadline = Date.parse(msg.read_expires_at);
      if (Number.isFinite(deadline) && deadline <= Date.now()) return 'expired';
    }
    // R3: verify EVERY identifier present on the message AND its raw
    // envelope — a match on the outer fields must not mask a conflict
    // inside the raw payload, so each present field is checked on its own.
    const rawConv = msg.raw_payload || msg.rawPayload || null;
    const rawObj = rawConv && typeof rawConv === 'object' ? rawConv : null;
    // A conflict INSIDE the same envelope is more specific than a
    // cross-conversation mismatch: judge it first so a pair of disagreeing
    // conversation identifiers is never reduced to cross_conversation.
    if (rawObj && rawObj.conversation_id != null && rawObj.group_id != null
      && Number(rawObj.conversation_id) !== Number(rawObj.group_id)) return 'envelope_conflict';
    // Conversation membership: every present conversation identifier
    // (outer or inner) must point at the conversation being shown.
    const convIdValues = [
      msg.conversation_id,
      msg.group_id,
      rawObj && rawObj.conversation_id,
      rawObj && rawObj.group_id,
    ];
    for (const value of convIdValues) {
      if (value != null && Number(value) !== Number(conv.id)) return 'cross_conversation';
    }
    if (rawObj) {
      // Message identity: every present message identifier must be the
      // message being inspected (msg.id is the reference).
      const msgIdValues = [msg.message_id, rawObj.id, rawObj.message_id];
      for (const value of msgIdValues) {
        if (value != null && Number(value) !== Number(msg.id)) return 'envelope_conflict';
      }
      if (msg.conversation_type && rawObj.conversation_type
        && msg.conversation_type !== rawObj.conversation_type) return 'envelope_conflict';
      if (msg.algorithm && rawObj.algorithm
        && msg.algorithm !== rawObj.algorithm) return 'envelope_conflict';
    }
    // Conversation type: the outer msg.conversation_type, when present, must
    // match the conversation being shown — even when the raw envelope carries
    // no type of its own. A conflict between the outer type and the envelope
    // type was already judged above as envelope_conflict, so only a clean
    // outer value reaches this cross-conversation verdict.
    if (msg.conversation_type && msg.conversation_type !== conv.type) return 'cross_conversation';
    if (rawObj && rawObj.conversation_type && rawObj.conversation_type !== conv.type) return 'cross_conversation';
    return null;
  }

  // ── authentication verdict ──────────────────────────────────────────────

  function verdictFromWarning(warning) {
    if (!warning) return { state: 'unknown', tone: 'warn' };
    const text = String(warning);
    if (text === 'legacy') return { state: 'legacy', tone: 'warn' };
    // R1: `historical_key` only means the sender key version did not match
    // the local trust records. It is NOT proof that any signature was valid,
    // so it must never render as "authenticated". The state is camelCase so
    // the label lookup resolves to `authTrustMismatch` / `authTrustMismatchDesc`.
    if (text === 'historical_key') return { state: 'trustMismatch', tone: 'warn' };
    if (text === 'historical_master' || text === 'revoked_device_history') return { state: 'historical', tone: 'warn' };
    if (text === 'normal') return { state: 'verified', tone: 'ok' };
    return { state: 'unverified', tone: 'warn' };
  }

  /**
   * The verdict only ever reflects what the client can stand behind:
   *  - HPKE v3 messages that decrypted successfully carry the sender-forgery
   *    checks (device signature, master/SSK certificates, key wraps) plus the
   *    downgrade boundary checks; `messageAuthority` gets populated.
   *  - v2 HPKE has no per-message signature; the client only knows whether
   *    the sender key version is pinned in trust records.
   *  - legacy AES-256-GCM has no sender authentication at all.
   *  - anything that could not be decrypted stays "unknown".
   */
  function authVerdict(msg, opts) {
    const options = opts || {};
    const auth = options.authenticatedE2EE || (typeof window !== 'undefined' ? window.iChatAuthenticatedE2EE : null);
    if (!msg || typeof msg !== 'object') return { state: 'unknown', tone: 'warn' };

    if (msg.decryptError) return { state: 'unknown', tone: 'warn' };

    const raw = msg.raw_payload || msg.rawPayload || null;
    const algorithm = msg.algorithm || (raw && raw.algorithm) || null;

    if (!algorithm) {
      // R1: the v3 authority record is keyed by the original raw envelope
      // object. Without that object there is no evidence, so nothing that
      // claims authentication ("verified" / "historical") may be shown.
      // Only non-authenticating signals (legacy format, trust-record
      // mismatch) and "unknown" are possible here.
      const warning = msg.senderAuthWarning;
      if (warning === 'legacy') return { state: 'legacy', tone: 'warn' };
      if (warning === 'historical_key') return { state: 'trustMismatch', tone: 'warn' };
      return { state: 'unknown', tone: 'warn' };
    }

    if (algorithm === V3_ALGORITHM) {
      const record = raw && auth && typeof auth.messageAuthority === 'function'
        ? auth.messageAuthority(raw)
        : null;
      // Conservative: "verified" requires an explicit authority record with
      // status "normal" AND no warnings. Anything else stays unknown.
      if (!record || typeof record !== 'object') return { state: 'unknown', tone: 'warn' };
      if (record.status !== 'normal') {
        return verdictFromWarning(record.warnings && record.warnings.length ? record.warnings.join('+') : record.status);
      }
      const warnings = Array.isArray(record.warnings) ? record.warnings : [];
      if (warnings.length) return verdictFromWarning(warnings.join('+'));
      return { state: 'verified', tone: 'ok' };
    }

    if (algorithm === HPKE_ALGORITHM) {
      // v2 HPKE carries no per-message signature: without an explicit warning
      // there is no evidence, so the verdict is unknown — never "verified",
      // and the copy must not claim the message was authenticated.
      const warning = msg.senderAuthWarning !== undefined ? msg.senderAuthWarning : null;
      if (!warning) return { state: 'unknown', tone: 'warn' };
      // R1: v2 has no per-message signature, so NO warning variant — not
      // even "historical" — may claim the signature was valid. Only the
      // trust-record mismatch keeps its dedicated state; everything else
      // renders as "cannot be determined".
      if (warning === 'historical_key') return verdictFromWarning(warning);
      return { state: 'unverified', tone: 'warn' };
    }

    if (algorithm === LEGACY_ALGORITHM) {
      // Legacy has no sender authentication at all, and the copy says so.
      return { state: 'legacy', tone: 'warn' };
    }
    // Unknown algorithm: no evidence, no authentication claim, no legacy
    // fallback, and no claim that the message decrypted (R1).
    return { state: 'unknown', tone: 'warn' };
  }

  // ── labels ──────────────────────────────────────────────────────────────

  const LABELS = {
    zh: {
      title: '加密详情',
      close: '关闭',
      pick: '选择一条消息',
      pickHint: '仅显示当前会话中已显示的消息。',
      empty: '当前会话还没有可查看的消息。',
      algorithm: '消息加密算法',
      number: '消息编号',
      numberUnit: '号',
      fragment: '服务端密文片段',
      fragmentHint: '来自本次会话的服务器密文，仅显示开头 %s 个字符，共 %d 个字符。',
      fragmentNone: '该消息没有可展示的密文。',
      notAvailable: '该消息不可查看',
      reasons: {
        deleted: '消息已删除',
        recalled: '消息已撤回',
        expired: '消息已过期（阅后即焚）',
        system: '系统提示不是加密消息',
        undecryptable: '消息未能解密，无法判断认证状态',
        cross_conversation: '消息不属于当前会话',
        envelope_conflict: '消息封皮信息冲突，无法确认归属',
        no_message: '没有选中消息',
        no_conversation: '当前没有会话',
      },
      dismiss: '知道了',
      authTitle: '认证状态',
      authVerified: '已通过认证',
      authHistorical: '已认证 · 历史密钥',
      authTrustMismatch: '信任记录未匹配',
      authLegacy: '未认证（旧版格式）',
      authUnknown: '无法判定',
      authUnverified: '无法判定',
      authVerifiedDesc: '发送设备签名有效，密钥证书链校验通过，未发现降级边界异常。',
      authHistoricalDesc: '发送设备签名有效，密钥证书链校验通过；发送方使用的密钥已不是当前激活版本。',
      authTrustMismatchDesc: '发送方密钥版本未与当前信任记录匹配，客户端没有可确认发送方签名真实性的证据。',
      authLegacyDesc: '该消息使用旧版格式，没有发送方签名可校验。',
      authUnknownDesc: '当前信息不足，不能给出安全结论。',
      authUnverifiedDesc: '当前信息不足，不能给出安全结论。',
      authNoEvidenceDesc: '消息已解密，当前记录未提供独立的发送设备签名验证结果。',
      flowTitle: '加密流程',
      flowV3: ['明文', 'AES-256-GCM 加密', '服务端只存密文', '接收方解密'],
      flowHpke: ['明文', 'HPKE 加密', '服务端只存密文', '接收方解密'],
      flowLegacy: ['明文', '旧版 AES-GCM', '服务端只存密文', '接收方解密'],
      flowNote: '密钥只在设备上生成和使用，服务器不保存明文或密钥。',
      source: '数据来自当前会话已加载的消息，未重新请求服务器。',
      loading: '正在读取…',
    },
    en: {
      title: 'Encryption details',
      close: 'Close',
      pick: 'Pick a message',
      pickHint: 'Only messages already shown in this conversation.',
      empty: 'No messages to inspect in this conversation yet.',
      algorithm: 'Message algorithm',
      number: 'Message number',
      numberUnit: '',
      fragment: 'Server ciphertext fragment',
      fragmentHint: 'Server ciphertext for this conversation, first %s of %d characters shown.',
      fragmentNone: 'This message has no ciphertext to show.',
      notAvailable: 'Not available for this message',
      reasons: {
        deleted: 'The message was deleted',
        recalled: 'The message was recalled',
        expired: 'The message expired (read timer)',
        system: 'System notices are not encrypted messages',
        undecryptable: 'The message did not decrypt, so no verdict is possible',
        cross_conversation: 'The message does not belong to this conversation',
        envelope_conflict: 'The message envelope is inconsistent, so it cannot be attributed',
        no_message: 'No message selected',
        no_conversation: 'No active conversation',
      },
      dismiss: 'Got it',
      authTitle: 'Authentication',
      authVerified: 'Verified',
      authHistorical: 'Authenticated · historical key',
      authTrustMismatch: 'Trust record mismatch',
      authLegacy: 'Not authenticated (legacy format)',
      authUnknown: 'Cannot be determined',
      authUnverified: 'Cannot be determined',
      authVerifiedDesc: 'Sender device signature is valid, the key certificate chain verifies, and no downgrade boundary was crossed.',
      authHistoricalDesc: 'The sender device signature verifies and the key certificate chain passes; the sender used a key that is no longer active.',
      authTrustMismatchDesc: 'The sender key version does not match the current trust records; the client has no evidence confirming the sender signature.',
      authLegacyDesc: 'This message uses the legacy format with no sender signature to verify.',
      authUnknownDesc: 'Not enough information to draw a security conclusion.',
      authUnverifiedDesc: 'Not enough information to draw a security conclusion.',
      authNoEvidenceDesc: 'The message decrypted, but this record provides no independent sender-device signature verification result.',
      flowTitle: 'Encryption flow',
      flowV3: ['Plaintext', 'AES-256-GCM seal', 'Server stores ciphertext', 'Recipient decrypts'],
      flowHpke: ['Plaintext', 'HPKE seal', 'Server stores ciphertext', 'Recipient decrypts'],
      flowLegacy: ['Plaintext', 'Legacy AES-GCM', 'Server stores ciphertext', 'Recipient decrypts'],
      flowNote: 'Keys are generated and used on device only; the server stores neither plaintext nor keys.',
      source: 'Data comes from messages already loaded in this conversation; no server request was made.',
      loading: 'Loading…',
    },
  };

  function pickLanguage(language) {
    return language === 'en' ? 'en' : 'zh';
  }

  function label(language, key) {
    const table = LABELS[pickLanguage(language)];
    return table[key] !== undefined ? table[key] : LABELS.zh[key];
  }

  // ── view model (pure, testable) ─────────────────────────────────────────

  /**
   * Build everything the sheet renders. Never includes the plaintext or a
   * complete ciphertext: only a bounded prefix plus the total length.
   */
  function buildModel({ msg, conv, language, authenticatedE2EE }) {
    const lang = pickLanguage(language);
    const blocked = blockedReason(msg, conv);
    if (blocked) {
      const reasons = LABELS[lang].reasons || LABELS.zh.reasons;
      return {
        ok: false,
        reason: blocked,
        reasonText: reasons[blocked] || (LABELS.zh.reasons[blocked] || blocked),
        title: label(lang, 'title'),
      };
    }

    const raw = msg.raw_payload || msg.rawPayload || null;
    const algorithm = msg.algorithm || (raw && raw.algorithm) || null;
    const source = cipherSource(raw);

    const validCipher = base64AlphabetCheck(source);
    const view = validCipher ? truncatedFragment(source) : null;

    const verdict = authVerdict({ ...msg, algorithm, raw_payload: raw }, { authenticatedE2EE });

    return {
      ok: true,
      title: label(lang, 'title'),
      algorithm: algorithm || null,
      algorithmKnown: algorithm === V3_ALGORITHM || algorithm === HPKE_ALGORITHM || algorithm === LEGACY_ALGORITHM,
      number: msg.id,
      numberText: String(msg.id),
      fragment: view ? view.fragment : null,
      fragmentChars: view ? view.chars : 0,
      fragmentTruncated: view ? view.truncated : false,
      fragmentText: view
        ? (label(lang, 'fragmentHint')
          .replace('%s', String(view.fragment.length))
          .replace('%d', String(view.chars)))
        : label(lang, 'fragmentNone'),
      verdict,
      verdictText: label(lang, 'auth' + verdict.state.charAt(0).toUpperCase() + verdict.state.slice(1)),
      verdictDesc: verdict.noEvidence
        ? label(lang, 'authNoEvidenceDesc')
        : label(lang, 'auth' + verdict.state.charAt(0).toUpperCase() + verdict.state.slice(1) + 'Desc'),
      // R1: only known algorithms get a flow diagram; unknown ones get none
      // and never fall back to the legacy flow.
      flow: (algorithm === V3_ALGORITHM ? label(lang, 'flowV3')
        : algorithm === HPKE_ALGORITHM ? label(lang, 'flowHpke')
        : algorithm === LEGACY_ALGORITHM ? label(lang, 'flowLegacy')
        : null),
      flowNote: label(lang, 'flowNote'),
      sourceNote: label(lang, 'source'),
      labels: {
        title: label(lang, 'title'),
        close: label(lang, 'close'),
        algorithm: label(lang, 'algorithm'),
        number: label(lang, 'number'),
        numberUnit: label(lang, 'numberUnit'),
        fragment: label(lang, 'fragment'),
        authTitle: label(lang, 'authTitle'),
        flowTitle: label(lang, 'flowTitle'),
        pick: label(lang, 'pick'),
        pickHint: label(lang, 'pickHint'),
        empty: label(lang, 'empty'),
        notAvailable: label(lang, 'notAvailable'),
        dismiss: label(lang, 'dismiss'),
        loading: label(lang, 'loading'),
      },
    };
  }

  // ── DOM rendering (browser only) ────────────────────────────────────────

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderFlow(steps) {
    const items = (steps || []).map((step, index) => (
      '<li class="e2ee-flow-step"><span class="e2ee-flow-index">' + (index + 1) + '</span>' +
      '<span class="e2ee-flow-text">' + esc(step) + '</span></li>'
    )).join('<li class="e2ee-flow-arrow" aria-hidden="true">→</li>');
    return '<ol class="e2ee-flow" aria-label="flow">' + items + '</ol>';
  }

  function renderDetail(model) {
    if (!model.ok) {
      const notAvailable = (model.labels && model.labels.notAvailable) || label('zh', 'notAvailable');
      return '<div class="e2ee-detail-empty" data-reason="' + esc(model.reason) + '">' +
        '<div class="e2ee-detail-empty-title">' + esc(notAvailable) + '</div>' +
        '<p>' + esc(model.reasonText) + '</p>' +
        '</div>';
    }
    const verdict = model.verdict;
    return (
      '<div class="e2ee-detail-grid">' +
        '<div class="e2ee-detail-card">' +
          '<span class="e2ee-detail-label">' + esc(model.labels.algorithm) + '</span>' +
          '<code class="e2ee-detail-value e2ee-detail-mono">' + esc(model.algorithm || '—') + '</code>' +
        '</div>' +
        '<div class="e2ee-detail-card">' +
          '<span class="e2ee-detail-label">' + esc(model.labels.number) + '</span>' +
          '<code class="e2ee-detail-value e2ee-detail-mono">#' + esc(model.numberText) + '</code>' +
        '</div>' +
      '</div>' +
      '<div class="e2ee-detail-card e2ee-detail-wide">' +
        '<span class="e2ee-detail-label">' + esc(model.labels.fragment) + '</span>' +
        (model.fragment
          ? '<code class="e2ee-detail-fragment">' + esc(model.fragment) + '<span class="e2ee-detail-ellipsis">…</span></code>' +
            '<div class="e2ee-detail-hint">' + esc(model.fragmentText) + '</div>'
          : '<div class="e2ee-detail-hint">' + esc(model.fragmentText) + '</div>') +
      '</div>' +
      '<div class="e2ee-detail-card e2ee-detail-wide e2ee-verdict e2ee-verdict-' + esc(verdict.tone) + '" data-verdict="' + esc(verdict.state) + '">' +
        '<div class="e2ee-verdict-head">' +
          '<span class="e2ee-detail-label">' + esc(model.labels.authTitle) + '</span>' +
          '<span class="e2ee-verdict-chip">' + esc(model.verdictText) + '</span>' +
        '</div>' +
        '<p class="e2ee-verdict-desc">' + esc(model.verdictDesc) + '</p>' +
      '</div>' +
      (model.flow
        ? '<div class="e2ee-detail-card e2ee-detail-wide">' +
            '<span class="e2ee-detail-label">' + esc(model.labels.flowTitle) + '</span>' +
            renderFlow(model.flow) +
            '<div class="e2ee-detail-hint">' + esc(model.flowNote) + '</div>' +
          '</div>'
        : '')
    );
  }

  /**
   * Compact picker: one horizontally scrollable row of small "#id" buttons.
   * The highlighted entry follows the currently selected message id (never a
   * fixed index), and each button carries its own id so clicks cannot go to
   * the wrong message even if the list changes between render and click.
   */
  function renderPicker(model, list) {
    const labels = (model && model.labels) || {};
    const selectedNum = model && model.number != null ? Number(model.number) : null;
    const rows = list.map(item => {
      const active = selectedNum != null && Number(item.id) === selectedNum;
      return '<button type="button" class="e2ee-pick-row' + (active ? ' is-active' : '') + '"' +
        ' data-e2ee-id="' + esc(item.id) + '" aria-selected="' + (active ? 'true' : 'false') + '"' +
        ' aria-label="#' + esc(item.id) + '">#' + esc(item.id) + '</button>';
    }).join('');
    return '<div class="e2ee-pick-hint">' + esc(labels.pickHint || label('zh', 'pickHint')) + '</div>' +
      '<div class="e2ee-pick-list" role="listbox" aria-label="' + esc(labels.pick || label('zh', 'pick')) + '">' + rows + '</div>';
  }

  // ── controller ──────────────────────────────────────────────────────────

  function createController(deps) {
    const doc = deps.document;
    const win = deps.window;
    let selectedId = null;
    let lastOpener = null;
    let built = false;
    let openConvId = null;
    let watchTimer = null;
    // R2: tick faster than the ~350 ms history backfill so messages that
    // land after the sheet was opened are picked up on the next tick.
    const WATCH_INTERVAL_MS = 300;
    // R2: cheap snapshot of what the sheet currently represents — the ids of
    // the last 40 queryable messages plus the auth verdict state of the
    // selection. Never holds a message object or any plaintext.
    let lastSnapshot = null;

    function getState() {
      const state = deps.getState ? deps.getState() : null;
      if (!state) return { conv: null, messages: [], language: 'zh' };
      return state;
    }

    // R3: one single source of truth for "this message is currently valid
    // and inspectable in this conversation" — the same guard the detail view
    // uses. Expired, recalled, deleted, undecryptable, foreign or
    // envelope-conflicting messages are never offered, so the picker and the
    // selection can never disagree.
    function candidates(state) {
      const conv = state.conv;
      if (!conv || conv.id == null) return [];
      const list = [];
      for (const msg of (state.messages || [])) {
        if (!msg || !isPositiveInt(msg.id)) continue;
        if (blockedReason(msg, conv)) continue;
        // R2: only messages the detail view can actually display are
        // candidates, so findSelected always picks from displayable ones.
        if (!pickable(msg)) continue;
        list.push(msg);
      }
      return list;
    }

    function findSelected(state) {
      const list = candidates(state);
      if (!list.length) return null;
      if (selectedId != null) {
        // R3: the selection must stay consistent with the candidates. If the
        // selected message is no longer valid, show nothing instead of
        // silently falling back to another message.
        return list.find(m => m.id === selectedId) || null;
      }
      return list[list.length - 1];
    }

    // R2: the watcher compares this snapshot — ids of the last 40 queryable
    // messages plus the auth verdict state of the current selection — against
    // what the sheet last rendered. Only a real change triggers a redraw, and
    // the user's manual selection (selectedId) is never rewritten here.
    function selectionSnapshot(list) {
      const ids = list.slice(-40).map(m => m.id);
      let selState = 'none';
      if (selectedId != null) {
        const sel = list.find(m => m.id === selectedId) || null;
        selState = sel
          ? String((authVerdict(sel, { authenticatedE2EE: deps.authenticatedE2EE }) || {}).state || '')
          : 'gone';
      }
      return JSON.stringify({ ids, sel: selState });
    }

    function ensureDom() {
      if (built) return doc.getElementById('e2ee-details-sheet');
      const sheet = doc.createElement('div');
      sheet.id = 'e2ee-details-sheet';
      sheet.className = 'e2ee-sheet';
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-modal', 'true');
      sheet.setAttribute('aria-labelledby', 'e2ee-sheet-title');
      sheet.innerHTML = '';
      doc.body.appendChild(sheet);
      built = true;
      return sheet;
    }

    function render() {
      const sheet = ensureDom();
      const state = getState();
      const conv = state.conv;
      if (!conv) { close(); return; }
      const list = candidates(state);
      const selected = findSelected(state);
      if (selected) selectedId = selected.id;

      const model = selected
        ? buildModel({ msg: selected, conv, language: state.language, authenticatedE2EE: deps.authenticatedE2EE })
        : buildModel({ msg: null, conv, language: state.language, authenticatedE2EE: deps.authenticatedE2EE });

      const header = '<div class="e2ee-sheet-head">' +
        '<div class="e2ee-sheet-title" id="e2ee-sheet-title">' + esc(model.labels ? model.labels.title : label(state.language, 'title')) + '</div>' +
        '<button type="button" class="e2ee-sheet-close" data-e2ee-close aria-label="' + esc(label(state.language, 'close')) + '">✕</button>' +
        '</div>';

      // picker: candidates are already displayable (R2 filter in candidates)
      const listHtml = list.length > 1 ? renderPicker(model, list.slice(-40).reverse()) : '';
      const body = (listHtml || '') +
        '<div class="e2ee-detail" data-e2ee-detail>' + (list.length === 0
          ? '<div class="e2ee-detail-empty"><p>' + esc(label(state.language, 'empty')) + '</p></div>'
          : renderDetail(model)) + '</div>';
      sheet.innerHTML = '<div class="e2ee-sheet-panel">' +
        header +
        '<div class="e2ee-sheet-body">' + body + '</div>' +
        '<div class="e2ee-sheet-foot">' + esc(label(state.language, 'source')) + '</div>' +
        '</div>';
      sheet.querySelectorAll('[data-e2ee-id]').forEach(btn => {
        btn.addEventListener('click', () => {
          const id = Number(btn.getAttribute('data-e2ee-id'));
          // R5: nothing captured at render time is trusted. The click
          // re-queries the CURRENT state and re-derives the full candidate
          // list from it (fresh objects, complete guard), so a stale button
          // can never open a message that has since expired, been recalled,
          // been removed or turned non-displayable.
          const now = getState();
          if (!now.conv || now.conv.id == null) return;
          const picked = candidates(now).find(m => Number(m.id) === id);
          if (picked) {
            selectedId = picked.id;
            render();
          }
        });
      });
      // Keep the highlighted picker entry visible in the scrollable row.
      const activeBtn = sheet.querySelector('.e2ee-pick-row.is-active');
      if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
        try { activeBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) { /* noop */ }
      }
      const closeBtn = sheet.querySelector('[data-e2ee-close]');
      if (closeBtn) closeBtn.addEventListener('click', () => close());
      // R2: remember what this render represents so the watcher only redraws
      // when the queryable set or the selection's verdict actually changes.
      lastSnapshot = selectionSnapshot(list);
    }

    function isOpen() {
      if (!built) return false;
      const sheet = doc.getElementById('e2ee-details-sheet');
      return !!sheet && sheet.classList.contains('is-open');
    }

    function open(messageId) {
      const state = getState();
      if (!state.conv || state.conv.id == null) return false;
      const convId = Number(state.conv.id);
      if (messageId != null) {
        // Only accept a message that verifiably belongs to the current
        // conversation; never fall back to another message on mismatch.
        const allowed = candidates(state).some(m => m.id === messageId);
        if (!allowed) return false;
        selectedId = messageId;
      }
      render();
      const sheet = doc.getElementById('e2ee-details-sheet');
      if (!sheet) return false;
      openConvId = convId;
      sheet.classList.add('is-open');
      sheet.setAttribute('tabindex', '-1');
      try { sheet.focus({ preventScroll: true }); } catch (_) { /* noop */ }
      startWatcher();
      return true;
    }

    function stopWatcher() {
      if (watchTimer != null) {
        clearInterval(watchTimer);
        watchTimer = null;
      }
    }

    function startWatcher() {
      stopWatcher();
      watchTick();
      watchTimer = setInterval(watchTick, WATCH_INTERVAL_MS);
      // In Node the interval keeps the event loop alive; unref it when
      // available so tests that leave the sheet open can exit.
      if (watchTimer && typeof watchTimer.unref === 'function') watchTimer.unref();
    }

    // While the sheet is open: if the selected message expires, gets recalled
    // or deleted, stops being displayable, or the conversation itself
    // changes, close immediately. Otherwise re-render only when the watcher
    // snapshot changed (R2: a backfill that lands after the sheet was opened
    // fills the empty state or refreshes the picker on its own, while a
    // user's manual selection is preserved).
    function watchTick() {
      if (!isOpen()) { stopWatcher(); return; }
      const state = getState();
      if (!state.conv || state.conv.id == null || Number(state.conv.id) !== openConvId) {
        close();
        return;
      }
      // R5: the tick re-derives the candidate list from the CURRENT state
      // (fresh objects, full guard) instead of trusting any previously
      // captured message reference.
      const list = candidates(state);
      // An existing selection that became invalid (recalled, deleted,
      // expired, foreign, …) closes the sheet; this takes precedence over
      // any redraw so an invalid selection is never re-rendered.
      if (selectedId != null && !list.some(m => m.id === selectedId)) {
        close();
        return;
      }
      // R6: an open sheet showing the empty state (no candidates at all)
      // stays open — the first backfilled message appears automatically via
      // the snapshot-driven redraw below, never by closing the sheet.
      const snapshot = selectionSnapshot(list);
      if (snapshot !== lastSnapshot) render();
    }

    function close() {
      stopWatcher();
      openConvId = null;
      // R2: drop the snapshot with the sheet so a reopen starts fresh.
      lastSnapshot = null;
      // R5: drop the selection together with the sheet so no stale message
      // reference survives a close (expiry, recall or conversation switch
      // included).
      selectedId = null;
      if (!built) return;
      const sheet = doc.getElementById('e2ee-details-sheet');
      if (sheet) {
        sheet.classList.remove('is-open');
        sheet.innerHTML = '';
      }
      if (lastOpener && typeof lastOpener.focus === 'function') {
        try { lastOpener.focus({ preventScroll: true }); } catch (_) { /* noop */ }
      }
    }

    function onKeydown(event) {
      if (event.key === 'Escape' && isOpen()) {
        event.preventDefault();
        close();
      }
    }

    function reset() {
      stopWatcher();
      selectedId = null;
      openConvId = null;
      lastSnapshot = null;
      lastOpener = null;
      if (built) {
        const sheet = doc.getElementById('e2ee-details-sheet');
        if (sheet) {
          sheet.classList.remove('is-open');
          sheet.innerHTML = '';
        }
      }
    }

    return { open, close, render, isOpen, onKeydown, reset, setOpener(el) { lastOpener = el; } };
  }

  // ── browser bootstrap (entry from the composer E2EE banner) ─────────────

  let activeController = null;

  function bootstrap(options) {
    const opts = options || {};
    const doc = opts.document || (typeof document !== 'undefined' ? document : null);
    const win = opts.window || (typeof window !== 'undefined' ? window : null);
    if (!doc || !win) return null;

    const controller = createController({
      document: doc,
      window: win,
      getState() {
        // chat.js declares activeChatId, conversationsById, messages as
        // top-level `let` globals: they exist as global lexical bindings, so
        // win.xxx cannot see them. Read the identifiers directly with a
        // typeof guard, and fall back to window only if present.
        const activeId = typeof activeChatId !== 'undefined' ? activeChatId
          : (win && win.activeChatId != null ? win.activeChatId : null);
        const byId = typeof conversationsById !== 'undefined' ? conversationsById
          : (win && win.conversationsById ? win.conversationsById : null);
        const msgs = typeof messages !== 'undefined' && Array.isArray(messages) ? messages
          : (win && Array.isArray(win.messages) ? win.messages : []);
        const lang = typeof currentLanguage !== 'undefined' ? currentLanguage
          : (win && win.currentLanguage) || null;
        const conv = activeId != null && byId ? (byId[activeId] || null) : null;
        return {
          conv,
          messages: msgs,
          language: lang || 'zh',
        };
      },
      authenticatedE2EE: win.iChatAuthenticatedE2EE || null,
    });
    activeController = controller;

    function toggle() {
      if (controller.isOpen()) controller.close();
      else controller.open();
    }

    // Entry: the end-to-end encryption hint above the composer.
    const banner = doc.getElementById('chat-input-security-banner');
    if (banner) {
      banner.classList.add('e2ee-entry');
      banner.setAttribute('role', 'button');
      banner.setAttribute('tabindex', '0');
      banner.setAttribute('aria-haspopup', 'dialog');
      banner.addEventListener('click', toggle);
      banner.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          toggle();
        }
      });
      controller.setOpener(banner);
    }

    doc.addEventListener('keydown', (event) => controller.onKeydown(event));

    // Mobile keyboards shrink the visual viewport; keep the sheet inside it.
    const viewport = win.visualViewport;
    if (viewport && typeof viewport.addEventListener === 'function') {
      viewport.addEventListener('resize', () => {
        if (!controller.isOpen()) return;
        const sheet = doc.getElementById('e2ee-details-sheet');
        const panel = sheet && sheet.querySelector ? sheet.querySelector('.e2ee-sheet-panel') : null;
        if (panel) panel.style.maxHeight = Math.max(160, Math.round(viewport.height - 16)) + 'px';
      });
    }

    return controller;
  }

  // ── exports ─────────────────────────────────────────────────────────────

  const api = {
    V3_ALGORITHM,
    HPKE_ALGORITHM,
    LEGACY_ALGORITHM,
    MAX_FRAGMENT_CHARS,
    LABELS,
    buildModel,
    blockedReason,
    authVerdict,
    pickCipherField,
    pickable,
    truncatedFragment,
    isPositiveInt,
    label,
    createController,
    bootstrap,
    // Delegate to the real controller of the bootstrapped instance: clears
    // selection, closes the sheet and empties its DOM.
    reset() {
      if (activeController && typeof activeController.reset === 'function') {
        activeController.reset();
      }
    },
    open(opener) {
      if (!activeController || typeof activeController.open !== 'function') return;
      if (opener && typeof activeController.setOpener === 'function') {
        activeController.setOpener(opener);
      }
      activeController.open();
    },
    close() {
      if (activeController && typeof activeController.close === 'function') {
        activeController.close();
      }
    },
    toggle(opener) {
      if (!activeController || typeof activeController.isOpen !== 'function') return;
      if (activeController.isOpen()) {
        activeController.close();
        return;
      }
      if (opener && typeof activeController.setOpener === 'function') {
        activeController.setOpener(opener);
      }
      activeController.open();
    },
  };

  if (typeof window !== 'undefined') {
    window.iChatE2EEDetails = api;
    window.openHeaderE2eeDetails = function openHeaderE2eeDetails(opener) {
      if (api && typeof api.toggle === 'function') {
        api.toggle(opener);
      } else if (typeof window.showFingerprintModal === 'function') {
        window.showFingerprintModal();
      }
    };
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => bootstrap({}));
    } else {
      bootstrap({});
    }
  }
})();
