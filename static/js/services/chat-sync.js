// WebSocket Sync, Incoming Message Routing & Presence Service (extracted from static/js/chat.js)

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
    if (!isSystem && typeof markConversationSecure === 'function') markConversationSecure(conv);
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
    const shouldFollowBottom = newMsg.isSelf
      || (typeof isTimelineFollowingBottom === 'function' ? isTimelineFollowingBottom() : true);
    const insertIdx = ChatConnection.timelineInsertIndex(messages, newMsg);
    messages.splice(insertIdx, 0, newMsg);
    appendMessageElement(newMsg);
    tagLastMessageRow(newMsg.id);
    const following = messages[insertIdx + 1];
    if (following) {
      ChatConnection.repositionMessageRow(newMsg.id, following.id);
    }
    patchMessageRowInPlace(newMsg);
    if (shouldFollowBottom) {
      scrollToBottom();
    } else if (typeof window !== 'undefined' && window.iChatScrollToBottom) {
      window.iChatScrollToBottom.notifyIncomingUnread();
    }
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
  if (conv && !isSystem && typeof markConversationSecure === 'function') markConversationSecure(conv);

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
    const shouldFollowBottom = newMsg.isSelf
      || (typeof isTimelineFollowingBottom === 'function' ? isTimelineFollowingBottom() : true);
    const insertIdx = ChatConnection.timelineInsertIndex(messages, newMsg);
    messages.splice(insertIdx, 0, newMsg);
    appendMessageElement(newMsg);
    tagLastMessageRow(newMsg.id);
    const following = messages[insertIdx + 1];
    if (following) {
      ChatConnection.repositionMessageRow(newMsg.id, following.id);
    }
    patchMessageRowInPlace(newMsg);
    if (shouldFollowBottom) {
      scrollToBottom();
    } else if (typeof window !== 'undefined' && window.iChatScrollToBottom) {
      window.iChatScrollToBottom.notifyIncomingUnread();
    }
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
function markConversationSecure(conv) {
  if (!conv || (conv.type !== 'single' && conv.type !== 'group') || conv.is_secure) return;
  conv.is_secure = true;
  if (Number(activeChatId) === Number(conv.id)) {
    const securityBanner = document.getElementById('chat-input-security-banner');
    if (securityBanner) securityBanner.classList.remove('hidden');
    updateHeaderPresence(conv);
  }
}
if (typeof window !== 'undefined') {
  window.markConversationSecure = markConversationSecure;
}

function renderHeaderE2eeSuffix(conv) {
  if (!conv || !conv.is_secure) return '';
  const e2eeShort = _t4('E2EE', '端到端加密', '端對端加密', 'E2EE');
  const e2eeTitle = window.t('e2ee_badge', 'Chat messages are end-to-end encrypted');
  const lockSvg = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>';
  return ` &middot; <button type="button" id="chat-header-e2ee-badge" class="chat-header-e2ee-pill" aria-haspopup="dialog" data-ichat-onclick="event.stopPropagation(); window.openHeaderE2eeDetails(this)" title="${escapeHtml(e2eeTitle)}">${lockSvg}<span>${escapeHtml(e2eeShort)}</span></button>`;
}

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
      statusEl.innerHTML = typingHtml + renderHeaderE2eeSuffix(conv);
      return;
    }
  }

  if (conv.type === 'group') {
    var membersText = _t4(
      (conv.member_count || 0) + ' members',
      (conv.member_count || 0) + ' 位成员',
      (conv.member_count || 0) + ' 位成員',
      (conv.member_count || 0) + ' メンバー'
    );
    statusEl.innerHTML = escapeHtml(membersText) + renderHeaderE2eeSuffix(conv);
    return;
  }

  // Private chat: check presence
  if (conv.is_online) {
    statusEl.innerHTML = '<span class="inline-block w-2 h-2 rounded-full bg-green-500 mr-1.5 align-middle"></span>' +
      _t4('Online', '在线', '線上', 'オンライン') + renderHeaderE2eeSuffix(conv);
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
    statusEl.innerHTML = escapeHtml(text) + renderHeaderE2eeSuffix(conv);
  } else {
    statusEl.innerHTML = escapeHtml(_t4('Contact', '联系人', '聯絡人', '連絡先')) + renderHeaderE2eeSuffix(conv);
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
