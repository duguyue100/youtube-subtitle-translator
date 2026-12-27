// Service worker: fetches YouTube transcripts and proxies LLM calls to OpenCode.
importScripts('lib.js');

const GO_BASE = 'https://opencode.ai/inference/go';
const PAYG_BASE = 'https://opencode.ai/inference';
const DEFAULT_MODEL = 'deepseek-v4.1-flash';
let workingBase = -1; // 0 = Go, 1 = pay-as-you-go; remembered until the worker restarts

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type === 'yst:ping') {
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'yst:captions') {
    fetchCaptions(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (msg.type === 'yst:tracks') {
    fetchTrackList(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (msg.type === 'yst:chat') {
    const tabId = sender && sender.tab ? sender.tab.id : null;
    chat(msg, tabId).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  return false;
});

async function gzipJson(obj) {
  const stream = new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

function cleanError(json, text) {
  return (
    (json && json.error && typeof json.error === 'object' && json.error.message) ||
    (json && typeof json.error === 'string' && json.error) ||
    (json && json.message) ||
    String(text || '').slice(0, 200)
  );
}

// shortcut: only YouTube's get_panel transcript endpoint; if YouTube changes it,
// fall back to hooking the player's timedtext request from the page.
async function fetchWatchPage(videoId) {
  const watchRes = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
    credentials: 'omit',
    headers: { 'Accept-Language': 'en-US,en;q=0.9' }
  });
  if (!watchRes.ok) throw new Error(`YouTube watch page returned HTTP ${watchRes.status}.`);
  const html = await watchRes.text();
  const info = YST.extractWatchInfo(html);
  if (!info.clientVersion || !info.visitorData) {
    throw new Error(
      `Could not read YouTube player config (${info.playability || 'unavailable'}). The video may be private, age-restricted, or YouTube changed its page.`
    );
  }
  return info;
}

// Prefer the page's own YouTube client context (it includes configInfo, which makes
// get_panel return the language/track menu). Fall back to a minimal client.
function resolveClient(info, client, videoId) {
  if (client && typeof client === 'object' && client.clientVersion && client.visitorData) {
    // Force English UI strings so track titles match the titles from the watch HTML.
    return { ...client, hl: 'en' };
  }
  return YST.buildPanelRequestBody(info, videoId, navigator.userAgent).context.client;
}

async function postPanel(client, videoId, payload) {
  const res = await fetch('https://www.youtube.com/youtubei/v1/get_panel?prettyPrint=false', {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'X-Youtube-Client-Name': '1',
      'X-Youtube-Client-Version': client.clientVersion,
      Origin: 'https://www.youtube.com',
      Referer: `https://www.youtube.com/watch?v=${videoId}`
    },
    body: await gzipJson({ context: { client }, ...payload })
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, error: `YouTube transcript request failed (HTTP ${res.status}).` };
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: 'YouTube returned an unreadable transcript response.' };
  }
  return { ok: true, json };
}

function sameLanguage(a, b) {
  const x = String(a || '').toLowerCase();
  const y = String(b || '').toLowerCase();
  return !!x && !!y && (x === y || x.split('-')[0] === y.split('-')[0]);
}

// All selectable source tracks: the player's caption tracks (manual/ASR, every
// exposed language), plus any extras only listed by the transcript panel menu.
function availableTrackTitles(info, languages) {
  const out = [];
  for (const t of info.tracks || []) {
    if (t.title && !out.includes(t.title)) out.push(t.title);
  }
  for (const l of languages || []) {
    if (l.title && !out.includes(l.title)) out.push(l.title);
  }
  return out;
}

// Auto = manual/creator track for the video's original language if one exists,
// otherwise the video's default transcript track.
function autoTrackTitle(info, languages) {
  const titles = availableTrackTitles(info, languages);
  if (!titles.length) return '';
  const titleSet = new Set(titles);
  const tracks = info.tracks || [];
  const manual = tracks.find((t) => t.kind !== 'asr' && sameLanguage(t.languageCode, info.sourceLang) && titleSet.has(t.title));
  if (manual) return manual.title;
  const def = tracks.find((t) => t.isDefault && titleSet.has(t.title)) || tracks.find((t) => t.title === info.defaultTrackTitle && titleSet.has(t.title));
  if (def) return def.title;
  const langName = YST.languageName(info.sourceLang);
  const byMenuName = (languages || []).find((l) => (l.title === langName || l.title.startsWith(langName + ' (')) && !/auto-generated/i.test(l.title));
  if (byMenuName) return byMenuName.title;
  const playerManualLang = tracks.find((t) => t.kind !== 'asr' && sameLanguage(t.languageCode, info.sourceLang) && titleSet.has(t.title));
  if (playerManualLang) return playerManualLang.title;
  const anyManual = tracks.find((t) => t.kind !== 'asr' && titleSet.has(t.title));
  if (anyManual) return anyManual.title;
  const byLang = tracks.find((t) => sameLanguage(t.languageCode, info.sourceLang) && titleSet.has(t.title));
  if (byLang) return byLang.title;
  const byPrefix = titles.find((t) => t === langName || t.startsWith(langName + ' (') || t.startsWith(langName + ' -'));
  return byPrefix || titles[0];
}

