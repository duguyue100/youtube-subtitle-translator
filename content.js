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
    buildSentenceCues,
    cueProgress,
    revealTokens,
    revealPrefix,
    findCueIndex
  } = globalThis.YST;

  const DEFAULT_MODEL = 'deepseek-v4.1-flash';
  const CUE_VERSION = 2;
  const LAYOUT_DEFAULTS = { size: 130, left: 16, right: 16, bottom: 11 };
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

  const transcripts = new Map();
  const results = new Map();
  const sourceByVideo = new Map();
  const trackLists = new Map();
  const trackLoading = new Set();
  let currentVideoId = null;
  let runToken = 0;
  let running = false;
  let overlayVisible = true;
  let lastCueKey = '';
  let lastNativeOffKey = '';

  let shadow = null;
  let overlayHost = null;
  let overlayEl = null;
  let overlayPrevEl = null;
  let overlayCurEl = null;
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
    :host { position: absolute; left: 0; right: 0; bottom: 11%; z-index: 60; pointer-events: none; }
    #yst-wrap { display: flex; justify-content: flex-start; box-sizing: border-box;
      padding: 0 var(--yst-right, 16%) 0 var(--yst-left, 16%);
      font-family: "YouTube Noto", Roboto, Arial, sans-serif; }
    #yst-overlay { max-width: 100%; text-align: left; color: #fff; font-size: calc(clamp(16px, 1.9vw, 30px) * var(--yst-scale, 1.3));
      line-height: 1.32; font-weight: 600; white-space: pre-wrap; background: rgba(8,8,8,.62);
      padding: 4px 12px 6px; border-radius: 6px;
      text-shadow: 0 1px 2px rgba(0,0,0,.9), 0 0 4px rgba(0,0,0,.9); }
    #yst-overlay-prev, #yst-overlay-cur { white-space: pre-wrap; text-align: left; }
    #yst-overlay[hidden], #yst-overlay-prev[hidden], #yst-overlay-cur[hidden] { display: none; }
  `;

  function getVideoId() {
    if (!location.pathname.startsWith('/watch')) return null;
    const v = new URLSearchParams(location.search).get('v');
    return /^[A-Za-z0-9_-]{11}$/.test(v || '') ? v : null;
  }

  function currentSourceId() {
    if (!shadow) return 'auto';
    const el = $('yst-source');
    return (el && el.value) || 'auto';
  }

  function trMemKey(videoId, sourceId) {
    return `${videoId}|${sourceId}`;
  }

  function resMemKey(videoId, sourceId, target) {
    return `${videoId}|${sourceId}|${target}`;
  }

  function trStoreKey(videoId, sourceId) {
    return sourceId === 'auto' ? `tr:${videoId}` : `tr:${videoId}:${encodeURIComponent(sourceId)}`;
  }

  function resStoreKey(videoId, sourceId, target) {
    return sourceId === 'auto' ? `res:${videoId}:${target}` : `res:${videoId}:${encodeURIComponent(sourceId)}:${target}`;
  }

  function sourceLabel(tr) {
    return (tr && (tr.sourceTitle || languageName(tr.sourceLang))) || 'YouTube original';
  }

  let ctxSeq = 0;
  function getPageClient() {
    return new Promise((resolve) => {
      const id = `ctx_${Date.now()}_${++ctxSeq}`;
      let done = false;
      let attempts = 0;
      let retryTimer = null;
      let hardTimer = null;
      const finish = (val) => {
        if (done) return;
        done = true;
        window.removeEventListener('message', onMsg);
        clearTimeout(hardTimer);
        clearTimeout(retryTimer);
        resolve(val || null);
      };
      const ask = () => {
        if (done) return;
        try {
          window.postMessage({ type: 'yst:get-context', id }, location.origin);
        } catch {
          finish(null);
        }
      };
      const onMsg = (e) => {
        if (e.source !== window || !e.data || e.data.type !== 'yst:context' || e.data.id !== id) return;
        if (e.data.client) finish(e.data.client);
        else if (++attempts < 8) retryTimer = setTimeout(ask, 200);
        else finish(null);
      };
      hardTimer = setTimeout(() => finish(null), 2500);
      window.addEventListener('message', onMsg);
      ask();
    });
  }

  let capSeq = 0;
  function captureCaptionFromPage(track) {
    return new Promise((resolve, reject) => {
      const id = `cap_${Date.now()}_${++capSeq}`;
      let done = false;
      const finish = (err, url) => {
        if (done) return;
        done = true;
        window.removeEventListener('message', onMsg);
        clearTimeout(timer);
        if (err) reject(new Error(err));
        else resolve(url);
      };
      const onMsg = (e) => {
        if (e.source !== window || !e.data || e.data.type !== 'yst:caption-url' || e.data.id !== id) return;
        if (e.data.ok && e.data.url) finish(null, e.data.url);
        else finish(e.data.error || 'Could not read that caption track from the YouTube player.');
      };
      const timer = setTimeout(
        () => finish('Timed out waiting for YouTube to load that caption track. Start the video or close any ad and try again.'),
        14000
      );
      window.addEventListener('message', onMsg);
      try {
        window.postMessage({ type: 'yst:capture-caption', id, track }, location.origin);
      } catch (e) {
        finish(String((e && e.message) || e));
      }
    });
  }

  function trackLabel(title, allTitles) {
    if (allTitles.includes(`${title} (auto-generated)`)) return `${title} (manual)`;
    return title;
  }

  function setSourceOptions(videoId, meta) {
    const sel = $('yst-source');
    if (!sel) return;
    const current = sourceByVideo.get(videoId) || 'auto';
    const titles = (meta && meta.tracks) || [];
    const autoBase = meta && meta.autoTitle ? trackLabel(meta.autoTitle, titles) : '';
    const opts = [{ value: 'auto', label: autoBase ? `Auto — ${autoBase}` : 'Auto (YouTube original)' }];
    for (const t of titles) {
      if (!opts.some((o) => o.value === t)) opts.push({ value: t, label: trackLabel(t, titles) });
    }
    if (current !== 'auto' && !opts.some((o) => o.value === current)) opts.push({ value: current, label: current });
    sel.textContent = '';
    for (const o of opts) {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      sel.appendChild(opt);
    }
    sel.value = current;
  }

  function applyTrackMeta(videoId, meta) {
    if (!meta || !Array.isArray(meta.tracks) || !meta.tracks.length) return;
    const next = { tracks: meta.tracks, autoTitle: meta.autoTitle || (trackLists.get(videoId) || {}).autoTitle || '' };
    trackLists.set(videoId, next);
    if (getVideoId() === videoId) setSourceOptions(videoId, next);
  }

  async function loadTrackList(videoId) {
    if (!videoId || trackLists.has(videoId) || trackLoading.has(videoId)) return;
    trackLoading.add(videoId);
    try {
      const client = await getPageClient();
      if (getVideoId() !== videoId) return;
      const res = await sendMessage({ type: 'yst:tracks', videoId, client });
      if (res && res.ok) {
        const meta = { tracks: Array.isArray(res.tracks) ? res.tracks : [], autoTitle: res.autoTitle || '' };
        trackLists.set(videoId, meta);
        if (getVideoId() === videoId) {
          setSourceOptions(videoId, meta);
          syncControls();
        }
      }
    } catch {
    } finally {
      trackLoading.delete(videoId);
    }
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
        <label>Source subtitles
          <select id="yst-source">
            <option value="auto">Auto (YouTube original)</option>
          </select>
        </label>
        <label>
          <span class="yst-label-row"><span>Subtitle size</span><span id="yst-size-val">${LAYOUT_DEFAULTS.size}%</span></span>
          <input id="yst-size" type="range" min="80" max="250" step="10" value="${LAYOUT_DEFAULTS.size}">
        </label>
        <label>
          <span class="yst-label-row"><span>Left margin</span><span id="yst-left-val">${LAYOUT_DEFAULTS.left}%</span></span>
          <input id="yst-left" type="range" min="0" max="45" step="1" value="${LAYOUT_DEFAULTS.left}">
        </label>
        <label>
          <span class="yst-label-row"><span>Right margin</span><span id="yst-right-val">${LAYOUT_DEFAULTS.right}%</span></span>
          <input id="yst-right" type="range" min="0" max="45" step="1" value="${LAYOUT_DEFAULTS.right}">
        </label>
        <label>
          <span class="yst-label-row"><span>Bottom position</span><span id="yst-bottom-val">${LAYOUT_DEFAULTS.bottom}%</span></span>
          <input id="yst-bottom" type="range" min="2" max="40" step="1" value="${LAYOUT_DEFAULTS.bottom}">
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

  async function saveCached(key, value) {
    try {
      await chrome.storage.local.set({ [key]: value });
    } catch {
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

  async function restoreCached(videoId, sourceId, target) {
    if (!videoId) return;
    const ticket = ++restoreSeq;
    let items = {};
    try {
      items = await chrome.storage.local.get([trStoreKey(videoId, sourceId), resStoreKey(videoId, sourceId, target)]);
    } catch {
      return;
    }
    if (
      ticket !== restoreSeq ||
      getVideoId() !== videoId ||
      running ||
      currentSourceId() !== sourceId ||
      $('yst-target').value !== target
    ) {
      return;
    }
    const memT = trMemKey(videoId, sourceId);
    const memR = resMemKey(videoId, sourceId, target);
    const cachedTr = items[trStoreKey(videoId, sourceId)];
    const cachedRes = items[resStoreKey(videoId, sourceId, target)];
    let changed = false;
    let tr = transcripts.get(memT);
    if (
      !tr &&
      cachedTr &&
      cachedTr.cueVersion === CUE_VERSION &&
      Array.isArray(cachedTr.segments) &&
      cachedTr.segments.length &&
      Array.isArray(cachedTr.cues) &&
      cachedTr.cues.length
    ) {
      tr = {
        title: cachedTr.title || '',
        sourceLang: cachedTr.sourceLang || '',
        sourceTitle: cachedTr.sourceTitle || '',
        segments: cachedTr.segments,
        cues: cachedTr.cues
      };
      transcripts.set(memT, tr);
      changed = true;
      if (Array.isArray(cachedTr.tracks) && cachedTr.tracks.length && !trackLists.has(videoId)) {
        trackLists.set(videoId, { tracks: cachedTr.tracks, autoTitle: cachedTr.autoTitle || '' });
        if (getVideoId() === videoId) setSourceOptions(videoId, trackLists.get(videoId));
      }
    }
    if (tr && cachedRes && Array.isArray(cachedRes.lines) && cachedRes.lines.length === tr.cues.length && !results.has(memR)) {
      results.set(memR, { lines: cachedRes.lines });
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

  function onStorageChanged(changes, area) {
    if (area !== 'local') return;
    const videoId = getVideoId();
    if (!videoId || running) return;
    const sourceId = currentSourceId();
    const target = $('yst-target').value;
    const trChange = changes[trStoreKey(videoId, sourceId)];
    const resChange = changes[resStoreKey(videoId, sourceId, target)];
    if (!trChange && !resChange) return;
    const memT = trMemKey(videoId, sourceId);
    const memR = resMemKey(videoId, sourceId, target);
    const tr = transcripts.get(memT);
    const newRes = resChange && resChange.newValue;
    if (newRes && Array.isArray(newRes.lines) && tr && newRes.lines.length === tr.cues.length) {
      results.set(memR, { lines: newRes.lines });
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
    restoreCached(videoId, sourceId, target);
  }

  function readRange(id, fallback) {
    const value = Number($(id).value);
    return Number.isFinite(value) ? value : fallback;
  }

  function applyOverlayConfig() {
    const size = readRange('yst-size', LAYOUT_DEFAULTS.size);
    const left = readRange('yst-left', LAYOUT_DEFAULTS.left);
    const right = readRange('yst-right', LAYOUT_DEFAULTS.right);
    const bottom = readRange('yst-bottom', LAYOUT_DEFAULTS.bottom);
    $('yst-size-val').textContent = `${size}%`;
    $('yst-left-val').textContent = `${left}%`;
    $('yst-right-val').textContent = `${right}%`;
    $('yst-bottom-val').textContent = `${bottom}%`;
    if (overlayHost) {
      overlayHost.style.setProperty('--yst-scale', String(size / 100));
      overlayHost.style.setProperty('--yst-left', `${left}%`);
      overlayHost.style.setProperty('--yst-right', `${right}%`);
      overlayHost.style.bottom = `${bottom}%`;
    }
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
      size: readRange('yst-size', LAYOUT_DEFAULTS.size),
      left: readRange('yst-left', LAYOUT_DEFAULTS.left),
      right: readRange('yst-right', LAYOUT_DEFAULTS.right),
      bottom: readRange('yst-bottom', LAYOUT_DEFAULTS.bottom)
    };
  }

  function persistSettings() {
    chrome.storage.local.set(readSettings());
  }

  function syncControls() {
    if (!shadow) return;
    const videoId = getVideoId();
    const sourceId = currentSourceId();
    const target = $('yst-target').value;
    const result = videoId ? results.get(resMemKey(videoId, sourceId, target)) : null;
    const tr = videoId ? transcripts.get(trMemKey(videoId, sourceId)) : null;
    $('yst-info').textContent = tr
      ? `${tr.title ? tr.title + ' · ' : ''}Source: ${sourceLabel(tr)} · ${tr.cues.length} lines`
      : '';
    $('yst-translate').textContent = result ? 'Re-translate from scratch' : 'Translate subtitles';
    $('yst-revise').hidden = !result;
    $('yst-translate').disabled = running;
    $('yst-revise-btn').disabled = running || !$('yst-instructions').value.trim();
    $('yst-toggle').disabled = running;
    $('yst-toggle').textContent = overlayVisible ? 'Hide subtitles' : 'Show subtitles';
    for (const id of ['yst-key', 'yst-model', 'yst-target', 'yst-source', 'yst-instructions']) {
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

  function sendWithKeepAlive(msg) {
    const timer = setInterval(() => {
      chrome.runtime.sendMessage({ type: 'yst:ping' }, () => void chrome.runtime.lastError);
    }, 15000);
    return sendMessage(msg).finally(() => clearInterval(timer));
  }

  async function getTranscript(videoId, sourceId, token) {
    const memT = trMemKey(videoId, sourceId);
    if (transcripts.has(memT)) return transcripts.get(memT);
    const client = await getPageClient();
    if (token !== runToken) throw new Error('cancelled');
    let res = await sendWithKeepAlive({ type: 'yst:captions', videoId, source: sourceId, client });
    if (token !== runToken) throw new Error('cancelled');
    if (!res.ok && res.code === 'player' && res.track) {
      let captureErr = null;
      try {
        updateStage('transcript', { state: 'active', detail: 'reading caption timing from the player…' });
        const capturedUrl = await captureCaptionFromPage(res.track);
        if (token !== runToken) throw new Error('cancelled');
        const captured = await sendWithKeepAlive({
          type: 'yst:captions',
          videoId,
          source: sourceId,
          client,
          capturedUrl,
          capturedTrack: res.track,
          capturedMeta: {
            title: res.title || '',
            sourceLang: res.sourceLang || '',
            tracks: Array.isArray(res.tracks) ? res.tracks : [],
            autoTitle: res.autoTitle || ''
          }
        });
        if (token !== runToken) throw new Error('cancelled');
        if (captured.ok) res = captured;
        else captureErr = new Error(captured.error || 'Could not read captions from the player.');
      } catch (e) {
        if (token !== runToken) throw e;
        captureErr = e;
      }
      if (!res.ok) {
        const fallback = await sendWithKeepAlive({ type: 'yst:captions', videoId, source: sourceId, client, forcePanel: true });
        if (token !== runToken) throw new Error('cancelled');
        if (fallback && fallback.ok) res = fallback;
        else throw captureErr || new Error(res.error || 'Could not fetch transcript.');
      }
    }
    if (!res.ok) throw new Error(res.error || 'Could not fetch transcript.');
    const cues = buildSentenceCues(res.segments, res.sourceLang);
    const storedSegments = res.segments.map((s) => {
      const out = { i: s.i, start: s.start, t: s.t, text: s.text };
      if (Number.isFinite(s.end)) out.end = s.end;
      return out;
    });
    const tr = {
      title: res.title || '',
      sourceLang: res.sourceLang || '',
      sourceTitle: res.sourceTitle || '',
      segments: storedSegments,
      cues
    };
    transcripts.set(memT, tr);
    applyTrackMeta(videoId, res);
    await saveCached(trStoreKey(videoId, sourceId), {
      cueVersion: CUE_VERSION,
      title: tr.title,
      sourceLang: tr.sourceLang,
      sourceTitle: tr.sourceTitle,
      segments: tr.segments,
      cues: tr.cues,
      tracks: Array.isArray(res.tracks) ? res.tracks : [],
      autoTitle: res.autoTitle || '',
      savedAt: Date.now()
    });
    syncControls();
    return tr;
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
    const sourceId = currentSourceId();
    const existing = results.get(resMemKey(videoId, sourceId, target)) || null;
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
      const hadTranscript = transcripts.has(trMemKey(videoId, sourceId));
      updateStage('transcript', {
        state: 'active',
        detail: hadTranscript ? 'using transcript loaded for this page' : 'contacting YouTube…'
      });
      const tr = await getTranscript(videoId, sourceId, token);
      updateStage('transcript', {
        state: 'done',
        detail: `${tr.cues.length} lines · ${sourceLabel(tr)}${hadTranscript ? ' · cached' : ''}`
      });

      const segments = tr.cues;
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

      if (!isRevision) {
        await saveCached(resStoreKey(videoId, sourceId, target), { lines: out.slice(), savedAt: Date.now(), reviewed: false });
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
      results.set(resMemKey(videoId, sourceId, target), { lines: out });
      await saveCached(resStoreKey(videoId, sourceId, target), { lines: out.slice(), savedAt: Date.now(), reviewed: !reviewError });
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
      overlayHost.style.cssText = 'position:absolute;left:0;right:0;bottom:11%;z-index:60;pointer-events:none;';
      const root = overlayHost.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${OVERLAY_CSS}</style><div id="yst-wrap"><div id="yst-overlay" hidden><div id="yst-overlay-prev" hidden></div><div id="yst-overlay-cur" hidden><span id="yst-overlay-text"></span></div></div></div>`;
      overlayEl = root.getElementById('yst-overlay');
      overlayPrevEl = root.getElementById('yst-overlay-prev');
      overlayCurEl = root.getElementById('yst-overlay-cur');
      overlayTextEl = root.getElementById('yst-overlay-text');
    }
    if (overlayHost.parentNode !== player) player.appendChild(overlayHost);
    applyOverlayConfig();
    return overlayHost;
  }

  function turnOffNativeCaptionsOnce(videoId, sourceId, target) {
    const key = `${videoId}|${sourceId}|${target}`;
    if (lastNativeOffKey === key) return;
    lastNativeOffKey = key;
    try {
      const player = document.querySelector('#movie_player');
      if (player && typeof player.getOption === 'function' && player.getOption('captions', 'track')) {
        player.setOption('captions', 'track', {});
      }
    } catch {
    }
  }

  function updateOverlay() {
    if (!shadow) return;
    const videoId = getVideoId();
    if (!videoId) {
      if (overlayEl) overlayEl.hidden = true;
      lastCueKey = '';
      return;
    }
    const sourceId = currentSourceId();
    const target = $('yst-target').value;
    const result = results.get(resMemKey(videoId, sourceId, target));
    if (!result || !overlayVisible) {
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
    const tr = transcripts.get(trMemKey(videoId, sourceId));
    const cues = tr && tr.cues;
    if (!video || !cues || !cues.length) {
      overlayEl.hidden = true;
      return;
    }
    const t = video.currentTime;
    if (video.ended) {
      overlayEl.hidden = true;
      lastCueKey = '';
      return;
    }
    const idx = findCueIndex(cues, t);
    if (idx < 0) {
      overlayEl.hidden = true;
      lastCueKey = '';
      return;
    }
    const cue = cues[idx];
    let prevIdx = -1;
    let curIdx = -1;
    let curShown = '';
    if (t >= cue.start && t < cue.end) {
      curIdx = idx;
      prevIdx = idx - 1;
      const full = result.lines[curIdx] || '';
      if (full) {
        const tokens = revealTokens(full, target);
        curShown = revealPrefix(tokens, cueProgress(cue, t));
      }
    } else if (t >= cue.end) {
      prevIdx = idx;
    }
    const prevText = prevIdx >= 0 ? result.lines[prevIdx] || '' : '';
    if (!prevText && !curShown) {
      overlayEl.hidden = true;
      lastCueKey = '';
      return;
    }
    turnOffNativeCaptionsOnce(videoId, sourceId, target);
    const key = `${prevIdx}|${prevText}|${curIdx}|${curShown}`;
    if (key !== lastCueKey) {
      overlayPrevEl.textContent = prevText;
      overlayPrevEl.hidden = !prevText;
      overlayTextEl.textContent = curShown;
      overlayCurEl.hidden = !curShown;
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
    if (id) {
      const sourceId = sourceByVideo.get(id) || 'auto';
      setSourceOptions(id, trackLists.get(id) || { tracks: [], autoTitle: '' });
      $('yst-source').value = sourceId;
      syncControls();
      updateOverlay();
      restoreCached(id, sourceId, $('yst-target').value);
      if (!$('yst-panel').hidden) loadTrackList(id);
    } else {
      syncControls();
    }
  }

  function wireEvents() {
    $('yst-fab').addEventListener('click', () => {
      const panel = $('yst-panel');
      panel.hidden = !panel.hidden;
      if (!panel.hidden) {
        syncControls();
        const id = getVideoId();
        if (id) loadTrackList(id);
      }
    });
    $('yst-close').addEventListener('click', () => {
      $('yst-panel').hidden = true;
    });
    $('yst-key').addEventListener('input', () => {
      persistSettings();
      updateKeyNote();
    });
    $('yst-model').addEventListener('change', persistSettings);
    for (const id of ['yst-size', 'yst-left', 'yst-right', 'yst-bottom']) {
      $(id).addEventListener('input', () => {
        persistSettings();
        applyOverlayConfig();
      });
    }
    $('yst-target').addEventListener('change', () => {
      persistSettings();
      lastCueKey = '';
      lastNativeOffKey = '';
      setStatus('');
      clearStages();
      syncControls();
      updateOverlay();
      const id = getVideoId();
      if (id) restoreCached(id, currentSourceId(), $('yst-target').value);
    });
    $('yst-source').addEventListener('change', () => {
      const id = getVideoId();
      if (!id) return;
      sourceByVideo.set(id, $('yst-source').value || 'auto');
      lastCueKey = '';
      lastNativeOffKey = '';
      setStatus('');
      clearStages();
      syncControls();
      updateOverlay();
      restoreCached(id, currentSourceId(), $('yst-target').value);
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
      saved = await chrome.storage.local.get(['apiKey', 'model', 'target', 'size', 'left', 'right', 'bottom']);
    } catch {
    }
    $('yst-key').value = saved.apiKey || '';
    const wantModel = saved.model || DEFAULT_MODEL;
    $('yst-model').value = MODEL_HINTS.includes(wantModel) ? wantModel : DEFAULT_MODEL;
    if (saved.target && TARGETS[saved.target]) $('yst-target').value = saved.target;
    const ranges = [
      ['yst-size', 'size', 80, 250],
      ['yst-left', 'left', 0, 45],
      ['yst-right', 'right', 0, 45],
      ['yst-bottom', 'bottom', 2, 40]
    ];
    for (const [id, key, min, max] of ranges) {
      const n = Number(saved[key]);
      if (saved[key] !== undefined && Number.isFinite(n) && n >= min && n <= max) $(id).value = String(n);
    }
    applyOverlayConfig();
    chrome.runtime.onMessage.addListener(onProgressMessage);
    chrome.storage.onChanged.addListener(onStorageChanged);
    window.addEventListener('yt-navigate-finish', onNavigate);
    window.addEventListener('yt-page-data-updated', onNavigate);
    window.addEventListener('pageshow', () => {
      const id = getVideoId();
      if (id) restoreCached(id, currentSourceId(), $('yst-target').value);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      const id = getVideoId();
      if (id) restoreCached(id, currentSourceId(), $('yst-target').value);
    });
    wireEvents();
    onNavigate();
    setInterval(updateOverlay, 100);
    setInterval(() => {
      if (getVideoId() !== currentVideoId) onNavigate();
    }, 500);
  }

  init();
})();
