# Changelog

All notable changes to the **FFXIV Eorzean Symphony 2027 — Ticket Watcher** extension are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.3.0] - 2026-12-12

### Added
- **Built-in accessible-only detection (`ACCESSIBLE_ONLY`)**: When SCFTA's inventory API confirms that every open seat is in an accessible/ADA zone, the watcher shows an `ADA` toolbar badge and per-section popup breakdown while continuing jittered polling for standard seats instead of triggering a full alarm.
- **Deduplicated low-priority `ntfy.sh` notes**: When an `ntfy.sh` topic is configured, accessible-only drops send a single low-priority (`priority: 2`) note per distinct seat breakdown, while firing full multi-channel alarms immediately as soon as any standard or other non-accessible seat opens (and failing open on DOM-only fallback).

### Fixed
- **Minimized-window seat-map fallback**: When the event page renders without sold-out copy but the 3D seat map fails to initialize (such as in a minimized `0×0` window), `detector.js` now falls back to SCFTA's same-origin inventory API at settle timeout—gated on verified priced inventory to avoid pre-on-sale false positives—so `ACCESSIBLE_ONLY` and `AVAILABLE` classify reliably instead of falling through to `CHANGED_UNKNOWN`.

## [1.2.0] - 2026-12-08

### Added
- **Remote Queue-it alerts (`ntfy.sh` & Discord)**: When **Notify if Queue-it waiting room activates** is enabled in Settings, `IN_QUEUE` events now also forward to any configured `ntfy.sh` topic (high priority with hourglass/ticket tags) and Discord webhook (Queue-it gold embed with a reminder to keep the watched tab open), deduplicated across repeated Queue-it tab updates.

### Changed
- **Settings UI label**: Clarified the Queue-it toggle label to **Notify if Queue-it waiting room activates (desktop + ntfy/Discord)**.

## [1.1.0] - 2026-12-07

### Added
- **In-extension update notifications**: Periodically checks `updates.json` on GitHub (every 12 hours, opt-out in Settings) and displays a subtle, dismissible banner in the popup when a newer version is available — without interrupting ticket alerts or toolbar badge states.
- **Version badge & changelog links**: Added a clickable version pill (`v1.1.0`) in the popup header and an **Extension Updates** card in **Settings** with manual **Check for Updates**, **Download**, and **Changelog** links.
- **Post-update "What's new" notice**: Shows a one-time dismissible confirmation banner with a link to this changelog when the extension is upgraded.
- **Release packaging script (`scripts/package-release.mjs`)**: Validates `extension/manifest.json` against `CHANGELOG.md`, syncs `updates.json`, and bundles `dist/ffxiv-ticket-watcher-vX.Y.Z.zip` ready for GitHub Releases.
- **Offline tests for versioning & updates**: Added unit/integration tests covering semantic version comparison, update-URL sanitization, `updater.js` caching/dismissal/upgrade flows, and release script changelog parsing.

### Changed
- **SCFTA API timeout headroom**: Increased the same-origin SCFTA availability/settings fetch timeout in `detector.js` from `5.0s` to `6.5s` to avoid timeouts on large multi-date performances.

## [1.0.0] - 2026-12-06

### Added
- **Manifest V3 Chrome / Edge extension (`extension/`)**: Monitors `https://seatme.scfta.org/single/33058` using `chrome.alarms` with configurable polling interval, random jitter, capped exponential error backoff, tab discard protection (`autoDiscardable: false`), and optional PC keep-awake (`chrome.power`).
- **5-state page detection & Queue-it safety**: Distinguishes `SOLD_OUT`, `AVAILABLE`, `CHANGED_UNKNOWN`, `IN_QUEUE` (pausing reloads automatically to protect your queue position), and `ERROR`.
- **Multi-channel alerting**: Offscreen Web Audio looping chime (`chrome.offscreen`), persistent desktop notifications with one-click tab focus and silence actions, live toolbar badge states, optional tab auto-focus, plus optional `ntfy.sh` phone push and Discord webhook alerts.
- **Per-section seat availability enrichment**: On `AVAILABLE` detection, reads SCFTA's same-origin availability, pricing, and settings APIs (with DOM fallback) to report open sections, exact seat counts, all-in price ranges, seat-type breakdowns, GA status, and other open dates across the popup, desktop notifications, `ntfy.sh`, and Discord embeds.
- **Popup Dashboard & Settings UI**: Live watcher status, countdown timer, rolling 50-check history, and sanitized Settings form stored strictly locally in `chrome.storage.local`.
- **Offline automated test suite**: Zero-dependency Node.js test suite (`node --test`) covering `classifier.js`, `scheduler.js`, `storage.js`, `watcher.js`, and `detector.js`.

[Unreleased]: https://github.com/AkshayMysore87/ffxiv-ticket-watcher/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/AkshayMysore87/ffxiv-ticket-watcher/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/AkshayMysore87/ffxiv-ticket-watcher/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/AkshayMysore87/ffxiv-ticket-watcher/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/AkshayMysore87/ffxiv-ticket-watcher/releases/tag/v1.0.0