async function fetchTrackList(msg) {
  const videoId = msg.videoId;
  if (typeof videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) return { ok: false, error: 'Invalid video id.' };
  try {
    const info = await fetchWatchPage(videoId);
    let languages = [];
    // The player's captionTracks list is complete and reliable; get_panel's
    // transcript language menu is A/B-tested and often missing. Keep it only
    // as a fallback/extra source when the player exposes no tracks.
    if (!info.tracks.length) {
      const client = resolveClient(info, msg.client, videoId);
      const init = await postPanel(client, videoId, { panelId: 'PAmodern_transcript_view', params: YST.encodePanelParams(videoId) });
      if (init.ok) languages = YST.parseTranscriptLanguages(init.json);
    }
    return {
      ok: true,
      title: info.title || '',
      sourceLang: info.sourceLang || '',
      tracks: availableTrackTitles(info, languages),
      autoTitle: autoTrackTitle(info, languages)
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function validateTimedtextUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || !/(^|\.)youtube\.com$/i.test(u.hostname)) return null;
    if (u.pathname !== '/api/timedtext' || !u.searchParams.get('pot')) return null;
    // Never ask timedtext for an auto-translated stream; we want the actual track.
    u.searchParams.delete('tlang');
    u.searchParams.set('fmt', 'json3');
    return u.toString();
  } catch {
    return null;
  }
}

