# YT Subtitle Translator

A small personal Chrome extension (Manifest V3) that translates a YouTube video's full subtitle track into English or Simplified Chinese using an OpenCode-hosted LLM. It translates in one pass, then runs a second review pass over the whole translation to catch mistranslations, omissions, and awkward phrasing. You can add instructions and re-translate as many times as you like.

No build step, no dependencies.

## Install

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this repository folder.

## Use

1. Open a YouTube watch page (for example `https://www.youtube.com/watch?v=Zq4nJ3eSYkI`).
2. Click the **文A Translate** button at the bottom-right and paste your OpenCode API key into the panel.
   The key, model, target language, and subtitle size are saved in `chrome.storage.local`, so you only enter them once. They are restored on page loads, new tabs, and browser restarts. The panel shows "Saved in this browser · ends in …" once the key is stored. The key is sent only to `opencode.ai`.
3. Pick **English** or **简体中文**, optionally change the model (default `deepseek-v4.1-flash`), and adjust **Subtitle size** (80%–250%; default 130%).
4. Pick **Source subtitles** (per video). **Auto** uses the video's original language and prefers manual/creator-uploaded captions over auto-generated captions when both exist. The list shows every caption track the video's player exposes (for example `English (manual)` vs `English (auto-generated)`, or each auto-generated language). Each source track has its own transcript/translation cache.
5. Click **Translate subtitles**. The panel shows a live stage checklist with streamed progress:
   - **Fetch transcript from YouTube**
   - **Translate subtitles** — shows `model thinking…` and `writing 37/391 lines` as the response streams in (plus `chunk 1/2` on long videos)
   - **Review translation for quality** — streams line progress for the review pass
6. The translated subtitles are overlaid on the video, synced to playback. Transcript blocks are split into complete sentences (sentences continued across blocks are merged, and run-on auto-generated text is capped at ~9.5s per cue); each sentence's timing is estimated from the source speech timing, and its text streams in progressively as it is spoken while staying in one subtitle block.
7. Transcript and translation are cached in `chrome.storage.local` (keyed by video ID, source track, and target language). Reloading the page or coming back to the video restores the transcript and translation immediately with "Loaded cached translation — saved …"; no API call is made unless you ask for a new translation. A revision with instructions also updates the cached copy. If you leave while the review pass is still running, the translated draft is cached and restored with a notice; if the review finishes in another open tab, this page updates to the reviewed version automatically.
8. If something is not to your taste, type instructions in **Not happy? Add instructions and re-translate** (for example "use a casual tone, keep brand names in English") and click **Apply instructions & re-translate**.
9. Use **Hide subtitles / Show subtitles** to toggle the overlay. Each target language and source track has its own cached result.

## How it works

- `content.js` — panel UI, stage checklist, overlay rendering (synced with `video.currentTime`, progressive sentence reveal), local cache restore, source-track selection, orchestration of translate → review calls, revision flow.
- `page.js` — MAIN-world bridge that reads the page's `ytcfg` client context, and builds a timedtext request for a chosen player caption track using YouTube's proof-of-origin token (`pot`) captured from the player's own caption request.
- `lib.js` — pure helpers: prompt builders, strict JSON array parsing, transcript parsing (panel and timedtext JSON3), track-menu parsing, sentence splitting and timing, chunking, streamed-progress counting, reveal tokens. Also loaded in Node tests.
- `background.js` — service worker. Fetches the watch page (including the player's caption-track list) and YouTube's `youtubei/v1/get_panel` transcript endpoint; non-default player tracks are read from the captured timedtext URL. Then streams chat-completion requests from OpenCode and forwards progress events to the panel.
- Source tracks: the dropdown comes from the player's caption tracks in the watch page (`English`, `English (auto-generated)`, other languages). Auto prefers a manual track matching the video's original language when present, otherwise the default transcript track. Transcript-panel continuation tokens are still used when YouTube provides them; otherwise non-default tracks are fetched from the player via the captured `pot`.
- API endpoint: tries `https://opencode.ai/inference/go/openai/v1/chat/completions` first and automatically falls back to `https://opencode.ai/inference/openai/v1/chat/completions` when the key has no Go subscription or the model is pay-as-you-go only. A working base is remembered until the service worker restarts.
- Cache keys in `chrome.storage.local`: `tr:<videoId>` / `res:<videoId>:<target>` for Auto, and `tr:<videoId>:<track>` / `res:<videoId>:<track>:<target>` for explicit source tracks. `unlimitedStorage` is enabled so the cache is not capped at the default 10 MB.

## Tests

```sh
node --test
```

The unit tests cover transcript parsing (panel and JSON3), track-menu parsing, sentence splitting and cue timing, progressive reveal, get_panel request encoding, prompt construction, model output parsing, streamed progress counting, and chunking.

## Known limits

- The default/Auto transcript comes from YouTube's undocumented `get_panel` transcript endpoint; other source tracks are read from the player's timedtext endpoint (using a token minted in the page). If YouTube changes either endpoint or its token requirements, caption fetching breaks until updated. Videos without captions, private, or age-restricted videos may fail.
- Source track choices come from the caption tracks in the watch page's player response. If a video is showing a pre-roll ad or the player has not initialized yet, selecting a non-default track may ask you to start the video / close the ad and retry.
- Sentence timing is estimated from transcript block start times and reading/speech-rate heuristics — there are no word-level timestamps. Sentences are kept whole where possible, and long run-on auto-generated text is split at ~9.5s / ~80–120 characters. The progressive reveal fills the sentence in proportion to its estimated duration. Native YouTube captions are switched off once when the overlay first appears.
- Caches from versions before sentence-level cues are ignored once (their line mapping differs); translate that video again to rebuild the cache.
- Live streams are not handled.
- The key needs access to the chosen model through OpenCode Go or Console pay-as-you-go credits.
- Cache entries are never evicted automatically; each video + source + language is roughly a few tens of KB. Storage is tied to this Chrome profile and extension install (removing the extension clears it; loading the unpacked folder from a different path creates a new extension ID with empty storage).
- If you change the model mid-translation, subsequent calls use the new model.
