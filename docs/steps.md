# FFXIV Ticket Watcher — Project Steps

## Completed Steps
- [x] **MVP — Dedicated MV3 Extension (`extension/`)**: Migrated from the initial Tampermonkey userscript (`ffxiv-ticket-watcher.user.js`) to a Chrome/Edge Manifest V3 extension monitoring `https://seatme.scfta.org/single/33058`.
- [x] **Reliable Background Scheduling & Keep-Awake**: Implemented `chrome.alarms` polling with configurable interval + jitter, capped exponential backoff on errors, tab discard protection (`autoDiscardable: false`), and optional PC keep-awake (`chrome.power`).
- [x] **5-State Page Detection & Queue-it Safety**: Built the pure classifier (`src/shared/classifier.js`) and DOM observer (`src/content/detector.js`) to distinguish `SOLD_OUT`, `AVAILABLE` (including SCFTA D2M 3D seat map canvas, legend, and buy controls), `CHANGED_UNKNOWN`, `IN_QUEUE` (pausing reloads to preserve queue position), and `ERROR`.
- [x] **Multi-Channel Alerting**: Added offscreen Web Audio alarm playback (`chrome.offscreen`), persistent desktop notifications with one-click tab focus and silence actions, live toolbar badge states, optional auto-focus, and optional `ntfy.sh` phone push & Discord webhook integration (stored locally in `chrome.storage.local`).
- [x] **Popup Dashboard & Settings UI**: Created the Dashboard (live status, countdown, quick controls, rolling 50-check history) and Settings tab with URL/input sanitization.
- [x] **Offline Unit Tests**: Added `tests/core.test.mjs` covering Queue-it URL/screen detection, SCFTA D2M/legend classification, backoff/jitter math, and settings normalization (11/11 passing via `node --test`).
- [x] **Codebase Comments & Documentation**: Added JSDoc and inline comments across all extension source modules (`extension/src/**`) and `tests/core.test.mjs`, documented architecture in `docs/plan.md`, updated `README.md` for the MV3 extension, and added `.gitignore`.
- [x] **Load & Pin Extension Locally**: Loaded `extension/` unpacked in Chrome/Edge (`chrome://extensions` → Developer mode → Load unpacked) and pinned the toolbar icon.
- [x] **Configure & Test Remote Alerts**: Configured remote alert settings (`ntfy.sh` topic and/or Discord webhook URL) in **Settings** and verified delivery with **Test Alert**.
- [x] **Verify Local Alerts**: Click **Test Alert** in the popup to confirm desktop notifications, offscreen alarm chime, volume level, and **Silence Alarm** behavior.
- [x] **Long-Run Stability Check**: Leave **Start Watching** active across several intervals to confirm jittered reloads, keep-awake, and tab discard protection work smoothly with no false positives.
- [x] **Commit Current Milestone**: Reviewed `git status`, verified no personal `ntfy.sh` topics or Discord webhook URLs are present, and committed the MV3 extension, commented source files, unit tests, `.gitignore`, `docs/`, and updated `README.md`.
- [x] **Live Smoke Test on SCFTA**: Verified `SOLD_OUT` detection, `OK` badge, and history logging on `https://seatme.scfta.org/single/33058`; temporarily tested live `AVAILABLE` detection (D2M seat map / 3D canvas), auto-focus/alarm stop behavior, and phone (`ntfy.sh`) & Discord webhook alerts against on-sale event `https://seatme.scfta.org/single/31718` (including fixing UTF-8 `ntfy.sh` JSON publishing & topic URL sanitization), then restored `33058`.
- [x] **Expanded Automated Tests**: Added zero-dependency Node.js unit/integration tests for `watcher.js` state transitions (`tests/watcher.test.mjs` with mocked `chrome.*` APIs in `tests/helpers/chrome-mock.mjs`) and `detector.js` DOM signal extraction, grace period, and watcher integration (`tests/detector.test.mjs` with `tests/helpers/dom-mock.mjs`) — 47/47 passing via `node --test`.
- [x] **Seat Availability Details in Alerts**: Implemented Option 1 per-section inventory enrichment — only after `AVAILABLE` is confirmed, `detector.js` reads SCFTA's same-origin `/api/sectionAvailability`, `/api/pricing`, and `/api/settings` JSON (with automatic DOM fallback), and `classifier.js` + `notifier.js` format open sections, exact seat counts, per-section all-in price ranges, seat-type breakdowns (`standard`, `accessible`, `obstructed`, `listening-only`, `standing`, `VIP`), GA status, and other open dates across desktop notifications, `ntfy.sh`, and structured Discord embed fields — verified against 30 live SCFTA events and 56/56 offline tests via `node --test`.

## Next Steps (Immediate Verification & Rollout)
- [ ] **Test Edge-Case Variances**: Test against different variances shown in the conversation 'laywer by laer code explanation'.
- [ ] **Mobile & Managed Work Laptop Workarounds**: Think of workarounds for mobile and for a work laptop where browser extensions are managed by an organization.


## Future Enhancements (Post-MVP)
- [ ] **Remote Queue-it Alerts & Auto-Resume**: Optionally forward `IN_QUEUE` alerts to `ntfy.sh` / Discord and ensure smooth automatic re-checking as soon as Queue-it redirects back to the seat page.
- [ ] **Diagnostics Snapshot for Markup Changes**: Add a popup action to copy the latest sanitized DOM/signal snapshot when `CHANGED_UNKNOWN` or `ERROR` occurs so selector updates are fast if SCFTA changes its page structure.
- [ ] **Packaging Script**: Add a simple script to bundle `extension/` into a versioned `.zip` archive in `dist/` for easy backup or sharing.
