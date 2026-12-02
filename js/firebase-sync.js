/**
 * W2GFirebaseSync — Server-based room sync for Watch2Gather (v2.0).
 *
 * Same architecture as w2g.tv: every phone talks to a central server
 * (Firebase Realtime Database) instead of directly to the other phone.
 * No P2P data channel, no NAT/TURN problem: play/pause/seek, chat,
 * reactions, queue, mood and presence all go through the room node in
 * the database, and the server fans them out to everyone in the room.
 *
 * Drop-in replacement for the old PeerJS sync engine: same public
 * interface (init / send / sendTo / getPeopleList / destroy / reconnect
 * / startMediaCall / stopMediaCalls / setLocalVoiceStream) and the same
 * packet format, so app.js / player.js / chat.js need no changes.
 *
 * Voice/screen-share media still uses a best-effort PeerJS peer in the
 * background (signalling works; ICE may fail on mobile networks, same as
 * before). Core sync never depends on it.
 *
 * REST fallback: if the realtime SDK does not connect within 8s (the
 * Firebase websocket never opens inside some Android WebViews, while
 * plain HTTPS works fine there), the engine switches to plain-HTTPS
 * REST polling — same room node, same packet format, presence via PUT
 * heartbeat, messages via POST/GET. Website clients on the SDK keep
 * working alongside it; both read and write the same data.
 */
