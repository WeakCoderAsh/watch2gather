/**
 * W2GYouTubeSearch — YouTube + YouTube Music Search & URL Resolver
 * Supports direct YT/YT Music URLs, multi-instance public search, and offline/curated fallback.
 */
(function (global) {
  'use strict';

  const PIPED_INSTANCES = [
    'https://pipedapi.kavin.rocks',
    'https://pipedapi.adminforge.de',
    'https://api.piped.private.coffee'
  ];

  const INVIDIOUS_INSTANCES = [
    'https://inv.nadeko.net',
    'https://invidious.nerdvpn.de',
    'https://yewtu.be'
  ];

  // Curated romantic / cozy / cinema picks for quick tap & fallback when mirrors are unreachable
  const CURATED_PICKS = {
    videos: [
      { videoId: 'jfKfPfyJRdk', title: 'lofi hip hop radio - beats to relax/study to', author: 'Lofi Girl', duration: 'LIVE' },
      { videoId: '5qap5aO4i9A', title: 'Chill Lofi Cinema Fireplace & Rain', author: 'Cozy Nights', duration: '3:42' },
      { videoId: 'LXb3EKWsInQ', title: 'COSTA RICA IN 4K 60fps HDR (Ultra HD)', author: 'Jacob + Katie Schwarz', duration: '5:14' },
      { videoId: '1La4QzGeaaQ', title: 'Peru in 8K HDR — Scenic Nature Film', author: 'Jacob + Katie Schwarz', duration: '5:38' },
      { videoId: 'ScMzIvxBSi4', title: 'Interstellar Main Theme — Cinema Experience', author: 'Soundtrack Stage', duration: '4:05' }
    ],
    music_songs: [
      { videoId: '450p7goxZqg', title: 'John Legend - All of Me (Official Video)', author: 'John Legend', duration: '5:08' },
      { videoId: '2Vv-BfVoq4g', title: 'Ed Sheeran - Perfect (Official Music Video)', author: 'Ed Sheeran', duration: '4:40' },
      { videoId: 'rtOvBOTyX00', title: 'Christina Perri - A Thousand Years', author: 'Christina Perri', duration: '4:48' },
      { videoId: 'LjhCEhWiKXk', title: 'Bruno Mars - Just The Way You Are', author: 'Bruno Mars', duration: '3:57' },
      { videoId: 'lp-EO5I60KA', title: 'Ed Sheeran - Thinking Out Loud', author: 'Ed Sheeran', duration: '4:57' }
    ]
  };

  function extractVideoId(rawUrl) {
    if (!rawUrl) return null;
    const str = String(rawUrl).trim();
    if (/^[a-zA-Z0-9_-]{11}$/.test(str)) return str;

    let url;
    try {
      url = new URL(/^https?:\/\//i.test(str) ? str : `https://${str}`);
    } catch {
      return null;
    }

    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const isYT =
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtu.be' ||
      host === 'youtube-nocookie.com';

    if (!isYT) return null;

    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    const vParam = url.searchParams.get('v');
    if (vParam && /^[a-zA-Z0-9_-]{11}$/.test(vParam)) return vParam;

    const parts = url.pathname.split('/').filter(Boolean);
    if ((parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') && parts[1]) {
      return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
    }

    return null;
  }

  function isMusicUrl(rawUrl) {
    return /music\.youtube\.com/i.test(String(rawUrl || ''));
  }

  function formatSeconds(sec) {
    const s = Number(sec);
    if (!Number.isFinite(s) || s <= 0) return 'LIVE';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = Math.floor(s % 60);
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    return `${m}:${String(rem).padStart(2, '0')}`;
  }

  async function fetchJsonWithTimeout(url, timeoutMs = 3400) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function normalizePipedItem(item, mode) {
    const rawUrl = item.url || '';
    const match = rawUrl.match(/v=([a-zA-Z0-9_-]{11})/);
    const videoId = match ? match[1] : null;
    if (!videoId) return null;
    return {
      type: mode === 'music_songs' ? 'ytmusic' : 'youtube',
      videoId,
      title: item.title || 'YouTube Video',
      author: item.uploaderName || item.uploader || 'YouTube',
      duration: formatSeconds(item.duration),
      thumb: item.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    };
  }

  function normalizeInvidiousItem(item, mode) {
    if (!item.videoId) return null;
    const thumbObj = Array.isArray(item.videoThumbnails) ? item.videoThumbnails[0] : null;
    return {
      type: mode === 'music_songs' ? 'ytmusic' : 'youtube',
      videoId: item.videoId,
      title: item.title || 'YouTube Video',
      author: item.author || 'YouTube',
      duration: formatSeconds(item.lengthSeconds),
      thumb: (thumbObj && thumbObj.url) || `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg`
    };
  }

  function filterSafeResults(list) {
    return list.filter((entry) => {
      if (!entry || !entry.videoId) return false;
      const check = global.W2GSafety.checkMediaItem({
        title: `${entry.title} ${entry.author}`,
        videoId: entry.videoId
      });
      return check.allowed;
    });
  }

  async function search(query, mode = 'videos') {
    const clean = String(query || '').trim();
    const safetyCheck = global.W2GSafety.checkQuery(clean);
    if (!safetyCheck.allowed) {
      throw new Error(safetyCheck.reason);
    }

    if (!clean) {
      return {
        results: getDefaultPicks(mode),
        source: 'picks'
      };
    }

    // If user pasted a direct YouTube/YT Music link inside the search box, resolve immediately
    const directId = extractVideoId(clean);
    if (directId) {
      const thumb = `https://i.ytimg.com/vi/${directId}/hqdefault.jpg`;
      let title = 'YouTube Video';
      let author = isMusicUrl(clean) ? 'YouTube Music' : 'YouTube';
      try {
        const meta = await fetchJsonWithTimeout(`https://noembed.com/embed?url=https://www.youtube.com/watch?v=${directId}`, 2500);
        if (meta && meta.title) title = meta.title;
        if (meta && meta.author_name) author = meta.author_name;
      } catch {
        // Use fallback title
      }
      const items = filterSafeResults([{
        type: isMusicUrl(clean) || mode === 'music_songs' ? 'ytmusic' : 'youtube',
        videoId: directId,
        title,
        author,
        duration: 'Direct',
        thumb
      }]);
      return { results: items, source: 'direct' };
    }

    const filter = mode === 'music_songs' ? 'music_songs' : 'videos';
    const searchQuery = mode === 'music_songs' ? `${clean} official audio` : clean;

    // 1) Try Piped API mirrors
    for (const base of PIPED_INSTANCES) {
      try {
        const data = await fetchJsonWithTimeout(`${base}/search?q=${encodeURIComponent(searchQuery)}&filter=${filter}`);
        const items = Array.isArray(data && data.items) ? data.items : [];
        const mapped = filterSafeResults(items.map((it) => normalizePipedItem(it, mode)).filter(Boolean));
        if (mapped.length > 0) {
          return { results: mapped.slice(0, 14), source: 'live' };
        }
      } catch {
        // Try next mirror
      }
    }

    // 2) Try Invidious API mirrors
    for (const base of INVIDIOUS_INSTANCES) {
      try {
        const data = await fetchJsonWithTimeout(`${base}/api/v1/search?q=${encodeURIComponent(searchQuery)}&type=video`);
        const items = Array.isArray(data) ? data : [];
        const mapped = filterSafeResults(items.map((it) => normalizeInvidiousItem(it, mode)).filter(Boolean));
        if (mapped.length > 0) {
          return { results: mapped.slice(0, 14), source: 'live' };
        }
      } catch {
        // Try next mirror
      }
    }

    // 3) Offline / Blocked-network graceful fallback using curated picks filtered by query
    const lower = clean.toLowerCase();
    const pool = [...getDefaultPicks(mode), ...getDefaultPicks(mode === 'videos' ? 'music_songs' : 'videos')];
    const matched = pool.filter((p) => p.title.toLowerCase().includes(lower) || p.author.toLowerCase().includes(lower));
    return {
      results: matched.length ? matched : getDefaultPicks(mode),
      source: 'fallback'
    };
  }

  function getDefaultPicks(mode = 'videos') {
    const arr = CURATED_PICKS[mode] || CURATED_PICKS.videos;
    return arr.map((it) => ({
      type: mode === 'music_songs' ? 'ytmusic' : 'youtube',
      videoId: it.videoId,
      title: it.title,
      author: it.author,
      duration: it.duration,
      thumb: `https://i.ytimg.com/vi/${it.videoId}/hqdefault.jpg`
    }));
  }

  global.W2GYouTubeSearch = {
    extractVideoId,
    isMusicUrl,
    search,
    getDefaultPicks
  };
})(window);
