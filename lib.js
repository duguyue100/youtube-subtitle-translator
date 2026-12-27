(function (root) {
  'use strict';

  const TARGETS = {
    en: { name: 'English' },
    'zh-Hans': { name: 'Simplified Chinese' }
  };
  const CHUNK_CHARS = 12000;

  function clamp(n, lo, hi) {
    return Math.min(hi, Math.max(lo, n));
  }

  function parseTimestamp(ts) {
    if (typeof ts !== 'string') return null;
    const parts = ts.trim().split(':').map(Number);
    if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
  }

  function formatTime(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const ss = String(s).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  function encodePanelParams(videoId, tail = 4) {
    const bytes = [0xaa, 0x09, 0x0f, 0x0a, 0x0b, ...new TextEncoder().encode(videoId), 0x18, tail];
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  function buildClientContext(info, userAgent) {
    const ua = userAgent || '';
    const browserVersion = (ua.match(/Chrome\/([\d.]+)/) || [])[1] || '140.0.0.0';
    const isWin = /Windows/.test(ua);
    const isMac = /Macintosh|Mac OS X/.test(ua);
    return {
      client: {
        clientName: 'WEB',
        clientVersion: info.clientVersion,
        hl: info.hl || 'en',
        gl: info.gl || 'US',
        visitorData: info.visitorData,
        userAgent: ua,
        browserName: 'Chrome',
        browserVersion,
        osName: isWin ? 'Windows' : isMac ? 'Macintosh' : 'X11',
        osVersion: isWin ? '10' : isMac ? '10_15_7' : '20.04',
        platform: 'DESKTOP'
      }
    };
  }

  function buildPanelRequestBody(info, videoId, userAgent, client) {
    return {
      context: { client: client || buildClientContext(info, userAgent).client },
      panelId: 'PAmodern_transcript_view',
      params: encodePanelParams(videoId)
    };
  }

  function parseTranscriptLanguages(json) {
    const out = [];
    let settings = null;
    (function find(o) {
      if (settings || !o || typeof o !== 'object') return;
      if (Array.isArray(o)) {
        for (const v of o) find(v);
        return;
      }
      if (o.transcriptSettingsViewModel) {
        settings = o.transcriptSettingsViewModel;
        return;
      }
      for (const k of Object.keys(o)) find(o[k]);
    })(json);
    if (!settings || !Array.isArray(settings.settingsItems)) return out;
    const seen = new Set();
    (function walk(o) {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) {
        for (const v of o) walk(v);
        return;
      }
      const lm = o.listItemViewModel;
      if (lm && lm.title && typeof lm.title.content === 'string' && lm.title.content !== 'Language' && lm.rendererContext) {
        const m = JSON.stringify(lm.rendererContext).match(/"continuation":"([^"]+)"/);
        if (m && !seen.has(lm.title.content)) {
          seen.add(lm.title.content);
          out.push({ title: lm.title.content, continuation: m[1] });
        }
      }
      for (const k of Object.keys(o)) walk(o[k]);
    })(settings);
    return out;
  }

  function parsePanelSegments(json) {
    const found = [];
    const seen = new Set();
    (function walk(o) {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) {
        for (const v of o) walk(v);
        return;
      }
      const vm = o.transcriptSegmentViewModel;
      if (vm && typeof vm === 'object' && !seen.has(vm)) {
        seen.add(vm);
        const text = String(vm.simpleText || '').replace(/\s+/g, ' ').trim();
        const start = parseTimestamp(vm.timestamp);
        if (text && start !== null) found.push({ start, text });
      }
      for (const k of Object.keys(o)) {
        if (k !== 'transcriptSegmentViewModel') walk(o[k]);
      }
    })(json);
    return found.map((s, i) => ({ i, start: s.start, t: formatTime(s.start), text: s.text }));
  }

  function parseJson3Captions(text) {
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return [];
    }
    const events = Array.isArray(json && json.events) ? json.events : [];
    const rawEvents = [];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const startMs = Number(ev.tStartMs);
      if (!Number.isFinite(startMs) || startMs < 0) continue;
      const segs = Array.isArray(ev.segs) ? ev.segs : [];
      const segInfos = [];
      for (const seg of segs) {
        if (!seg || typeof seg.utf8 !== 'string') continue;
        const offsetRaw = Number(seg.tOffsetMs);
        segInfos.push({
          text: seg.utf8.replace(/\s+/g, ' '),
          offset: Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0
        });
      }
      const joined = segInfos.map((s) => s.text).join('').replace(/\s+/g, ' ').trim();
      if (!joined) continue;
      const tokenized = segInfos.some((s) => s.offset > 0);
      const tokens = [];
      if (tokenized) {
        for (const si of segInfos) {
          const token = si.text.trim().replace(/^(?:>>\s*)+/, '').trim();
          if (token) tokens.push({ text: token, startMs: startMs + si.offset });
        }
      } else {
        const token = joined.replace(/^(?:>>\s*)+/, '').trim();
        if (token) tokens.push({ text: token, startMs });
      }
      if (!tokens.length) continue;
      const eventText = tokens.reduce((acc, t) => {
        if (acc && needsSpaceBetween(acc, t.text)) acc += ' ';
        return acc + t.text;
      }, '');
      const prev = rawEvents[rawEvents.length - 1];
      if (prev && prev.fullText === eventText && Math.abs(prev.startMs - startMs) < 250) continue;
      const durRaw = Number(ev.dDurationMs);
      rawEvents.push({
        startMs,
        endMs: Number.isFinite(durRaw) && durRaw > 0 ? startMs + durRaw : null,
        tokens,
        fullText: eventText
      });
    }
    rawEvents.sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < rawEvents.length; i++) {
      const e = rawEvents[i];
      if (e.endMs === null) {
        const next = rawEvents[i + 1];
        e.endMs = next && next.startMs > e.startMs ? next.startMs : e.startMs + 1000;
      }
    }
    const flat = [];
    for (const e of rawEvents) {
      e.flatStart = flat.length;
      for (const t of e.tokens) flat.push({ text: t.text, startMs: t.startMs, eventEndMs: e.endMs });
      e.flatEnd = flat.length;
    }
    for (let i = 0; i < flat.length; i++) {
      const cur = flat[i];
      const next = flat[i + 1];
      let endMs = next && next.startMs > cur.startMs ? Math.min(next.startMs, cur.eventEndMs) : cur.eventEndMs;
      if (!Number.isFinite(endMs) || endMs <= cur.startMs) endMs = cur.startMs + 500;
      cur.endMs = endMs;
    }
    const segments = [];
    for (const e of rawEvents) {
      const words = flat.slice(e.flatStart, e.flatEnd).map((t) => ({
        text: t.text,
        start: t.startMs / 1000,
        end: t.endMs / 1000
      }));
      if (!words.length) continue;
      const line = words.reduce((acc, w) => {
        if (acc && needsSpaceBetween(acc, w.text)) acc += ' ';
        return acc + w.text;
      }, '');
      const start = words[0].start;
      const end = Math.max(words[words.length - 1].end, start + 0.05);
      segments.push({ i: segments.length, start, end, t: formatTime(start), text: line, words });
    }
    return segments;
  }

  function extractWatchInfo(html) {
    const pick = (re) => {
      const m = html.match(re);
      return m ? m[1] : '';
    };
    const info = {
      clientVersion: pick(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/),
      visitorData: pick(/"VISITOR_DATA":"([^"]+)"/),
      hl: pick(/"HL":"([^"]+)"/) || 'en',
      gl: pick(/"GL":"([^"]+)"/) || 'US',
      title: '',
      sourceLang: '',
      defaultTrackTitle: '',
      tracks: [],
      playability: pick(/"playabilityStatus":\{"status":"([^"]+)"/)
    };
    const vd = html.indexOf('"videoDetails":');
    if (vd >= 0) {
      const m = html.slice(vd, vd + 2000).match(/"title":"((?:[^"\\]|\\.)*)"/);
      if (m) {
        try {
          info.title = JSON.parse(`"${m[1]}"`);
        } catch {
          info.title = m[1];
        }
      }
    }
    try {
      const m = html.match(/ytInitialPlayerResponse\s*=\s*(\{.*?\});/s);
      if (m) {
        const p = JSON.parse(m[1]);
        const tr = p.captions && p.captions.playerCaptionsTracklistRenderer;
        const tracks = (tr && tr.captionTracks) || [];
        const audio = tr && tr.audioTracks && tr.audioTracks[tr.defaultAudioTrackIndex || 0];
        const idx = (audio && audio.captionTrackIndices && audio.captionTrackIndices[audio.defaultCaptionTrackIndex || 0]) || 0;
        const titleOf = (t, k) => {
          if (t.name && typeof t.name.simpleText === 'string') return t.name.simpleText;
          if (t.name && Array.isArray(t.name.runs)) return t.name.runs.map((r) => r.text || '').join('');
          return t.languageCode || `Track ${k + 1}`;
        };
        info.tracks = tracks.map((t, k) => ({
          title: titleOf(t, k),
          languageCode: t.languageCode || '',
          kind: t.kind || '',
          vssId: t.vssId || '',
          isDefault: k === idx
        }));
        info.defaultTrackTitle = tracks[idx] ? titleOf(tracks[idx], idx) : '';
        info.sourceLang = (tracks[idx] && tracks[idx].languageCode) || (tracks[0] && tracks[0].languageCode) || '';
        if (!info.title && p.videoDetails && p.videoDetails.title) info.title = p.videoDetails.title;
      }
    } catch {
    }
    return info;
  }

  function languageName(code) {
    if (!code) return 'the source language';
    try {
      const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
      return name && name !== code ? name : code;
    } catch {
      return code;
    }
  }

  function chunkSegments(segments, maxChars = CHUNK_CHARS) {
    const chunks = [];
    let cur = [];
    let chars = 0;
    for (const seg of segments) {
      const len = (seg.text || '').length;
      if (cur.length && chars + len > maxChars) {
        chunks.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(seg);
      chars += len;
    }
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  function parseTranslation(raw, ids) {
    let s = String(raw == null ? '' : raw).trim();
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    let data;
    try {
      data = JSON.parse(s);
    } catch {
      const a = s.indexOf('[');
      const b = s.lastIndexOf(']');
      if (a < 0 || b <= a) throw new Error('Model did not return a JSON array');
      data = JSON.parse(s.slice(a, b + 1));
    }
    if (!Array.isArray(data)) throw new Error('Model response was not a JSON array');
    const wanted = new Set(ids);
    const byId = new Map();
    for (const item of data) {
      if (!item || typeof item !== 'object') continue;
      const id = Number(item.i);
      if (!Number.isInteger(id) || !wanted.has(id)) continue;
      const text = typeof item.text === 'string' ? item.text.replace(/\s*\n+\s*/g, ' ').trim() : '';
      if (text) byId.set(id, text);
    }
    const missing = ids.filter((id) => !byId.has(id));
    return { byId, missing };
  }

  function buildTranslateMessages({ title, sourceLang, targetName, items, prev = [], next = [] }) {
    const system = [
      `You are a professional subtitle translator. Translate the video's subtitles from ${sourceLang} into ${targetName}.`,
      '',
      `Quality bar: the result must read like a professionally localized subtitle track, written by a fluent native ${targetName} speaker who understands ${sourceLang} culture, slang, and humor. Convey the intended meaning, tone, and nuance — never a stiff word-for-word translation.`,
      '',
      'Rules:',
      '- Translate every segment in "Segments to translate". Return exactly one entry per segment, with the same "i" values and no others.',
      '- Output ONLY a JSON array: [{"i":0,"text":"..."}, ...]. No markdown code fences, no commentary, no explanations.',
      '- Keep every "text" value on a single line (no literal line breaks).',
      '- Segments are consecutive pieces of one transcript, so a sentence may start in one segment and continue in the next. Use the surrounding segments and the video title for context. Make every segment read as a complete, natural subtitle line on screen: if a sentence is split across neighboring segments, word the neighboring translations so none of them is an awkward fragment, without duplicating or dropping meaning.',
      `- Keep names, brands, and recurring terms consistent, using the most natural ${targetName} rendering (keep a proper noun in its original form when that is what a native speaker would say).`,
      "- Match the speaker's register and tone (casual, polite, playful, emotional). Render honorifics, particles, and speech levels by their social meaning, not literally.",
      '- Subtitles must be easy to read: concise and natural, but never omit meaningful content and never add facts that are not in the source.',
      `- Translate songs, lyrics, interjections, and spoken on-screen text. Render non-speech sounds briefly in ${targetName}, e.g. [music], [laughter], (sighs).`,
      '- Do not merge, split, reorder, or skip segments, even if a segment is very short, repetitive, or seemingly trivial.',
      `- Write in ${targetName} using its standard script.`
    ].join('\n');
    const parts = [];
    if (title) parts.push(`Video title: ${title}`);
    parts.push(`Source language: ${sourceLang}`, `Target language: ${targetName}`);
    if (prev.length) parts.push('', 'Previous context (for consistency only, do not output):', JSON.stringify(prev));
    if (next.length) parts.push('', 'Next context (context only, do not output):', JSON.stringify(next));
    parts.push('', 'Segments to translate:', JSON.stringify(items));
    parts.push('', 'Return the JSON array for the segments to translate only.');
    return [
      { role: 'system', content: system },
      { role: 'user', content: parts.join('\n') }
    ];
  }

  function buildReviewMessages({ title, sourceLang, targetName, items, prev = [], next = [] }) {
    const system = [
      `You are a senior bilingual subtitle editor doing quality control. You receive source subtitles in ${sourceLang} and a draft translation into ${targetName}. Review the draft segment by segment against the source and produce the final translation.`,
      '',
      'Fix every problem you find:',
      '- mistranslations, wrong nuance, missed idioms, slang, cultural references, or wrong tone and register',
      '- omissions, added content, or lines that are over-summarized',
      `- stiff, literal, or machine-sounding phrasing — make it natural, idiomatic ${targetName}`,
      '- inconsistent names or terms, awkward handling of honorifics, or segments that read as awkward fragments instead of smooth, natural lines with their neighbors',
      '',
      'Do not rewrite segments that are already accurate and natural. Keep the same segments: exactly one entry per input "i", no more and no fewer.',
      'Output ONLY a JSON array of objects like [{"i":0,"text":"..."}] with the final translation. No markdown, no notes, no commentary, no explanations.',
      'Keep every "text" value on a single line (no literal line breaks).'
    ].join('\n');
    const parts = [];
    if (title) parts.push(`Video title: ${title}`);
    parts.push(`Source language: ${sourceLang}`, `Target language: ${targetName}`);
    if (prev.length) parts.push('', 'Previous context (already reviewed, do not output):', JSON.stringify(prev));
    if (next.length) parts.push('', 'Next context (not reviewed yet, context only, do not output):', JSON.stringify(next));
    parts.push('', 'Segments (source + draft translation):', JSON.stringify(items));
    parts.push('', 'Return the JSON array with the final translation for every "i" above.');
    return [
      { role: 'system', content: system },
      { role: 'user', content: parts.join('\n') }
    ];
  }

  function buildRevisionMessages({ title, sourceLang, targetName, items, instructions, prev = [], next = [] }) {
    const system = [
      `You are a senior subtitle translator and editor. A complete translation of this video's subtitles into ${targetName} already exists, but the requester wants changes. Revise the translation according to their instructions and deliver the final track.`,
      '',
      'Instructions from the requester (highest priority — apply them consistently to every affected segment):',
      instructions || '(none — do another careful quality pass)',
      '',
      'Also do a full quality pass while revising: fix mistranslations, omissions, added content, unnatural or machine-sounding phrasing, inconsistent names or terms, and tone or register problems. Keep what is already accurate and natural.',
      '',
      'Rules:',
      '- Return exactly one entry per input segment, with the same "i" values and no others.',
      '- Output ONLY a JSON array of objects like [{"i":0,"text":"..."}]. No markdown, no notes, no commentary, no explanations.',
      '- Keep every "text" value on a single line (no literal line breaks).',
      `- Write the final translation in ${targetName} using its standard script.`
    ].join('\n');
    const parts = [];
    if (title) parts.push(`Video title: ${title}`);
    parts.push(`Source language: ${sourceLang}`, `Target language: ${targetName}`);
    if (prev.length) parts.push('', 'Previous context (do not output):', JSON.stringify(prev));
    if (next.length) parts.push('', 'Next context (context only, do not output):', JSON.stringify(next));
    parts.push('', 'Segments (source + current translation):', JSON.stringify(items));
    parts.push('', 'Return the JSON array with the revised final translation for every "i" above.');
    return [
      { role: 'system', content: system },
      { role: 'user', content: parts.join('\n') }
    ];
  }

  function splitSentenceRanges(text) {
    const s = String(text || '');
    const ranges = [];
    let start = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (!'.!?。！？…'.includes(ch)) continue;
      if (ch === '.') {
        if (s[i + 1] === '.') continue;
        if (/\d/.test(s[i - 1] || '') && /\d/.test(s[i + 1] || '')) continue;
      }
      let j = i + 1;
      while (j < s.length && '.!?。！？…'.includes(s[j])) j++;
      while (j < s.length && '"\'”’)]'.includes(s[j])) j++;
      const next = s[j];
      if (j >= s.length || /\s/.test(next) || !/[A-Za-z0-9]/.test(next)) {
        let a = start;
        while (a < j && /\s/.test(s[a])) a++;
        if (a < j) ranges.push({ start: a, end: j });
        start = j;
        while (start < s.length && /\s/.test(s[start])) start++;
        i = start - 1;
      }
    }
    let a = start;
    while (a < s.length && /\s/.test(s[a])) a++;
    if (a < s.length) ranges.push({ start: a, end: s.length });
    return ranges;
  }

  function splitSentences(text) {
    const s = String(text || '');
    return splitSentenceRanges(s).map((r) => s.slice(r.start, r.end).trim());
  }

  function isCjkHeavy(text) {
    const s = String(text || '');
    const cjk = (s.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) || []).length;
    const solid = s.replace(/\s+/g, '').length;
    return solid > 0 && cjk >= solid * 0.3;
  }

  function speechDuration(text, sourceLang) {
    const solid = String(text || '').replace(/\s+/g, '').length;
    const lang = String(sourceLang || '').toLowerCase();
    const cjk = /^(zh|ja|ko)/.test(lang) || isCjkHeavy(text);
    const rate = cjk ? 5.6 : 13.5;
    return clamp(solid / rate + 0.5, 1.5, 30);
  }

  function needsSpaceBetween(a, b) {
    const noSpace = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
    if (!a || !b) return false;
    const x = a[a.length - 1];
    const y = b[0];
    if (/^[.,!?;:%)}\]，。！？、；：…」』）】]/.test(y)) return false;
    if (/[([{（「『【]$/.test(x)) return false;
    return !(noSpace.test(x) || noSpace.test(y));
  }

  function buildSentenceCues(segments, sourceLang) {
    const spans = [];
    let combined = '';
    const addSpan = (rawText, timeStart, timeEnd) => {
      const text = String(rawText || '').replace(/\s+/g, ' ').trim();
      if (!text) return;
      if (combined && needsSpaceBetween(combined, text)) combined += ' ';
      const startChar = combined.length;
      combined += text;
      const endChar = combined.length;
      const ts = Number.isFinite(timeStart) ? timeStart : 0;
      let te = Number.isFinite(timeEnd) && timeEnd > ts ? timeEnd : ts + 0.5;
      if (te <= ts) te = ts + 0.5;
      const solid = text.replace(/\s+/g, '').length;
      const lang = String(sourceLang || '').toLowerCase();
      const cjk = /^(zh|ja|ko)/.test(lang) || isCjkHeavy(text);
      const rate = cjk ? 5.6 : 13.5;
      const markEnd = Math.min(te, ts + Math.max(0.15, solid / rate + 0.15));
      spans.push({ startChar, endChar, timeStart: ts, timeEnd: te, markEnd: Math.max(ts + 0.05, markEnd) });
    };
    const hasExactTiming = segments.some((seg) => seg && (Number.isFinite(seg.end) || (Array.isArray(seg.words) && seg.words.length)));
    for (let k = 0; k < segments.length; k++) {
      const seg = segments[k];
      if (!seg) continue;
      if (Array.isArray(seg.words) && seg.words.length) {
        for (const w of seg.words) addSpan(w.text, w.start, w.end);
        continue;
      }
      const text = String(seg.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const segStart = Number.isFinite(seg.start) ? seg.start : 0;
      let timeEnd;
      if (Number.isFinite(seg.end) && seg.end > segStart) {
        timeEnd = seg.end;
      } else {
        const next = segments[k + 1];
        const nextStart = next && next.start > segStart ? next.start : NaN;
        timeEnd = segStart + speechDuration(text, sourceLang);
        if (Number.isFinite(nextStart)) timeEnd = Math.min(timeEnd, nextStart);
        timeEnd = Math.max(timeEnd, segStart + 0.5);
      }
      addSpan(text, segStart, timeEnd);
    }
    if (!spans.length) return [];

    const timeAt = (pos, preferEnd) => {
      if (!preferEnd) {
        for (const sp of spans) {
          if (pos < sp.endChar) {
            const off = Math.max(pos, sp.startChar) - sp.startChar;
            return sp.timeStart + ((sp.timeEnd - sp.timeStart) * off) / (sp.endChar - sp.startChar);
          }
        }
      } else {
        for (let i = spans.length - 1; i >= 0; i--) {
          const sp = spans[i];
          if (pos > sp.startChar) {
            const off = Math.min(pos, sp.endChar) - sp.startChar;
            return sp.timeStart + ((sp.timeEnd - sp.timeStart) * off) / (sp.endChar - sp.startChar);
          }
        }
      }
      return preferEnd ? spans[spans.length - 1].timeEnd : spans[0].timeStart;
    };

    const ranges = splitSentenceRanges(combined);
    const maxDur = 9.5;
    const raw = [];
    const cues = [];
    const splitRange = (range) => {
      const out = [];
      const stack = [range];
      let guard = 0;
      while (stack.length && guard++ < 100000) {
        const r = stack.pop();
        const text = combined.slice(r.start, r.end).trim();
        if (!text) continue;
        const start = timeAt(r.start, false);
        const end = timeAt(r.end, true);
        const dur = Math.max(0.1, end - start);
        const len = r.end - r.start;
        const maxChars = isCjkHeavy(text) ? 80 : 120;
        if (len < 6 || (dur <= maxDur && len <= maxChars)) {
          out.push(r);
          continue;
        }
        let target;
        if (dur > maxDur) {
          const threshold = start + maxDur * 0.95;
          let lo = r.start + 1;
          let hi = r.end - 1;
          let best = hi;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (timeAt(mid, true) >= threshold) {
              best = mid;
              hi = mid - 1;
            } else {
              lo = mid + 1;
            }
          }
          target = best;
        } else {
          target = Math.round((r.start + r.end) / 2);
        }
        const minP = r.start + 1;
        const maxP = r.end - 1;
        target = clamp(target, minP, maxP);
        const win = Math.max(6, Math.min(30, Math.round(len * 0.25)));
        const lo = Math.max(minP, target - win);
        const hi = Math.min(maxP, target + win);
        const isPunctAt = (p) => ',;:，、；：.!?。！？…'.includes(combined[p - 1]);
        const isSpaceAt = (p) => /\s/.test(combined[p - 1] || '') || /\s/.test(combined[p] || '');
        let splitAt = -1;
        for (let d = 0; d <= win && splitAt < 0; d++) {
          for (const p of [target - d, target + d]) {
            if (p >= lo && p <= hi && isPunctAt(p)) {
              splitAt = p;
              break;
            }
          }
        }
        for (let d = 0; d <= win && splitAt < 0; d++) {
          for (const p of [target - d, target + d]) {
            if (p >= lo && p <= hi && isSpaceAt(p)) {
              splitAt = p;
              break;
            }
          }
        }
        if (splitAt < 0) {
          for (let d = win + 1; d < len && splitAt < 0; d++) {
            for (const p of [target - d, target + d]) {
              if (p >= minP && p <= maxP && isSpaceAt(p)) {
                splitAt = p;
                break;
              }
            }
          }
        }
        if (splitAt < 0 && isCjkHeavy(text)) splitAt = target;
        if (splitAt <= r.start || splitAt >= r.end) {
          out.push(r);
          continue;
        }
        stack.push({ start: splitAt, end: r.end });
        stack.push({ start: r.start, end: splitAt });
      }
      return out;
    };
    for (const r of ranges) raw.push(...splitRange(r));

    for (const r of raw) {
      let text = combined.slice(r.start, r.end).trim();
      if (!text) continue;
      let start = timeAt(r.start, false);
      let end = timeAt(r.end, true);
      if (cues.length && start < cues[cues.length - 1].start) start = cues[cues.length - 1].start;
      end = hasExactTiming ? Math.max(end, start + 0.2) : Math.max(end + 0.3, start + 0.8);
      const dur = Math.max(0.05, end - start);
      const marks = [];
      const addMark = (t, f) => {
        const tt = clamp(t - start, 0, dur);
        const ff = clamp(f, 0, 1);
        const last = marks[marks.length - 1];
        if (!last) {
          marks.push([tt, ff]);
          return;
        }
        if (tt < last[0] - 1e-6) return;
        if (Math.abs(tt - last[0]) < 1e-6) {
          if (ff > last[1]) last[1] = ff;
          return;
        }
        marks.push([tt, Math.max(ff, last[1])]);
      };
      addMark(start, 0);
      const totalChars = Math.max(1, r.end - r.start);
      for (const sp of spans) {
        if (sp.endChar <= r.start) continue;
        if (sp.startChar >= r.end) break;
        const a = Math.max(sp.startChar, r.start);
        const b = Math.min(sp.endChar, r.end);
        const spanLen = Math.max(1, sp.endChar - sp.startChar);
        const ta = sp.timeStart + ((sp.markEnd - sp.timeStart) * (a - sp.startChar)) / spanLen;
        const tb = sp.timeStart + ((sp.markEnd - sp.timeStart) * (b - sp.startChar)) / spanLen;
        addMark(ta, (a - r.start) / totalChars);
        addMark(tb, (b - r.start) / totalChars);
      }
      addMark(end, 1);
      const cleanMarks = marks.map(([mt, mf]) => [Math.round(mt * 1000) / 1000, Math.round(mf * 1000) / 1000]);
      cues.push({ i: cues.length, start, end, t: formatTime(start), text, marks: cleanMarks });
    }
    for (let i = 0; i < cues.length - 1; i++) {
      if (cues[i].end > cues[i + 1].start) cues[i].end = Math.max(cues[i].start + 0.2, cues[i + 1].start);
    }
    return cues;
  }

  function cueProgress(cue, t) {
    if (!cue) return 0;
    const start = Number.isFinite(cue.start) ? cue.start : 0;
    const end = Number.isFinite(cue.end) ? cue.end : start + 0.2;
    const dur = Math.max(0.05, end - start);
    const linear = clamp((t - start) / dur, 0, 1);
    const marks = Array.isArray(cue.marks) ? cue.marks : null;
    if (!marks || marks.length < 2) return linear;
    const rel = t - start;
    if (rel <= marks[0][0]) return clamp(marks[0][1], 0, 1);
    for (let i = 1; i < marks.length; i++) {
      if (rel <= marks[i][0]) {
        const t0 = marks[i - 1][0];
        const f0 = marks[i - 1][1];
        const t1 = marks[i][0];
        const f1 = marks[i][1];
        if (t1 <= t0) return clamp(f1, 0, 1);
        const p = clamp((rel - t0) / (t1 - t0), 0, 1);
        return clamp(f0 + (f1 - f0) * p, 0, 1);
      }
    }
    return clamp(marks[marks.length - 1][1], 0, 1);
  }

  function revealTokens(text, target) {
    const s = String(text || '');
    if (target === 'zh-Hans') return Array.from(s);
    return s.match(/\S+\s*/g) || [];
  }

  function revealPrefix(tokens, frac) {
    if (!tokens.length) return '';
    const f = clamp(Number.isFinite(frac) ? frac : 1, 0, 1);
    const n = Math.max(1, Math.min(tokens.length, Math.ceil(tokens.length * f)));
    return tokens.slice(0, n).join('').replace(/\s+$/, '');
  }

  function countJsonItems(text) {
    const m = String(text || '').match(/"i"\s*:\s*-?\d+/g);
    return m ? m.length : 0;
  }

  function cueEnd(start, nextStart, text, duration) {
    const readTime = clamp(String(text || '').length / 10 + 2, 3, 12);
    let end = start + readTime;
    if (Number.isFinite(nextStart) && nextStart > start) end = Math.min(end, nextStart);
    if (Number.isFinite(duration) && duration > start) end = Math.min(end, duration);
    return end;
  }

  function findCueIndex(segments, t) {
    let lo = 0;
    let hi = segments.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segments[mid].start <= t) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  const YST = {
    TARGETS,
    CHUNK_CHARS,
    parseTimestamp,
    formatTime,
    encodePanelParams,
    buildPanelRequestBody,
    parsePanelSegments,
    parseJson3Captions,
    parseTranscriptLanguages,
    extractWatchInfo,
    languageName,
    chunkSegments,
    parseTranslation,
    buildTranslateMessages,
    buildReviewMessages,
    buildRevisionMessages,
    countJsonItems,
    splitSentenceRanges,
    splitSentences,
    speechDuration,
    buildSentenceCues,
    cueProgress,
    revealTokens,
    revealPrefix,
    cueEnd,
    findCueIndex
  };

  root.YST = YST;
  if (typeof module !== 'undefined' && module.exports) module.exports = YST;
})(typeof globalThis !== 'undefined' ? globalThis : this);
