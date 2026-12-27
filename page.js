// MAIN-world bridge for content.js (isolated world):
// 1. Reads the page's YouTube client context for the transcript panel.
// 2. Builds timedtext URLs for a specific player caption track using the
//    proof-of-origin token (pot) that the player attaches to its own requests.
(function () {
  'use strict';

  var capturedTimedtext = [];
  function recordTimedtext(raw) {
    try {
      var u = new URL(String(raw), location.href);
      if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return;
      if (u.pathname !== '/api/timedtext') return;
      if (!u.searchParams.get('pot')) return;
      capturedTimedtext.push({ url: u.toString(), at: performance.now() });
      if (capturedTimedtext.length > 60) capturedTimedtext.shift();
    } catch {
      // Ignore malformed URLs from the page.
    }
  }

  function looksLikeTimedtext(value) {
    return typeof value === 'string' && value.indexOf('/api/timedtext') !== -1;
  }

  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      try {
        var url = typeof input === 'string' ? input : input && input.url;
        if (looksLikeTimedtext(url)) recordTimedtext(url);
      } catch {
        // Never break the page's fetch.
      }
      return origFetch.apply(this, arguments);
    };
  }

  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      if (looksLikeTimedtext(url)) this.__ystTimedtextUrl = url;
    } catch {
      // Ignore.
    }
    return origOpen.apply(this, arguments);
  };
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    try {
      if (this.__ystTimedtextUrl) recordTimedtext(this.__ystTimedtextUrl);
    } catch {
      // Ignore.
    }
    return origSend.apply(this, arguments);
  };

  function getClientContext() {
    try {
      var y = window.ytcfg;
      var ctx = y && typeof y.get === 'function' ? y.get('INNERTUBE_CONTEXT') : null;
      if (ctx && ctx.client) {
        var rawCold = y.get('RAW_COLD_CONFIG_GROUP');
        var configInfo = {
          appInstallData: y.get('SERIALIZED_CLIENT_CONFIG_DATA') || (ctx.client.configInfo && ctx.client.configInfo.appInstallData),
          coldConfigData: rawCold && rawCold.configData,
          coldHashData: y.get('SERIALIZED_COLD_HASH_DATA'),
          hotHashData: y.get('SERIALIZED_HOT_HASH_DATA')
        };
        return Object.assign({}, ctx.client, { configInfo });
      }
    } catch {
      return null;
    }
    return null;
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function currentVideoId() {
    try {
      return new URLSearchParams(location.search).get('v') || '';
    } catch {
      return '';
    }
  }

  function parseUrl(raw) {
    try {
      return new URL(raw);
    } catch {
      return null;
    }
  }

  function findCapturedPot(videoId, after) {
    for (var i = capturedTimedtext.length - 1; i >= 0; i--) {
      var rec = capturedTimedtext[i];
      if (typeof after === 'number' && rec.at < after) break;
      var u = parseUrl(rec.url);
      if (!u) continue;
      if (u.searchParams.get('v') !== videoId) continue;
      if (!u.searchParams.get('pot')) continue;
      return rec;
    }
    return null;
  }

  function findPlayer() {
    var p = document.getElementById('movie_player');
    if (!p) p = document.querySelector('.html5-video-player');
    if (p && typeof p.setOption === 'function' && typeof p.getPlayerResponse === 'function') return p;
    return null;
  }

  async function waitPlayer() {
    for (var i = 0; i < 50; i++) {
      var p = findPlayer();
      if (p) return p;
      await sleep(100);
    }
    return null;
  }

  function getPlayerTracks(player) {
    try {
      var pr = player.getPlayerResponse();
      var tr = pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer;
      return (tr && Array.isArray(tr.captionTracks) && tr.captionTracks) || [];
    } catch {
      return [];
    }
  }

  function findTrack(tracks, wanted) {
    var w = wanted || {};
    var wLang = String(w.languageCode || '').toLowerCase();
    var wKind = w.kind || '';
    var wVss = w.vssId || '';
    var byVss = tracks.find(function (t) {
      return wVss && t.vssId === wVss;
    });
    if (byVss) return byVss;
    var byLangKind = tracks.find(function (t) {
      return String(t.languageCode || '').toLowerCase() === wLang && (t.kind || '') === wKind;
    });
    if (byLangKind) return byLangKind;
    return (
      tracks.find(function (t) {
        return String(t.languageCode || '').toLowerCase() === wLang;
      }) || null
    );
  }

  function trackOption(t) {
    var lang = t.languageCode || '';
    var kind = t.kind || '';
    return {
      languageCode: lang,
      kind: kind,
      vss_id: t.vssId || (kind === 'asr' ? 'a.' : '.') + lang,
      name: (t.name && (t.name.simpleText || (t.name.runs && t.name.runs.map(function (r) { return r.text || ''; }).join('')))) || ''
    };
  }

  async function triggerAnyCaptionToken(player, videoId) {
    var candidates = [];
    try {
      var cur = player.getOption('captions', 'track');
      if (cur && cur.languageCode) {
        candidates.push({ languageCode: cur.languageCode, kind: cur.kind || '', vssId: cur.vss_id || '' });
      }
    } catch {
      // Ignore.
    }
    var playerTracks = getPlayerTracks(player);
    for (var i = 0; i < playerTracks.length && candidates.length < 4; i++) {
      var t = playerTracks[i];
      if (!t || !t.languageCode) continue;
      var dup = candidates.some(function (c) {
        return c.languageCode === t.languageCode && (c.kind || '') === (t.kind || '');
      });
      if (!dup) candidates.push(t);
    }
    try {
      player.setOption('captions', 'track', {});
    } catch {
      // Ignore.
    }
    await sleep(120);
    for (var c = 0; c < candidates.length; c++) {
      var started = performance.now();
      try {
        player.setOption('captions', 'track', trackOption(candidates[c]));
      } catch {
        // Try the next track.
      }
      for (var j = 0; j < 26; j++) {
        await sleep(120);
        var rec = findCapturedPot(videoId, started - 50);
        if (rec) {
          try {
            player.setOption('captions', 'track', {});
          } catch {
            // Ignore.
          }
          return rec;
        }
      }
    }
    try {
      player.setOption('captions', 'track', {});
    } catch {
      // Ignore.
    }
    return null;
  }

  async function captureCaptionTrack(track) {
    if (!track || !track.languageCode) throw new Error('No caption track was specified.');
    var videoId = currentVideoId();
    var player = await waitPlayer();
    if (!player) throw new Error('The YouTube player is not ready yet. Reload the page and try again.');
    var playerTracks = getPlayerTracks(player);
    var target = findTrack(playerTracks, track);
    if (!target || !target.baseUrl) {
      throw new Error('That caption track is not offered by the YouTube player.');
    }

    // The pot token is per-video, not per-track: capture any caption request
    // the player made, or trigger one, then reuse it on the chosen track's URL.
    var tokenRec = findCapturedPot(videoId);
    if (!tokenRec) tokenRec = await triggerAnyCaptionToken(player, videoId);
    if (!tokenRec) {
      throw new Error('Could not get a caption token from the player. Start the video (or close any ad) and try again.');
    }

    var tokenU = parseUrl(tokenRec.url);
    var u = parseUrl(target.baseUrl);
    if (!tokenU || !u) throw new Error('Could not build the caption request.');
    u.searchParams.set('fmt', 'json3');
    u.searchParams.set('potc', '1');
    u.searchParams.set('pot', tokenU.searchParams.get('pot'));
    var clientParams = ['c', 'cver', 'cplayer', 'cos', 'cosver', 'cplatform', 'cbrand', 'cbr', 'cbrver', 'xorb', 'xobt', 'xovt', 'key'];
    for (var i = 0; i < clientParams.length; i++) {
      var key = clientParams[i];
      if (tokenU.searchParams.get(key) && !u.searchParams.get(key)) u.searchParams.set(key, tokenU.searchParams.get(key));
    }
    u.searchParams.delete('tlang');
    u.searchParams.set('lang', target.languageCode || track.languageCode);
    if ((target.kind || track.kind) === 'asr') u.searchParams.set('kind', 'asr');
    else u.searchParams.delete('kind');
    return u.toString();
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'yst:get-context' && data.id) {
      window.postMessage({ type: 'yst:context', id: data.id, client: getClientContext() }, '*');
      return;
    }

    if (data.type === 'yst:capture-caption' && data.id) {
      captureCaptionTrack(data.track).then(
        function (url) {
          window.postMessage({ type: 'yst:caption-url', id: data.id, ok: true, url: url }, '*');
        },
        function (err) {
          window.postMessage(
            { type: 'yst:caption-url', id: data.id, ok: false, error: String((err && err.message) || err) },
            '*'
          );
        }
      );
    }
  });
})();
