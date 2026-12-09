# FFXIV Eorzean Symphony 2027 — Ticket Watcher Extension

A Manifest V3 Chrome / Edge browser extension that monitors the Segerstrom Center for the Arts (SCFTA) seat page for **FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-** (Sat, Jul 10, 2027, 7:30 PM, Segerstrom Hall) and alerts you immediately when tickets become available.

- **Seat page:** https://seatme.scfta.org/single/33058
- **Event page:** https://www.scfta.org/events/2027/final-fantasy-xiv-orchestra-concert-2027-eorzean-symphony

> **Alert-only:** This extension never buys tickets, reserves seats, submits forms, or bypasses Queue-it. It simply refreshes the page on a polite schedule in your real browser session and notifies you when seats appear.

---

## Features

- **Reliable offscreen alarm sound (`chrome.offscreen`)**: Plays a looping Web Audio chime when tickets appear—no prior click on the reloaded tab required.
- **No tab sleeping (`autoDiscardable: false`)**: Prevents Chrome/Edge Memory Saver from discarding the watched seat tab.
- **PC keep-awake (`chrome.power`)**: Optionally prevents your computer from going to sleep while watching (your monitor can still turn off) and releases automatically when paused.
- **Queue-it safe**: Detects `*.queue-it.net` / `queue.scfta.org` redirects or waiting-room screens and **pauses reloads** automatically so you never lose your spot in line.
- **5-state page detection**: Distinguishes `SOLD_OUT`, `AVAILABLE` (positive seat map / buy controls detected), `CHANGED_UNKNOWN` (soft warning if the "no tickets" message disappears without recognized seat UI), `IN_QUEUE`, and `ERROR` (retried with capped exponential backoff + jitter).
- **Dashboard & multi-channel alerts**: Live toolbar badge, rolling history of up to 50 checks, persistent desktop notifications with one-click tab focus and silence actions, optional auto-focus of the ticket tab, plus optional **`ntfy.sh`** phone push and **Discord webhook** alerts — automatically enriched with per-section seat counts, all-in price ranges, seat-type breakdowns (`standard`, `accessible`, `obstructed`, `listening-only`, `VIP`), and other open dates when tickets appear.
- **Non-intrusive update notifications & changelog**: Checks [`updates.json`](updates.json) on GitHub every 12 hours (opt-out in Settings) and displays a dismissible banner in the popup with direct links to GitHub Releases and [`CHANGELOG.md`](CHANGELOG.md) whenever a newer version is published.

---

## Installation (Chrome / Edge)

1. Clone or download this repository.
2. Open Chrome or Edge and navigate to `chrome://extensions` (or `edge://extensions`).
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the [`extension/`](extension/) folder inside this repository.
5. Click the puzzle-piece icon in your browser toolbar and **pin** **FFXIV Ticket Watcher** so you can see its live status badge at a glance.

### Updating to a Newer Version (Keeping Your Settings)

When a new version is published, the extension popup displays a subtle **Update available** banner with **Download Update** and **Changelog** links (see [`CHANGELOG.md`](CHANGELOG.md) for full release notes):

- **If you installed via `git clone`**: Run `git pull`, then click the **Reload (`↻`)** icon on **FFXIV Ticket Watcher** in `chrome://extensions` (`edge://extensions`).
- **If you installed from a release `.zip`**: Extract the new `.zip` **over your existing `extension/` folder** (replacing files in the same folder path), then click **Reload (`↻`)** in `chrome://extensions`. Keeping the same folder path preserves all saved settings, `ntfy.sh` topics, Discord webhooks, and check history.

---

## How to Use

### 1. Verify Alerts First
1. Click the **FFXIV Ticket Watcher** toolbar icon to open the popup.
2. *(Optional)* Switch to the **Settings** tab to adjust your polling interval or configure phone/Discord notifications, then click **Save Settings**.
3. Back on the **Dashboard** tab, click **Test Alert** to verify your desktop notification, alarm audio, and any configured `ntfy.sh` or Discord alerts.

