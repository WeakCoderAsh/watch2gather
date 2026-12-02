/**
 * W2GChat — Live Chat, Typing Indicator, Emojis, Big Stickers,
 * Heart/Kiss Floating Bursts, Quick Phrases, Voice Notes, Voice Call & Nudge
 */
(function (global) {
  'use strict';

  const EMOJIS = [
    '❤️', '💕', '💋', '🥰', '😘', '😍', '🫶',
    '🦇', '✨', '🔥', '😂', '😭', '🥹', '🍿',
    '🎬', '🎵', '🥂', '🌹', '👑', '💫', '👏'
  ];

  const STICKERS = [
    { icon: '💘', label: 'Heart Arrow' },
    { icon: '💋', label: 'Big Kiss' },
    { icon: '🦇', label: 'Dark Knight' },
    { icon: '🌹', label: 'Rose For You' },
    { icon: '🍿', label: 'Movie Night' },
    { icon: '👑', label: 'My Queen/King' },
    { icon: '🫶', label: 'Love Hands' },
    { icon: '🫂', label: 'Warm Hug' }
  ];

  class ChatController {
    constructor() {
      this.typingHideTimer = null;
      this.lastTypingSent = 0;
      this.mediaRecorder = null;
      this.recordingChunks = [];
      this.isRecording = false;
      this.recordAutoStopTimer = null;
      this.voiceStream = null;
      this.isVoiceActive = false;
      this.isMicMuted = false;

      this.els = {
        messages: document.getElementById('chat-messages'),
        typingIndicator: document.getElementById('typing-indicator'),
        typingText: document.getElementById('typing-text'),
        chatForm: document.getElementById('chat-form'),
        chatInput: document.getElementById('chat-input'),
        emojiBtn: document.getElementById('emoji-toggle-btn'),
        stickerBtn: document.getElementById('sticker-toggle-btn'),
        emojiPopover: document.getElementById('emoji-popover'),
        stickerPopover: document.getElementById('sticker-popover'),
        voiceNoteBtn: document.getElementById('voice-note-btn'),
        floatingLayer: document.getElementById('floating-reactions'),
        voiceCallBtn: document.getElementById('voice-call-btn'),
        micMuteBtn: document.getElementById('mic-mute-btn'),
        remoteVoiceAudio: document.getElementById('remote-voice-audio'),
        nudgeBtn: document.getElementById('nudge-btn')
      };

      this.populatePopovers();
      this.bindEvents();
    }

    populatePopovers() {
      this.els.emojiPopover.innerHTML = EMOJIS.map(
        (e) => `<button type="button" class="pop-item" data-emoji="${e}">${e}</button>`
      ).join('');

      this.els.stickerPopover.innerHTML = STICKERS.map(
        (s) => `<button type="button" class="pop-item" data-sticker="${s.icon}" title="${s.label}">${s.icon}</button>`
      ).join('');
    }

    bindEvents() {
      this.els.chatForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const text = this.els.chatInput.value.trim();
        if (!text) return;
        this.sendTextMessage(text);
        this.els.chatInput.value = '';
        this.closePopovers();
      });

      this.els.chatInput.addEventListener('input', () => {
        const now = Date.now();
        if (now - this.lastTypingSent > 1200) {
          this.lastTypingSent = now;
          global.W2GSync.send('TYPING', {});
        }
      });

      this.els.emojiBtn.addEventListener('click', () => {
        this.els.stickerPopover.classList.add('hidden');
        this.els.emojiPopover.classList.toggle('hidden');
      });

      this.els.stickerBtn.addEventListener('click', () => {
        this.els.emojiPopover.classList.add('hidden');
        this.els.stickerPopover.classList.toggle('hidden');
      });

      this.els.emojiPopover.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-emoji]');
        if (!btn) return;
        this.els.chatInput.value += btn.dataset.emoji;
        this.els.chatInput.focus();
      });

      this.els.stickerPopover.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-sticker]');
        if (!btn) return;
        this.sendSticker(btn.dataset.sticker);
        this.closePopovers();
      });

      document.querySelectorAll('.q-phrase').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.sendTextMessage(btn.dataset.phrase);
        });
      });

      document.querySelectorAll('.react-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const emoji = btn.dataset.react;
          const burst = btn.dataset.burst || '';
          this.triggerReaction(emoji, burst, true);
        });
      });

      this.els.voiceNoteBtn.addEventListener('click', () => this.toggleVoiceNoteRecording());
      this.els.voiceCallBtn.addEventListener('click', () => this.toggleVoiceCall());
      this.els.micMuteBtn.addEventListener('click', () => this.toggleMicMute());
      this.els.nudgeBtn.addEventListener('click', () => this.sendNudge());
    }

    closePopovers() {
      this.els.emojiPopover.classList.add('hidden');
      this.els.stickerPopover.classList.add('hidden');
    }

    sendTextMessage(text) {
      const check = global.W2GSafety.checkQuery(text);
      if (!check.allowed) {
        this.onToast && this.onToast(check.reason, true);
        return;
      }
      const pkt = global.W2GSync.send('CHAT_TEXT', { text });
      this.appendMessage({
        self: true,
        name: pkt.senderName,
        avatar: pkt.senderAvatar,
        kind: 'text',
        text
      });
    }

    sendSticker(sticker) {
      const pkt = global.W2GSync.send('CHAT_STICKER', { sticker });
      this.appendMessage({
        self: true,
        name: pkt.senderName,
        avatar: pkt.senderAvatar,
        kind: 'sticker',
        sticker
      });
    }

    triggerReaction(emoji, burst = '', broadcast = true) {
      const count = burst === 'heart' || burst === 'kiss' ? 7 : 2;
      for (let i = 0; i < count; i++) {
        setTimeout(() => this.spawnFloatingEmoji(emoji), i * 85);
      }
      if (broadcast) {
        global.W2GSync.send('REACTION', { emoji, burst });
      }
    }

    spawnFloatingEmoji(emoji) {
      const span = document.createElement('span');
      span.className = 'float-particle';
      span.textContent = emoji;
      const left = 12 + Math.random() * 76;
      const sway = (Math.random() - 0.5) * 46;
      const dur = 2.0 + Math.random() * 1.1;
      span.style.left = `${left}%`;
      span.style.setProperty('--sway', `${sway.toFixed(1)}px`);
      span.style.setProperty('--dur', `${dur.toFixed(2)}s`);
      this.els.floatingLayer.appendChild(span);
      setTimeout(() => span.remove(), dur * 1000 + 120);
    }

    async toggleVoiceNoteRecording() {
      if (this.isRecording) {
        this.stopVoiceNoteRecording();
        return;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder !== 'function') {
        this.onToast && this.onToast('Voice notes unsupported in this browser.', true);
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.recordingChunks = [];
        const recorder = new MediaRecorder(stream);
        this.mediaRecorder = recorder;
        this.isRecording = true;
        this.els.voiceNoteBtn.classList.add('recording');

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) this.recordingChunks.push(ev.data);
        };

        recorder.onstop = () => {
          stream.getTracks().forEach((t) => t.stop());
          const blob = new Blob(this.recordingChunks, { type: recorder.mimeType || 'audio/webm' });
          if (blob.size > 0 && blob.size < 900000) {
            const reader = new FileReader();
            reader.onloadend = () => {
              const audioData = reader.result;
              const pkt = global.W2GSync.send('VOICE_NOTE', { audioData });
              this.appendMessage({
                self: true,
                name: pkt.senderName,
                avatar: pkt.senderAvatar,
                kind: 'voice',
                audioData
              });
            };
            reader.readAsDataURL(blob);
          } else if (blob.size >= 900000) {
            this.onToast && this.onToast('Voice note too long — keep under 15s.', true);
          }
        };

        recorder.start();
        this.onToast && this.onToast('Recording voice note... tap mic to send');
        this.recordAutoStopTimer = setTimeout(() => this.stopVoiceNoteRecording(), 14000);
      } catch {
        this.onToast && this.onToast('Microphone permission needed for voice notes.', true);
      }
    }

    stopVoiceNoteRecording() {
      clearTimeout(this.recordAutoStopTimer);
      this.isRecording = false;
      this.els.voiceNoteBtn.classList.remove('recording');
      if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
        this.mediaRecorder.stop();
      }
    }

    async toggleVoiceCall() {
      if (this.isVoiceActive) {
        this.endVoiceCall();
        return;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        this.onToast && this.onToast('Voice call unsupported on this browser.', true);
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.voiceStream = stream;
        this.isVoiceActive = true;
        this.isMicMuted = false;
        this.els.voiceCallBtn.classList.add('active');
        this.els.micMuteBtn.classList.remove('hidden');
        this.els.micMuteBtn.classList.remove('danger');

        global.W2GSync.startMediaCall('voice', stream);
        global.W2GSync.send('VOICE_CALL_STATE', { active: true });
        global.W2GSoundFX.playCallRing();
        this.onToast && this.onToast('In-room voice call live 🎙️');
      } catch {
        this.onToast && this.onToast('Mic access denied for voice call.', true);
      }
    }

    endVoiceCall() {
      this.isVoiceActive = false;
      this.isMicMuted = false;
      if (this.voiceStream) {
        this.voiceStream.getTracks().forEach((t) => t.stop());
        this.voiceStream = null;
      }
      global.W2GSync.stopMediaCalls('voice');
      global.W2GSync.send('VOICE_CALL_STATE', { active: false });
      this.els.voiceCallBtn.classList.remove('active');
      this.els.micMuteBtn.classList.add('hidden');
      this.els.remoteVoiceAudio.srcObject = null;
    }

    toggleMicMute() {
      if (!this.voiceStream) return;
      this.isMicMuted = !this.isMicMuted;
      this.voiceStream.getAudioTracks().forEach((t) => {
        t.enabled = !this.isMicMuted;
      });
      this.els.micMuteBtn.classList.toggle('danger', this.isMicMuted);
      this.onToast && this.onToast(this.isMicMuted ? 'Mic muted 🔇' : 'Mic live 🎙️');
    }

    attachRemoteVoiceStream(stream) {
      this.els.remoteVoiceAudio.srcObject = stream;
      this.els.remoteVoiceAudio.play().catch(() => {});
    }

    sendNudge() {
      global.W2GSync.send('NUDGE', {});
      global.W2GSoundFX.playNudge();
      this.onToast && this.onToast('Nudge sent! 💫');
    }

    receiveNudge(senderName) {
      document.body.classList.remove('nudge-shake');
      void document.body.offsetWidth;
      document.body.classList.add('nudge-shake');
      setTimeout(() => document.body.classList.remove('nudge-shake'), 650);

      if (typeof navigator.vibrate === 'function') {
        try { navigator.vibrate([120, 60, 120]); } catch {}
      }
      global.W2GSoundFX.playNudge();
      this.triggerReaction('💛', 'heart', false);
      this.appendSystem(`${senderName || 'Partner'} nudged you! 💫`);
      this.onToast && this.onToast(`${senderName || 'Partner'} nudged you! 💛`);
    }

    showTyping(name) {
      this.els.typingText.textContent = `${name || 'Partner'} is typing...`;
      this.els.typingIndicator.classList.remove('hidden');
      clearTimeout(this.typingHideTimer);
      this.typingHideTimer = setTimeout(() => {
        this.els.typingIndicator.classList.add('hidden');
      }, 2200);
    }

    appendSystem(text) {
      const div = document.createElement('div');
      div.className = 'chat-msg system';
      div.textContent = text;
      this.els.messages.appendChild(div);
      this.scrollToBottom();
    }

    appendMessage({ self, name, avatar, kind, text, sticker, audioData }) {
      const wrap = document.createElement('div');
      wrap.className = `chat-msg ${self ? 'self' : 'remote'}`;

      const meta = document.createElement('span');
      meta.className = 'msg-meta';
      meta.textContent = `${avatar || ''} ${name || (self ? 'You' : 'Partner')}`;
      wrap.appendChild(meta);

      if (kind === 'sticker') {
        const st = document.createElement('div');
        st.className = 'sticker-bubble';
        st.textContent = sticker;
        wrap.appendChild(st);
      } else if (kind === 'voice') {
        const bubble = document.createElement('div');
        bubble.className = 'msg-bubble';
        const audio = document.createElement('audio');
        audio.className = 'voice-note-audio';
        audio.controls = true;
        audio.src = audioData;
        bubble.appendChild(audio);
        wrap.appendChild(bubble);
      } else {
        const bubble = document.createElement('div');
        bubble.className = 'msg-bubble';
        bubble.textContent = text;
        wrap.appendChild(bubble);
      }

      this.els.messages.appendChild(wrap);
      this.scrollToBottom();
      if (!self) global.W2GSoundFX.playMessage();
    }

    scrollToBottom() {
      this.els.messages.scrollTop = this.els.messages.scrollHeight;
    }

    clear() {
      this.els.messages.innerHTML = '';
      this.els.typingIndicator.classList.add('hidden');
      this.endVoiceCall();
    }
  }

  global.W2GChat = new ChatController();
})(window);
