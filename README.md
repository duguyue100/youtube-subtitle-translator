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
4. Click **Translate subtitles**. The panel shows a live stage checklist with streamed progress:
   - **Fetch transcript from YouTube**
   - **Translate subtitles** — shows `model thinking…` and `writing 37/212 lines` as the response streams in (plus `chunk 1/2` on long videos)
   - **Review translation for quality** — streams line progress for the review pass
5. The translated subtitles are overlaid on the video, synced to playback.
6. Transcript and translation are cached in `chrome.storage.local` (keyed by video ID and target language). Reloading the page or coming back to the video restores the transcript and translation immediately with "Loaded cached translation — saved …"; no API call is made unless you ask for a new translation. A revision with instructions also updates the cached copy. If you leave while the review pass is still running, the translated draft is cached and restored with a notice; if the review finishes in another open tab, this page updates to the reviewed version automatically.
7. If something is not to your taste, type instructions in **Not happy? Add instructions and re-translate** (for example "use a casual tone, keep brand names in English") and click **Apply instructions & re-translate**.
8. Use **Hide subtitles / Show subtitles** to toggle the overlay. Each target language has its own cached result.

## How it works

- `content.js` — panel UI, stage checklist, overlay rendering (synced with `video.currentTime`), local cache restore, orchestration of translate → review calls, revision flow.
- `lib.js` — pure helpers: prompt builders, strict JSON array parsing, transcript parsing, chunking, streamed-progress counting, cue timing. Also loaded in Node tests.
- `background.js` — service worker. Fetches the watch page and YouTube's `youtubei/v1/get_panel` transcript endpoint (no PoToken needed), then streams chat-completion requests from OpenCode and forwards progress events to the panel.
- API endpoint: tries `https://opencode.ai/inference/go/openai/v1/chat/completions` first and automatically falls back to `https://opencode.ai/inference/openai/v1/chat/completions` when the key has no Go subscription or the model is pay-as-you-go only. A working base is remembered until the service worker restarts.
- Cache keys in `chrome.storage.local`: `tr:<videoId>` for the transcript and `res:<videoId>:<target>` for a translation. `unlimitedStorage` is enabled so the cache is not capped at the default 10 MB.

## Tests

```sh
node --test
```

The unit tests cover transcript parsing, get_panel request encoding, prompt construction, model output parsing, streamed progress counting, chunking, and cue timing.

## Known limits

- Captions come from YouTube's undocumented `get_panel` transcript endpoint, which returns the video's default/original transcript. If YouTube changes that endpoint, caption fetching breaks until updated. Videos without captions, private, or age-restricted videos may fail.
- Subtitles are timed from transcript segment start times plus a reading-time estimate capped by the next segment; there are no per-word timings. Native YouTube captions are switched off once when the overlay first appears.
- Live streams are not handled.
- The key needs access to the chosen model through OpenCode Go or Console pay-as-you-go credits.
- Cache entries are never evicted automatically; each video + language is roughly a few tens of KB. Storage is tied to this Chrome profile and extension install (removing the extension clears it; loading the unpacked folder from a different path creates a new extension ID with empty storage).
- If you change the model mid-translation, subsequent calls use the new model.
