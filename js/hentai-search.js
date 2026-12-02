/**
 * W2GHentaiSearch — Hentai City search for Watch2Gather.
 * Searches https://www.hentaicity.com like YouTube search: type a query,
 * get thumbnails + titles, tap Play to watch together on the big stage.
 *
 * How it works:
 *  - In the Android APK, search goes through the app's own proxy
 *    (/api/hentai-search) built into MainActivity, which fetches the
 *    site's search page and returns parsed JSON. No CORS problem there.
 *  - On the plain website, a direct fetch is blocked by the site's CORS
 *    policy, so search falls back to opening the site's search page in
 *    the iframe stage, where you can browse and tap videos yourself.
 * Adult content is allowed here, per Ash's instruction (2 Dec 2026).
 */
(function (global) {
  'use strict';

  function toMedia(item) {
    return {
      type: 'iframe',
      url: item.embedUrl,
      embedUrl: item.embedUrl,
      host: 'hentaicity.com',
      title: item.title,
      author: 'Hentai City',
      duration: item.duration || '',
      thumb: item.thumb || ''
    };
  }

  async function search(query) {
    const clean = String(query || '').trim();
    // Empty query = show the site's latest releases, like YouTube's
    // default picks — never an empty list.
    const q = clean || '';

    // 1) APK proxy (same origin, no CORS issue)
    try {
      const res = await fetch(`/api/hentai-search?q=${encodeURIComponent(q)}`);
      if (res.ok) {
        const data = await res.json();
        const items = Array.isArray(data && data.results) ? data.results : [];
        return { results: items.map(toMedia), source: 'live' };
      }
    } catch (e) {
      // Not in the APK (or proxy failed) — fall through to the iframe way.
    }

    // 2) Website fallback: open the site's own search page on the stage.
    // The user can browse every result there and tap a video to play it.
    const searchUrl = clean
      ? `https://www.hentaicity.com/search/video/${encodeURIComponent(clean)}`
      : 'https://www.hentaicity.com/';
    return {
      results: [{
        type: 'iframe',
        url: searchUrl,
        embedUrl: searchUrl,
        host: 'hentaicity.com',
        title: `Browse Hentai City results for "${clean}"`,
        author: 'Hentai City',
        duration: '',
        thumb: ''
      }],
      source: 'browse'
    };
  }

  global.W2GHentaiSearch = { search };
})(window);
