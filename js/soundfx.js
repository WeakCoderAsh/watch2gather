/**
 * W2GSoundFX — Synthesized Web Audio FX (Nudge chime, chat pop, call ring)
 * Zero external audio assets required.
 */
(function (global) {
  'use strict';

  let ctx = null;

  function getCtx() {
    if (!ctx) {
      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (AudioCtx) ctx = new AudioCtx();
    }
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  function tone(freq, duration, type, gainVal, delay = 0) {
    const c = getCtx();
    if (!c) return;
    const now = c.currentTime + delay;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  function playNudge() {
    tone(587.33, 0.14, 'triangle', 0.12, 0);
    tone(880, 0.22, 'sine', 0.14, 0.09);
    tone(1174.66, 0.26, 'sine', 0.1, 0.19);
  }

  function playMessage() {
    tone(740, 0.09, 'sine', 0.06, 0);
    tone(987.77, 0.11, 'sine', 0.05, 0.06);
  }

  function playCallRing() {
    tone(659.25, 0.18, 'sine', 0.09, 0);
    tone(830.61, 0.24, 'sine', 0.09, 0.16);
  }

  global.W2GSoundFX = {
    playNudge,
    playMessage,
    playCallRing
  };
})(window);
