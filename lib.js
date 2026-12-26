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
  function encodePanelParams(videoId) {
    const bytes = [0xaa, 0x09, 0x0f, 0x0a, 0x0b, ...new TextEncoder().encode(videoId), 0x18, 0x01];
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

  function buildPanelRequestBody(info, videoId, userAgent) {
    return {
      context: buildClientContext(info, userAgent),
      panelId: 'PAmodern_transcript_view',
      params: encodePanelParams(videoId)
    };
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
    extractWatchInfo,
    languageName,
    chunkSegments,
    parseTranslation,
    buildTranslateMessages,
    buildReviewMessages,
    buildRevisionMessages,
    countJsonItems,
    cueEnd,
    findCueIndex
  };

  root.YST = YST;
  if (typeof module !== 'undefined' && module.exports) module.exports = YST;
})(typeof globalThis !== 'undefined' ? globalThis : this);