(function (global) {
  'use strict';

  // Same relay list as before, used ONLY for voice/screen-share media.
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' }
  ];

  class FirebaseSyncEngine {
    constructor() {
      this.roomCode = '';
      this.isHost = false;
      this.profile = { id: '', name: 'Guest', avatar: '🦇' };
      this.dataConns = new Map(); // remote profileId -> { profile } (kept so app.js .size checks keep working)
      this.mediaCalls = new Map();
      this.peersMeta = new Map(); // profileId -> profile
      this.seenMsgs = new Set();
      this.handlers = {};
      this.destroyed = false;
      this.joinedAt = 0;
      this.connected = false;
      this.db = null;
      this.roomRef = null;
      this.msgsRef = null;
      this.presenceRef = null;
      this.myPresenceRef = null;
      this.presenceTimer = null;
      this.lastInit = null;
      this.mediaPeer = null;
      this.myMediaPeerId = '';
      this.localVoiceStream = null;
      // REST fallback (plain HTTPS polling, no websocket): used when the
      // realtime SDK never connects — some Android WebViews never open
      // the Firebase websocket even though plain HTTPS works fine there.
      this.useRest = false;
      this.restBase = '';
      this.restTimer = null;
      this.restWatchdog = null;
      this.restSeenMsgKeys = new Set();
    }

    on(event, fn) {
      this.handlers[event] = fn;
    }

    emit(event, ...args) {
      if (typeof this.handlers[event] === 'function') {
        this.handlers[event](...args);
      }
    }

    updateStatus() {
      if (!this.connected) {
        this.emit('status', 'waiting', 'Connecting…');
      } else if (this.dataConns.size > 0) {
        this.emit('status', 'live', 'Synced');
      } else {
        this.emit('status', 'waiting', 'Waiting');
      }
    }

    init({ roomCode, isHost, profile }) {
      this.destroy();
      this.destroyed = false;
      this.lastInit = { roomCode, isHost, profile };
      this.roomCode = String(roomCode || '').toUpperCase();
      this.isHost = Boolean(isHost);
      this.profile = {
        id: (profile && profile.id) || `u-${Math.random().toString(36).slice(2, 9)}`,
        name: (profile && profile.name) || 'Guest',
        avatar: (profile && profile.avatar) || '🦇',
        isHost: Boolean(isHost)
      };
      this.joinedAt = Date.now();
      this.emit('status', 'waiting', 'Connecting…');

      if (!global.firebase || !global.W2G_FIREBASE_CONFIG || !global.W2G_FIREBASE_CONFIG.apiKey || global.W2G_FIREBASE_CONFIG.apiKey === 'REPLACE_ME') {
        this.emit('status', 'offline', 'Sync unavailable');
        return;
      }
      try {
        if (!global.firebase.apps || global.firebase.apps.length === 0) {
          global.firebase.initializeApp(global.W2G_FIREBASE_CONFIG);
        }
        this.db = global.firebase.database();
      } catch (err) {
        this.emit('status', 'offline', 'Sync unavailable');
        return;
      }

      const base = this.db.ref('rooms/' + this.roomCode);
      this.roomRef = base;
      this.msgsRef = base.child('msgs');
      this.presenceRef = base.child('presence');

      // ---- presence: announce ourselves, auto-remove on disconnect ----
      this.myPresenceRef = this.presenceRef.child(this.profile.id);
      const announce = () => {
        try {
          this.myPresenceRef.set({
            name: this.profile.name,
            avatar: this.profile.avatar,
            isHost: this.isHost,
            mediaPeerId: this.myMediaPeerId || '',
            lastSeen: global.firebase.database.ServerValue.TIMESTAMP
          });
        } catch (e) { /* ignore */ }
      };
      announce();
      try { this.myPresenceRef.onDisconnect().remove(); } catch (e) { /* ignore */ }
      this.presenceTimer = setInterval(announce, 20000);

      this.presenceRef.on('child_added', (snap) => this.onPresenceAdded(snap));
      this.presenceRef.on('child_removed', (snap) => this.onPresenceRemoved(snap));
      this.presenceRef.on('child_changed', (snap) => this.onPresenceAdded(snap));

      // ---- messages: only the recent log, skip anything from before we joined ----
      this.msgsRef.limitToLast(50).on('child_added', (snap) => this.onMsg(snap));

      // ---- connection state ----
      this.db.ref('.info/connected').on('value', (snap) => {
        this.connected = snap.val() === true;
        if (this.connected) {
          announce();
          clearTimeout(this.restWatchdog);
        }
        this.updateStatus();
      });

      // ---- watchdog: if the realtime SDK never connects (websocket
      // blocked in some WebViews), switch to plain-HTTPS REST polling —
      // same room, same packets, no persistent connection needed. ----
      clearTimeout(this.restWatchdog);
      this.restWatchdog = setTimeout(() => {
        if (!this.destroyed && !this.connected && !this.useRest) this.switchToRest();
      }, 8000);

      // ---- media peer (best effort, never touches the status pill) ----
      this.setupMediaPeer();
    }

    // ---------- REST fallback transport (plain HTTPS, no websocket) ----------

    switchToRest() {
      if (this.useRest || this.destroyed) return;
      this.useRest = true;
      const cfg = global.W2G_FIREBASE_CONFIG || {};
      this.restBase = String(cfg.databaseURL || '').replace(/\/$/, '') + '/rooms/' + this.roomCode;
      try { if (this.presenceRef) this.presenceRef.off(); } catch (e) { /* ignore */ }
      try { if (this.msgsRef) this.msgsRef.off(); } catch (e) { /* ignore */ }
      try { if (this.db) this.db.ref('.info/connected').off(); } catch (e) { /* ignore */ }
      try { if (this.db) this.db.goOffline(); } catch (e) { /* ignore */ }
      this.connected = true;
      this.restAnnounce();
      this.restPoll();
      clearInterval(this.restTimer);
      this.restTimer = setInterval(() => this.restPoll(), 2000);
      clearInterval(this.presenceTimer);
      this.presenceTimer = setInterval(() => this.restAnnounce(), 15000);
      this.updateStatus();
    }

    restAnnounce() {
      if (!this.useRest || this.destroyed || !this.restBase) return;
      try {
        fetch(this.restBase + '/presence/' + encodeURIComponent(this.profile.id) + '.json', {
          method: 'PUT',
          body: JSON.stringify({
            name: this.profile.name,
            avatar: this.profile.avatar,
            isHost: this.isHost,
            mediaPeerId: this.myMediaPeerId || '',
            lastSeen: { '.sv': 'timestamp' }
          })
        }).catch(() => {});
      } catch (e) { /* ignore */ }
    }

    async restPoll() {
      if (!this.useRest || this.destroyed || !this.restBase) return;
      try {
        const [presRes, msgsRes] = await Promise.all([
          fetch(this.restBase + '/presence.json'),
          fetch(this.restBase + '/msgs.json?orderBy="$key"&limitToLast=20')
        ]);
        const presence = presRes.ok ? await presRes.json() : null;
        const msgs = msgsRes.ok ? await msgsRes.json() : null;
        if (this.destroyed || !this.useRest) return;
        this.restApplyPresence(presence || {});
        this.restApplyMsgs(msgs || {});
      } catch (e) { /* next poll retries */ }
    }

    restApplyPresence(presence) {
      const now = Date.now();
      const seen = new Set();
      for (const id of Object.keys(presence)) {
        if (!id || id === this.profile.id) continue;
        const v = presence[id] || {};
        // Expire stale heartbeats (app closed without cleanup).
        if (v.lastSeen && now - v.lastSeen > 45000) continue;
        seen.add(id);
        const profile = { id, name: v.name || 'Guest', avatar: v.avatar || '🦇', isHost: Boolean(v.isHost), mediaPeerId: v.mediaPeerId || '' };
        const isNew = !this.peersMeta.has(id);
        this.peersMeta.set(id, profile);
        this.dataConns.set(id, { profile });
        if (isNew) {
          this.emit('peersChanged', this.getPeopleList());
          this.emit('peerConnected', id);
        }
      }
      for (const id of Array.from(this.peersMeta.keys())) {
        if (!seen.has(id)) {
          this.peersMeta.delete(id);
          this.dataConns.delete(id);
          this.emit('peersChanged', this.getPeopleList());
        }
      }
      this.updateStatus();
    }

    restApplyMsgs(msgs) {
      for (const key of Object.keys(msgs)) {
        if (this.restSeenMsgKeys.has(key)) continue;
        this.restSeenMsgKeys.add(key);
        const pkt = msgs[key];
        if (!pkt || !pkt.msgId) continue;
        if (pkt.senderId === this.profile.id) continue;
        if (pkt.to && pkt.to !== this.profile.id) continue;
        if (pkt.sentAt && pkt.sentAt < this.joinedAt - 5000) continue;
        if (this.seenMsgs.has(pkt.msgId)) continue;
        this.seenMsgs.add(pkt.msgId);
        if (this.seenMsgs.size > 400) {
          const first = this.seenMsgs.values().next().value;
          this.seenMsgs.delete(first);
        }
        this.emit('packet', pkt);
      }
      if (this.restSeenMsgKeys.size > 200) {
        this.restSeenMsgKeys = new Set(Array.from(this.restSeenMsgKeys).slice(-100));
      }
    }

    onPresenceAdded(snap) {
      if (!snap) return;
      const id = snap.key;
      const v = snap.val() || {};
      if (!id || id === this.profile.id) return;
      const profile = { id, name: v.name || 'Guest', avatar: v.avatar || '🦇', isHost: Boolean(v.isHost), mediaPeerId: v.mediaPeerId || '' };
      const isNew = !this.peersMeta.has(id);
      this.peersMeta.set(id, profile);
      this.dataConns.set(id, { profile });
      this.emit('peersChanged', this.getPeopleList());
      if (isNew) {
        this.emit('peerConnected', id);
      }
      this.updateStatus();
    }

    onPresenceRemoved(snap) {
      if (!snap) return;
      const id = snap.key;
      if (!id || id === this.profile.id) return;
      this.peersMeta.delete(id);
      this.dataConns.delete(id);
      this.emit('peersChanged', this.getPeopleList());
      this.updateStatus();
    }

    onMsg(snap) {
      if (!snap) return;
      const pkt = snap.val();
      if (!pkt || !pkt.msgId || this.seenMsgs.has(pkt.msgId)) return;
      if (pkt.senderId === this.profile.id) return;
      if (pkt.to && pkt.to !== this.profile.id) return;
      // Ignore replayed history from before we joined (room log tail).
      if (pkt.sentAt && pkt.sentAt < this.joinedAt - 5000) return;

      this.seenMsgs.add(pkt.msgId);
      if (this.seenMsgs.size > 400) {
        const first = this.seenMsgs.values().next().value;
        this.seenMsgs.delete(first);
      }
      this.emit('packet', pkt);
    }

    makePacket(type, payload) {
      return {
        msgId: `${this.profile.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        senderId: this.profile.id,
        senderName: this.profile.name,
        senderAvatar: this.profile.avatar,
        sentAt: Date.now(),
        type,
        payload: payload || {}
      };
    }

    sanitize(pkt) {
      try {
        return JSON.parse(JSON.stringify(pkt));
      } catch (e) {
        return pkt;
      }
    }

    send(type, payload = {}) {
      const pkt = this.makePacket(type, payload);
      this.seenMsgs.add(pkt.msgId);
      if (this.seenMsgs.size > 400) {
        const first = this.seenMsgs.values().next().value;
        this.seenMsgs.delete(first);
      }
      if (this.useRest && this.restBase) {
        try {
          fetch(this.restBase + '/msgs.json', {
            method: 'POST',
            body: JSON.stringify(this.sanitize(pkt))
          }).catch(() => {});
        } catch (e) { /* ignore */ }
      } else if (this.msgsRef) {
        try { this.msgsRef.push(this.sanitize(pkt)); } catch (e) { /* offline: queued by SDK when back */ }
      }
      return pkt;
    }

    sendTo(peerId, type, payload = {}) {
      const pkt = this.makePacket(type, payload);
      pkt.to = peerId;
      this.seenMsgs.add(pkt.msgId);
      if (this.useRest && this.restBase) {
        try {
          fetch(this.restBase + '/msgs.json', {
            method: 'POST',
            body: JSON.stringify(this.sanitize(pkt))
          }).catch(() => {});
        } catch (e) { /* ignore */ }
      } else if (this.msgsRef) {
        try { this.msgsRef.push(this.sanitize(pkt)); } catch (e) { /* ignore */ }
      }
      return pkt;
    }

    getPeopleList() {
      const list = [{ ...this.profile, isSelf: true }];
      const seenIds = new Set([this.profile.id]);
      for (const meta of this.peersMeta.values()) {
        if (meta && !seenIds.has(meta.id)) {
          seenIds.add(meta.id);
          list.push({ ...meta, isSelf: false });
        }
      }
      return list;
    }

    reconnect() {
      if (this.destroyed) return;
      if (this.useRest) {
        this.restAnnounce();
        this.restPoll();
        this.updateStatus();
        return;
      }
      if (!this.db || !this.roomCode) {
        if (this.lastInit) this.init(this.lastInit);
        return;
      }
      if (this.myPresenceRef) {
        try {
          this.myPresenceRef.set({
            name: this.profile.name,
            avatar: this.profile.avatar,
            isHost: this.isHost,
            mediaPeerId: this.myMediaPeerId || '',
            lastSeen: global.firebase.database.ServerValue.TIMESTAMP
          });
        } catch (e) { /* ignore */ }
      }
      this.updateStatus();
    }

    // ---------- voice / screen-share media (best effort, PeerJS) ----------

    setupMediaPeer() {
      if (typeof global.Peer !== 'function') return;
      try {
        this.mediaPeer = new global.Peer(undefined, {
          debug: 0,
          config: { iceServers: ICE_SERVERS }
        });
      } catch (e) {
        this.mediaPeer = null;
        return;
      }
      this.mediaPeer.on('open', (id) => {
        this.myMediaPeerId = id;
        if (this.myPresenceRef) {
          try { this.myPresenceRef.update({ mediaPeerId: id }); } catch (e) { /* ignore */ }
        }
      });
      this.mediaPeer.on('call', (call) => {
        const kind = (call.metadata && call.metadata.kind) || 'screen';
        let answerStream = null;
        if (kind === 'voice' && this.localVoiceStream) {
          answerStream = this.localVoiceStream;
        }
        try { call.answer(answerStream || undefined); } catch (e) { /* ignore */ }
        this.attachMediaCall(call, kind);
      });
      // Media peer errors must never touch the sync status pill.
      this.mediaPeer.on('error', () => { /* best effort only */ });
    }

    attachMediaCall(call, kind) {
      const key = `${kind}:${call.peer}`;
      this.mediaCalls.set(key, call);
      call.on('stream', (remoteStream) => {
        this.emit('remoteStream', kind, remoteStream, call.peer);
      });
      call.on('close', () => {
        this.mediaCalls.delete(key);
        this.emit('remoteStreamEnded', kind, call.peer);
      });
      call.on('error', () => {
        this.mediaCalls.delete(key);
      });
    }

    setLocalVoiceStream(stream) {
      this.localVoiceStream = stream;
    }

    startMediaCall(kind, stream) {
      if (!this.mediaPeer || !stream) return;
      if (kind === 'voice') this.localVoiceStream = stream;
      for (const meta of this.peersMeta.values()) {
        if (!meta || !meta.mediaPeerId) continue;
        const peerId = meta.mediaPeerId;
        const key = `${kind}:${peerId}`;
        if (this.mediaCalls.has(key)) {
          try { this.mediaCalls.get(key).close(); } catch (e) { /* ignore */ }
        }
        try {
          const call = this.mediaPeer.call(peerId, stream, {
            metadata: { kind, sender: this.profile }
          });
          if (call) this.attachMediaCall(call, kind);
        } catch (e) { /* ignore */ }
      }
    }

    stopMediaCalls(kind) {
      if (kind === 'voice') this.localVoiceStream = null;
      for (const [key, call] of this.mediaCalls.entries()) {
        if (key.startsWith(`${kind}:`)) {
          try { call.close(); } catch (e) { /* ignore */ }
          this.mediaCalls.delete(key);
        }
      }
    }

    destroy() {
      this.destroyed = true;
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
      clearTimeout(this.restWatchdog);
      this.restWatchdog = null;
      clearInterval(this.restTimer);
      this.restTimer = null;
      if (this.useRest && this.restBase) {
        try {
          fetch(this.restBase + '/presence/' + encodeURIComponent(this.profile.id) + '.json', {
            method: 'DELETE'
          }).catch(() => {});
        } catch (e) { /* ignore */ }
      }
      this.useRest = false;
      this.restSeenMsgKeys = new Set();
      try {
        if (this.myPresenceRef) {
          try { this.myPresenceRef.onDisconnect().cancel(); } catch (e) { /* ignore */ }
          try { this.myPresenceRef.remove(); } catch (e) { /* ignore */ }
        }
      } catch (e) { /* ignore */ }
      try { if (this.presenceRef) this.presenceRef.off(); } catch (e) { /* ignore */ }
      try { if (this.msgsRef) this.msgsRef.off(); } catch (e) { /* ignore */ }
      try { if (this.db) this.db.ref('.info/connected').off(); } catch (e) { /* ignore */ }
      for (const call of this.mediaCalls.values()) {
        try { call.close(); } catch (e) { /* ignore */ }
      }
      this.mediaCalls.clear();
      if (this.mediaPeer) {
        try { this.mediaPeer.destroy(); } catch (e) { /* ignore */ }
        this.mediaPeer = null;
      }
      this.myMediaPeerId = '';
      this.dataConns.clear();
      this.peersMeta.clear();
      this.db = null;
      this.roomRef = null;
      this.msgsRef = null;
      this.presenceRef = null;
      this.myPresenceRef = null;
    }
  }

  global.W2GSync = new FirebaseSyncEngine();
})(window);
