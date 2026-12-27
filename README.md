# YT Subtitle Translator

Personal Chrome MV3 extension that translates a YouTube video's subtitles into English or Simplified Chinese with an OpenCode-hosted LLM, runs a review pass, and overlays the result on the video. Supports re-translation with instructions and local caching. No build step, no dependencies.

## Install

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this folder.

## Use

1. Open a YouTube watch page and click **文A Translate**. Paste your OpenCode API key. The key, model, target language, source track, and subtitle size are saved in `chrome.storage.local`; the key is sent only to `opencode.ai`.
2. Choose the target language, model (default `deepseek-v4.1-flash`), and **Source subtitles**. **Auto** uses the original language and prefers manual captions over auto-generated ones. Each source track is cached separately. Adjust size, left/right margin, and bottom position with the layout sliders; they apply live and are saved.
3. Click **Translate subtitles**. The panel shows progress for fetch → translate → review.
4. Subtitles are overlaid left-aligned in a two-row rolling view: the previous sentence stays on top and the current sentence streams on the bottom. Reloading restores the cached translation.
5. To adjust a translation, enter instructions and click **Apply instructions & re-translate**. **Hide/Show subtitles** toggles the overlay.

## Tests

```sh
node --test
```

## Known limits

- Captions come from undocumented YouTube endpoints and can break if YouTube changes them. Videos without captions, private/age-restricted videos, and live streams are unsupported.
- Non-default source tracks are read from the YouTube player; if an ad is playing or the player is not ready, start the video / close the ad and retry.
- Subtitle start/end timing comes from the player's caption track (word-level for auto-generated captions); if the player cannot be read, it falls back to transcript timestamps with estimated timing. Native captions are turned off when the overlay appears.
- The API key needs access to the chosen model through OpenCode Go or pay-as-you-go credits. Cache entries are never evicted automatically and are removed with the extension.