async function fetchCapturedCaptions(msg) {
  const url = validateTimedtextUrl(msg.capturedUrl);
  if (!url) return { ok: false, error: 'YouTube gave an invalid caption URL.' };
  const res = await fetch(url, {
    credentials: 'omit',
    headers: { 'Accept-Language': 'en-US,en;q=0.9' }
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, error: `YouTube caption request failed (HTTP ${res.status}).` };
  if (!text) {
    return { ok: false, error: 'YouTube returned an empty caption response. Start the video (or close any ad) and try again.' };
  }
  const segments = YST.parseJson3Captions(text);
  if (!segments.length) return { ok: false, error: 'No transcript found for that caption track.' };
  const meta = msg.capturedMeta && typeof msg.capturedMeta === 'object' ? msg.capturedMeta : {};
  const track = msg.capturedTrack && typeof msg.capturedTrack === 'object' ? msg.capturedTrack : {};
  return {
    ok: true,
    title: typeof meta.title === 'string' ? meta.title : '',
    sourceLang: (track.languageCode || (typeof meta.sourceLang === 'string' ? meta.sourceLang : '')) || '',
    sourceTitle: track.title || (typeof msg.source === 'string' ? msg.source : ''),
    tracks: Array.isArray(meta.tracks) ? meta.tracks : [],
    autoTitle: typeof meta.autoTitle === 'string' ? meta.autoTitle : '',
    segments
  };
}

async function fetchCaptions(msg) {
  const videoId = msg.videoId;
  if (typeof videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) return { ok: false, error: 'Invalid video id.' };
  const source = typeof msg.source === 'string' && msg.source ? msg.source : 'auto';
  try {
    if (msg.capturedUrl) return await fetchCapturedCaptions(msg);
    const info = await fetchWatchPage(videoId);
    const client = resolveClient(info, msg.client, videoId);
    const init = await postPanel(client, videoId, { panelId: 'PAmodern_transcript_view', params: YST.encodePanelParams(videoId) });
    if (!init.ok) return { ok: false, error: init.error };
    const languages = YST.parseTranscriptLanguages(init.json);
    const autoTitle = autoTrackTitle(info, languages);
    const trackTitles = availableTrackTitles(info, languages);
    const menuByTitle = new Map(languages.map((l) => [l.title, l]));
    const playerByTitle = new Map((info.tracks || []).map((t) => [t.title, t]));
    const fetchByMenu = async (title) => {
      const lang = menuByTitle.get(title);
      if (!lang) return null;
      const r = await postPanel(client, videoId, { continuation: lang.continuation });
      if (!r.ok) return null;
      const segs = YST.parsePanelSegments(r.json);
      return segs.length ? segs : null;
    };

    const resolveTrack = async (title) => {
      if (!title) return null;
      if (menuByTitle.has(title)) {
        const segs = await fetchByMenu(title);
        if (segs) return { segments: segs, chosenTitle: title, track: playerByTitle.get(title) || null };
      }
      const track = playerByTitle.get(title) || null;
      if (track) {
        if (title === info.defaultTrackTitle) {
          const segs = YST.parsePanelSegments(init.json);
          if (segs.length) return { segments: segs, chosenTitle: title, track };
        }
        return { needsPlayer: true, track };
      }
      return null;
    };

    if (source === 'auto') {
      const targetTitle = autoTitle || info.defaultTrackTitle || '';
      let resolved = targetTitle ? await resolveTrack(targetTitle) : null;
      if (resolved && resolved.needsPlayer) {
        return {
          ok: false,
          code: 'player',
          error: 'This caption track needs to be read from the YouTube player.',
          title: info.title || '',
          sourceLang: info.sourceLang || '',
          tracks: trackTitles,
          autoTitle,
          track: {
            title: resolved.track.title,
            languageCode: resolved.track.languageCode || '',
            kind: resolved.track.kind || '',
            vssId: resolved.track.vssId || ''
          }
        };
      }
      if (!resolved) {
        const segs = YST.parsePanelSegments(init.json);
        if (segs.length) {
          resolved = {
            segments: segs,
            chosenTitle: targetTitle || info.defaultTrackTitle || '',
            track: playerByTitle.get(targetTitle) || null
          };
        }
      }
      if (!resolved || !resolved.segments || !resolved.segments.length) {
        return { ok: false, error: 'No transcript found for this video (captions may be disabled).' };
      }
      const chosenTitle = resolved.chosenTitle || targetTitle;
      const chosenTrack = resolved.track || playerByTitle.get(chosenTitle) || null;
      return {
        ok: true,
        title: info.title || '',
        sourceLang: (chosenTrack && chosenTrack.languageCode) || info.sourceLang || '',
        sourceTitle: chosenTitle,
        tracks: trackTitles,
        autoTitle,
        segments: resolved.segments
      };
    }

    if (!trackTitles.includes(source) && !playerByTitle.has(source) && !menuByTitle.has(source)) {
      return { ok: false, error: `Source track "${source}" isn't available for this video. Pick another source subtitle track.` };
    }
    const resolved = await resolveTrack(source);
    if (!resolved) {
      return { ok: false, error: `Source track "${source}" isn't available for this video. Pick another source subtitle track.` };
    }
    if (resolved.needsPlayer) {
      return {
        ok: false,
        code: 'player',
        error: 'This caption track needs to be read from the YouTube player.',
        title: info.title || '',
        sourceLang: info.sourceLang || '',
        tracks: trackTitles,
        autoTitle,
        track: {
          title: resolved.track.title,
          languageCode: resolved.track.languageCode || '',
          kind: resolved.track.kind || '',
          vssId: resolved.track.vssId || ''
        }
      };
    }
    const chosenTrack = resolved.track || playerByTitle.get(source) || null;
    return {
      ok: true,
      title: info.title || '',
      sourceLang: (chosenTrack && chosenTrack.languageCode) || info.sourceLang || '',
      sourceTitle: resolved.chosenTitle || source,
      tracks: trackTitles,
      autoTitle,
      segments: resolved.segments
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function interpretJsonResponse(status, json, text) {
  if (status < 200 || status >= 300) {
    return { ok: false, status, error: `HTTP ${status}: ${cleanError(json, text) || 'request failed'}` };
  }
  if (!json) return { ok: false, status, error: 'API returned unreadable JSON.' };
  const choice = json.choices && json.choices[0];
  const content = choice && choice.message && choice.message.content;
  if (choice && choice.finish_reason === 'length') {
    return { ok: false, status, error: 'Model output was truncated (finish_reason=length). Try a model with a larger output limit or a video with shorter captions.' };
  }
  if (typeof content !== 'string' || !content.trim()) {
    return { ok: false, status, error: 'Model returned an empty response.' };
  }
  return { ok: true, status, content, usage: json.usage || null };
}

function sendProgress(tabId, requestId, data) {
  if (!tabId || !requestId) return;
  try {
    chrome.tabs.sendMessage(tabId, { type: 'yst:progress', requestId, ...data }, () => void chrome.runtime.lastError);
  } catch {
    // The tab went away; nothing to update.
  }
}

// Streams the chat completion so the panel can show live progress. Falls back to
// parsing a plain JSON body if the server answers without SSE.
async function requestOnce(base, apiKey, body, sessionId, onProgress) {
  let res;
  try {
    res = await fetch(`${base}/openai/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'x-opencode-session': sessionId || 'ses_yst'
      },
      body
    });
  } catch (e) {
    return { ok: false, status: 502, error: `Network error: ${(e && e.message) || e}` };
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.ok) {
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // plain text error
    }
    return interpretJsonResponse(res.status, json, text);
  }
  if (!contentType.includes('text/event-stream') || !res.body) {
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // unreadable body
    }
    return interpretJsonResponse(res.status, json, text);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let finish = null;
  let usage = null;
  let streamError = null;
  let sawReasoning = false;
  let lastGot = -1;
  let lastSentAt = 0;

  const handleLine = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    if (json.error) {
      streamError = (json.error && json.error.message) || (typeof json.error === 'string' ? json.error : 'stream error');
      return;
    }
    if (json.usage) usage = json.usage;
    const choice = json.choices && json.choices[0];
    if (!choice) return;
    const delta = choice.delta || {};
    const now = Date.now();
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
    } else if (!content && (delta.reasoning_content || delta.reasoning)) {
      if (onProgress && !sawReasoning) {
        sawReasoning = true;
        onProgress({ phase: 'reasoning' });
      }
    }
    if (choice.finish_reason) finish = choice.finish_reason;
    if (content && onProgress) {
      const got = YST.countJsonItems(content);
      if (got !== lastGot || now - lastSentAt > 800) {
        lastGot = got;
        lastSentAt = now;
        onProgress({ phase: 'content', got });
      }
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    }
    buf += decoder.decode();
    if (buf.trim()) handleLine(buf.trim().replace(/\r$/, ''));
  } catch (e) {
    return { ok: false, status: 502, error: `Stream interrupted: ${(e && e.message) || e}` };
  }
  if (streamError) return { ok: false, status: 502, error: streamError };
  if (finish === 'length') {
    return { ok: false, status: 200, error: 'Model output was truncated (finish_reason=length). Try a model with a larger output limit or a video with shorter captions.' };
  }
  if (!content.trim()) return { ok: false, status: 200, error: 'Model returned an empty response.' };
  return { ok: true, status: res.status, content, usage };
}

async function withRetry(base, apiKey, body, sessionId, onProgress) {
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    last = await requestOnce(base, apiKey, body, sessionId, onProgress);
    if (last.ok || !(last.status === 429 || last.status >= 500) || attempt === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return last;
}

async function chat(msg, tabId) {
  const st = await chrome.storage.local.get(['apiKey', 'model']);
  const apiKey = String(st.apiKey || '').trim();
  const model = String(st.model || DEFAULT_MODEL).trim();
  if (!apiKey) return { ok: false, error: 'Enter your OpenCode API key first.' };
  if (!model) return { ok: false, error: 'Enter a model ID first.' };
  if (!Array.isArray(msg.messages) || !msg.messages.length) return { ok: false, error: 'No messages to send.' };

  // OpenCode Go models accept at least 64k output tokens (Hy4.1 flash is capped at
  // 65536; 64k leaves room for reasoning models that think before answering).
  const body = JSON.stringify({
    model,
    messages: msg.messages,
    max_tokens: 64000,
    stream: true,
    stream_options: { include_usage: true }
  });
  const onProgress = (p) => sendProgress(tabId, msg.requestId, p);
  const bases = [GO_BASE, PAYG_BASE];
  const order = workingBase >= 0 ? [workingBase, 1 - workingBase] : [0, 1];
  let last = { ok: false, error: 'API request failed.' };

  for (const idx of order) {
    const r = await withRetry(bases[idx], apiKey, body, msg.sessionId, onProgress);
    if (r.ok) {
      workingBase = idx;
      return { ok: true, content: r.content, usage: r.usage };
    }
    last = r;
    // A Go key fails on the Go endpoint with 403 when there is no Go subscription,
    // and pay-as-you-go-only models may return 400/404 there; try the other base then.
    const mayRetryOther = idx === 0 && (r.status === 403 || r.status === 400 || r.status === 404);
    if (!mayRetryOther) break;
  }
  return { ok: false, error: last.error || 'API request failed.' };
}
