// Message Sending, Outbox Retry, Fingerprint & Infinite Scroll Service (extracted from static/js/chat.js)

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
      if (typeof window.markConversationSecure === 'function') {
        window.markConversationSecure(conv);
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

// Group creation & management extracted to static/js/features/groups.js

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
      ? formatFingerprint(activeKey.key_fingerprint)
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
  if (keyEl && keyEl.textContent) {
    keyEl.textContent = keyEl.textContent.replace(/^(当前密钥|Current key)\s+/i, '');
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
