# FFXIV Eorzean Symphony 2027 — Dedicated MV3 Extension Plan

## Goal
Reliably monitor the SCFTA ticketing page (`https://seatme.scfta.org/single/33058`) for **FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-** inside the user's real browser session and alert immediately when tickets become available—without scalping, getting blocked, or suffering from browser-tab sleep/autoplay limitations.

## Architectural Decisions

### 1. Manifest V3 Chrome/Edge Extension (`extension/`)
Chosen over evolving the Tampermonkey userscript because Chrome MV3 APIs directly resolve the core reliability gaps:
- **`chrome.alarms`**: Schedules checks in the background service worker, immune to background tab `setTimeout` throttling.
- **`chrome.offscreen` (`AUDIO_PLAYBACK`)**: Synthesizes alarm audio via Web Audio API reliably without requiring prior clicks on reloaded pages.
- **`chrome.tabs.update(tabId, { autoDiscardable: false })`**: Prevents Chrome Memory Saver from discarding the watched tab.
- **`chrome.power.requestKeepAwake('system')`**: Keeps the PC awake while watching (while allowing the monitor to sleep), automatically released when paused.
- **`chrome.tabs.onUpdated`**: Tracks the watched tab across Queue-it redirects (`*.queue-it.net`) and error pages where a userscript `@match` stops executing.

### 2. Layer Separation & Testability
- **`src/shared/`**: Pure configuration, storage helpers, and state classification (`classifier.js`) + backoff scheduling (`scheduler.js`) with zero DOM/browser coupling so they can be verified offline with `node --test`.
- **`src/content/detector.js`**: Thin DOM observer on `seatme.scfta.org/single/*`. Collects visible text and positive purchase UI signals via `MutationObserver` + settle timeout and forwards a raw snapshot to the service worker.
- **`src/background/`**: Split into `index.js` (event wiring), `watcher.js` (tab lifecycle, check orchestration, Queue-it protection, alarms, keep-awake), and `notifier.js` (offscreen audio, desktop notifications, badge state, `ntfy.sh`, and Discord webhook).
- **`src/offscreen/`**: Dedicated minimal audio synthesis document.
- **`src/popup/`**: Compact dashboard + settings UI showing live status, countdown, rolling check history, quick controls, and configuration stored strictly in `chrome.storage.local` (no hardcoded secrets/webhooks).

### 3. 5-State Detection Machine
Replaces binary negative-match detection with explicit states:
- **`SOLD_OUT`**: Event title matched + known sold-out phrasing present → schedule next jittered check.
- **`AVAILABLE`**: Event title matched + sold-out phrasing absent + positive purchase UI signal present → stop reloads, full alarm (audio, persistent desktop notification, phone/Discord push, optional tab focus).
- **`CHANGED_UNKNOWN`**: Event title matched + sold-out phrasing absent, but no recognized purchase UI → stop reloads (safe default) and trigger a distinct soft-warning alert so wording changes don't look like false certainties.
- **`IN_QUEUE`**: Redirected to `queue-it.net` or waiting room text detected → **pause reloads** (preserves queue place), show amber `Q` badge, optional heads-up alert, wait for redirect back.
- **`ERROR`**: Timeout, network/5xx error, or missing event title → orange `ERR` badge, retry with capped exponential backoff + jitter.

### 4. Secret & Credential Hygiene
- `ntfyTopic` and `discordWebhookUrl` default to empty strings and live exclusively in `chrome.storage.local`.
- No tokens or personal endpoints are ever committed to source control.