### 2. Start Watching
1. Click **Start Watching** on the Dashboard.
2. The extension adopts an existing SCFTA seat tab (or opens a new one in the background), protects it from tab discarding, and checks it on a jittered schedule (default: every **2 minutes ± 30 seconds**).
3. When tickets are detected:
   - Automatic reloads **stop immediately** so you keep the live seat map.
   - The alarm sound loops, a persistent desktop notification appears (and repeats every minute until silenced), the toolbar badge turns green (`GO!`), and any configured `ntfy.sh` / Discord alerts fire.
   - If **Bring SCFTA tab to front when tickets appear** is enabled, the browser switches to the ticket tab automatically.
4. To silence an active alarm, click **Silence Alarm** in the popup banner, click the desktop notification, or click anywhere inside the watched SCFTA tab.

### Dashboard Controls

| Button | Action |
| --- | --- |
| **Start Watching / Pause Watching** | Starts or pauses scheduled checks (and toggles PC keep-awake accordingly). |
| **Check Now** | Immediately reloads and inspects the SCFTA seat page (starts watching if currently paused). |
| **Open Tab** | Focuses the watched SCFTA tab, or opens a new one if closed. |
| **Test Alert** | Sends a one-shot test to desktop notifications, offscreen audio, and any configured `ntfy.sh` / Discord endpoints. |
| **Clear** | Clears the recent check history list. |

### Toolbar Badge & Detection States

| State | Badge | Meaning & Behavior |
| --- | --- | --- |
| `PAUSED` | *(none)* | Watcher is paused; no reloads scheduled and keep-awake is released. |
| `CHECKING` | `...` (blue) | Reloading the SCFTA page and waiting for it to finish rendering. |
| `SOLD_OUT` | `OK` (slate) | Event page loaded and still shows no tickets available; next jittered check scheduled. |
| `AVAILABLE` | `GO!` (green) | Sold-out text is gone and positive seat/buy UI was detected. Reloads stop and full alarm fires. |
| `CHANGED_UNKNOWN` | `?!` (amber) | Sold-out text disappeared, but no recognized seat/buy controls were found. Reloads stop and a soft alert fires (if enabled) so you can verify manually. |
| `IN_QUEUE` | `Q` (gold) | Queue-it waiting room detected. Reloads are paused to preserve your place in line. |
| `ERROR` | `ERR` (red) | Page timed out, failed to load, or returned an error. Retries automatically with exponential backoff (up to 15 min) + jitter. |

---

## Settings & Optional Remote Alerts

All settings are configured inside the extension's **Settings** tab:

- **SCFTA Seat Page URL**: Defaults to `https://seatme.scfta.org/single/33058` (restricted to `https://seatme.scfta.org/*`).
- **Interval (min, ≥ 1)**: Base minutes between checks (`1–60`, default `2`).
- **Jitter (± sec)**: Random offset added/subtracted from each interval (`0–60`, default `30`, minimum effective delay `30s`).
- **Settle (sec)**: Maximum seconds to wait for the seat page to finish rendering before deciding (`10–90`, default `25`).
- **Keep PC awake while watching**: Uses `chrome.power` to keep the system awake while allowing the display to sleep (default `On`).
- **Bring SCFTA tab to front when tickets appear**: Focuses the ticket tab and window on an `AVAILABLE` alert (default `On`).
- **Play offscreen alarm sound & Alarm volume**: Toggles Web Audio chime and volume (`10%–100%`, default `60%`).
- **Soft alert when "no tickets" disappears without seat UI**: Alerts on `CHANGED_UNKNOWN` states (default `On`).
- **Notify if Queue-it waiting room activates (desktop + ntfy/Discord)**: Sends a desktop heads-up—and forwards to any configured `ntfy.sh` topic or Discord webhook—if Queue-it triggers (default `Off`).
- **Check for extension updates automatically**: Checks `updates.json` on GitHub every 12 hours and notifies via a subtle banner in the popup when a newer release exists (default `On`). You can also trigger a manual check anytime under **Settings → Extension Updates**.

### Optional: Phone Push via `ntfy.sh`
1. Install the **ntfy** app on iOS or Android.
2. Subscribe to a **long, hard-to-guess topic name** (treat it like a password, since `ntfy.sh` topics are public to anyone who knows the name).
3. Enter that topic name in **Settings → ntfy.sh Topic**, click **Save Settings**, and test with **Test Alert**.

