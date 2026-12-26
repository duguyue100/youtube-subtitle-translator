// Content script: panel UI, translation pipeline, subtitle overlay.
(() => {
  'use strict';

  const {
    TARGETS,
    CHUNK_CHARS,
    chunkSegments,
    buildTranslateMessages,
    buildReviewMessages,
    buildRevisionMessages,
    parseTranslation,
    languageName,
    cueEnd,
    findCueIndex
  } = globalThis.YST;

  const DEFAULT_MODEL = 'deepseek-v4.1-flash';
  const MODEL_HINTS = [
    'deepseek-v4.1-flash',
    'hy4-flash',
    'muse-ember-1.1',
    'deepseek-v4-pro',
    'glm-5.3',
    'glm-5.4',
    'kimi-k3.1-pro',
    'qwen3.8-max',
    'minimax-m4',
    'gpt-5.6-luna',
    'gemini-4-argon',
    'claude-haiku-5-5',
    'glm-5.3-fast'
  ];

  const sessionId =
    'ses_' +
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

  const transcripts = new Map(); // videoId -> { title, sourceLang, segments }
  const results = new Map(); // videoId -> Map(target -> { lines })
  let currentVideoId = null;
  let runToken = 0;
  let running = false;
  let overlayVisible = true;
  let lastCueKey = '';
  let lastNativeOffKey = '';

  let shadow = null;
  let overlayHost = null;
  let overlayEl = null;
  let overlayTextEl = null;

  const PANEL_CSS = `
    :host { all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;
      font-family: Roboto, Arial, sans-serif; font-size: 13px; line-height: 1.4; color: #f1f1f1; }
    * { box-sizing: border-box; }
    button, input, select, textarea { font: inherit; }
    #yst-fab { position: absolute; right: 16px; bottom: 16px; pointer-events: auto; cursor: pointer;
      height: 38px; padding: 0 12px; border: 1px solid #555; border-radius: 19px; background: #212121;
      color: #fff; font-weight: 600; box-shadow: 0 4px 14px rgba(0,0,0,.45); }
    #yst-fab:hover { background: #303030; }
    #yst-panel { position: absolute; right: 16px; bottom: 64px; pointer-events: auto; width: 330px;
      max-width: calc(100vw - 32px); max-height: calc(100vh - 88px); overflow-y: auto;
      background: #1f1f23; color: #f1f1f1; border: 1px solid #3a3a42; border-radius: 10px;
      padding: 12px; box-shadow: 0 8px 30px rgba(0,0,0,.55); display: flex; flex-direction: column; gap: 9px; }
    #yst-panel[hidden], #yst-revise[hidden] { display: none; }
    header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    header strong { font-size: 14px; }
    #yst-close { cursor: pointer; background: transparent; border: 0; color: #aaa; font-size: 15px; padding: 2px 6px; border-radius: 4px; }
    #yst-close:hover { background: #333; color: #fff; }
    label { display: flex; flex-direction: column; gap: 3px; color: #bdbdc6; font-size: 12px; }
    input, select, textarea { width: 100%; background: #121214; color: #f1f1f1; border: 1px solid #44444f;
      border-radius: 6px; padding: 6px 8px; outline: none; font-size: 13px; }
    input[type="range"] { padding: 0; border: 0; background: transparent; accent-color: #3b6df6; }
    input:focus, select:focus, textarea:focus { border-color: #7aa2ff; }
    .yst-label-row { display: flex; justify-content: space-between; align-items: center; }
    textarea { resize: vertical; min-height: 46px; }
    button.yst-btn { cursor: pointer; border-radius: 6px; padding: 8px 10px; border: 1px solid #44444f;
      background: #2c2c33; color: #f1f1f1; font-weight: 600; }
    button.yst-btn:hover:not(:disabled) { background: #383841; }
    button.yst-primary { background: #3b6df6; border-color: #3b6df6; color: #fff; }
    button.yst-primary:hover:not(:disabled) { background: #2f5ce0; }
    button:disabled { opacity: .45; cursor: default; }
    #yst-revise { display: flex; flex-direction: column; gap: 6px; border-top: 1px solid #33333a; padding-top: 9px; }
    .yst-muted { color: #a2a2ad; font-size: 12px; word-break: break-word; }
    .yst-small { font-size: 11px; }
    #yst-stages { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
    #yst-stages[hidden] { display: none; }
    #yst-stages li { display: flex; gap: 7px; align-items: flex-start; color: #8f8f9a; font-size: 12px; }
    #yst-stages li .yst-mark { flex: 0 0 12px; text-align: center; }
    #yst-stages li[data-state="active"] { color: #f1f1f1; }
    #yst-stages li[data-state="active"] .yst-mark { color: #7aa2ff; }
    #yst-stages li[data-state="done"] { color: #8fe3a5; }
    #yst-stages li[data-state="error"] { color: #ff8a8a; }
    #yst-status { font-size: 12px; min-height: 16px; white-space: pre-wrap; word-break: break-word; }
    #yst-status[data-kind="error"] { color: #ff8a8a; }
    #yst-status[data-kind="ok"] { color: #8fe3a5; }
  `;

  const OVERLAY_CSS = `
    :host { position: absolute; left: 0; right: 0; bottom: 11%; z-index: 60; display: flex; justify-content: center;
      pointer-events: none; padding: 0 6%; font-family: "YouTube Noto", Roboto, Arial, sans-serif; }
    #yst-overlay { max-width: 92%; text-align: center; color: #fff; font-size: calc(clamp(16px, 1.9vw, 30px) * var(--yst-scale, 1.3));
      line-height: 1.32; font-weight: 600; white-space: pre-wrap; background: rgba(8,8,8,.62);
      padding: 4px 12px 6px; border-radius: 6px;
      text-shadow: 0 1px 2px rgba(0,0,0,.9), 0 0 4px rgba(0,0,0,.9); }
    #yst-overlay[hidden] { display: none; }
  `;

  function getVideoId() {
    if (!location.pathname.startsWith('/watch')) return null;
    const v = new URLSearchParams(location.search).get('v');
    return /^[A-Za-z0-9_-]{11}$/.test(v || '') ? v : null;
  }

  function ensurePanel() {
    const host = document.createElement('div');
    host.id = 'yst-root';
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>${PANEL_CSS}</style>
      <button id="yst-fab" title="Open YouTube Subtitle Translator">文A Translate</button>
      <section id="yst-panel" hidden>
        <header>
          <strong>YouTube Subtitle Translator</strong>
          <button id="yst-close" aria-label="Close">✕</button>
        </header>
        <label>OpenCode API key
          <input id="yst-key" type="password" placeholder="oc_sk_..." autocomplete="off" spellcheck="false">
          <span id="yst-key-note" class="yst-muted yst-small"></span>
        </label>
        <label>Model
          <select id="yst-model">
            ${MODEL_HINTS.map((m) => `<option value="${m}">${m}</option>`).join('')}
          </select>
        </label>
        <label>Translate into
          <select id="yst-target">
            <option value="en">English</option>
            <option value="zh-Hans">简体中文 (Simplified Chinese)</option>
          </select>
        </label>
        <label>
          <span class="yst-label-row"><span>Subtitle size</span><span id="yst-size-val">130%</span></span>
          <input id="yst-size" type="range" min="80" max="250" step="10" value="130">
        </label>
        <div id="yst-info" class="yst-muted"></div>
        <button id="yst-translate" class="yst-btn yst-primary">Translate subtitles</button>
        <div id="yst-revise" hidden>
          <label>Not happy? Add instructions and re-translate
            <textarea id="yst-instructions" rows="2" placeholder="e.g. Use a casual tone; keep brand names in English; make the humor land"></textarea>
          </label>
          <button id="yst-revise-btn" class="yst-btn">Apply instructions &amp; re-translate</button>
          <button id="yst-toggle" class="yst-btn">Hide subtitles</button>
        </div>
        <ol id="yst-stages" hidden></ol>
        <div id="yst-status" role="status"></div>
        <div class="yst-muted yst-small">Key and settings stay in this browser. Requests go directly to opencode.ai.</div>
      </section>
    `;
    document.documentElement.appendChild(host);
  }

  function $(id) {
    return shadow.getElementById(id);
  }

  let statusText = '';
  let statusKind = 'info';

  function setStatus(text, kind = 'info') {
    statusText = text;
    statusKind = kind;
    if (!shadow) return;
    const el = $('yst-status');
    el.textContent = text;
    el.dataset.kind = kind;
  }

  // Stage checklist for the current run.
  let stages = [];

  function setStages(mode) {
    const defs =
      mode === 'revision'
        ? [{ key: 'revise', label: 'Revise translation with your instructions' }]
        : [
            { key: 'transcript', label: 'Fetch transcript from YouTube' },
            { key: 'translate', label: 'Translate subtitles' },
            { key: 'review', label: 'Review translation for quality' }
          ];
    const ol = $('yst-stages');
    ol.textContent = '';
    stages = defs.map((def) => {
      const li = document.createElement('li');
      li.dataset.state = 'pending';
      const mark = document.createElement('span');
      mark.className = 'yst-mark';
      const text = document.createElement('span');
      text.className = 'yst-stage-text';
      li.append(mark, text);
      ol.appendChild(li);
      return { ...def, state: 'pending', detail: '', el: li, markEl: mark, textEl: text };
    });
    ol.hidden = false;
    renderStages();
  }

  function renderStages() {
    for (const st of stages) {
      st.el.dataset.state = st.state;
      st.markEl.textContent = st.state === 'done' ? '✓' : st.state === 'active' ? '●' : st.state === 'error' ? '✕' : '○';
      st.textEl.textContent = st.label + (st.detail ? ` — ${st.detail}` : '');
    }
  }

  function updateStage(key, patch) {
    const st = stages.find((s) => s.key === key);
    if (!st) return;
    Object.assign(st, patch);
    renderStages();
  }

  function clearStages() {
    stages = [];
    if (!shadow) return;
    const ol = $('yst-stages');
    ol.textContent = '';
    ol.hidden = true;
  }

  function stageDetail(...parts) {
    return parts.filter(Boolean).join(' · ');
  }

  // Cache lives in chrome.storage.local, so it survives reloads and browser restarts.
  function trKey(videoId) {
    return `tr:${videoId}`;
  }

  function resKey(videoId, target) {
    return `res:${videoId}:${target}`;
  }

  async function saveCached(key, value) {
    try {
      await chrome.storage.local.set({ [key]: value });
    } catch {
      // Best effort; translation still works without the cache.
    }
  }

  function timeAgo(ts) {
    if (!ts) return 'earlier';
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 60) return 'just now';
    if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
    return `${Math.floor(sec / 86400)}d ago`;
  }

  let restoreSeq = 0;

  async function restoreCached(videoId, target) {
    if (!videoId) return;
    const ticket = ++restoreSeq;
    let items = {};
    try {
      items = await chrome.storage.local.get([trKey(videoId), resKey(videoId, target)]);
    } catch {
      return;
    }
    if (ticket !== restoreSeq || getVideoId() !== videoId || running || $('yst-target').value !== target) return;
    const cachedTr = items[trKey(videoId)];
    const cachedRes = items[resKey(videoId, target)];
    let changed = false;
    let count = transcripts.get(videoId)?.segments.length || 0;
    if (cachedTr && Array.isArray(cachedTr.segments) && cachedTr.segments.length && !transcripts.has(videoId)) {
      transcripts.set(videoId, {
        title: cachedTr.title || '',
        sourceLang: cachedTr.sourceLang || '',
        segments: cachedTr.segments
      });
      count = cachedTr.segments.length;
      changed = true;
    }
    if (
      cachedRes &&
      Array.isArray(cachedRes.lines) &&
      count &&
      cachedRes.lines.length === count &&
      !results.get(videoId)?.has(target)
    ) {
      if (!results.has(videoId)) results.set(videoId, new Map());
      results.get(videoId).set(target, { lines: cachedRes.lines });
      changed = true;
      if (statusText === '') {
        if (cachedRes.reviewed === false) {
          setStatus(`Loaded cached draft — the quality review was interrupted. Saved ${timeAgo(cachedRes.savedAt)}. Re-translate to finish it.`);
        } else {
          setStatus(`Loaded cached translation — saved ${timeAgo(cachedRes.savedAt)}`);
        }
      }
    }
    if (changed) {
      lastCueKey = '';
      lastNativeOffKey = '';
      syncControls();
      updateOverlay();
    }
  }

  // If another tab finishes (or revises) a translation for this video, pick it up here.
  function onStorageChanged(changes, area) {
    if (area !== 'local') return;
    const videoId = getVideoId();
    if (!videoId || running) return;
    const target = $('yst-target').value;
    const resChange = changes[resKey(videoId, target)];
    const trChange = changes[trKey(videoId)];
    if (!resChange && !trChange) return;
    const tr = transcripts.get(videoId);
    const newRes = resChange && resChange.newValue;
    if (newRes && Array.isArray(newRes.lines) && tr && newRes.lines.length === tr.segments.length) {
      if (!results.has(videoId)) results.set(videoId, new Map());
      results.get(videoId).set(target, { lines: newRes.lines });
      lastCueKey = '';
      lastNativeOffKey = '';
      syncControls();
      if (newRes.reviewed === false) {
        setStatus(`Cached draft updated — quality review is not finished yet. Saved ${timeAgo(newRes.savedAt)}.`);
      } else {
        setStatus(`Loaded cached translation — saved ${timeAgo(newRes.savedAt)}`);
      }
      updateOverlay();
      return;
    }
    restoreCached(videoId, target);
  }

  function applyOverlayScale() {
    const size = Number($('yst-size').value) || 130;
    $('yst-size-val').textContent = `${size}%`;
    if (overlayHost) overlayHost.style.setProperty('--yst-scale', String(size / 100));
  }

  function updateKeyNote() {
    const key = $('yst-key').value.trim();
    $('yst-key-note').textContent = key
      ? `Saved in this browser · ends in ${key.slice(-4)}`
      : 'Saved in this browser after you enter it.';
  }

  function readSettings() {
    return {
      apiKey: $('yst-key').value.trim(),
      model: $('yst-model').value.trim() || DEFAULT_MODEL,
      target: $('yst-target').value,
      size: Number($('yst-size').value) || 130
    };
  }

  function persistSettings() {
    chrome.storage.local.set(readSettings());
  }

  function syncControls() {
    if (!shadow) return;
    const videoId = getVideoId();
    const target = $('yst-target').value;
    const result = videoId ? results.get(videoId)?.get(target) : null;
    const tr = videoId ? transcripts.get(videoId) : null;
    $('yst-info').textContent = tr
      ? `${tr.title ? tr.title + ' · ' : ''}Source: ${languageName(tr.sourceLang)} · ${tr.segments.length} lines`
      : '';
    $('yst-translate').textContent = result ? 'Re-translate from scratch' : 'Translate subtitles';
    $('yst-revise').hidden = !result;
    $('yst-translate').disabled = running;
    $('yst-revise-btn').disabled = running || !$('yst-instructions').value.trim();
    $('yst-toggle').disabled = running;
    $('yst-toggle').textContent = overlayVisible ? 'Hide subtitles' : 'Show subtitles';
    for (const id of ['yst-key', 'yst-model', 'yst-target', 'yst-instructions']) {
      $(id).disabled = running;
    }
    updateKeyNote();
  }

  function sendMessage(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(resp || { ok: false, error: 'No response from extension background.' });
        });
      } catch (e) {
        resolve({ ok: false, error: String((e && e.message) || e) });
      }
    });
  }

  // Long LLM calls can outlive the service worker's idle timer; pings keep it alive.
  function sendWithKeepAlive(msg) {
    const timer = setInterval(() => {
      chrome.runtime.sendMessage({ type: 'yst:ping' }, () => void chrome.runtime.lastError);
    }, 15000);
    return sendMessage(msg).finally(() => clearInterval(timer));
  }

  async function getTranscript(videoId, token) {
    if (transcripts.has(videoId)) return transcripts.get(videoId);
    const res = await sendWithKeepAlive({ type: 'yst:captions', videoId });
    if (token !== runToken) throw new Error('cancelled');
    if (!res.ok) throw new Error(res.error || 'Could not fetch transcript.');
    transcripts.set(videoId, res);
    await saveCached(trKey(videoId), {
      title: res.title,
      sourceLang: res.sourceLang,
      segments: res.segments,
      savedAt: Date.now()
    });
    syncControls();
    return res;
  }

  let callSeq = 0;
  const pendingCalls = new Map();

  function onProgressMessage(msg) {
    if (!msg || msg.type !== 'yst:progress' || !running) return;
    const call = pendingCalls.get(msg.requestId);
    if (!call) return;
    let extra;
    if (msg.phase === 'reasoning') extra = 'model thinking…';
    else if (msg.phase === 'content') extra = `writing ${msg.got}/${call.total} lines`;
    else return;
    updateStage(call.stageKey, { state: 'active', detail: stageDetail(call.baseDetail, extra) });
  }

  async function callModel(messages, token, addTokens, meta = {}) {
    const requestId = `${sessionId}:${++callSeq}`;
    if (meta.stageKey) {
      pendingCalls.set(requestId, {
        stageKey: meta.stageKey,
        baseDetail: meta.baseDetail || '',
        total: meta.total || 0
      });
      updateStage(meta.stageKey, { state: 'active', detail: stageDetail(meta.baseDetail, 'contacting model…') });
    }
    try {
      const res = await sendWithKeepAlive({ type: 'yst:chat', messages, sessionId, requestId });
      if (token !== runToken) throw new Error('cancelled');
      if (!res.ok) throw new Error(res.error || 'API request failed.');
      if (res.usage && Number.isFinite(res.usage.total_tokens)) addTokens(res.usage.total_tokens);
      return res.content;
    } finally {
      pendingCalls.delete(requestId);
    }
  }

  async function requestSegments(messages, ids, token, addTokens, lenient = false, meta = {}) {
    let raw = '';
    let parsed = null;
    let lastErr = new Error('Translation failed.');

    // Retry once when the reply is not parseable JSON at all.
    for (let attempt = 0; attempt < 2; attempt++) {
      raw = await callModel(messages, token, addTokens, { ...meta, total: ids.length });
      try {
        parsed = parseTranslation(raw, ids);
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!parsed) throw lastErr;
    if (!parsed.missing.length) return parsed;

    // A few missing ids: ask for just those, keeping the previous reply as context.
    const missingIds = parsed.missing;
    if (missingIds.length <= Math.max(5, Math.ceil(ids.length * 0.1))) {
      const repairMessages = [
        ...messages,
        { role: 'assistant', content: raw },
        {
          role: 'user',
          content: `Your JSON array omitted or invalidated these segment ids: ${missingIds.join(', ')}. Reply with ONLY a JSON array containing those segments (and no others) in the same format: [{"i":<int>,"text":"<translation>"}]. Translate each one under the same rules and context.`
        }
      ];
      try {
        const repairRaw = await callModel(repairMessages, token, addTokens, {
          ...meta,
          baseDetail: stageDetail(meta.baseDetail, `repairing ${missingIds.length} missing line(s)`),
          total: missingIds.length
        });
        const repaired = parseTranslation(repairRaw, missingIds);
        for (const [id, text] of repaired.byId) parsed.byId.set(id, text);
        parsed.missing = missingIds.filter((id) => !parsed.byId.has(id));
      } catch (e) {
        if (token !== runToken) throw e;
      }
    }
    if (parsed.missing.length && !lenient) {
      throw new Error(
        `Model response missed ${parsed.missing.length} segment(s) (ids: ${parsed.missing.slice(0, 10).join(', ')}). Try again or pick another model.`
      );
    }
    return parsed;
  }

  function contextSlice(segments, lines, from, to) {
    const out = [];
    for (let i = Math.max(0, from); i < Math.min(segments.length, to); i++) {
      const item = { i, t: segments[i].t, src: segments[i].text };
      if (lines && lines[i]) item.tr = lines[i];
      out.push(item);
    }
    return out;
  }

  async function runTranslate(mode, instructions = '') {
    if (running) return;
    const videoId = getVideoId();
    if (!videoId) {
      setStatus('Open a YouTube video first.', 'error');
      return;
    }
    const settings = readSettings();
    if (!settings.apiKey) {
      setStatus('Enter your OpenCode API key first.', 'error');
      return;
    }
    persistSettings();
    const target = settings.target;
    if (!TARGETS[target]) {
      setStatus('Unsupported target language.', 'error');
      return;
    }
    const targetName = TARGETS[target].name;
    const existing = results.get(videoId)?.get(target) || null;
    const isRevision = mode === 'revision' && !!existing;

    running = true;
    const token = ++runToken;
    pendingCalls.clear();
    let totalTokens = 0;
    const addTokens = (n) => {
      totalTokens += n;
    };
    setStatus('');
    setStages(isRevision ? 'revision' : 'full');
    syncControls();

    try {
      const hadTranscript = transcripts.has(videoId);
      updateStage('transcript', {
        state: 'active',
        detail: hadTranscript ? 'using transcript loaded for this page' : 'contacting YouTube…'
      });
      const tr = await getTranscript(videoId, token);
      updateStage('transcript', {
        state: 'done',
        detail: `${tr.segments.length} lines · ${languageName(tr.sourceLang)}${hadTranscript ? ' · cached' : ''}`
      });

      const segments = tr.segments;
      const sourceName = languageName(tr.sourceLang);
      const chunks = chunkSegments(segments, CHUNK_CHARS);
      const out = new Array(segments.length).fill('');
      const basis = isRevision ? existing.lines : null;
      const stageKey = isRevision ? 'revise' : 'translate';

      for (let ci = 0; ci < chunks.length; ci++) {
        const chunk = chunks[ci];
        const chunkLabel = chunks.length > 1 ? `chunk ${ci + 1}/${chunks.length}` : '';
        const ids = chunk.map((s) => s.i);
        const first = chunk[0].i;
        const last = chunk[chunk.length - 1].i;
        const prev = contextSlice(segments, out, first - 4, first);
        const next = contextSlice(segments, null, last + 1, last + 5);
        const messages = isRevision
          ? buildRevisionMessages({
              title: tr.title,
              sourceLang: sourceName,
              targetName,
              items: chunk.map((s) => ({ ...s, current: basis[s.i] })),
              instructions,
              prev,
              next
            })
          : buildTranslateMessages({
              title: tr.title,
              sourceLang: sourceName,
              targetName,
              items: chunk.map((s) => ({ i: s.i, t: s.t, text: s.text })),
              prev,
              next
            });
        const { byId } = await requestSegments(messages, ids, token, addTokens, isRevision, {
          stageKey,
          baseDetail: chunkLabel
        });
        for (const id of ids) {
          if (byId.has(id)) out[id] = byId.get(id);
          else if (isRevision) out[id] = basis[id];
        }
        updateStage(stageKey, { state: 'active', detail: stageDetail(chunkLabel, 'chunk done') });
      }
      updateStage(stageKey, { state: 'done', detail: `${segments.length} lines` });

      // Checkpoint the translation before the review pass, so leaving the page during
      // review still leaves a usable cached result.
      if (!isRevision) {
        await saveCached(resKey(videoId, target), { lines: out.slice(), savedAt: Date.now(), reviewed: false });
      }

      let reviewError = null;
      if (!isRevision) {
        try {
          const reviewChunks = chunkSegments(segments, CHUNK_CHARS);
          for (let ci = 0; ci < reviewChunks.length; ci++) {
            const chunk = reviewChunks[ci];
            const chunkLabel = reviewChunks.length > 1 ? `chunk ${ci + 1}/${reviewChunks.length}` : '';
            const ids = chunk.map((s) => s.i);
            const first = chunk[0].i;
            const last = chunk[chunk.length - 1].i;
            const messages = buildReviewMessages({
              title: tr.title,
              sourceLang: sourceName,
              targetName,
              items: chunk.map((s) => ({ i: s.i, t: s.t, src: s.text, draft: out[s.i] })),
              prev: contextSlice(segments, out, first - 3, first),
              next: contextSlice(segments, out, last + 1, last + 4)
            });
            const { byId } = await requestSegments(messages, ids, token, addTokens, true, {
              stageKey: 'review',
              baseDetail: chunkLabel
            });
            for (const id of ids) {
              if (byId.has(id)) out[id] = byId.get(id);
            }
            updateStage('review', { state: 'active', detail: stageDetail(chunkLabel, 'chunk done') });
          }
          updateStage('review', { state: 'done', detail: `${segments.length} lines checked` });
        } catch (e) {
          if (token !== runToken) return;
          reviewError = e;
        }
      }

      if (token !== runToken) return;
      if (!results.has(videoId)) results.set(videoId, new Map());
      results.get(videoId).set(target, { lines: out });
      await saveCached(resKey(videoId, target), { lines: out.slice(), savedAt: Date.now(), reviewed: !reviewError });
      overlayVisible = true;
      lastCueKey = '';
      lastNativeOffKey = '';
      if (reviewError) {
        updateStage('review', { state: 'error', detail: 'review failed — translation saved without a full review' });
        setStatus(
          `Review pass failed (${(reviewError && reviewError.message) || reviewError}) — the translation is shown and cached, but some lines may be unreviewed. Re-translate to try again.`,
          'error'
        );
      } else {
        setStatus(`Done — ${segments.length} lines${totalTokens ? ` · ${totalTokens.toLocaleString('en-US')} tokens` : ''}`, 'ok');
      }
      updateOverlay();
    } catch (e) {
      if (token !== runToken) return;
      const failed = stages.find((s) => s.state === 'active') || stages.find((s) => s.state === 'pending');
      if (failed) updateStage(failed.key, { state: 'error' });
      setStatus(String((e && e.message) || e), 'error');
    } finally {
      if (token === runToken) {
        running = false;
        syncControls();
      }
    }
  }

  function ensureOverlay() {
    const player = document.querySelector('#movie_player');
    if (!player) return null;
    if (!overlayHost || !overlayHost.isConnected) {
      overlayHost = document.createElement('div');
      overlayHost.id = 'yst-overlay-host';
      const root = overlayHost.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${OVERLAY_CSS}</style><div id="yst-overlay" hidden><span id="yst-overlay-text"></span></div>`;
      overlayEl = root.getElementById('yst-overlay');
      overlayTextEl = root.getElementById('yst-overlay-text');
    }
    if (overlayHost.parentNode !== player) player.appendChild(overlayHost);
    applyOverlayScale();
    return overlayHost;
  }

  function turnOffNativeCaptionsOnce(videoId, target) {
    const key = `${videoId}|${target}`;
    if (lastNativeOffKey === key) return;
    lastNativeOffKey = key;
    try {
      const player = document.querySelector('#movie_player');
      if (player && typeof player.getOption === 'function' && player.getOption('captions', 'track')) {
        player.setOption('captions', 'track', {});
      }
    } catch {
      // Native captions stay as they are.
    }
  }

  function updateOverlay() {
    if (!shadow) return;
    const videoId = getVideoId();
    const target = $('yst-target').value;
    const result = videoId ? results.get(videoId)?.get(target) : null;
    if (!videoId || !result || !overlayVisible) {
      if (overlayEl) overlayEl.hidden = true;
      lastCueKey = '';
      return;
    }
    const host = ensureOverlay();
    if (!host || !overlayEl) return;
    const player = host.parentNode;
    if (player && player.classList && player.classList.contains('ad-showing')) {
      overlayEl.hidden = true;
      lastCueKey = '';
      return;
    }
    const video = player.querySelector('video.html5-main-video') || document.querySelector('video');
    const tr = transcripts.get(videoId);
    if (!video || !tr) {
      overlayEl.hidden = true;
      return;
    }
    const segments = tr.segments;
    const t = video.currentTime;
    const idx = findCueIndex(segments, t);
    if (idx < 0) {
      overlayEl.hidden = true;
      lastCueKey = '';
      return;
    }
    const nextStart = idx + 1 < segments.length ? segments[idx + 1].start : NaN;
    const end = cueEnd(segments[idx].start, nextStart, result.lines[idx], video.duration);
    if (!(t < end)) {
      overlayEl.hidden = true;
      lastCueKey = '';
      return;
    }
    turnOffNativeCaptionsOnce(videoId, target);
    const key = `${idx}|${result.lines[idx]}`;
    if (key !== lastCueKey) {
      overlayTextEl.textContent = result.lines[idx];
      lastCueKey = key;
    }
    overlayEl.hidden = false;
  }

  function onNavigate() {
    const id = getVideoId();
    if (id === currentVideoId) return;
    currentVideoId = id;
    runToken++;
    running = false;
    lastCueKey = '';
    lastNativeOffKey = '';
    if (overlayEl) overlayEl.hidden = true;
    $('yst-fab').hidden = !id;
    if (!id) $('yst-panel').hidden = true;
    setStatus('');
    clearStages();
    pendingCalls.clear();
    syncControls();
    if (id) {
      updateOverlay();
      restoreCached(id, $('yst-target').value);
    }
  }

  function wireEvents() {
    $('yst-fab').addEventListener('click', () => {
      const panel = $('yst-panel');
      panel.hidden = !panel.hidden;
      if (!panel.hidden) syncControls();
    });
    $('yst-close').addEventListener('click', () => {
      $('yst-panel').hidden = true;
    });
    $('yst-key').addEventListener('input', () => {
      persistSettings();
      updateKeyNote();
    });
    $('yst-model').addEventListener('change', persistSettings);
    $('yst-size').addEventListener('input', () => {
      persistSettings();
      applyOverlayScale();
    });
    $('yst-target').addEventListener('change', () => {
      persistSettings();
      lastCueKey = '';
      lastNativeOffKey = '';
      setStatus('');
      clearStages();
      syncControls();
      updateOverlay();
      restoreCached(getVideoId(), $('yst-target').value);
    });
    $('yst-instructions').addEventListener('input', syncControls);
    $('yst-translate').addEventListener('click', () => runTranslate('full'));
    $('yst-revise-btn').addEventListener('click', () => {
      runTranslate('revision', $('yst-instructions').value.trim());
    });
    $('yst-toggle').addEventListener('click', () => {
      overlayVisible = !overlayVisible;
      lastCueKey = '';
      lastNativeOffKey = '';
      syncControls();
      updateOverlay();
    });
  }

  async function init() {
    ensurePanel();
    let saved = {};
    try {
      saved = await chrome.storage.local.get(['apiKey', 'model', 'target', 'size']);
    } catch {
      // First run / storage unavailable: defaults are fine.
    }
    $('yst-key').value = saved.apiKey || '';
    const wantModel = saved.model || DEFAULT_MODEL;
    $('yst-model').value = MODEL_HINTS.includes(wantModel) ? wantModel : DEFAULT_MODEL;
    if (saved.target && TARGETS[saved.target]) $('yst-target').value = saved.target;
    if (Number.isFinite(Number(saved.size)) && saved.size >= 80 && saved.size <= 250) {
      $('yst-size').value = String(saved.size);
    }
    applyOverlayScale();
    chrome.runtime.onMessage.addListener(onProgressMessage);
    chrome.storage.onChanged.addListener(onStorageChanged);
    window.addEventListener('yt-navigate-finish', onNavigate);
    window.addEventListener('yt-page-data-updated', onNavigate);
    window.addEventListener('pageshow', () => {
      const id = getVideoId();
      if (id) restoreCached(id, $('yst-target').value);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      const id = getVideoId();
      if (id) restoreCached(id, $('yst-target').value);
    });
    wireEvents();
    onNavigate();
    setInterval(updateOverlay, 200);
    setInterval(() => {
      if (getVideoId() !== currentVideoId) onNavigate();
    }, 500);
  }

  init();
})();
