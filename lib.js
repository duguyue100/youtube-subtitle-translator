// Pure helpers shared by background.js, content.js and Node tests.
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

  // YouTube's modern transcript panel (youtubei/v1/get_panel) only needs the video id,
  // encoded as a small protobuf message.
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

  // The get_panel response embeds the transcript panel's language menu, where each
  // available source track (manual/ASR/other languages) has a continuation token.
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

  // Parse YouTube's timedtext JSON3 (used when a specific caption track is read
  // from the player). Consecutive events are caption lines, including line-wrap
  // fragments and rolling newline markers; sentence cues merge them later.
  function parseJson3Captions(text) {
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return [];
    }
    const events = Array.isArray(json && json.events) ? json.events : [];
    const raw = [];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const startMs = Number(ev.tStartMs);
      if (!Number.isFinite(startMs) || startMs < 0) continue;
      const segs = Array.isArray(ev.segs) ? ev.segs : [];
      let line = segs.map((s) => (s && typeof s.utf8 === 'string' ? s.utf8 : '')).join('');
      line = line.replace(/\s+/g, ' ').trim();
      line = line.replace(/^(?:>>\s*)+/, '').trim();
      if (!line) continue;
      const start = startMs / 1000;
      const prev = raw[raw.length - 1];
      if (prev && prev.text === line && Math.abs(prev.start - start) < 0.25) continue;
      raw.push({ start, text: line });
    }
    raw.sort((a, b) => a.start - b.start);
    return raw.map((s, i) => ({ i, start: s.start, t: formatTime(s.start), text: s.text }));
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
      // Keep whatever the regex extraction found.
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

  // Parse the model's JSON array and map it back onto the expected segment ids.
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

  // Sentence ranges [start, end) in a text, tolerating CJK punctuation, missing
  // spaces after a period, ellipses, quotes, and decimal numbers.
  function splitSentenceRanges(text) {
    const s = String(text || '');
    const ranges = [];
    let start = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (!'.!?。！？…'.includes(ch)) continue;
      if (ch === '.') {
        if (s[i + 1] === '.') continue; // wait for the last dot of an ellipsis
        if (/\d/.test(s[i - 1] || '') && /\d/.test(s[i + 1] || '')) continue; // decimal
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

  // Estimated spoken duration of a transcript segment (speech rate + small pause).
  function speechDuration(text, sourceLang) {
    const solid = String(text || '').replace(/\s+/g, '').length;
    const lang = String(sourceLang || '').toLowerCase();
    const cjk = /^(zh|ja|ko)/.test(lang) || isCjkHeavy(text);
    const rate = cjk ? 5.6 : 13.5;
    return clamp(solid / rate + 0.5, 1.5, 30);
  }

  function needsSpaceBetween(a, b) {
    const noSpace = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/; // Han + Kana (Korean uses spaces)
    if (!a || !b) return false;
    const x = a[a.length - 1];
    const y = b[0];
    return !(noSpace.test(x) || noSpace.test(y));
  }

  // Turn YouTube's ~8s transcript blocks into complete-sentence cues with estimated
  // start/end times. Sentences continued across blocks are merged into one cue.
  function buildSentenceCues(segments, sourceLang) {
    const spans = [];
    let combined = '';
    for (let k = 0; k < segments.length; k++) {
      const seg = segments[k];
      const text = String(seg.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (combined && needsSpaceBetween(combined, text)) combined += ' ';
      const startChar = combined.length;
      combined += text;
      const endChar = combined.length;
      const next = segments[k + 1];
      const nextStart = next && next.start > seg.start ? next.start : NaN;
      let timeEnd = seg.start + speechDuration(text, sourceLang);
      if (Number.isFinite(nextStart)) timeEnd = Math.min(timeEnd, nextStart);
      spans.push({
        startChar,
        endChar,
        timeStart: seg.start,
        timeEnd: Math.max(timeEnd, seg.start + 0.5)
      });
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
    const splitRange = (r, depth = 0) => {
      const text = combined.slice(r.start, r.end).trim();
      if (!text) return [];
      const start = timeAt(r.start, false);
      const end = timeAt(r.end, true);
      const dur = Math.max(0.1, end - start);
      const len = r.end - r.start;
      const maxChars = isCjkHeavy(text) ? 80 : 120;
      if (depth > 40 || len < 6 || (dur <= maxDur && len <= maxChars)) return [r];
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
      if (splitAt <= r.start || splitAt >= r.end) return [r];
      return [
        ...splitRange({ start: r.start, end: splitAt }, depth + 1),
        ...splitRange({ start: splitAt, end: r.end }, depth + 1)
      ];
    };
    for (const r of ranges) raw.push(...splitRange(r));

    for (const r of raw) {
      let text = combined.slice(r.start, r.end).trim();
      if (!text) continue;
      let start = timeAt(r.start, false);
      let end = timeAt(r.end, true);
      if (cues.length && start < cues[cues.length - 1].start) start = cues[cues.length - 1].start;
      end = Math.max(end + 0.3, start + 0.8);
      cues.push({ i: cues.length, start, end, t: formatTime(start), text });
    }
    for (let i = 0; i < cues.length - 1; i++) {
      if (cues[i].end > cues[i + 1].start) cues[i].end = Math.max(cues[i].start + 0.2, cues[i + 1].start);
    }
    return cues;
  }

  // Progressive reveal helpers: English reveals whole words, Chinese reveals characters.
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

  // get_panel only gives start times, so estimate how long a subtitle should stay up:
  // never past the next segment, but don't leave it hanging during long silences either.
  // Count entries started in a partially streamed JSON array, for progress display.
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
    revealTokens,
    revealPrefix,
    cueEnd,
    findCueIndex
  };

  root.YST = YST;
  if (typeof module !== 'undefined' && module.exports) module.exports = YST;
})(typeof globalThis !== 'undefined' ? globalThis : this);
