const test = require('node:test');
const assert = require('node:assert/strict');
const YST = require('../lib.js');

test('timestamps parse and format', () => {
  assert.equal(YST.parseTimestamp('0:00'), 0);
  assert.equal(YST.parseTimestamp('1:07'), 67);
  assert.equal(YST.parseTimestamp('1:02:03'), 3723);
  assert.equal(YST.parseTimestamp('bad'), null);
  assert.equal(YST.parseTimestamp(undefined), null);
  assert.equal(YST.formatTime(67), '1:07');
  assert.equal(YST.formatTime(3723), '1:02:03');
});

test('get_panel params encode the video id protobuf', () => {
  const videoId = 'Zq4nJ3eSYkI';
  const b64 = YST.encodePanelParams(videoId);
  const bytes = Buffer.from(b64, 'base64');
  assert.deepEqual([...bytes.subarray(0, 5)], [0xaa, 0x09, 0x0f, 0x0a, 0x0b]);
  assert.equal(bytes.subarray(5, 16).toString(), videoId);
  assert.deepEqual([...bytes.subarray(16)], [0x18, 0x04]);
  assert.deepEqual([...Buffer.from(YST.encodePanelParams(videoId, 1), 'base64').subarray(16)], [0x18, 0x01]);
});

test('parseTranscriptLanguages reads the language menu and continuation tokens', () => {
  const json = {
    content: {
      engagementPanelSectionListRenderer: {
        header: {
          engagementPanelTitleHeaderRenderer: {
            actionButton: {
              buttonRenderer: {
                command: {
                  showSheetCommand: {
                    panelLoadingStrategy: {
                      inlineContent: {
                        sheetViewModel: {
                          content: {
                            transcriptSettingsViewModel: {
                              settingsItems: [
                                {
                                  listItemViewModel: {
                                    title: { content: 'Language' },
                                    rendererContext: {
                                      commandContext: {
                                        onTap: {
                                          innertubeCommand: {
                                            showSheetCommand: {
                                              panelLoadingStrategy: {
                                                inlineContent: {
                                                  sheetViewModel: {
                                                    content: {
                                                      listViewModel: {
                                                        listItems: [
                                                          {
                                                            listItemViewModel: {
                                                              title: { content: 'English' },
                                                              rendererContext: {
                                                                commandContext: {
                                                                  onTap: {
                                                                    serialCommand: {
                                                                      commands: [
                                                                        {
                                                                          innertubeCommand: {
                                                                            refreshPanelEndpoint: {
                                                                              reloadContinuationData: { continuation: 'CONT_MANUAL' }
                                                                            }
                                                                          }
                                                                        }
                                                                      ]
                                                                    }
                                                                  }
                                                                }
                                                              }
                                                            }
                                                          },
                                                          {
                                                            listItemViewModel: {
                                                              title: { content: 'English (auto-generated)' },
                                                              rendererContext: {
                                                                commandContext: {
                                                                  onTap: {
                                                                    innertubeCommand: {
                                                                      refreshPanelEndpoint: {
                                                                        reloadContinuationData: { continuation: 'CONT_ASR' }
                                                                      }
                                                                    }
                                                                  }
                                                                }
                                                              }
                                                            }
                                                          }
                                                        ]
                                                      }
                                                    }
                                                  }
                                                }
                                              }
                                            }
                                          }
                                        }
                                      }
                                    }
                                  }
                                },
                                { switchListItemViewModel: { title: { content: 'Show insights' } } }
                              ]
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  };
  assert.deepEqual(YST.parseTranscriptLanguages(json), [
    { title: 'English', continuation: 'CONT_MANUAL' },
    { title: 'English (auto-generated)', continuation: 'CONT_ASR' }
  ]);
  assert.deepEqual(YST.parseTranscriptLanguages({ content: {} }), []);
});

test('splitSentences keeps sentences whole around punctuation quirks', () => {
  assert.deepEqual(YST.splitSentences('No interruptions. This is a Christmas party just for me.'), [
    'No interruptions.',
    'This is a Christmas party just for me.'
  ]);
  assert.deepEqual(YST.splitSentences('메리 크리스마스.이 영상이 올라갈 때 지금 크리스마스 저녁일 텐데'), [
    '메리 크리스마스.',
    '이 영상이 올라갈 때 지금 크리스마스 저녁일 텐데'
  ]);
  assert.deepEqual(YST.splitSentences('It costs 35,000 won. Wait... really?! Yes.'), [
    'It costs 35,000 won.',
    'Wait...',
    'really?!',
    'Yes.'
  ]);
  assert.deepEqual(YST.splitSentences('He said "Go home." Then he left.'), ['He said "Go home."', 'Then he left.']);
  assert.deepEqual(YST.splitSentences('no punctuation here'), ['no punctuation here']);
  assert.deepEqual(YST.splitSentences('   '), []);
});

test('buildSentenceCues merges cross-block sentences and estimates timing', () => {
  const segs = [
    { i: 0, start: 0, t: '0:00', text: 'No interruptions. This is a party.' },
    { i: 1, start: 8, t: '0:08', text: 'Merry Christmas. How are you' },
    { i: 2, start: 12, t: '0:12', text: 'doing today? See you.' }
  ];
  const cues = YST.buildSentenceCues(segs, 'en');
  assert.deepEqual(cues.map((c) => c.text), [
    'No interruptions.',
    'This is a party.',
    'Merry Christmas.',
    'How are you doing today?',
    'See you.'
  ]);
  assert.deepEqual(cues.map((c) => c.i), [0, 1, 2, 3, 4]);
  for (let i = 0; i < cues.length; i++) {
    assert.ok(cues[i].end > cues[i].start, `cue ${i} has positive duration`);
    if (i) assert.ok(cues[i].start >= cues[i - 1].start, `cue ${i} is ordered`);
    if (i < cues.length - 1) assert.ok(cues[i].end <= cues[i + 1].start + 1e-9, `cue ${i} ends before next starts`);
  }
  assert.equal(cues[0].start, 0);
  assert.ok(cues[1].start > 0 && cues[1].end <= 8);
  assert.ok(cues[3].start >= 8 && cues[3].end <= 13.9);
  assert.ok(cues[4].start >= cues[3].end - 1e-9);
  assert.ok(cues[4].end > cues[4].start);
  assert.deepEqual(YST.buildSentenceCues([], 'ko'), []);
});

test('buildSentenceCues uses word-level timedtext timings and marks', () => {
  const body = JSON.stringify({
    events: [
      {
        tStartMs: 1000,
        dDurationMs: 2360,
        segs: [
          { utf8: 'Hello' },
          { utf8: ' world.', tOffsetMs: 600 }
        ]
      },
      {
        tStartMs: 3360,
        dDurationMs: 3000,
        segs: [{ utf8: 'Next.' }]
      },
      {
        tStartMs: 6919,
        dDurationMs: 3201,
        segs: [{ utf8: '>> Bye' }, { utf8: ' now.', tOffsetMs: 500 }]
      }
    ]
  });
  const segments = YST.parseJson3Captions(body);
  const cues = YST.buildSentenceCues(segments, 'en');
  assert.deepEqual(cues.map((c) => [c.text, c.start, c.end]), [
    ['Hello world.', 1, 3.36],
    ['Next.', 3.36, 6.36],
    ['Bye now.', 6.919, 10.12]
  ]);
  const first = cues[0];
  assert.equal(YST.cueProgress(first, 1), 0);
  assert.ok(YST.cueProgress(first, 1.6) > 0.4 && YST.cueProgress(first, 1.6) < 0.6);
  assert.ok(YST.cueProgress(first, 1.7) > 0.5 && YST.cueProgress(first, 1.7) < 1);
  assert.equal(YST.cueProgress(first, 3.36), 1);
  assert.equal(YST.cueProgress(first, 4.6), 1);
  assert.equal(YST.cueProgress(cues[1], 5), 1);
  assert.equal(YST.cueProgress(first, 0.5), 0);
  assert.equal(YST.cueProgress({ start: 10, end: 12 }, 11), 0.5);
});

test('parseJson3Captions joins punctuation without extra spaces', () => {
  const body = JSON.stringify({
    events: [
      {
        tStartMs: 0,
        dDurationMs: 1000,
        segs: [
          { utf8: 'Hello' },
          { utf8: ' ,', tOffsetMs: 200 },
          { utf8: ' there.', tOffsetMs: 500 }
        ]
      }
    ]
  });
  const parsed = YST.parseJson3Captions(body);
  assert.equal(parsed[0].text, 'Hello, there.');
  assert.deepEqual(parsed[0].words.map((w) => [w.text, w.start, w.end]), [
    ['Hello', 0, 0.2],
    [',', 0.2, 0.5],
    ['there.', 0.5, 1]
  ]);
});

test('progressive reveal tokens and prefixes', () => {
  const en = YST.revealTokens('No one disturbs me. This is my party.', 'en');
  assert.equal(YST.revealPrefix(en, 0), 'No');
  assert.equal(YST.revealPrefix(en, 0.5), 'No one disturbs me.');
  assert.equal(YST.revealPrefix(en, 0.6), 'No one disturbs me. This');
  assert.equal(YST.revealPrefix(en, 1), 'No one disturbs me. This is my party.');
  const zh = YST.revealTokens('没人打扰我。这是我的派对。', 'zh-Hans');
  assert.equal(zh.length, 13);
  assert.equal(YST.revealPrefix(zh, 0), '没');
  assert.equal(YST.revealPrefix(zh, 1), '没人打扰我。这是我的派对。');
  assert.equal(YST.revealPrefix([], 0.5), '');
});

  const parseJson3 = YST.parseJson3Captions;

test('parseJson3Captions reads timedtext events, strips markers, dedupes and sorts', () => {
  const body = JSON.stringify({
    wireMagic: 'pb3',
    events: [
      { tStartMs: 1000, segs: [{ utf8: 'Hello' }, { utf8: ' world' }] },
      { tStartMs: 1700, segs: [{ utf8: '\n' }] },
      { tStartMs: 1800, segs: [{ utf8: '>> Next' }, { utf8: ' line.' }] },
      { tStartMs: 1830, segs: [{ utf8: 'Next line.' }] },
      { tStartMs: 2500, segs: [{ utf8: 'Next line.' }] },
      { tStartMs: 'bad', segs: [{ utf8: 'skip' }] },
      { tStartMs: 3000, segs: [{ utf8: '   ' }] },
      { tStartMs: 500, segs: [{ utf8: 'Earlier' }] }
    ]
  });
  const parsed = YST.parseJson3Captions(body);
  assert.deepEqual(parsed.map((s) => [s.i, s.start, s.end, s.t, s.text]), [
    [0, 0.5, 1, '0:00', 'Earlier'],
    [1, 1, 1.8, '0:01', 'Hello world'],
    [2, 1.8, 2.5, '0:01', 'Next line.'],
    [3, 2.5, 3.5, '0:02', 'Next line.']
  ]);
  assert.deepEqual(parsed[2].words, [{ text: 'Next line.', start: 1.8, end: 2.5 }]);
  assert.deepEqual(YST.parseJson3Captions('not json'), []);
  assert.deepEqual(YST.parseJson3Captions('{}'), []);
  assert.equal(parseJson3, YST.parseJson3Captions);
});

test('extractWatchInfo reads client config, title and original caption language', () => {
  const player = {
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'Zq4nJ3eSYkI', title: 'A "quoted" 🎄 title' },
    captions: {
      playerCaptionsTracklistRenderer: {
        defaultAudioTrackIndex: 0,
        audioTracks: [{ defaultCaptionTrackIndex: 0, captionTrackIndices: [3, 0, 1, 2] }],
        captionTracks: [
          { languageCode: 'en', kind: 'asr', vssId: 'a.en', name: { simpleText: 'English (auto-generated)' } },
          { languageCode: 'id', kind: 'asr', vssId: 'a.id', name: { simpleText: 'Indonesian (auto-generated)' } },
          { languageCode: 'ja', kind: 'asr', vssId: 'a.ja', name: { simpleText: 'Japanese (auto-generated)' } },
          { languageCode: 'ko', kind: 'asr', vssId: 'a.ko', name: { simpleText: 'Korean (auto-generated)' } }
        ]
      }
    }
  };
  const html = `
    <script>var ytcfg = {"INNERTUBE_CLIENT_VERSION":"2.20261222.00.00","VISITOR_DATA":"CgtY","HL":"en","GL":"CH"};</script>
    <script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>
  `;
  const info = YST.extractWatchInfo(html);
  assert.equal(info.clientVersion, '2.20261222.00.00');
  assert.equal(info.visitorData, 'CgtY');
  assert.equal(info.hl, 'en');
  assert.equal(info.gl, 'CH');
  assert.equal(info.title, 'A "quoted" 🎄 title');
  assert.equal(info.sourceLang, 'ko');
  assert.equal(info.playability, 'OK');
  assert.equal(info.defaultTrackTitle, 'Korean (auto-generated)');
  assert.deepEqual(info.tracks.map((t) => [t.title, t.languageCode, t.kind, t.vssId, t.isDefault]), [
    ['English (auto-generated)', 'en', 'asr', 'a.en', false],
    ['Indonesian (auto-generated)', 'id', 'asr', 'a.id', false],
    ['Japanese (auto-generated)', 'ja', 'asr', 'a.ja', false],
    ['Korean (auto-generated)', 'ko', 'asr', 'a.ko', true]
  ]);

  const body = YST.buildPanelRequestBody(info, 'Zq4nJ3eSYkI', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/143.0.0.0 Safari/537.36');
  assert.equal(body.panelId, 'PAmodern_transcript_view');
  assert.equal(body.context.client.platform, 'DESKTOP');
  assert.equal(body.context.client.osName, 'Macintosh');
  assert.equal(body.context.client.visitorData, 'CgtY');
  assert.equal(body.context.client.clientVersion, '2.20261222.00.00');
});

test('parsePanelSegments walks the nested timeline response', () => {
  const json = {
    content: {
      engagementPanelSectionListRenderer: {
        content: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [
                    {
                      timelineItemViewModel: {
                        contentItems: [
                          { transcriptSegmentViewModel: { timestamp: '0:00', simpleText: '  first   line  ' } },
                          { transcriptSegmentViewModel: { timestamp: '0:07', simpleText: 'second\nline' } },
                          { transcriptSegmentViewModel: { timestamp: 'nope', simpleText: 'skipped' } },
                          { transcriptSegmentViewModel: { timestamp: '1:02:03', simpleText: '   ' } },
                          { transcriptSegmentViewModel: { timestamp: '1:05', simpleText: 'third' } }
                        ]
                      }
                    }
                  ]
                }
              }
            ]
          }
        }
      }
    }
  };
  const segments = YST.parsePanelSegments(json);
  assert.deepEqual(segments, [
    { i: 0, start: 0, t: '0:00', text: 'first line' },
    { i: 1, start: 7, t: '0:07', text: 'second line' },
    { i: 2, start: 65, t: '1:05', text: 'third' }
  ]);
});

test('chunkSegments keeps order and respects the budget', () => {
  const segs = Array.from({ length: 5 }, (_, i) => ({ i, text: 'x'.repeat(40) }));
  const chunks = YST.chunkSegments(segs, 150);
  assert.deepEqual(chunks.map((c) => c.map((s) => s.i)), [[0, 1, 2], [3, 4]]);
  assert.deepEqual(YST.chunkSegments([], 150), []);
  const big = [{ i: 0, text: 'x'.repeat(500) }, { i: 1, text: 'y' }];
  assert.deepEqual(YST.chunkSegments(big, 100).map((c) => c.map((s) => s.i)), [[0], [1]]);
});

test('parseTranslation accepts plain, fenced and wrapped output and reports gaps', () => {
  const ids = [10, 11, 12];
  const fenced = '```json\n[{"i":10,"text":"a"},{"i":"11","text":"b\\n c"}]\n```';
  const res = YST.parseTranslation(fenced, ids);
  assert.equal(res.byId.get(10), 'a');
  assert.equal(res.byId.get(11), 'b c');
  assert.deepEqual(res.missing, [12]);

  const wrapped = 'Here you go:\n[{"i":10,"text":"a"},{"i":11,"text":"b"},{"i":12,"text":"c"},{"i":99,"text":"drop"}]\nDone.';
  const res2 = YST.parseTranslation(wrapped, ids);
  assert.deepEqual(res2.missing, []);
  assert.equal(res2.byId.size, 3);
  assert.equal(res2.byId.has(99), false);

  assert.throws(() => YST.parseTranslation('not json at all', ids), /JSON array/);
  assert.throws(() => YST.parseTranslation('{"i":10,"text":"a"}', ids), /not a JSON array/);
});

test('prompt builders include the right context and instructions', () => {
  const items = [{ i: 0, t: '0:00', text: '안녕하세요' }];
  const translate = YST.buildTranslateMessages({
    title: 'Test video',
    sourceLang: 'Korean',
    targetName: 'English',
    items,
    prev: [{ i: 9, t: '0:00', src: 'before', tr: 'earlier' }],
    next: [{ i: 1, t: '0:02', src: 'after' }]
  });
  assert.equal(translate.length, 2);
  assert.equal(translate[0].role, 'system');
  assert.match(translate[0].content, /from Korean into English/);
  assert.match(translate[1].content, /Test video/);
  assert.match(translate[1].content, /Previous context/);
  assert.match(translate[1].content, /Next context/);
  assert.ok(translate[1].content.includes(JSON.stringify(items)));

  const review = YST.buildReviewMessages({
    title: 'Test video',
    sourceLang: 'Korean',
    targetName: 'English',
    items: [{ i: 0, t: '0:00', src: '안녕하세요', draft: 'Hi' }]
  });
  assert.match(review[0].content, /quality control/);
  assert.match(review[1].content, /"src":"안녕하세요","draft":"Hi"/);
  assert.doesNotMatch(review[1].content, /Previous context/);

  const revision = YST.buildRevisionMessages({
    title: 'Test video',
    sourceLang: 'Korean',
    targetName: 'Simplified Chinese',
    items: [{ i: 0, t: '0:00', src: '안녕하세요', current: '你好' }],
    instructions: 'Use a casual tone and keep brand names in English'
  });
  assert.match(revision[0].content, /Use a casual tone and keep brand names in English/);
  assert.match(revision[1].content, /"current":"你好"/);
});

test('cue timing and lookup', () => {
  assert.equal(YST.cueEnd(0, 14, 'x'.repeat(50), 100), 7);
  assert.equal(YST.cueEnd(0, 5, 'x'.repeat(50), 100), 5);
  assert.equal(YST.cueEnd(10, NaN, 'x', 100), 13);
  assert.equal(YST.cueEnd(95, NaN, 'x'.repeat(500), 100), 100);
  const segs = [{ start: 0 }, { start: 5 }, { start: 10 }];
  assert.equal(YST.findCueIndex(segs, -1), -1);
  assert.equal(YST.findCueIndex(segs, 0), 0);
  assert.equal(YST.findCueIndex(segs, 7), 1);
  assert.equal(YST.findCueIndex(segs, 10), 2);
  assert.equal(YST.findCueIndex(segs, 1000), 2);
});

test('countJsonItems counts entries in partial streamed output', () => {
  assert.equal(YST.countJsonItems(''), 0);
  assert.equal(YST.countJsonItems('[{"i":0,"text":"a"'), 1);
  assert.equal(YST.countJsonItems('[\n{"i": 0, "text": "a"},\n{"i": 12, "text": "b"},'), 2);
  assert.equal(YST.countJsonItems('{"i": -1} "i": "not a number"'), 1);
});

test('languageName', () => {
  assert.equal(YST.languageName('ko'), 'Korean');
  assert.equal(YST.languageName(''), 'the source language');
  assert.match(YST.languageName('zh-Hans'), /Chinese/);
});
