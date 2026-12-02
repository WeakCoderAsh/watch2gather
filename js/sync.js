/**
 * W2GSync — Cross-Device Real-Time WebRTC / PeerJS Engine
 * Handles DataChannels (playback sync, chat, reactions, queue, mood, nudge)
 * + MediaConnections (Screen/Camera Share & In-Room Voice Call)
 * + BroadcastChannel mirror for zero-latency local multi-tab testing.
 */
(function (global) {
  'use strict';

  // STUN alone is not enough on mobile networks (Jio/Airtel CGNAT,
  // symmetric NAT): two phones often cannot open a direct P2P channel
  // at all, so the joiner stays stuck on "Searching Host" forever.
  // A free TURN relay lets the connection go through a relay when a
  // direct path fails. Open Relay (Metered) publishes these free
  // demo credentials for exactly this use.
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    {
      urls: 'turn:openrelay.metered.ca:80',
      username: 'openrelayproject',
      credential: 'openrelayproject'
    },
    {
      urls: 'turn:openrelay.metered.ca:443',
      username: 'openrelayproject',
      credential: 'openrelayproject'
    },
    {
      urls: 'turn:openrelay.metered.ca:443?transport=tcp',
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ];

  class SyncEngine {
    constructor() {
      this.peer = null;
      this.roomCode = '';
      this.isHost = false;
      this.profile = { id: '', name: 'Guest', avatar: '🦇' };
      this.dataConns = new Map();     // peerId -> DataConnection
      this.mediaCalls = new Map();    // `${kind}:${peerId}` -> MediaConnection
      this.peersMeta = new Map();     // peerId -> { id, name, avatar, isHost }
      this.seenMsgs = new Set();
      this.bc = null;
      this.handlers = {};
      this.reconnectTimer = null;
      this.destroyed = false;
    }

    on(event, fn) {
      this.handlers[event] = fn;
    }

    emit(event, ...args) {
      if (typeof this.handlers[event] === 'function') {
        this.handlers[event](...args);
      }
    }

    hostPeerId(code) {
      return `w2g-room-${String(code || '').toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
    }

    init({ roomCode, isHost, profile }) {
      this.destroy();
      this.destroyed = false;
      this.roomCode = roomCode.toUpperCase();
      this.isHost = Boolean(isHost);
      this.profile = {
        id: profile.id || `u-${Math.random().toString(36).slice(2, 9)}`,
        name: profile.name || 'Guest',
        avatar: profile.avatar || '🦇',
        isHost: Boolean(isHost)
      };

      this.setupBroadcastChannel();
      this.setupPeerJS();
    }

    setupBroadcastChannel() {
      if (typeof global.BroadcastChannel !== 'function') return;
      try {
        this.bc = new global.BroadcastChannel(`w2g_bc_${this.roomCode}`);
        this.bc.onmessage = (ev) => {
          const pkt = ev.data;
          if (!pkt || pkt.senderId === this.profile.id) return;
          this.handleIncomingPacket(pkt, 'bc');
        };
      } catch {
        this.bc = null;
      }
    }

    setupPeerJS() {
      if (typeof global.Peer !== 'function') {
        this.emit('status', 'offline', 'P2P library unavailable');
        return;
      }

      const desiredId = this.isHost ? this.hostPeerId(this.roomCode) : undefined;
      this.emit('status', 'waiting', this.isHost ? 'Waiting' : 'Connecting');

      try {
        this.peer = new global.Peer(desiredId, {
          debug: 1,
          config: { iceServers: ICE_SERVERS }
        });
      } catch (err) {
        this.emit('status', 'offline', 'Offline');
        return;
      }

      this.peer.on('open', (id) => {
        this.myPeerId = id;
        if (this.isHost) {
          this.emit('status', 'waiting', 'Waiting');
        } else {
          this.connectToHost();
          // Watchdog: peer.connect() can silently never open (no error
          // fires) when ICE cannot find a path. Keep retrying every 3s
          // until a DataConnection actually opens.
          this.startWatchdog();
        }
        // Announce presence on BroadcastChannel too
        this.send('HELLO', { profile: this.profile, peerId: id });
      });

      this.peer.on('connection', (conn) => {
        this.attachDataConn(conn);
      });

      this.peer.on('call', (call) => {
        const kind = (call.metadata && call.metadata.kind) || 'screen';
        // Answer incoming screen share or voice call (for voice, attach local mic if active)
        let answerStream = null;
        if (kind === 'voice' && this.localVoiceStream) {
          answerStream = this.localVoiceStream;
        }
        call.answer(answerStream || undefined);
        this.attachMediaCall(call, kind);
      });

      this.peer.on('disconnected', () => {
        if (this.destroyed) return;
        this.emit('status', 'waiting', 'Reconnecting');
        try {
          this.peer.reconnect();
        } catch {
          // ignore
        }
      });

      this.peer.on('error', (err) => {
        if (this.destroyed) return;
        const type = err && err.type;
        if (type === 'peer-unavailable' && !this.isHost) {
          this.emit('status', 'waiting', 'Searching Host');
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => this.connectToHost(), 2500);
          return;
        }
        if (type === 'unavailable-id' && this.isHost) {
          // Room host ID already taken on signaling server — the other
          // phone created this room first, so become a guest and join it.
          // Destroy the old peer first, or it keeps erroring and the
          // new peer never takes over.
          this.isHost = false;
          this.profile.isHost = false;
          try { this.peer.destroy(); } catch {}
          this.peer = null;
          this.setupPeerJS();
          return;
        }
        this.emit('status', 'offline', 'P2P Error');
      });
    }

    startWatchdog() {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = setInterval(() => {
        if (this.destroyed || this.isHost) {
          clearInterval(this.watchdogTimer);
          return;
        }
        if (this.dataConns.size > 0) {
          clearInterval(this.watchdogTimer);
          return;
        }
        // Still no connection — the host may have just come online, or
        // the last attempt died silently. Try again.
        this.emit('status', 'waiting', 'Searching Host');
        this.connectToHost();
      }, 3000);
    }

    connectToHost() {
      if (this.destroyed || !this.peer || this.peer.disconnected) return;
      const target = this.hostPeerId(this.roomCode);
      if (this.dataConns.has(target)) return;

      const conn = this.peer.connect(target, {
        reliable: true,
        metadata: { profile: this.profile }
      });
      this.attachDataConn(conn);
    }

    attachDataConn(conn) {
      if (!conn) return;
      conn.on('open', () => {
        clearInterval(this.watchdogTimer);
        this.dataConns.set(conn.peer, conn);
        if (conn.metadata && conn.metadata.profile) {
          this.peersMeta.set(conn.peer, conn.metadata.profile);
          this.emit('peersChanged', this.getPeopleList());
        }
        this.emit('status', 'live', 'Synced');
        this.sendTo(conn.peer, 'HELLO', { profile: this.profile, peerId: this.myPeerId });
        this.emit('peerConnected', conn.peer);
      });

      conn.on('data', (pkt) => {
        this.handleIncomingPacket(pkt, conn.peer);
      });

      conn.on('close', () => {
        this.dataConns.delete(conn.peer);
        this.peersMeta.delete(conn.peer);
        this.emit('peersChanged', this.getPeopleList());
        this.emit('status', this.dataConns.size > 0 ? 'live' : 'waiting', this.dataConns.size > 0 ? 'Synced' : 'Waiting');
        // Partner dropped — keep looking for them instead of going quiet.
        if (this.dataConns.size === 0 && !this.isHost && !this.destroyed) {
          this.startWatchdog();
        }
      });

      conn.on('error', () => {
        this.dataConns.delete(conn.peer);
      });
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
      if (!this.peer || !stream) return;
      if (kind === 'voice') this.localVoiceStream = stream;

      for (const peerId of this.dataConns.keys()) {
        const key = `${kind}:${peerId}`;
        if (this.mediaCalls.has(key)) {
          try { this.mediaCalls.get(key).close(); } catch {}
        }
        const call = this.peer.call(peerId, stream, {
          metadata: { kind, sender: this.profile }
        });
        if (call) this.attachMediaCall(call, kind);
      }
    }

    stopMediaCalls(kind) {
      if (kind === 'voice') this.localVoiceStream = null;
      for (const [key, call] of this.mediaCalls.entries()) {
        if (key.startsWith(`${kind}:`)) {
          try { call.close(); } catch {}
          this.mediaCalls.delete(key);
        }
      }
    }

    makePacket(type, payload) {
      return {
        msgId: `${this.profile.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        senderId: this.profile.id,
        senderName: this.profile.name,
        senderAvatar: this.profile.avatar,
        sentAt: Date.now(),
        type,
        payload
      };
    }

    send(type, payload = {}) {
      const pkt = this.makePacket(type, payload);
      this.seenMsgs.add(pkt.msgId);
      if (this.seenMsgs.size > 400) {
        const first = this.seenMsgs.values().next().value;
        this.seenMsgs.delete(first);
      }

      for (const conn of this.dataConns.values()) {
        if (conn.open) {
          try { conn.send(pkt); } catch {}
        }
      }
      if (this.bc) {
        try { this.bc.postMessage(pkt); } catch {}
      }
      return pkt;
    }

    sendTo(peerId, type, payload = {}) {
      const conn = this.dataConns.get(peerId);
      if (!conn || !conn.open) return;
      const pkt = this.makePacket(type, payload);
      try { conn.send(pkt); } catch {}
    }

    handleIncomingPacket(pkt, source) {
      if (!pkt || !pkt.msgId || this.seenMsgs.has(pkt.msgId)) return;
      if (pkt.senderId === this.profile.id) return;

      this.seenMsgs.add(pkt.msgId);
      if (this.seenMsgs.size > 400) {
        const first = this.seenMsgs.values().next().value;
        this.seenMsgs.delete(first);
      }

      if (pkt.type === 'HELLO' && pkt.payload && pkt.payload.profile) {
        const key = source === 'bc' ? pkt.senderId : source;
        this.peersMeta.set(key, pkt.payload.profile);
        this.emit('status', 'live', 'Synced');
        this.emit('peersChanged', this.getPeopleList());
        if (source === 'bc') {
          this.emit('peerConnected', key);
        }
        return;
      }

      this.emit('packet', pkt, source);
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
      if (!this.peer || this.peer.destroyed) {
        this.setupPeerJS();
        return;
      }
      if (this.peer.disconnected) {
        try { this.peer.reconnect(); } catch {}
      }
      if (!this.isHost) {
        this.connectToHost();
        this.startWatchdog();
      }
    }

    destroy() {
      this.destroyed = true;
      clearTimeout(this.reconnectTimer);
      clearInterval(this.watchdogTimer);
      for (const call of this.mediaCalls.values()) {
        try { call.close(); } catch {}
      }
      this.mediaCalls.clear();
      for (const conn of this.dataConns.values()) {
        try { conn.close(); } catch {}
      }
      this.dataConns.clear();
      this.peersMeta.clear();
      if (this.peer) {
        try { this.peer.destroy(); } catch {}
        this.peer = null;
      }
      if (this.bc) {
        try { this.bc.close(); } catch {}
        this.bc = null;
      }
    }
  }

  global.W2GSync = new SyncEngine();
})(window);
