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
    fetchCaptions(msg.videoId).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e.message || e) }));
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
async function fetchCaptions(videoId) {
  if (typeof videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return { ok: false, error: 'Invalid video id.' };
  }
  const watchRes = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
    credentials: 'omit',
    headers: { 'Accept-Language': 'en-US,en;q=0.9' }
  });
  if (!watchRes.ok) return { ok: false, error: `YouTube watch page returned HTTP ${watchRes.status}.` };
  const html = await watchRes.text();
  const info = YST.extractWatchInfo(html);
  if (!info.clientVersion || !info.visitorData) {
    return {
      ok: false,
      error: `Could not read YouTube player config (${info.playability || 'unavailable'}). The video may be private, age-restricted, or YouTube changed its page.`
    };
  }
  const body = YST.buildPanelRequestBody(info, videoId, navigator.userAgent);
  const res = await fetch('https://www.youtube.com/youtubei/v1/get_panel?prettyPrint=false', {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'X-Youtube-Client-Name': '1',
      'X-Youtube-Client-Version': info.clientVersion,
      Origin: 'https://www.youtube.com',
      Referer: `https://www.youtube.com/watch?v=${videoId}`
    },
    body: await gzipJson(body)
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, error: `YouTube transcript request failed (HTTP ${res.status}).` };
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: 'YouTube returned an unreadable transcript response.' };
  }
  const segments = YST.parsePanelSegments(json);
  if (!segments.length) {
    return { ok: false, error: 'No transcript found for this video (captions may be disabled).' };
  }
  return { ok: true, title: info.title || '', sourceLang: info.sourceLang || '', segments };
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

  // Most recent OpenCode Go models accept >=128k output tokens; 64k leaves room for
  // reasoning models that think before answering, which the default model does.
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
