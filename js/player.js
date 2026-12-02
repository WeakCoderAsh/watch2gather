/**
 * W2GPlayer — Unified Cinema Stage Controller
 * Handles:
 *  1) Official YouTube IFrame API (YT + YT Music) with synced play/pause/seek
 *  2) Direct HTML5 Video (.mp4 / .webm / .ogg / stream) with synced play/pause/seek
 *  3) Any Website Embed (iframe) + automatic Embed-Blocked Fallback (Open Tab + Screen Share)
 *  4) Screen Share (Desktop Chrome/Edge/Firefox) + Mobile Camera Share Fallback
 */
(function (global) {
  'use strict';

  const DIRECT_VIDEO_EXT = /\.(mp4|webm|ogg|mov|m4v)(\?.*)?$/i;

  class MediaStage {
    constructor() {
      this.ytPlayer = null;
      this.ytReady = false;
      this.ytApiPromise = null;
      this.hls = null; // hls.js instance for .m3u8 streams (desktop browsers)
      this.currentMedia = null;
      this.mode = 'idle'; // 'idle' | 'youtube' | 'video' | 'iframe' | 'screen' | 'fallback'
      this.isRemoteApplying = false;
      this.localShareStream = null;
      this.cameraFacing = 'environment';
      this.isCameraShare = false;
      this.progressTimer = null;
      this.callbacks = {};

      this.els = {
        stage: document.getElementById('video-stage'),
        ytHost: document.getElementById('yt-player-host'),
        nativeVideo: document.getElementById('native-video'),
        webIframe: document.getElementById('web-iframe'),
        idleCard: document.getElementById('stage-idle'),
        embedFallback: document.getElementById('embed-fallback'),
        fallbackDomain: document.getElementById('fallback-domain'),
        fallbackOpenTab: document.getElementById('fallback-open-tab'),
        mobileFallback: document.getElementById('mobile-share-fallback'),
        rescueBar: document.getElementById('iframe-rescue-bar'),
        rescueOpenLink: document.getElementById('rescue-open-link'),
        unmuteOverlay: document.getElementById('unmute-overlay'),
        badge: document.getElementById('stage-source-badge'),
        stopShareBtn: document.getElementById('stop-share-btn'),
        cameraFlipBtn: document.getElementById('camera-flip-btn'),
        seekInput: document.getElementById('ctrl-seek'),
        timeReadout: document.getElementById('ctrl-time'),
        iconPlay: document.getElementById('icon-play'),
        iconPause: document.getElementById('icon-pause'),
        nowPlayingLabel: document.getElementById('now-playing-label')
      };

      this.bindNativeVideoEvents();
      this.startProgressLoop();
    }

    on(event, fn) {
      this.callbacks[event] = fn;
    }

    emit(event, ...args) {
      if (typeof this.callbacks[event] === 'function') {
        this.callbacks[event](...args);
      }
    }

    ensureYouTubeAPI() {
      if (this.ytApiPromise) return this.ytApiPromise;
      this.ytApiPromise = new Promise((resolve) => {
        if (global.YT && typeof global.YT.Player === 'function') {
          resolve(global.YT);
          return;
        }
        const prev = global.onYouTubeIframeAPIReady;
        global.onYouTubeIframeAPIReady = () => {
          if (typeof prev === 'function') prev();
          resolve(global.YT);
        };
        // Safety poll in case API already loaded
        const poll = setInterval(() => {
          if (global.YT && typeof global.YT.Player === 'function') {
            clearInterval(poll);
            resolve(global.YT);
          }
        }, 250);
      });
      return this.ytApiPromise;
    }

    hideAllLayers() {
      this.els.ytHost.classList.add('hidden');
      this.els.nativeVideo.classList.add('hidden');
      this.els.webIframe.classList.add('hidden');
      this.els.idleCard.classList.add('hidden');
      this.els.embedFallback.classList.add('hidden');
      this.els.mobileFallback.classList.add('hidden');
      this.els.rescueBar.classList.add('hidden');
      this.els.unmuteOverlay.classList.add('hidden');
      this.els.stopShareBtn.classList.add('hidden');
      this.els.cameraFlipBtn.classList.add('hidden');
    }

    stopCurrentStreams(notifyPartner = false) {
      if (this.hls) { try { this.hls.destroy(); } catch {} this.hls = null; }
      if (this.embedFrame) {
        try { this.embedFrame.remove(); } catch {}
        this.embedFrame = null;
        this.embedFallbackId = null;
        this.embedPlaying = false;
      }
      if (this.ytPlayer && this.ytReady) {
        try { this.ytPlayer.pauseVideo(); } catch {}
      }
      if (!this.els.nativeVideo.paused) {
        try { this.els.nativeVideo.pause(); } catch {}
      }
      this.els.nativeVideo.srcObject = null;
      this.els.nativeVideo.removeAttribute('src');
      this.els.webIframe.src = 'about:blank';

      if (this.localShareStream) {
        this.localShareStream.getTracks().forEach((t) => t.stop());
        this.localShareStream = null;
        this.isCameraShare = false;
        if (notifyPartner) this.emit('shareStopped');
      }
    }

    resolveUrl(rawUrl) {
      // Embed-code support: paste a full <iframe ... src="..."> code and
      // the player extracts the src URL and plays it, like a normal link.
      if (typeof rawUrl === 'string' && rawUrl.includes('<iframe')) {
        const m = rawUrl.match(/src\s*=\s*["']([^"']+)["']/i);
        if (!m) return { error: 'No video URL found in that embed code.' };
        rawUrl = m[1];
      }
      const check = global.W2GSafety.checkUrl(rawUrl);
      if (!check.allowed) {
        return { error: check.reason };
      }

      const ytId = global.W2GYouTubeSearch.extractVideoId(check.url);
      if (ytId) {
        const isMusic = global.W2GYouTubeSearch.isMusicUrl(check.url);
        return {
          media: {
            type: isMusic ? 'ytmusic' : 'youtube',
            videoId: ytId,
            url: check.url,
            title: isMusic ? 'YouTube Music Track' : 'YouTube Video'
          }
        };
      }

      // Direct video file
      if (DIRECT_VIDEO_EXT.test(check.url)) {
        return {
          media: {
            type: 'video',
            url: check.url,
            title: check.url.split('/').pop().split('?')[0] || 'Direct Video'
          }
        };
      }

      // Vimeo / Dailymotion / Google Drive smart embed transforms
      let embedUrl = check.url;
      let forceBlocked = global.W2GSafety.isKnownEmbedBlocked(check.host);

      if (check.host.includes('vimeo.com')) {
        const m = check.url.match(/vimeo\.com\/(?:video\/)?(\d+)/);
        if (m) embedUrl = `https://player.vimeo.com/video/${m[1]}?autoplay=1`;
      } else if (check.host.includes('dailymotion.com')) {
        const m = check.url.match(/video\/([a-zA-Z0-9]+)/);
        if (m) embedUrl = `https://www.dailymotion.com/embed/video/${m[1]}?autoplay=1`;
      } else if (check.host.includes('drive.google.com')) {
        embedUrl = check.url.replace(/\/view(\?.*)?$/, '/preview');
      }

      return {
        media: {
          type: forceBlocked ? 'embed_blocked' : 'iframe',
          url: check.url,
          embedUrl,
          host: check.host.replace(/^www\./, ''),
          title: check.host.replace(/^www\./, '')
        }
      };
    }

    async loadMedia(media, options = {}) {
      const { fromRemote = false, startTime = 0, autoPlay = true } = options;
      const safety = global.W2GSafety.checkMediaItem(media);
      if (!safety.allowed) {
        this.emit('blocked', safety.reason);
        return false;
      }

      this.stopCurrentStreams(false);
      this.hideAllLayers();
      this.currentMedia = media;
      this.els.nowPlayingLabel.textContent = media.title || 'Playing together';

      if (media.type === 'youtube' || media.type === 'ytmusic') {
        this.mode = 'youtube';
        this.els.ytHost.classList.remove('hidden');
        this.setBadge(media.type === 'ytmusic' ? 'YT MUSIC' : 'YOUTUBE');
        await this.loadYouTube(media.videoId, startTime, autoPlay, fromRemote);
        return true;
      }

      if (media.type === 'video') {
        this.mode = 'video';
        this.els.nativeVideo.classList.remove('hidden');
        this.els.nativeVideo.muted = false;
        this.setBadge('VIDEO');
        this.playHlsOrDirect(media.url, startTime, autoPlay);
        return true;
      }

      if (media.type === 'embed_blocked') {
        this.mode = 'fallback';
        this.els.embedFallback.classList.remove('hidden');
        this.els.fallbackDomain.textContent = `${media.host || 'This site'} blocks embedding`;
        this.els.fallbackOpenTab.href = media.url;
        this.setBadge('SHARE TAB');
        return true;
      }

      if (media.type === 'iframe') {
        // Shared direct stream from the host (sent through the room when
        // the host played it): play it straight away — no proxy needed on
        // this device, so a partner on the plain website can watch too.
        // The URL is signed and valid ~2h; the host re-shares a fresh one
        // every time they tap Play.
        if (media.streamUrl) {
          this.mode = 'video';
          this.els.nativeVideo.classList.remove('hidden');
          this.els.nativeVideo.muted = false;
          this.currentMedia = media;
          this.els.nowPlayingLabel.textContent = media.title || 'Hentai City';
          this.setBadge('HENTAI CITY');
          // If this shared link turns out dead (e.g. expired), fall back
          // to resolving a fresh one through the proxy / iframe below.
          let fellBack = false;
          const fallback = () => {
            if (fellBack) return;
            fellBack = true;
            const m = media.embedUrl || media.url || '';
            const hc = m.match(/hentaicity\.com\/embed\/([A-Za-z0-9]{11})/);
            if (hc) {
              media.streamUrl = '';
              this.loadHentaiDirect(hc[1], startTime, autoPlay, media);
            }
          };
          this.els.nativeVideo.addEventListener('error', fallback, { once: true });
          this.playHlsOrDirect(media.streamUrl, startTime, autoPlay);
          return true;
        }
        // Hentai City: the site's own embed page depends on a JW Player
        // library that returns 403 on some networks, so the player sticks
        // on "Loading the player...". Skip that embed entirely when we
        // can: fetch the real HLS stream from the app's proxy and play
        // it directly in the native video element (synced, with seek).
        // If the proxy is not there (plain website), fall back to the
        // iframe embed as before.
        const embedUrl = media.embedUrl || media.url || '';
        const hcMatch = embedUrl.match(/hentaicity\.com\/embed\/([A-Za-z0-9]{11})/);
        if (hcMatch) {
          const ok = await this.loadHentaiDirect(hcMatch[1], startTime, autoPlay, media);
          if (ok) return true;
        }
        this.mode = 'iframe';
        this.els.webIframe.classList.remove('hidden');
        this.els.rescueBar.classList.remove('hidden');
        this.els.rescueOpenLink.href = media.url;
        this.els.webIframe.src = media.embedUrl || media.url;
        this.setBadge('WEB STAGE');
        return true;
      }

      return false;
    }

    // Play a .m3u8 HLS stream in the native <video>: Android/iOS play it
    // natively; desktop Chrome needs hls.js. Plain .mp4 etc. just set src.
    playHlsOrDirect(url, startTime = 0, autoPlay = true) {
      const v = this.els.nativeVideo;
      if (this.hls) { try { this.hls.destroy(); } catch {} this.hls = null; }
      const isHls = /\.m3u8(\?|$)/i.test(url || '');
      const applyStart = () => {
        if (startTime > 0) { try { v.currentTime = startTime; } catch {} }
        if (autoPlay) this.safePlayVideo(v);
        // If the video is still paused a moment later (autoplay blocked),
        // show the tap-to-play button so one tap starts it.
        setTimeout(() => {
          try {
            if (!v.paused) return;
            if (v.readyState >= 1) this.els.unmuteOverlay.classList.remove('hidden');
          } catch {}
        }, 1500);
      };
      // In the Android app, force the native player: Android plays HLS
      // natively without MSE/CORS involved, and it is the path that has
      // proven to work on real phones. hls.js stays for desktop browsers.
      const isApk = typeof location !== 'undefined' && location.hostname === 'watch2gather.local';
      if (isHls && global.Hls && global.Hls.isSupported() && !isApk) {
        const hls = new global.Hls({ maxBufferLength: 30 });
        this.hls = hls;
        hls.loadSource(url);
        hls.attachMedia(v);
        hls.on(global.Hls.Events.MANIFEST_PARSED, applyStart);
        v.addEventListener('loadedmetadata', applyStart, { once: true });
      } else {
        v.src = url;
        v.addEventListener('loadedmetadata', applyStart, { once: true });
        // If metadata is already there, play right away.
        if (v.readyState >= 1) applyStart();
      }
    }

    // Hentai City direct stream: ask the APK proxy for the fresh signed
    // HLS URL from the embed page, then play it natively. Returns false
    // when the proxy is unavailable, so the caller can fall back to iframe.
    async loadHentaiDirect(videoId, startTime = 0, autoPlay = true, media = null) {
      try {
        const res = await fetch(`/api/hentai-stream?id=${encodeURIComponent(videoId)}`);
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || !data.streamUrl) return false;
        // Attach the resolved stream URL to the media object, so it rides
        // along in the MEDIA_LOAD / STATE_SYNC packets — the partner then
        // plays it directly without needing the proxy on their device.
        if (media) media.streamUrl = data.streamUrl;
        this.mode = 'video';
        this.els.nativeVideo.classList.remove('hidden');
        this.els.nativeVideo.muted = false;
        this.currentMedia = media || { type: 'video', url: data.streamUrl, title: 'Hentai City' };
        this.els.nowPlayingLabel.textContent = (media && media.title) || 'Hentai City';
        this.setBadge('HENTAI CITY');
        this.playHlsOrDirect(data.streamUrl, startTime, autoPlay);
        return true;
      } catch {
        return false;
      }
    }

    async loadYouTube(videoId, startTime = 0, autoPlay = true, fromRemote = false) {
      const YT = await this.ensureYouTubeAPI();
      this.isRemoteApplying = fromRemote;

      if (!this.ytPlayer) {
        const container = document.createElement('div');
        container.id = 'yt-iframe-inner';
        this.els.ytHost.innerHTML = '';
        this.els.ytHost.appendChild(container);

        await new Promise((resolve) => {
          this.ytPlayer = new YT.Player('yt-iframe-inner', {
            videoId,
            host: 'https://www.youtube-nocookie.com',
            playerVars: {
              autoplay: autoPlay ? 1 : 0,
              controls: 0,
              modestbranding: 1,
              rel: 0,
              playsinline: 1,
              enablejsapi: 1,
              // FIX for YouTube Error 153: the page origin must match the
              // origin sent to YouTube. In v1.1 I wrongly sent
              // origin 'https://www.youtube.com' — YouTube rejects that
              // because it is not the page's origin. Now the APK serves the
              // page from https://watch2gather.local, so location.origin
              // IS a real https origin — send that.
              origin: location.origin
            },
            events: {
              onReady: () => {
                this.ytReady = true;
                this.setVolume(Number(document.getElementById('ctrl-volume').value || 85));
                if (startTime > 0) this.ytPlayer.seekTo(startTime, true);
                if (autoPlay) this.ytPlayer.playVideo();
                resolve();
              },
              onStateChange: (ev) => this.handleYTStateChange(ev),
              onError: (ev) => {
                // Error 101 / 150 = embedding disabled by owner,
                // Error 153 = player configuration error (bad origin / file://).
                // Don't leave a dead error screen: fall back to a plain
                // nocookie embed iframe, which plays the same video.
                this.loadYouTubeEmbedFallback(videoId, startTime, autoPlay);
                resolve();
              }
            }
          });
        });
      } else if (this.ytReady) {
        if (autoPlay) {
          this.ytPlayer.loadVideoById({ videoId, startSeconds: startTime || 0 });
        } else {
          this.ytPlayer.cueVideoById({ videoId, startSeconds: startTime || 0 });
        }
      }

      setTimeout(() => {
        this.isRemoteApplying = false;
      }, 650);
    }

    // Plain nocookie embed fallback for Error 101 / 150 / 153.
    // Used when the IFrame API player is rejected (e.g. file:// origin in
    // the old APK, or the owner disabled API embedding). The video still
    // plays with its own controls, instead of a dead "Error 153" screen.
    loadYouTubeEmbedFallback(videoId, startTime = 0, autoPlay = true) {
      try { if (this.ytPlayer && this.ytPlayer.destroy) this.ytPlayer.destroy(); } catch {}
      this.ytPlayer = null;
      this.ytReady = false;
      this.embedFallbackId = videoId;
      const start = Math.max(0, Math.floor(startTime || 0));
      const src = `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=${autoPlay ? 1 : 0}&playsinline=1&rel=0&modestbranding=1&start=${start}&enablejsapi=1&origin=${encodeURIComponent(location.origin)}`;
      this.els.ytHost.innerHTML = '';
      const frame = document.createElement('iframe');
      frame.id = 'yt-iframe-inner';
      frame.src = src;
      frame.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
      frame.allowFullscreen = true;
      frame.style.width = '100%';
      frame.style.height = '100%';
      frame.style.border = '0';
      this.els.ytHost.appendChild(frame);
      this.embedFrame = frame;
      this.emit('toast', 'YouTube API blocked this video here — playing it via embed instead.');
    }

    handleYTStateChange(ev) {
      const YT = global.YT;
      if (!YT) return;
      if (ev.data === YT.PlayerState.PLAYING) {
        this.updatePlayIcon(true);
        if (!this.isRemoteApplying) {
          this.emit('localAction', 'PLAY', this.getCurrentTime());
        }
      } else if (ev.data === YT.PlayerState.PAUSED) {
        this.updatePlayIcon(false);
        if (!this.isRemoteApplying) {
          this.emit('localAction', 'PAUSE', this.getCurrentTime());
        }
      } else if (ev.data === YT.PlayerState.ENDED) {
        this.updatePlayIcon(false);
        this.emit('mediaEnded');
      }
    }

    bindNativeVideoEvents() {
      const v = this.els.nativeVideo;
      v.addEventListener('play', () => {
        this.updatePlayIcon(true);
        if (!this.isRemoteApplying && this.mode === 'video') {
          this.emit('localAction', 'PLAY', v.currentTime || 0);
        }
      });
      v.addEventListener('pause', () => {
        this.updatePlayIcon(false);
        if (!this.isRemoteApplying && this.mode === 'video') {
          this.emit('localAction', 'PAUSE', v.currentTime || 0);
        }
      });
      v.addEventListener('ended', () => {
        this.updatePlayIcon(false);
        if (this.mode === 'video') this.emit('mediaEnded');
      });
    }

    safePlayVideo(videoEl) {
      const p = videoEl.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          // Mobile autoplay blocked with audio: start muted + show tap-to-unmute button
          videoEl.muted = true;
          this.els.unmuteOverlay.classList.remove('hidden');
          videoEl.play().catch(() => {});
        });
      }
    }

    // Screen Share (Desktop) or Mobile Camera Share Fallback
    async startScreenShare() {
      const isMobileUA = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
      const canDisplayMedia = Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');

      if (!canDisplayMedia) {
        this.showMobileShareFallback();
        return null;
      }

      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: { cursor: 'always' },
          audio: true
        });
        this.attachLocalShareStream(stream, false);
        return stream;
      } catch (err) {
        if (isMobileUA || (err && (err.name === 'NotSupportedError' || err.name === 'TypeError'))) {
          this.showMobileShareFallback();
        } else {
          this.emit('toast', 'Screen share cancelled.');
        }
        return null;
      }
    }

    async startCameraShare() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        this.emit('toast', 'Camera API unavailable on this browser.', true);
        return null;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: this.cameraFacing },
          audio: true
        });
        this.attachLocalShareStream(stream, true);
        return stream;
      } catch {
        this.emit('toast', 'Camera permission denied.', true);
        return null;
      }
    }

    async flipCameraShare() {
      this.cameraFacing = this.cameraFacing === 'environment' ? 'user' : 'environment';
      if (this.isCameraShare) {
        this.stopCurrentStreams(false);
        const stream = await this.startCameraShare();
        if (stream) this.emit('localStreamReady', stream);
      }
    }

    attachLocalShareStream(stream, isCamera) {
      this.stopCurrentStreams(false);
      this.hideAllLayers();
      this.mode = 'screen';
      this.isCameraShare = isCamera;
      this.localShareStream = stream;

      const v = this.els.nativeVideo;
      v.classList.remove('hidden');
      v.muted = true; // Prevent host audio echo
      v.srcObject = stream;
      v.play().catch(() => {});

      this.setBadge(isCamera ? 'CAMERA SHARE' : 'SCREEN SHARE');
      this.els.stopShareBtn.classList.remove('hidden');
      if (isCamera) this.els.cameraFlipBtn.classList.remove('hidden');
      this.els.nowPlayingLabel.textContent = isCamera ? 'Live Camera Share' : 'Live Screen Share';

      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.onended = () => {
          this.stopScreenShare(true);
        };
      }
    }

    stopScreenShare(notifyPartner = true) {
      this.stopCurrentStreams(notifyPartner);
      this.showIdle();
    }

    attachRemoteShareStream(stream) {
      this.stopCurrentStreams(false);
      this.hideAllLayers();
      this.mode = 'screen';
      const v = this.els.nativeVideo;
      v.classList.remove('hidden');
      v.muted = false;
      v.srcObject = stream;
      this.safePlayVideo(v);
      this.setBadge('PARTNER SCREEN');
      this.els.nowPlayingLabel.textContent = 'Partner is sharing live';
    }

    showMobileShareFallback() {
      this.hideAllLayers();
      this.els.mobileFallback.classList.remove('hidden');
      this.setBadge('MOBILE NOTE');
    }

    showIdle() {
      this.hideAllLayers();
      this.mode = 'idle';
      this.currentMedia = null;
      this.els.idleCard.classList.remove('hidden');
      this.els.badge.classList.add('hidden');
      this.els.nowPlayingLabel.textContent = 'Nothing playing';
      this.updatePlayIcon(false);
      this.els.seekInput.value = 0;
      this.els.timeReadout.textContent = '0:00 / 0:00';
    }

    setBadge(label) {
      this.els.badge.textContent = label;
      this.els.badge.classList.remove('hidden');
    }

    togglePlay() {
      if (this.embedFrame && this.embedFrame.contentWindow) {
        const playing = this.embedPlaying !== false;
        this.embedFrame.contentWindow.postMessage(JSON.stringify({ event: 'command', func: playing ? 'pauseVideo' : 'playVideo', args: [] }), '*');
        this.embedPlaying = !playing;
        this.updatePlayIcon(!playing);
        return;
      }
      if (this.mode === 'youtube' && this.ytPlayer && this.ytReady) {
        const state = this.ytPlayer.getPlayerState();
        if (state === 1) this.ytPlayer.pauseVideo();
        else this.ytPlayer.playVideo();
      } else if (this.mode === 'video') {
        const v = this.els.nativeVideo;
        if (v.paused) this.safePlayVideo(v);
        else v.pause();
      }
    }

    seekTo(seconds, broadcast = true) {
      const target = Math.max(0, Number(seconds) || 0);
      if (this.embedFrame && this.embedFrame.contentWindow) {
        this.embedFrame.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'seekTo', args: [target, true] }), '*');
        this.embedFrame.contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'playVideo', args: [] }), '*');
        this.embedPlaying = true;
        this.updatePlayIcon(true);
      } else if (this.mode === 'youtube' && this.ytPlayer && this.ytReady) {
        this.ytPlayer.seekTo(target, true);
      } else if (this.mode === 'video') {
        this.els.nativeVideo.currentTime = target;
      }
      if (broadcast) {
        this.emit('localAction', 'SEEK', target);
      }
    }

    seekBy(delta) {
      this.seekTo(this.getCurrentTime() + delta, true);
    }

    applyRemotePlayback(action, time, sentAt) {
      const latency = sentAt ? Math.max(0, (Date.now() - sentAt) / 1000) : 0;
      const targetTime = action === 'PLAY' ? Number(time || 0) + Math.min(latency, 2) : Number(time || 0);

      this.isRemoteApplying = true;
      const current = this.getCurrentTime();

      if (this.mode === 'youtube' && this.ytPlayer && this.ytReady) {
        if (Math.abs(current - targetTime) > 1.3 || action === 'SEEK') {
          this.ytPlayer.seekTo(targetTime, true);
        }
        if (action === 'PLAY') {
          this.ytPlayer.playVideo();
          this.updatePlayIcon(true);
        } else if (action === 'PAUSE') {
          this.ytPlayer.pauseVideo();
          this.updatePlayIcon(false);
        }
      } else if (this.mode === 'video') {
        const v = this.els.nativeVideo;
        if (Math.abs((v.currentTime || 0) - targetTime) > 1.3 || action === 'SEEK') {
          v.currentTime = targetTime;
        }
        if (action === 'PLAY') {
          this.safePlayVideo(v);
          this.updatePlayIcon(true);
        } else if (action === 'PAUSE') {
          v.pause();
          this.updatePlayIcon(false);
        }
      }

      setTimeout(() => {
        this.isRemoteApplying = false;
      }, 650);
    }

    getCurrentTime() {
      if (this.mode === 'youtube' && this.ytPlayer && this.ytReady) {
        try { return this.ytPlayer.getCurrentTime() || 0; } catch { return 0; }
      }
      if (this.mode === 'video') return this.els.nativeVideo.currentTime || 0;
      return 0;
    }

    getDuration() {
      if (this.mode === 'youtube' && this.ytPlayer && this.ytReady) {
        try { return this.ytPlayer.getDuration() || 0; } catch { return 0; }
      }
      if (this.mode === 'video') return this.els.nativeVideo.duration || 0;
      return 0;
    }

    isPlaying() {
      if (this.mode === 'youtube' && this.ytPlayer && this.ytReady) {
        try { return this.ytPlayer.getPlayerState() === 1; } catch { return false; }
      }
      if (this.mode === 'video') return !this.els.nativeVideo.paused;
      return false;
    }

    setVolume(val) {
      const v = Math.max(0, Math.min(100, Number(val)));
      if (this.ytPlayer && this.ytReady) {
        try {
          this.ytPlayer.setVolume(v);
          if (v > 0 && this.ytPlayer.isMuted()) this.ytPlayer.unMute();
        } catch {}
      }
      this.els.nativeVideo.volume = v / 100;
    }

    toggleMute() {
      if (this.mode === 'youtube' && this.ytPlayer && this.ytReady) {
        if (this.ytPlayer.isMuted()) {
          this.ytPlayer.unMute();
          return false;
        }
        this.ytPlayer.mute();
        return true;
      }
      this.els.nativeVideo.muted = !this.els.nativeVideo.muted;
      return this.els.nativeVideo.muted;
    }

    unmuteStage() {
      this.els.nativeVideo.muted = false;
      if (this.ytPlayer && this.ytReady) {
        try { this.ytPlayer.unMute(); } catch {}
      }
      this.els.unmuteOverlay.classList.add('hidden');
      // The overlay also serves as tap-to-play when autoplay was blocked:
      // a user tap is a gesture, so play() succeeds where it failed before.
      try { this.safePlayVideo(this.els.nativeVideo); } catch {}
    }

    updatePlayIcon(playing) {
      this.els.iconPlay.classList.toggle('hidden', playing);
      this.els.iconPause.classList.toggle('hidden', !playing);
    }

    formatTime(sec) {
      if (!Number.isFinite(sec) || sec < 0) return '0:00';
      const m = Math.floor(sec / 60);
      const s = Math.floor(sec % 60);
      return `${m}:${String(s).padStart(2, '0')}`;
    }

    startProgressLoop() {
      clearInterval(this.progressTimer);
      this.progressTimer = setInterval(() => {
        if (this.mode !== 'youtube' && this.mode !== 'video') return;
        const cur = this.getCurrentTime();
        const dur = this.getDuration();
        if (dur > 0) {
          this.els.seekInput.value = Math.round((cur / dur) * 1000);
          this.els.timeReadout.textContent = `${this.formatTime(cur)} / ${this.formatTime(dur)}`;
        }
      }, 450);
    }
  }

  global.W2GPlayer = new MediaStage();
})(window);