### Optional: Discord Webhook
1. In your private Discord server, open **Server Settings → Integrations → Webhooks → New Webhook** and copy the webhook URL.
2. Paste the URL (`https://discord.com/api/webhooks/...`) into **Settings → Discord Webhook URL**, click **Save Settings**, and test with **Test Alert**.

---

## Privacy, Security & Permissions

- **No secrets in source control**: All user-configured values (including `ntfy.sh` topics and Discord webhook URLs) default to empty strings and are stored strictly locally in your browser via `chrome.storage.local`. Never commit personal webhook URLs or topic names to git.
- **Minimal, scoped permissions**:
  - `alarms`, `storage`, `tabs`, `notifications`, `offscreen`, `power`: Required for reliable background scheduling, tab discard protection, desktop/audio alerts, and keep-awake.
  - Host permissions are limited strictly to `https://seatme.scfta.org/*`, `https://ntfy.sh/*`, and `https://discord.com/api/webhooks/*` (`discordapp.com`).

---

## Project Structure & Offline Tests

```text
CHANGELOG.md                    # Keep a Changelog version history
updates.json                    # Public release metadata read by the extension updater
scripts/
└── package-release.mjs         # Validates version/changelog, syncs updates.json, zips dist/
extension/
├── manifest.json               # Manifest V3 extension definition (SemVer version)
├── icons/                      # Extension toolbar & notification icons
└── src/
    ├── background/
    │   ├── index.js            # Chrome event & message listeners
    │   ├── watcher.js          # Tab lifecycle, scheduling, Queue-it guard, state transitions
    │   ├── notifier.js         # Badge, desktop notifications, offscreen audio, ntfy & Discord
    │   └── updater.js          # Periodic/manual update checks against GitHub updates.json
    ├── content/
    │   └── detector.js         # DOM observer & seat/buy signal collector on seatme.scfta.org
    ├── offscreen/
    │   ├── offscreen.html      # Minimal offscreen audio host
    │   └── offscreen.js        # Web Audio API chime synthesizer
    ├── popup/
    │   ├── popup.html          # Dashboard & Settings UI
    │   ├── popup.css           # Dark-theme styling
    │   └── popup.js            # Popup state rendering & controls
    └── shared/
        ├── constants.js        # States, alarm/message names, default settings & update config
        ├── classifier.js       # Pure 5-state page classification logic
        ├── scheduler.js        # Jitter & exponential backoff math
        ├── storage.js          # Settings normalization & chrome.storage.local helpers
        └── version.js          # Pure SemVer comparison & update-URL sanitization
tests/
├── helpers/
│   ├── chrome-mock.mjs         # In-memory MV3 chrome.* API mock for offline tests
│   └── dom-mock.mjs            # Lightweight DOM/MutationObserver/timer harness for detector.js
├── core.test.mjs               # Offline unit tests for classifier, scheduler, settings & ntfy
├── watcher.test.mjs            # State-machine & tab-lifecycle tests for watcher.js
├── detector.test.mjs           # DOM signal extraction, grace-period & watcher integration tests
└── updater.test.mjs            # Version comparison, updater & release-packaging tests
```

### Running Unit Tests

Requires Node.js 22+:

```bash
node --test
```

### Packaging a New Release

1. Update `"version"` in `extension/manifest.json` (SemVer: `MAJOR.MINOR.PATCH`).
2. Add a matching `## [X.Y.Z] - YYYY-MM-DD` section to `CHANGELOG.md`.
3. Run the release script to validate, sync `updates.json`, and build `dist/ffxiv-ticket-watcher-vX.Y.Z.zip`:

```bash
node scripts/package-release.mjs
# Optional flags: --dry-run, --urgency recommended|critical, --summary "Short banner note"
```

4. Commit `extension/manifest.json`, `CHANGELOG.md`, and `updates.json`, tag `vX.Y.Z`, push to GitHub, and attach the `.zip` from `dist/` to the GitHub Release.

---

## Caveats & Etiquette

- **Keep your polling interval polite (`≥ 1–2 minutes`).** Checking too frequently may trigger Queue-it or rate limiting.
- **Keep your PC and browser running** while watching (enable *Keep PC awake* so your computer stays on even when the monitor sleeps).
- **Also subscribe to official announcements** (such as SCFTA's email list or membership presales) in case additional tickets or a second performance are announced.
