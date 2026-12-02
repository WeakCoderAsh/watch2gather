/**
 * W2GApp — Main Watch2Gather Application Coordinator
 * Handles Lobby, Room lifecycle, Sync packets, Up Next Queue,
 * YouTube/Music Search Pane, Mood Lights, Cinema Lights, and Mobile Tabs.
 */
(function (global) {
  'use strict';

  const AVATARS = ['🦇', '🌹', '👑', '💛', '✨', '🦋'];

  const state = {
    avatarIndex: 0,
    profile: {
      id: localStorage.getItem('w2g_uid') || `u-${Math.random().toString(36).slice(2, 9)}`,
      name: localStorage.getItem('w2g_nick') || '',
      avatar: localStorage.getItem('w2g_avatar') || '🦇'
    },
    roomCode: '',
    isHost: false,
    mood: localStorage.getItem('w2g_mood') || 'gotham',
    lightsOff: false,
    ytMode: 'videos',
    queue: [],
    hasPopulatedFind: false
  };

  localStorage.setItem('w2g_uid', state.profile.id);

  const els = {
    lobbyView: document.getElementById('lobby-view'),
    roomView: document.getElementById('room-view'),
    nickInput: document.getElementById('nickname-input'),
    avatarCycleBtn: document.getElementById('avatar-cycle-btn'),
    createRoomBtn: document.getElementById('create-room-btn'),
    joinCodeInput: document.getElementById('join-code-input'),
    joinRoomBtn: document.getElementById('join-room-btn'),
    lobbyHint: document.getElementById('lobby-hint'),

    roomCodeDisplay: document.getElementById('room-code-display'),
    roomCodePill: document.getElementById('room-code-pill'),
    shareRoomBtn: document.getElementById('share-room-btn'),
    syncStatusPill: document.getElementById('sync-status-pill'),
    syncStatusText: document.getElementById('sync-status-text'),
    cinemaLightsBtn: document.getElementById('cinema-lights-btn'),
    lightsRestoreBtn: document.getElementById('lights-restore-btn'),
    leaveRoomBtn: document.getElementById('leave-room-btn'),

    quickSearchBtn: document.getElementById('quick-search-btn'),
    idleSearchBtn: document.getElementById('idle-search-btn'),
    urlLoadForm: document.getElementById('url-load-form'),
    mediaUrlInput: document.getElementById('media-url-input'),
    screenShareBtn: document.getElementById('screen-share-btn'),
    idleShareBtn: document.getElementById('idle-share-btn'),
    fallbackShareBtn: document.getElementById('fallback-share-btn'),
    rescueShareBtn: document.getElementById('rescue-share-btn'),
    cameraShareBtn: document.getElementById('camera-share-btn'),
    cameraDismissBtn: document.getElementById('camera-dismiss-btn'),
    cameraFlipBtn: document.getElementById('camera-flip-btn'),
    stopShareBtn: document.getElementById('stop-share-btn'),
    unmuteOverlay: document.getElementById('unmute-overlay'),

    ctrlPlayBtn: document.getElementById('ctrl-play-btn'),
    ctrlBackBtn: document.getElementById('ctrl-back-btn'),
    ctrlFwdBtn: document.getElementById('ctrl-fwd-btn'),
    ctrlSeek: document.getElementById('ctrl-seek'),
    ctrlMuteBtn: document.getElementById('ctrl-mute-btn'),
    ctrlVolume: document.getElementById('ctrl-volume'),
    ctrlSyncBtn: document.getElementById('ctrl-sync-btn'),
    ctrlFullscreenBtn: document.getElementById('ctrl-fullscreen-btn'),

    peopleChips: document.getElementById('people-chips'),
    peopleDetailList: document.getElementById('people-detail-list'),
    queueCountBadge: document.getElementById('queue-count-badge'),
    queueList: document.getElementById('queue-list'),
    clearQueueBtn: document.getElementById('clear-queue-btn'),

    ytSearchForm: document.getElementById('yt-search-form'),
    ytSearchInput: document.getElementById('yt-search-input'),
    ytSearchStatus: document.getElementById('yt-search-status'),
    ytResultsList: document.getElementById('yt-results-list'),
    toastContainer: document.getElementById('toast-container')
  };

  function showToast(msg, isWarn = false) {
    const t = document.createElement('div');
    t.className = `toast ${isWarn ? 'warn' : ''}`;
    t.textContent = msg;
    els.toastContainer.appendChild(t);
    setTimeout(() => t.remove(), 3200);
  }

  function setMood(mood, broadcast = false) {
    if (!['gotham', 'romance', 'neon'].includes(mood)) return;
    state.mood = mood;
    document.documentElement.setAttribute('data-mood', mood);
    localStorage.setItem('w2g_mood', mood);
    document.querySelectorAll('[data-mood-pick]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.moodPick === mood);
    });
    if (broadcast && state.roomCode) {
      global.W2GSync.send('MOOD_SET', { mood });
    }
  }

  function setCinemaLights(off) {
    state.lightsOff = off;
    document.body.classList.toggle('lights-off', off);
    els.cinemaLightsBtn.classList.toggle('active', off);
    els.lightsRestoreBtn.classList.toggle('hidden', !off);
  }

  // One private room only: the app no longer creates random rooms.
  // Everyone uses this code, and the database rules only allow this room.
  const PRIVATE_ROOM_CODE = 'MXT8SB';

  function generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
  }

  function parseRoomInput(raw) {
    const val = String(raw || '').trim();
    if (!val) return '';
    try {
      const u = new URL(val);
      const q = u.searchParams.get('room');
      if (q) return q.toUpperCase().replace(/[^A-Z0-9-]/g, '');
    } catch {
      // Not a URL — treat as room code
    }
    return val.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 14);
  }

  // Invite link = the real public site (GitHub Pages). The app runs on
  // a fake local origin (watch2gather.local) that only exists inside
  // the APK's WebView — sharing that URL made the other person's
  // browser fail with ERR_NAME_NOT_RESOLVED. This real link opens in
  // any browser: it pre-fills the room code, and the other person
  // joins from the site with no install. The APK is still the
  // full-featured version (Hentai City search/stream need its proxy).
  const SHARE_BASE = 'https://weakcoderash.github.io/watch2gather/';
  function getShareUrl() {
    return `${SHARE_BASE}?room=${state.roomCode}`;
  }

  function getShareText() {
    return `Watch together with me on Watch2Gather! Join here: ${getShareUrl()} — or open the Watch2Gather app, enter a nickname, paste code ${state.roomCode} and tap Join.`;
  }

  // Internal only: keep ?room=CODE in the in-app address bar so a
  // reopened app can rejoin. Never share this URL outside the app.
  function getRoomUrl() {
    const url = new URL(location.href);
    url.searchParams.set('room', state.roomCode);
    return url.toString();
  }

  function enterRoom(code, asHost) {
    const nick = els.nickInput.value.trim();
    if (!nick) {
      els.lobbyHint.textContent = 'Enter a nickname first — no signup needed!';
      els.nickInput.focus();
      return;
    }

    state.profile.name = nick;
    localStorage.setItem('w2g_nick', nick);
    localStorage.setItem('w2g_avatar', state.profile.avatar);

    state.roomCode = code;
    state.isHost = asHost;
    els.lobbyHint.textContent = '';

    els.roomCodeDisplay.textContent = code;
    els.lobbyView.classList.add('hidden');
    els.roomView.classList.remove('hidden');
    document.body.classList.add('in-room');

    const newUrl = getRoomUrl();
    try { history.replaceState(null, '', newUrl); } catch {}

    global.W2GChat.clear();
    global.W2GPlayer.showIdle();
    state.queue = [];
    renderQueue();

    global.W2GSync.init({
      roomCode: code,
      isHost: asHost,
      profile: state.profile
    });

    renderPeople(global.W2GSync.getPeopleList());
    global.W2GChat.appendSystem(
      asHost
        ? `Room ${code} ready! Share the room code so your partner joins.`
        : `Joined room ${code} — syncing with partner...`
    );

    if (!state.hasPopulatedFind) {
      state.hasPopulatedFind = true;
      runYouTubeSearch('');
    }
  }

  function leaveRoom() {
    global.W2GPlayer.stopCurrentStreams(false);
    global.W2GChat.clear();
    global.W2GSync.destroy();
    setCinemaLights(false);

    state.roomCode = '';
    document.body.classList.remove('in-room');
    els.roomView.classList.add('hidden');
    els.lobbyView.classList.remove('hidden');

    try {
      const clean = new URL(location.href);
      clean.searchParams.delete('room');
      history.replaceState(null, '', clean.toString());
    } catch {}
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-pane').forEach((p) => {
      p.classList.toggle('active', p.id === `pane-${tabName}`);
    });
  }

  function renderPeople(people) {
    els.peopleChips.innerHTML = people
      .map(
        (p) =>
          `<span class="person-chip ${p.isSelf ? '' : 'partner'}">${p.avatar || '🦇'} ${escapeHtml(p.name)}${p.isHost ? ' 👑' : ''}</span>`
      )
      .join('');

    els.peopleDetailList.innerHTML = people
      .map(
        (p) => `
      <div class="person-card">
        <div>
          <strong>${p.avatar || '🦇'} ${escapeHtml(p.name)}</strong>
          <div class="yt-sub">${p.isSelf ? 'You' : 'Partner'} • ${p.isHost ? 'Host' : 'Viewer'}</div>
        </div>
        ${
          p.isSelf
            ? `<button type="button" class="tiny-act queue" data-pact="invite">Invite</button>`
            : `<button type="button" class="tiny-act play" data-pact="nudge">Nudge 💫</button>`
        }
      </div>`
      )
      .join('');
  }

  function renderQueue() {
    els.queueCountBadge.textContent = String(state.queue.length);
    if (state.queue.length === 0) {
      els.queueList.innerHTML = '<div class="empty-state">Queue is empty. Search YouTube/Music or paste links to line up videos!</div>';
      return;
    }

    els.queueList.innerHTML = state.queue
      .map(
        (item, idx) => `
      <div class="queue-item" data-qidx="${idx}">
        <img class="yt-thumb" src="${escapeHtml(item.thumb || './assets/icon.svg')}" alt="" loading="lazy" />
        <div class="yt-meta">
          <div class="yt-title">${escapeHtml(item.title || 'Queued Video')}</div>
          <div class="yt-sub">${escapeHtml(item.author || item.type || '')}</div>
        </div>
        <div class="yt-actions">
          <button type="button" class="tiny-act play" data-qact="play" data-qidx="${idx}">Play</button>
          <button type="button" class="tiny-act del" data-qact="del" data-qidx="${idx}">✕</button>
        </div>
      </div>`
      )
      .join('');
  }

  function addToQueue(media, broadcast = true) {
    const check = global.W2GSafety.checkMediaItem(media);
    if (!check.allowed) {
      showToast(check.reason, true);
      return;
    }
    state.queue.push(media);
    renderQueue();
    showToast(`Added to Up Next: ${media.title || 'Video'}`);
    if (broadcast) {
      global.W2GSync.send('QUEUE_SYNC', { queue: state.queue });
    }
  }

  async function playMediaItem(media, broadcast = true, startTime = 0, autoPlay = true) {
    const ok = await global.W2GPlayer.loadMedia(media, {
      fromRemote: !broadcast,
      startTime,
      autoPlay
    });
    if (ok && broadcast) {
      global.W2GSync.send('MEDIA_LOAD', {
        media,
        startTime,
        autoPlay
      });
    }
  }

  async function handleUrlSubmit(rawUrl) {
    const resolved = global.W2GPlayer.resolveUrl(rawUrl);
    if (resolved.error) {
      showToast(resolved.error, true);
      return;
    }
    await playMediaItem(resolved.media, true, 0, true);
    els.mediaUrlInput.value = '';
  }

  async function launchScreenShare() {
    const stream = await global.W2GPlayer.startScreenShare();
    if (stream) {
      global.W2GSync.startMediaCall('screen', stream);
      global.W2GSync.send('SHARE_START', { kind: 'screen' });
      showToast('Sharing screen live with partner! 🖥️');
    }
  }

  async function launchCameraShare() {
    const stream = await global.W2GPlayer.startCameraShare();
    if (stream) {
      global.W2GSync.startMediaCall('screen', stream);
      global.W2GSync.send('SHARE_START', { kind: 'camera' });
      showToast('Camera share live! 📱');
    }
  }

  async function runYouTubeSearch(query) {
    els.ytSearchStatus.textContent = query ? 'Searching...' : 'Couples & Cinema Picks';
    try {
      // Hentai City search — same list, same Play / +Queue buttons.
      if (state.ytMode === 'hentai') {
        const hc = await global.W2GHentaiSearch.search(query);
        // Never show a dead empty list: if the proxy found nothing,
        // open the site itself in the stage so the user can still browse.
        if (!hc.results || hc.results.length === 0) {
          els.ytSearchStatus.textContent = 'Search came back empty — opening Hentai City in the stage';
          els.ytResultsList.innerHTML = '';
          els.ytResultsList._lastResults = [];
          await playMediaItem({ type: 'iframe', url: query ? `https://www.hentaicity.com/search/video/${encodeURIComponent(query)}` : 'https://www.hentaicity.com/', embedUrl: query ? `https://www.hentaicity.com/search/video/${encodeURIComponent(query)}` : 'https://www.hentaicity.com/', host: 'hentaicity.com', title: 'Hentai City', author: 'Hentai City', duration: '' }, true, 0, true);
          return;
        }
        if (hc.source === 'browse') {
          els.ytSearchStatus.textContent = 'Search opens in the stage — browse Hentai City there and tap a video';
        } else {
          els.ytSearchStatus.textContent = `${hc.results.length} results • Tap to play together`;
        }
        els.ytResultsList.innerHTML = hc.results
          .map(
            (item, i) => `
        <div class="yt-item" data-ridx="${i}">
          ${item.thumb ? `<img class="yt-thumb" src="${escapeHtml(item.thumb)}" alt="" loading="lazy" />` : ''}
          <div class="yt-meta">
            <div class="yt-title">${escapeHtml(item.title)}</div>
            <div class="yt-sub">${escapeHtml(item.author)} • ${escapeHtml(item.duration)}</div>
          </div>
          <div class="yt-actions">
            <button type="button" class="tiny-act play" data-ract="play" data-ridx="${i}">Play</button>
            <button type="button" class="tiny-act queue" data-ract="queue" data-ridx="${i}">+Queue</button>
          </div>
        </div>`
          )
          .join('');
        els.ytResultsList._lastResults = hc.results;
        return;
      }
      const { results, source } = await global.W2GYouTubeSearch.search(query, state.ytMode);
      if (source === 'fallback' && query) {
        els.ytSearchStatus.textContent = 'Search mirrors busy — showing instant picks (or paste any YT link above)';
      } else if (source === 'live') {
        els.ytSearchStatus.textContent = `${results.length} results • Tap to play together`;
      } else if (source === 'direct') {
        els.ytSearchStatus.textContent = 'Direct YouTube link ready';
      } else {
        els.ytSearchStatus.textContent = state.ytMode === 'music_songs' ? 'Romantic & Chill Music Picks' : 'Cinema & Chill Picks';
      }

      els.ytResultsList.innerHTML = results
        .map(
          (item, i) => `
        <div class="yt-item" data-ridx="${i}">
          <img class="yt-thumb" src="${escapeHtml(item.thumb)}" alt="" loading="lazy" />
          <div class="yt-meta">
            <div class="yt-title">${escapeHtml(item.title)}</div>
            <div class="yt-sub">${escapeHtml(item.author)} • ${escapeHtml(item.duration)}</div>
          </div>
          <div class="yt-actions">
            <button type="button" class="tiny-act play" data-ract="play" data-ridx="${i}">Play</button>
            <button type="button" class="tiny-act queue" data-ract="queue" data-ridx="${i}">+Queue</button>
          </div>
        </div>`
        )
        .join('');

      els.ytResultsList._lastResults = results;
    } catch (err) {
      els.ytSearchStatus.textContent = err.message || 'Blocked';
      showToast(err.message || 'Search blocked', true);
    }
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[c]));
  }

  // Bind Sync Callbacks
  function setupSyncHooks() {
    const sync = global.W2GSync;

    sync.on('status', (kind, label) => {
      els.syncStatusPill.className = `sync-status-pill ${kind}`;
      els.syncStatusText.textContent = label;
    });

    sync.on('peersChanged', (people) => {
      renderPeople(people);
    });

    sync.on('peerConnected', (peerId) => {
      showToast('Partner connected! 💛');
      // If we are sharing screen or playing media, bring partner right into sync
      if (global.W2GPlayer.localShareStream) {
        sync.startMediaCall('screen', global.W2GPlayer.localShareStream);
      }
      if (global.W2GChat.voiceStream) {
        sync.startMediaCall('voice', global.W2GChat.voiceStream);
      }
      if (state.isHost || global.W2GPlayer.currentMedia) {
        sync.sendTo(peerId, 'STATE_SYNC', {
          media: global.W2GPlayer.currentMedia,
          currentTime: global.W2GPlayer.getCurrentTime(),
          playing: global.W2GPlayer.isPlaying(),
          queue: state.queue,
          mood: state.mood
        });
      }
    });

    sync.on('remoteStream', (kind, stream) => {
      if (kind === 'voice') {
        global.W2GChat.attachRemoteVoiceStream(stream);
        showToast('Partner joined voice call 🎙️');
      } else {
        global.W2GPlayer.attachRemoteShareStream(stream);
        showToast('Watching partner’s shared screen! 🖥️');
      }
    });

    sync.on('remoteStreamEnded', (kind) => {
      if (kind === 'screen' && global.W2GPlayer.mode === 'screen') {
        global.W2GPlayer.showIdle();
        showToast('Partner stopped screen share.');
      }
    });

    sync.on('packet', (pkt) => {
      const p = pkt.payload || {};
      switch (pkt.type) {
        case 'MEDIA_LOAD':
          if (p.media) {
            playMediaItem(p.media, false, p.startTime || 0, p.autoPlay !== false);
          }
          break;
        case 'PLAYBACK':
          global.W2GPlayer.applyRemotePlayback(p.action, p.time, pkt.sentAt);
          break;
        case 'STATE_SYNC':
          if (p.mood) setMood(p.mood, false);
          if (Array.isArray(p.queue)) {
            state.queue = p.queue.filter((it) => global.W2GSafety.checkMediaItem(it).allowed);
            renderQueue();
          }
          if (p.media) {
            playMediaItem(p.media, false, p.currentTime || 0, Boolean(p.playing));
          }
          break;
        case 'QUEUE_SYNC':
          if (Array.isArray(p.queue)) {
            state.queue = p.queue.filter((it) => global.W2GSafety.checkMediaItem(it).allowed);
            renderQueue();
          }
          break;
        case 'SHARE_STOP':
          if (global.W2GPlayer.mode === 'screen') global.W2GPlayer.showIdle();
          break;
        case 'CHAT_TEXT':
          if (p.text && global.W2GSafety.checkQuery(p.text).allowed) {
            global.W2GChat.appendMessage({
              self: false,
              name: pkt.senderName,
              avatar: pkt.senderAvatar,
              kind: 'text',
              text: p.text
            });
          }
          break;
        case 'CHAT_STICKER':
          global.W2GChat.appendMessage({
            self: false,
            name: pkt.senderName,
            avatar: pkt.senderAvatar,
            kind: 'sticker',
            sticker: p.sticker
          });
          break;
        case 'VOICE_NOTE':
          if (p.audioData) {
            global.W2GChat.appendMessage({
              self: false,
              name: pkt.senderName,
              avatar: pkt.senderAvatar,
              kind: 'voice',
              audioData: p.audioData
            });
          }
          break;
        case 'REACTION':
          global.W2GChat.triggerReaction(p.emoji || '❤️', p.burst || '', false);
          break;
        case 'TYPING':
          global.W2GChat.showTyping(pkt.senderName);
          break;
        case 'NUDGE':
          global.W2GChat.receiveNudge(pkt.senderName);
          break;
        case 'MOOD_SET':
          if (p.mood) setMood(p.mood, false);
          break;
        case 'VOICE_CALL_STATE':
          if (p.active) {
            global.W2GSoundFX.playCallRing();
            showToast(`${pkt.senderName} started voice call — tap Phone icon to talk!`);
          }
          break;
        case 'SYNC_REQUEST':
          if (global.W2GPlayer.currentMedia) {
            sync.send('STATE_SYNC', {
              media: global.W2GPlayer.currentMedia,
              currentTime: global.W2GPlayer.getCurrentTime(),
              playing: global.W2GPlayer.isPlaying(),
              queue: state.queue,
              mood: state.mood
            });
          }
          break;
      }
    });
  }

  function setupPlayerHooks() {
    const player = global.W2GPlayer;

    player.on('localAction', (action, time) => {
      global.W2GSync.send('PLAYBACK', { action, time });
    });

    player.on('blocked', (reason) => showToast(reason, true));
    player.on('toast', (msg, warn) => showToast(msg, warn));

    player.on('shareStopped', () => {
      global.W2GSync.stopMediaCalls('screen');
      global.W2GSync.send('SHARE_STOP', {});
    });

    player.on('localStreamReady', (stream) => {
      global.W2GSync.startMediaCall('screen', stream);
    });

    player.on('mediaEnded', () => {
      if ((state.isHost || global.W2GSync.dataConns.size === 0) && state.queue.length > 0) {
        const next = state.queue.shift();
        renderQueue();
        global.W2GSync.send('QUEUE_SYNC', { queue: state.queue });
        playMediaItem(next, true, 0, true);
      }
    });
  }

  function bindUI() {
    // Initialize saved profile & mood
    els.nickInput.value = state.profile.name;
    const savedAvatarIdx = AVATARS.indexOf(state.profile.avatar);
    state.avatarIndex = savedAvatarIdx >= 0 ? savedAvatarIdx : 0;
    els.avatarCycleBtn.textContent = AVATARS[state.avatarIndex];
    setMood(state.mood, false);

    // Pre-fill room code if opened via ?room=CODE link
    const urlParams = new URLSearchParams(location.search);
    const paramRoom = urlParams.get('room');
    if (paramRoom) {
      const pr = paramRoom.toUpperCase();
      if (pr === PRIVATE_ROOM_CODE) {
        els.joinCodeInput.value = pr;
        els.lobbyHint.textContent = `Ready to join our private room — enter a nickname and tap Join!`;
      } else {
        els.lobbyHint.textContent = `That link is for a different room. This app has one private room — the code is ${PRIVATE_ROOM_CODE}.`;
      }
    }

    els.avatarCycleBtn.addEventListener('click', () => {
      state.avatarIndex = (state.avatarIndex + 1) % AVATARS.length;
      state.profile.avatar = AVATARS[state.avatarIndex];
      els.avatarCycleBtn.textContent = state.profile.avatar;
    });

    els.createRoomBtn.addEventListener('click', () => {
      enterRoom(PRIVATE_ROOM_CODE, true);
    });

    els.joinRoomBtn.addEventListener('click', () => {
      const code = parseRoomInput(els.joinCodeInput.value);
      if (!code || code.length < 3) {
        els.lobbyHint.textContent = 'Paste a valid room code or link.';
        return;
      }
      if (code !== PRIVATE_ROOM_CODE) {
        els.lobbyHint.textContent = `This app has one private room — the code is ${PRIVATE_ROOM_CODE}.`;
        return;
      }
      enterRoom(code, false);
    });

    els.joinCodeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        els.joinRoomBtn.click();
      }
    });

    // Mood pickers (both lobby and room)
    document.querySelectorAll('[data-mood-pick]').forEach((btn) => {
      btn.addEventListener('click', () => setMood(btn.dataset.moodPick, true));
    });

    // Room Header Actions
    els.roomCodePill.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(state.roomCode);
        showToast(`Room code ${state.roomCode} copied! 💛`);
      } catch {
        showToast(`Room code: ${state.roomCode}`);
      }
    });

    els.shareRoomBtn.addEventListener('click', async () => {
      const text = getShareText();
      if (navigator.share) {
        try {
          await navigator.share({
            title: 'Watch2Gather — Watch Together',
            text,
            url: getShareUrl()
          });
          return;
        } catch {}
      }
      try {
        await navigator.clipboard.writeText(text);
        showToast('Invite link copied to clipboard!');
      } catch {
        showToast(`Share code: ${state.roomCode}`);
      }
    });

    els.syncStatusPill.addEventListener('click', () => {
      global.W2GSync.reconnect();
      showToast('Refreshing P2P connection...');
    });

    els.cinemaLightsBtn.addEventListener('click', () => setCinemaLights(!state.lightsOff));
    els.lightsRestoreBtn.addEventListener('click', () => setCinemaLights(false));
    els.leaveRoomBtn.addEventListener('click', leaveRoom);

    // Source Bar & Stage Fallback Actions
    els.urlLoadForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = els.mediaUrlInput.value.trim();
      if (val) handleUrlSubmit(val);
    });

    els.quickSearchBtn.addEventListener('click', () => {
      switchTab('find');
      els.ytSearchInput.focus();
    });
    els.idleSearchBtn.addEventListener('click', () => {
      switchTab('find');
      els.ytSearchInput.focus();
    });

    els.screenShareBtn.addEventListener('click', launchScreenShare);
    els.idleShareBtn.addEventListener('click', launchScreenShare);
    els.fallbackShareBtn.addEventListener('click', launchScreenShare);
    els.rescueShareBtn.addEventListener('click', launchScreenShare);

    els.cameraShareBtn.addEventListener('click', launchCameraShare);
    els.cameraDismissBtn.addEventListener('click', () => global.W2GPlayer.showIdle());
    els.cameraFlipBtn.addEventListener('click', () => global.W2GPlayer.flipCameraShare());
    els.stopShareBtn.addEventListener('click', () => global.W2GPlayer.stopScreenShare(true));
    els.unmuteOverlay.addEventListener('click', () => global.W2GPlayer.unmuteStage());

    // Controls Under Stage
    els.ctrlPlayBtn.addEventListener('click', () => global.W2GPlayer.togglePlay());
    els.ctrlBackBtn.addEventListener('click', () => global.W2GPlayer.seekBy(-10));
    els.ctrlFwdBtn.addEventListener('click', () => global.W2GPlayer.seekBy(10));
    els.ctrlSeek.addEventListener('change', () => {
      const dur = global.W2GPlayer.getDuration();
      if (dur > 0) {
        const target = (Number(els.ctrlSeek.value) / 1000) * dur;
        global.W2GPlayer.seekTo(target, true);
      }
    });
    els.ctrlVolume.addEventListener('input', () => {
      global.W2GPlayer.setVolume(els.ctrlVolume.value);
    });
    els.ctrlMuteBtn.addEventListener('click', () => {
      const muted = global.W2GPlayer.toggleMute();
      els.ctrlMuteBtn.textContent = muted ? '🔇' : '🔊';
    });
    els.ctrlSyncBtn.addEventListener('click', () => {
      if (global.W2GPlayer.currentMedia) {
        global.W2GSync.send('STATE_SYNC', {
          media: global.W2GPlayer.currentMedia,
          currentTime: global.W2GPlayer.getCurrentTime(),
          playing: global.W2GPlayer.isPlaying(),
          queue: state.queue,
          mood: state.mood
        });
        showToast('Synced playback to partner! ⟳');
      } else {
        global.W2GSync.send('SYNC_REQUEST', {});
        showToast('Requested latest sync from partner...');
      }
    });
    els.ctrlFullscreenBtn.addEventListener('click', () => {
      const stage = document.getElementById('video-stage');
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      } else if (stage.requestFullscreen) {
        stage.requestFullscreen().catch(() => {});
      }
    });

    // Side Panel Tabs
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    els.peopleDetailList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pact]');
      if (!btn) return;
      if (btn.dataset.pact === 'invite') els.shareRoomBtn.click();
      else if (btn.dataset.pact === 'nudge') global.W2GChat.sendNudge();
    });

    // Queue Controls
    els.clearQueueBtn.addEventListener('click', () => {
      state.queue = [];
      renderQueue();
      global.W2GSync.send('QUEUE_SYNC', { queue: [] });
    });

    els.queueList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-qact]');
      if (!btn) return;
      const idx = Number(btn.dataset.qidx);
      const act = btn.dataset.qact;
      if (act === 'play' && state.queue[idx]) {
        const item = state.queue.splice(idx, 1)[0];
        renderQueue();
        global.W2GSync.send('QUEUE_SYNC', { queue: state.queue });
        playMediaItem(item, true, 0, true);
      } else if (act === 'del') {
        state.queue.splice(idx, 1);
        renderQueue();
        global.W2GSync.send('QUEUE_SYNC', { queue: state.queue });
      }
    });

    // YouTube / YT Music Search Pane
    document.querySelectorAll('[data-yt-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.ytMode = btn.dataset.ytMode;
        document.querySelectorAll('[data-yt-mode]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        runYouTubeSearch(els.ytSearchInput.value.trim());
      });
    });

    els.ytSearchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      runYouTubeSearch(els.ytSearchInput.value.trim());
    });

    els.ytResultsList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ract]');
      if (!btn) return;
      const list = els.ytResultsList._lastResults || [];
      const item = list[Number(btn.dataset.ridx)];
      if (!item) return;
      if (btn.dataset.ract === 'play') {
        playMediaItem(item, true, 0, true);
        if (window.innerWidth <= 959) switchTab('chat');
      } else if (btn.dataset.ract === 'queue') {
        addToQueue(item, true);
      }
    });

    global.W2GChat.onToast = showToast;
  }

  function registerSW() {
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    setupSyncHooks();
    setupPlayerHooks();
    bindUI();
    registerSW();
  });
})(window);
