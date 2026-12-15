/**
 * ChatConnection / ChatOutbox — P4 T33 shared client module.
 *
 * Connection state machine:
 *   disconnected → connecting → online
 *        ↑              │ (close)
 *        └── reconnecting (exponential backoff + jitter, cap < 30s)
 *   auth_required / unsupported — terminal, no reconnect.
 * Heartbeat: ping every heartbeatInterval; no pong within pongTimeout
 * forces the socket closed so the backoff loop takes over.
 *
 * Outbox message status machine (T33):
 *   sending → sent → delivered → read        (forward-only receipts)
 *   sending → failed → sending | sent        (retry keeps the SAME
 *   client_message_id; a late ACK revives a timed-out entry)
 *
 * Durable journal (T34): every already-encrypted transport envelope is
 * mirrored into IndexedDB (strict durability where supported) BEFORE any
 * transport is attempted, scoped per user and login digest. A Chromium
 * crash before the delayed localStorage disk flush can no longer lose an
 * enqueued message; readiness is bounded and the sync localStorage API is
 * kept for tests and as the graceful fallback.
 *
 * UMD: usable from the browser (window.ChatConnection) and Node (tests).
 */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) {
    module.exports = factory();
  } else {
    root.ChatConnection = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var CONNECTION_STATES = {
    DISCONNECTED: "disconnected",
    CONNECTING: "connecting",
    ONLINE: "online",
    RECONNECTING: "reconnecting",
    AUTH_REQUIRED: "auth_required",
    UNSUPPORTED: "unsupported",
  };

  var MESSAGE_STATES = {
    SENDING: "sending",
    SENT: "sent",
    DELIVERED: "delivered",
    READ: "read",
    FAILED: "failed",
  };

  // Forward-only receipt ordering. failed is a side state: it may go back to
  // sending (retry) or straight to sent (late ACK), and it may only be
  // entered from sending — a server-persisted (sent) message never fails.
  var MESSAGE_TRANSITIONS = {
    sending: { sent: true, failed: true },
    failed: { sending: true, sent: true },
    sent: { delivered: true, read: true },
    delivered: { read: true },
    read: {},
  };

  function canTransitionMessage(from, to) {
    if (from === to) return true;
    return !!(MESSAGE_TRANSITIONS[from] && MESSAGE_TRANSITIONS[from][to]);
  }

  function defaultTimers() {
    return {
      set: function (fn, ms) { return setTimeout(fn, ms); },
      clear: function (id) { clearTimeout(id); },
    };
  }

  function createConnection(opts) {
    var o = Object.assign(
      {
        url: "",
        heartbeatInterval: 25000,
        pongTimeout: 10000,
        baseBackoff: 500,
        maxBackoff: 25000,
        socketFactory: null,
        onState: function () {},
        onEvent: function () {},
        onSendPing: null, // return the ping envelope to send
        timers: defaultTimers(),
        now: function () { return Date.now(); },
        random: Math.random,
      },
      opts || {}
    );

    var state = CONNECTION_STATES.DISCONNECTED;
    var socket = null;
    var attempts = 0;
    var reconnectTimer = null;
    var heartbeatTimer = null;
    var pongTimer = null;
    var intentionallyClosed = false;
    var pendingOutgoing = null; // heartbeat ping while awaiting pong

    function setState(next, info) {
      if (state === next) return;
      state = next;
      try { o.onState(next, info || {}); } catch (e) { /* observer errors */ }
    }

    function clearHeartbeat() {
      if (heartbeatTimer) { o.timers.clear(heartbeatTimer); heartbeatTimer = null; }
      if (pongTimer) { o.timers.clear(pongTimer); pongTimer = null; }
      pendingOutgoing = null;
    }

    function armHeartbeat() {
      clearHeartbeat();
      heartbeatTimer = o.timers.set(function tick() {
        if (!socket || socket.readyState !== 1 /* OPEN */) return;
        var ping = { event: "connection.ping", request_id: "hb-" + o.now() };
        if (o.onSendPing) ping = o.onSendPing(ping) || ping;
        try { socket.send(JSON.stringify(ping)); } catch (e) { return; }
        pendingOutgoing = ping;
        pongTimer = o.timers.set(function () {
          // No pong inside the window: kill the socket; the close handler
          // starts the backoff loop.
          try { socket.terminate && socket.terminate(); } catch (e) {}
          try { socket.close(); } catch (e) {}
        }, o.pongTimeout);
      }, o.heartbeatInterval);
    }

    function scheduleReconnect() {
      setState(CONNECTION_STATES.RECONNECTING, { attempts: attempts });
      var base = Math.min(o.baseBackoff * Math.pow(2, attempts - 1), o.maxBackoff);
      var jitter = base * 0.25 * (o.random() * 2 - 1);
      // Cap AFTER jitter so the worst case never exceeds maxBackoff.
      var delay = Math.min(Math.max(100, Math.round(base + jitter)), o.maxBackoff);
      reconnectTimer = o.timers.set(function () { connect(); }, delay);
    }

    function connect() {
      if (reconnectTimer) { o.timers.clear(reconnectTimer); reconnectTimer = null; }
      if (state === CONNECTION_STATES.ONLINE) return;

      intentionallyClosed = false;
      setState(CONNECTION_STATES.CONNECTING);
      attempts += 1;

      var connectedSocket = o.socketFactory ? o.socketFactory(o.url) : new WebSocket(o.url);
      socket = connectedSocket;

      connectedSocket.onopen = function () {
        if (socket !== connectedSocket) return;
        attempts = 0;
        setState(CONNECTION_STATES.ONLINE);
        armHeartbeat();
      };
      connectedSocket.onmessage = function (evt) {
        if (socket !== connectedSocket) return;
        var envelope = evt && evt.data;
        if (typeof envelope === "string") {
          try { envelope = JSON.parse(envelope); } catch (e) { return; }
        }
        if (envelope && envelope.event === "connection.pong") {
          clearHeartbeat();
          armHeartbeat();
        }
        try { o.onEvent(envelope); } catch (e) { /* observer errors */ }
      };
      connectedSocket.onclose = function (evt) {
        if (socket !== connectedSocket) return;
        clearHeartbeat();
        var code = evt && evt.code;
        if (code === 4401) {
          setState(CONNECTION_STATES.AUTH_REQUIRED, { code: code });
          return;
        }
        if (code === 4003) {
          setState(CONNECTION_STATES.UNSUPPORTED, { code: code });
          return;
        }
        if (intentionallyClosed) {
          setState(CONNECTION_STATES.DISCONNECTED, { code: code });
          return;
        }
        scheduleReconnect();
      };
      socket.onerror = function () { /* close handler owns recovery */ };
    }

    return {
      STATES: CONNECTION_STATES,
      connect: connect,
      send: function (obj) {
        if (!socket || socket.readyState !== 1) return false;
        try {
          socket.send(JSON.stringify(obj));
          return true;
        } catch (e) {
          return false;
        }
      },
      disconnect: function () {
        intentionallyClosed = true;
        clearHeartbeat();
        if (reconnectTimer) { o.timers.clear(reconnectTimer); reconnectTimer = null; }
        try { socket && socket.close(); } catch (e) {}
        setState(CONNECTION_STATES.DISCONNECTED);
      },
      networkUp: function () {
        // Immediate attempt when the network or the tab comes back.
        if (state === CONNECTION_STATES.RECONNECTING ||
            state === CONNECTION_STATES.DISCONNECTED) {
          if (reconnectTimer) { o.timers.clear(reconnectTimer); reconnectTimer = null; }
          connect();
        }
      },
      isOnline: function () { return state === CONNECTION_STATES.ONLINE; },
      state: function () { return state; },
      socket: function () { return socket; },
    };
  }

  // Durable IndexedDB journal for encrypted text outboxes. Stores ONLY the
  // transport envelope snapshot keyed by the same "ichat:outgoing:<scope>:<id>"
  // string used by the sync localStorage mirror, so the journal is naturally
  // scoped per user and login digest. Transactions request strict durability
  // where the platform supports it and resolve on transaction completion.
  function createIndexedDbJournal(opts) {
    var o = Object.assign(
      {
        scope: null,
        indexedDB: (() => { try { return globalThis.indexedDB; } catch (_) { return null; } })(),
        database: "ichat-outbox-journal",
        store: "outgoing",
        durability: "strict",
      },
      opts || {}
    );
    var db = null;
    var opening = null;

    function keyOf(id) { return "ichat:outgoing:" + o.scope + ":" + id; }

    function open() {
      if (!o.indexedDB || !o.scope) return Promise.reject(new Error("journal unavailable"));
      if (db) return Promise.resolve(db);
      if (opening) return opening;
      opening = new Promise(function (resolve, reject) {
        var req;
        try { req = o.indexedDB.open(o.database, 1); } catch (e) { reject(e); return; }
        req.onupgradeneeded = function () {
          try { req.result.createObjectStore(o.store); } catch (e) { /* exists */ }
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error || new Error("journal open failed")); };
        req.onblocked = function () { reject(new Error("journal open blocked")); };
      });
      return opening.then(function (opened) { db = opened; return db; },
        function (err) { opening = null; throw err; });
    }

    function transact(mode, fn) {
      return open().then(function (handle) {
        return new Promise(function (resolve, reject) {
          var tx, store;
          try {
            tx = handle.transaction([o.store], mode, { durability: o.durability });
            store = tx.objectStore(o.store);
            fn(store);
          } catch (e) { reject(e); return; }
          // Resolve only after the transaction has committed to disk.
          tx.oncomplete = function () { resolve(); };
          tx.onabort = tx.onerror = function () { reject(tx.error || new Error("journal tx failed")); };
        });
      });
    }

    function readAll() {
      return open().then(function (handle) {
        return new Promise(function (resolve, reject) {
          var tx, keysReq, valsReq;
          try {
            tx = handle.transaction([o.store], "readonly");
            keysReq = tx.objectStore(o.store).getAllKeys();
            valsReq = tx.objectStore(o.store).getAll();
          } catch (e) { reject(e); return; }
          tx.oncomplete = function () {
            var keys = keysReq.result || [], vals = valsReq.result || [];
            resolve(keys.map(function (k, i) { return { key: String(k), snapshot: vals[i] }; }));
          };
          tx.onabort = tx.onerror = function () { reject(tx.error || new Error("journal read failed")); };
        });
      });
    }

    return {
      available: !!(o.indexedDB && o.scope),
      ready: function () { return open().then(function () { return true; }, function () { return false; }); },
      set: function (id, snapshot) { return transact("readwrite", function (s) { s.put(snapshot, keyOf(id)); }); },
      // Acknowledgements can reach disk before localStorage deletes the packet.
      // Keep only the terminal timestamp until the old mirror expires.
      finish: function (id, createdAt, revision, confirmed) {
        return transact("readwrite", function (s) {
          s.put(JSON.stringify({ finished: true, createdAt, revision, confirmed }), keyOf(id));
        });
      },
      del: function (id) { return transact("readwrite", function (s) { s.delete(keyOf(id)); }); },
      all: readAll,
    };
  }

  function createOutbox(opts) {
    var o = Object.assign(
      {
        ackTimeout: 10000,
        maxAttempts: 5,
        readyTimeout: 1500, // bounded journal readiness before the first resend
        timers: defaultTimers(),
        now: function () { return Date.now(); },
        onDeliver: null,  // (envelope) -> bool  (ws send); required
        onStatus: null,   // (entry, nextStatus)
        journal: null,    // durable IndexedDB journal (createIndexedDbJournal)
      },
      opts || {}
    );

    var entries = Object.create(null); // client_message_id -> entry

    // Persist only already-encrypted transport envelopes. Never persist the
    // optimistic message, plaintext draft, or retry closure. One key per ID
    // avoids replacing other tabs' queues with a stale snapshot.
    var prefix = o.scope && "ichat:outgoing:" + o.scope + ":";
    var nextOrder = 0;
    var lifetime = 24 * 60 * 60 * 1000;

    // Durable journal: strict-durability mirror of the pending envelopes so a
    // crash before the localStorage disk flush cannot lose an enqueued message.
    var journal = (o.journal && o.journal.available !== false && typeof o.journal.ready === "function") ? o.journal : null;
    var journalUsable = false;
    var journalReady = journal ? new Promise(function (resolve) {
      var settled = false;
      function settle(usable) {
        if (settled) return;
        settled = true;
        journalUsable = !!usable;
        resolve();
      }
      o.journal.ready().then(function (ok) { settle(ok !== false); }, function () { settle(false); });
      // Bounded readiness: a slow or broken journal never delays the first
      // resend beyond readyTimeout — the sync storage path takes over.
      o.timers.set(function () { settle(false); }, o.readyTimeout);
    }) : Promise.resolve();

    // Opening the DB can succeed while a subsequent transaction stalls.
    // Bound the read itself so a late result cannot revive an old packet.
    function bounded(operation, fallback) {
      return new Promise(function (resolve) {
        var timer = o.timers.set(function () { resolve(fallback); }, o.readyTimeout);
        function done(value) { o.timers.clear(timer); resolve(value); }
        Promise.resolve(operation).then(done, function () { done(fallback); });
      });
    }

    function hydrateJournal() {
      return bounded(journal.all(), []).then(function (rows) {
        (rows || []).forEach(function (row) {
          try {
            var key = String((row && row.key) || "");
            if (!key.startsWith(prefix)) return;
            var id = key.slice(prefix.length);
            if (!id) return;
            var saved = typeof (row && row.snapshot) === "string" ? JSON.parse(row.snapshot) : null;
            if (!saved || !Number.isFinite(saved.createdAt) || o.now() - saved.createdAt >= lifetime) {
              Promise.resolve(journal.del(id)).catch(function () {});
              return;
            }
            // A retry can re-encrypt the same ID. Either store may reach disk first.
            const revision = Number.isSafeInteger(saved.revision) ? saved.revision : 0;
            const local = entries[id];
            if (local && !local.restored) return;
            if (local && o.storage && o.storage.getItem(key) !== local.stored) return;
            if (saved.finished === true) {
              if (!saved.confirmed && local && local.revision > revision) return;
              if (!local && o.storage && o.storage.getItem(key)) return;
              if (entries[id]?.restored) delete entries[id];
              if (!entries[id] && o.storage) o.storage.removeItem(key);
              return;
            }
            if (local && local.revision >= revision) return;
            if (!valid(id, saved.envelope) || !Number.isInteger(saved.attempts) ||
                saved.attempts < 0 || saved.attempts > o.maxAttempts) return;
            var order = Number.isSafeInteger(saved.order) ? saved.order : 0;
            var snapshot = JSON.stringify({ envelope: saved.envelope, createdAt: saved.createdAt, order: order, revision,
              attempts: saved.attempts, retryAt: saved.retryAt || 0 });
            // Re-arm the sync mirror so every existing cross-tab guard
            // (stillPending) keeps working against localStorage. A concurrent
            // local update stays authoritative; a failed write leaves the
            // entry journal-only.
            var armed = null;
            try {
              if (o.storage) {
                var current = o.storage.getItem(prefix + id);
                if (current === snapshot) armed = snapshot;
                else if (!current || current === local?.stored) { o.storage.setItem(prefix + id, snapshot); armed = snapshot; }
                else return;
              }
            } catch (_) { armed = null; }
            nextOrder = Math.max(nextOrder, order);
            entries[id] = { id: id, envelope: saved.envelope, meta: {}, restored: true, stored: armed, order: order,
              retryAt: saved.retryAt || 0, status: MESSAGE_STATES.FAILED, attempts: saved.attempts,
              createdAt: saved.createdAt, revision, durable: null };
          } catch (_) { /* skip malformed journal row */ }
        });
      });
    }
    var hydration = journal && prefix
      ? journalReady.then(function () { return journalUsable ? hydrateJournal() : null; }).catch(function () {})
      : journalReady;

    function commitJournal(entry, snapshotOrNull, confirmed) {
      const revision = entry.revision || 0;
      return journalReady.then(function () {
        if (!journalUsable) return;
        if (snapshotOrNull === null && journal.finish) return bounded(journal.finish(entry.id, entry.createdAt, revision, confirmed));
        return bounded(snapshotOrNull === null ? journal.del(entry.id) : journal.set(entry.id, snapshotOrNull));
      }).catch(function () { /* journal write failures never block delivery */ });
    }

    function valid(id, packet) {
      return packet && (packet.event === "message.single.send" || packet.event === "message.group.send") &&
        packet.request_id === id && packet.data && packet.data.client_message_id === id &&
        packet.data.algorithm && !packet.data.text && !packet.data.plaintext;
    }
    // A different tab may have acknowledged, rejected or replaced this exact
    // transport attempt. Never recreate a removed record on reconnect.
    function stillPending(entry, adoptRetry = false) {
      if (!entry.stored) return true;
      try {
        const snapshot = o.storage.getItem(prefix + entry.id);
        if (snapshot === entry.stored) return true;
        if (!snapshot || !adoptRetry) return false;
        // A tab may close after sending but before its ACK. Adopt only the
        // newer retry count of this same packet, never a replacement packet.
        const saved = JSON.parse(snapshot);
        if (saved.createdAt !== entry.createdAt || (saved.order ?? 0) !== entry.order ||
            !Number.isInteger(saved.attempts) || saved.attempts < 0 ||
            (saved.attempts <= entry.attempts && !(saved.retryAt > (entry.retryAt || 0))) ||
            saved.attempts > o.maxAttempts ||
            JSON.stringify(saved.envelope) !== JSON.stringify(entry.envelope)) return false;
        entry.stored = snapshot;
        entry.attempts = saved.attempts;
        entry.retryAt = saved.retryAt || 0;
        return true;
      } catch (_) { return false; }
    }
    function save(entry, remove, confirmed = false) {
      if (!prefix) return;
      // Durable op: undefined = nothing to do, null = delete, string = put.
      var durable = undefined;
      try {
        const key = prefix + entry.id;
        if (remove) {
          if (o.storage) {
            // Rejection relates only to the attempted envelope. An ACK settles
            // the idempotency ID even if a replacement was prepared meanwhile.
            if (!confirmed) {
              const current = o.storage.getItem(key);
              if (current && current !== entry.stored &&
                  JSON.stringify(JSON.parse(current).envelope) !== JSON.stringify(entry.envelope)) return;
            }
            o.storage.removeItem(key);
          }
          entry.stored = null;
          durable = null;
        } else if (valid(entry.id, entry.envelope) && (!o.storage || stillPending(entry))) {
          const snapshot = JSON.stringify({
            envelope: entry.envelope, createdAt: entry.createdAt, order: entry.order, revision: entry.revision || 0, attempts: entry.attempts, retryAt: entry.retryAt || 0
          });
          durable = snapshot;
          if (o.storage) o.storage.setItem(key, snapshot);
          entry.stored = o.storage ? snapshot : null;
        }
      } catch (_) { /* Storage unavailable: in-memory delivery remains active. */ }
      if (journal && durable !== undefined) entry.durable = commitJournal(entry, durable, confirmed);
    }
    function refreshPending() {
      if (!prefix || !o.storage) return;
      try {
        for (var i = o.storage.length - 1; i >= 0; i--) {
          var key = o.storage.key(i);
          if (!key || !key.startsWith("ichat:outgoing:")) continue;
          var saved;
          const snapshot = o.storage.getItem(key);
          try { saved = JSON.parse(snapshot); } catch (_) { saved = null; }
          if (!saved || !Number.isFinite(saved.createdAt) || o.now() - saved.createdAt >= lifetime) {
            o.storage.removeItem(key);
            continue;
          }
          if (!key.startsWith(prefix)) continue;
          var id = key.slice(prefix.length);
          if (!id || entries[id] || !valid(id, saved.envelope) || !Number.isInteger(saved.attempts) ||
              saved.attempts < 0 || saved.attempts > o.maxAttempts) continue;
          const order = Number.isSafeInteger(saved.order) ? saved.order : 0;
          nextOrder = Math.max(nextOrder, order);
          entries[id] = { id: id, envelope: saved.envelope, meta: {}, restored: true, stored: snapshot, order, retryAt: saved.retryAt || 0,
            status: MESSAGE_STATES.FAILED, attempts: saved.attempts, createdAt: saved.createdAt,
            revision: Number.isSafeInteger(saved.revision) ? saved.revision : 0 };
        }
      } catch (_) { /* No persistent storage. */ }
    }

    refreshPending();

    // Serialize the read/claim/send step across browser tabs. The persisted
    // deadline also covers tabs queued behind the lock and WebViews without it.
    let wakeTimer, wakeAt = Infinity;
    function scheduleWake(at) {
      if (!o.onWake || at >= wakeAt) return;
      if (wakeTimer) o.timers.clear(wakeTimer);
      wakeAt = at;
      wakeTimer = o.timers.set(() => {
        wakeAt = Infinity;
        wakeTimer = null;
        o.onWake();
      }, Math.max(1, at - o.now()));
    }
    function setStatus(entry, next) {
      if (!canTransitionMessage(entry.status, next)) return false;
      entry.status = next;
      if (o.onStatus) {
        try { o.onStatus(entry, next); } catch (e) { /* observer errors */ }
      }
      return true;
    }

    function armAckTimer(entry) {
      if (entry.ackTimer) o.timers.clear(entry.ackTimer);
      entry.ackTimer = o.timers.set(function () {
        // Unknown outcome (ACK lost): keep the envelope for retry with the
        // SAME client_message_id; a late accepted() revives it to sent.
        setStatus(entry, MESSAGE_STATES.FAILED);
        entry.ackTimedOut = true;
      }, o.ackTimeout);
    }

    return {
      STATES: MESSAGE_STATES,
      canTransitionMessage: canTransitionMessage,
      track: function (clientMessageId, envelope, meta) {
        // Creates/updates the entry WITHOUT arming the ACK timer - the
        // timer is armed only when the envelope reaches a transport (the
        // ws path calls armAck; the http path resolves via accepted()).
        var entry = entries[clientMessageId];
        if (!entry) {
          entry = {
            id: clientMessageId,
            envelope: envelope,
            meta: meta || {},
            status: MESSAGE_STATES.SENDING,
            attempts: 0,
            createdAt: o.now(),
            order: ++nextOrder,
          };
          entries[clientMessageId] = entry;
        }
        entry.revision = (entry.revision || 0) + 1;
        setStatus(entry, MESSAGE_STATES.SENDING);
        save(entry);
        return entry;
      },
      armAck: function (clientMessageId) {
        var entry = entries[clientMessageId];
        if (entry) {
          entry.attempts += 1; // the initial transport attempt
          entry.retryAt = o.now() + o.ackTimeout;
          save(entry);
          armAckTimer(entry);
        }
      },
      accepted: function (clientMessageId, payload) {
        var entry = entries[clientMessageId];
        if (!entry) return false;
        save(entry, true, true);
        if (entry.ackTimer) { o.timers.clear(entry.ackTimer); entry.ackTimer = null; }
        entry.ackTimedOut = false;
        setStatus(entry, MESSAGE_STATES.SENT);
        return true;
      },
      failed: function (clientMessageId, error, retryable = true) {
        var entry = entries[clientMessageId];
        if (!entry || !canTransitionMessage(entry.status, MESSAGE_STATES.FAILED) || entry.retryable === false) return false;
        if (entry.ackTimer) { o.timers.clear(entry.ackTimer); entry.ackTimer = null; }
        entry.error = error || entry.error;
        entry.retryable = retryable;
        save(entry, !retryable);
        return setStatus(entry, MESSAGE_STATES.FAILED);
      },
      receipt: function (clientMessageId, status) {
        var entry = entries[clientMessageId];
        if (!entry) return false;
        return setStatus(entry, status);
      },
      // Resolves once this entry's durable journal commit has completed
      // (or immediately when no journal is supported). Callers transport
      // only after this so a crash right after enqueue cannot lose the
      // already-sent message.
      flush: function (clientMessageId) {
        if (!journal) return Promise.resolve();
        var entry = entries[clientMessageId];
        return Promise.all([hydration, entry ? entry.durable : null]).then(function () {}, function () {});
      },
      // Re-deliver every entry that has not been confirmed, with the SAME
      // client_message_id (server-side idempotency makes this safe).
      resendPending: function () {
        if (!journal) {
          if (prefix && o.locks) return o.locks.request(prefix, resend);
          return resend();
        }
        // Bounded journal readiness + hydration before the first resend.
        return hydration.then(function () {
          if (prefix && o.locks) return o.locks.request(prefix, resend);
          return resend();
        });
      },
      get: function (id) { return entries[id]; },
      all: function () { return Object.keys(entries).map(function (k) { return entries[k]; }); },
    };

    function resend() {
      refreshPending();
      var resent = [];
      var durableWaits = journal ? Promise.resolve() : null;
      Object.values(entries).sort((a, b) =>
        a.createdAt - b.createdAt || a.order - b.order || a.id.localeCompare(b.id)
      ).forEach(function (entry) {
        if (entry.status === MESSAGE_STATES.SENT ||
            entry.status === MESSAGE_STATES.DELIVERED ||
            entry.status === MESSAGE_STATES.READ) return;
        if (entry.retryable === false || !stillPending(entry, true)) return;
        if (o.now() - entry.createdAt >= lifetime) { save(entry, true); return; }
        if (entry.stored && entry.retryAt > o.now()) {
          scheduleWake(entry.retryAt);
          return;
        }
        if (entry.attempts >= o.maxAttempts) {
          if (!entry.stored) return;
          // Give an unconfirmed durable packet another budget after cooldown.
          entry.attempts = 0;
        }
        var deliver = function () {
          // Without Web Locks another resend may have won during the journal wait.
          if (journal && (entry.attempts >= o.maxAttempts || entry.retryAt > o.now())) {
            if (entry.retryAt > o.now()) scheduleWake(entry.retryAt);
            return;
          }
          if (entry.retryable === false || !stillPending(entry) ||
              [MESSAGE_STATES.SENT, MESSAGE_STATES.DELIVERED, MESSAGE_STATES.READ].includes(entry.status)) return;
          if (o.onDeliver && o.onDeliver(entry.envelope, entry)) {
            entry.attempts += 1;
            entry.retryAt = o.now() + (entry.attempts >= o.maxAttempts ? 60000 : o.ackTimeout);
            save(entry);
            setStatus(entry, MESSAGE_STATES.SENDING);
            armAckTimer(entry);
            resent.push(entry);
          }
        };
        // Durable save BEFORE transport when the journal is supported.
        if (durableWaits) durableWaits = durableWaits.then(function () { return entry.durable; }).then(deliver);
        else deliver();
      });
      if (durableWaits) {
        return durableWaits.then(function () { return resent; });
      }
      return resent;
    }
  }

  // Serialized message-application queue: realtime pushes and sync items
  // funnel through one chain so a slow decrypt cannot reorder messages.
  function createApplyQueue() {
    var chain = Promise.resolve();
    return {
      enqueue: function (taskFn) {
        var run = chain.then(taskFn);
        chain = run.catch(function () {});
        return run;
      },
    };
  }

  // Sync walk: applies pages in order and only advances the stored cursor
  // after every item of a page was applied. An item that fails stops the
  // walk with the PREVIOUS cursor intact (at-least-once); an expired-cursor
  // error clears storage and re-snapshots once; pages with no visible items
  // still advance the walk while the server reports has_more.
  // Per-conversation seen-message registry shared by the sync walker and
  // the realtime handlers, so a message delivered on BOTH channels is only
  // counted once for background conversations (unread badges).
  function createSeenRegistry(maxPerConversation) {
    var byConv = {};
    var cap = maxPerConversation || 500;
    return {
      seen: function (convId, messageId) {
        var set = byConv[convId];
        return !!(set && set.has(messageId));
      },
      mark: function (convId, messageId) {
        var set = byConv[convId];
        if (!set) { set = new Set(); byConv[convId] = set; }
        if (set.size >= cap) {
          var first = set.values().next().value;
          set.delete(first);
        }
        set.add(messageId);
      },
    };
  }

  // Insertion index that keeps a chronologically ordered list stable even
  // when a paused sync walk resumes and applies older messages after newer
  // realtime ones (review round 6). ISO-8601 strings compare chronologically.
  function timelineInsertIndex(list, item) {
    // Stable key: (created_at, id) — matches the history API ordering and
    // keeps same-timestamp messages in id order regardless of arrival.
    var idx = list.length;
    while (idx > 0) {
      var prev = list[idx - 1];
      if (String(prev.created_at) > String(item.created_at)) { idx -= 1; continue; }
      if (String(prev.created_at) < String(item.created_at)) break;
      if ((prev.id || 0) > (item.id || 0)) { idx -= 1; continue; }
      break;
    }
    return idx;
  }

  // Move the COMPLETE message row (not just the bubble child) of newId
  // before the row of followingId (review round 6: moving the bubble child
  // nested old messages inside the newer message's row, so context menus
  // and selection targeted the wrong message).
  function tagMessageRows(container) {
    // Give every bubble-bearing row a stable row-level id so recalled and
    // decrypt-failed rows (no bubble) never break row lookups. Rows without
    // any bubble stay untagged; callers tag those directly on append.
    var rows = container.querySelectorAll(":scope > .message-row:not([data-row-message-id])");
    rows.forEach(function (row) {
      var bubble = row.querySelector("[data-message-id]");
      if (bubble) row.dataset.rowMessageId = bubble.getAttribute("data-message-id");
    });
  }

  function repositionMessageRow(newId, followingId) {
    if (typeof document === "undefined") return false;
    var container = document.getElementById('message-history-container');
    if (!container) return false;
    tagMessageRows(container);
    var row = container.querySelector(':scope > .message-row[data-row-message-id="' + newId + '"]');
    if (!row) return false;
    if (followingId != null) {
      var nextRow = container.querySelector(':scope > .message-row[data-row-message-id="' + followingId + '"]');
      if (!nextRow) return false;
      if (row === nextRow) return false;
      container.insertBefore(row, nextRow);
    } else {
      // Only an explicitly absent successor means the timeline tail.
      container.appendChild(row);
    }
    return true;
  }

  function createSyncWalker(opts) {
    var o = Object.assign(
      {
        fetchPage: function () {},
        applyItem: function () { return true; },
        storage: { get: function () { return ""; }, set: function () {}, remove: function () {} },
        applyQueue: null,
        maxPages: 100,
      },
      opts || {}
    );

    function run() {
      // The ENTIRE walk runs as one apply-queue task: pages of the same
      // snapshot can never be interleaved with realtime pushes (review
      // round 3: a newer realtime message used to slip between pages).
      var start = function () { return walkFrom(o.storage.get() || ""); };
      return o.applyQueue ? o.applyQueue.enqueue(start) : start();
    }

    function walkFrom(initialCursor) {
      // A deferred decrypt must not hide later recalls. Keep the durable
      // cursor before the gap, but continue the current walk across pages.
      var cursor = o.resumeAfterGap || initialCursor;
      var gap = !!o.resumeAfterGap;
      var pages = 0;
      var expiredRetry = false;

      function step() {
        if (pages >= o.maxPages) {
          return Promise.resolve({ status: "paused", pages: pages, resumeAfterGap: gap ? cursor : null });
        }
        pages += 1;
        return Promise.resolve()
          .then(function () { return o.fetchPage(cursor); })
          .then(function (page) {
            if (page.errorCode === "sync_cursor_expired" && !expiredRetry) {
              // Snapshot lost: clear the stored token and re-snapshot once.
              o.storage.remove();
              cursor = "";
              gap = false;
              expiredRetry = true;
              pages -= 1;
              return step();
            }
            if (page.errorCode) {
              return { status: "error", errorCode: page.errorCode, pages: pages };
            }
            var index = 0;
            function applyNext() {
              if (index >= page.items.length) return Promise.resolve(true);
              var item = page.items[index];
              index += 1;
              return Promise.resolve()
                .then(function () { return o.applyItem(item); })
                .then(function (ok) {
                  if (ok === "deferred") gap = true;
                  if (ok === false) return false;
                  return applyNext();
                });
            }
            // NOTE: no page-level enqueue here - the whole walk already
            // occupies one apply-queue task, and re-enqueueing a page into
            // the SAME queue deadlocks (walk waits for page, page waits
            // for walk). Realtime pushes enqueued meanwhile land AFTER the
            // entire walk, which preserves timeline order.
            return applyNext().then(function (allApplied) {
              if (!allApplied) {
                // Keep the PREVIOUS cursor: the failing item is re-fetched
                // and re-applied on the next run (at-least-once).
                return { status: "stopped", pages: pages };
              }
              if (!gap) o.storage.set(page.nextCursor);
              cursor = page.nextCursor;
              if (!page.hasMore) return { status: gap ? "deferred" : "caught-up", pages: pages };
              return step();
            });
          });
      }
      return step();
    }

    return { run: run };
  }

  return {
    STATES: CONNECTION_STATES,
    MESSAGE_STATES: MESSAGE_STATES,
    MESSAGE_TRANSITIONS: MESSAGE_TRANSITIONS,
    canTransitionMessage: canTransitionMessage,
    createConnection: createConnection,
    createOutbox: createOutbox,
    createIndexedDbJournal: createIndexedDbJournal,
    createSyncWalker: createSyncWalker,
    createApplyQueue: createApplyQueue,
    createSeenRegistry: createSeenRegistry,
    timelineInsertIndex: timelineInsertIndex,
    repositionMessageRow: repositionMessageRow,
  };
});
