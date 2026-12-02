/**
 * W2GSafety — Embed-Protection Registry only.
 * Per Ash's instruction on 2 Dec 2026: do NOT block 18+ / adult websites.
 * Let them be — adult links, searches and queue items are allowed like
 * any other website. No adult domain, TLD or term blocking here.
 */
(function (global) {
  'use strict';

  // Sites known to send X-Frame-Options: DENY / SAMEORIGIN or DRM blocks
  const EMBED_BLOCKED_HOSTS = [
    'netflix.com',
    'primevideo.com',
    'amazon.com',
    'amazon.in',
    'hotstar.com',
    'disneyplus.com',
    'hulu.com',
    'max.com',
    'hbomax.com',
    'tv.apple.com',
    'jiocinema.com',
    'sonyliv.com',
    'zee5.com',
    'crunchyroll.com',
    'peacocktv.com',
    'paramountplus.com',
    'instagram.com',
    'tiktok.com',
    'facebook.com',
    'twitch.tv',
    'mxplayer.in'
  ];

  function normalizeText(value) {
    return String(value || '').toLowerCase().trim();
  }

  // Adult blocking removed — always allowed.
  function containsBlockedTerm(text) {
    return false;
  }

  function checkUrl(rawUrl) {
    const input = normalizeText(rawUrl);
    if (!input) {
      return { allowed: false, reason: 'Empty URL.' };
    }

    let parsed;
    try {
      const withProto = /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : `https://${rawUrl.trim()}`;
      parsed = new URL(withProto);
    } catch {
      return { allowed: false, reason: 'Invalid website link.' };
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { allowed: false, reason: 'Only http/https video links are allowed.' };
    }

    return { allowed: true, url: parsed.toString(), host: parsed.hostname.toLowerCase() };
  }

  function checkQuery(query) {
    return { allowed: true };
  }

  function checkMediaItem(item) {
    if (!item) return { allowed: false, reason: 'Invalid media item.' };
    if (item.url) {
      return checkUrl(item.url);
    }
    return { allowed: true };
  }

  function isKnownEmbedBlocked(host) {
    const h = normalizeText(host).replace(/^www\./, '');
    return EMBED_BLOCKED_HOSTS.some((d) => h === d || h.endsWith(`.${d}`));
  }

  global.W2GSafety = {
    checkUrl,
    checkQuery,
    checkMediaItem,
    containsBlockedTerm,
    isKnownEmbedBlocked
  };
})(window);
