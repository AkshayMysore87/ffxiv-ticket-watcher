/**
 * Extension popup UI controller (`popup.html`).
 *
 * All watcher logic stays in the background service worker; this script only:
 *   - Sends user actions via `chrome.runtime.sendMessage`
 *   - Renders status, metrics, and check history from persisted state
 *   - Stays live-synced while open via `chrome.storage.onChanged` and a 1s countdown tick
 */
import { MSG, STATES, STORAGE_KEYS } from '../shared/constants.js';

// Shorthand element lookup helper for popup.html IDs.
const $ = (id) => document.getElementById(id);

let latestState = null;
let latestSettings = null;
let countdownTimer = null;

/** Sends a typed command message to the background service worker. */
function send(type, extra = {}) {
  return chrome.runtime.sendMessage({ type, ...extra });
}

/** Formats an epoch timestamp (ms) into a local HH:MM:SS clock string. */
function formatTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** Formats the remaining time until `nextCheckAt` as `Xm YYs`, `Ys`, or `now`. */
function formatCountdown(nextCheckAt) {
  if (!nextCheckAt) return '—';
  const diffSec = Math.max(0, Math.round((nextCheckAt - Date.now()) / 1000));
  if (diffSec === 0) return 'now';
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${secs}s`;
}

/** Updates all Dashboard cards, badges, banners, metrics, and history from the latest state. */
function renderStatus(state, settings) {
  latestState = state;
  latestSettings = settings;

  const badge = $('status-badge');
  const key = (state.status || STATES.PAUSED).toLowerCase();
  badge.textContent = (state.status || STATES.PAUSED).replace('_', ' ');
  badge.className = `badge badge-${key}`;

  $('keep-awake-pill').classList.toggle('hidden', !(state.enabled && settings.keepAwake));
  $('alarm-banner').classList.toggle('hidden', !state.alarmActive);
  $('status-message').textContent = state.statusMessage || '';

  renderAvailabilityPanel(state);

  $('metric-checks').textContent = String(state.checkCount || 0);
  $('metric-last').textContent = formatTime(state.lastCheckedAt);
  $('metric-next').textContent = formatCountdown(state.nextCheckAt);

  const toggleBtn = $('btn-toggle');
  if (state.enabled) {
    toggleBtn.textContent = 'Pause Watching';
    toggleBtn.className = 'btn btn-pause';
  } else {
    toggleBtn.textContent = 'Start Watching';
    toggleBtn.className = 'btn btn-primary';
  }

  renderHistory(state.history || []);
}

/** Builds a clean two-column list of open sections (shared by the status card and Recent Checks). */
function populateSectionRows(listEl, breakdown, { compact = false } = {}) {
  listEl.textContent = '';
  for (const sec of breakdown) {
    const li = document.createElement('li');
    li.className = compact ? 'avail-row avail-row-compact' : 'avail-row';

    const left = document.createElement('div');
    left.className = 'avail-left';

    const name = document.createElement('span');
    name.className = 'avail-name';
    name.textContent = sec.name;
    left.appendChild(name);

    if (sec.seatTypesLabel) {
      const types = document.createElement('span');
      const isSpecialOnly =
        /accessible only|obstructed|listening-only|VIP/i.test(sec.seatTypesLabel);
      types.className = isSpecialOnly ? 'avail-types avail-types-note' : 'avail-types';
      types.textContent = sec.seatTypesLabel.replace(/,\s*/g, ' · ');
      left.appendChild(types);
    }

    const right = document.createElement('div');
    right.className = 'avail-right';

    const count = document.createElement('span');
    count.className = 'avail-count';
    const seatNum = Number(sec.availableSeats || 0).toLocaleString('en-US');
    count.textContent = `${seatNum} ${sec.availableSeats === 1 ? 'seat' : 'seats'}`;
    right.appendChild(count);

    if (sec.priceRange) {
      const price = document.createElement('span');
      price.className = 'avail-price';
      price.textContent = sec.priceRange;
      right.appendChild(price);
    }

    li.append(left, right);
    listEl.appendChild(li);
  }
}

/** Builds summary chips (seat total, price range, venue/GA, other dates) into `chipsEl`. */
function populateAvailabilityChips(chipsEl, details, { compact = false } = {}) {
  chipsEl.textContent = '';
  const addChip = (text, extraClass = '') => {
    if (!text) return;
    const chip = document.createElement('span');
    const base = compact ? 'avail-chip avail-chip-compact' : 'avail-chip';
    chip.className = extraClass ? `${base} ${extraClass}` : base;
    chip.textContent = text;
    chipsEl.appendChild(chip);
  };

  if (details.seatCountText) {
    addChip(details.seatCountText.replace(/\s+available$/i, ''), 'avail-chip-seats');
  }
  if (details.priceRange) {
    addChip(details.priceRange, 'avail-chip-price');
  }
  if (details.isGA) {
    addChip('General Admission');
  } else if (details.venue) {
    addChip(details.venue);
  }
  if (details.additionalAvailableDatesCount > 0) {
    const n = details.additionalAvailableDatesCount;
    addChip(`+${n} other ${n === 1 ? 'date' : 'dates'}`);
  }
}

/** Renders the structured per-section seat availability card when AVAILABLE details are present. */
function renderAvailabilityPanel(state) {
  const panel = $('availability-panel');
  const chipsEl = $('availability-chips');
  const listEl = $('availability-list');
  const details = state.status === STATES.AVAILABLE ? state.lastAvailabilityDetails : null;
  const breakdown = Array.isArray(details?.sectionBreakdown) ? details.sectionBreakdown : [];

  if (!details || breakdown.length === 0) {
    panel.classList.add('hidden');
    chipsEl.textContent = '';
    listEl.textContent = '';
    return;
  }

  panel.classList.remove('hidden');
  populateAvailabilityChips(chipsEl, details);
  populateSectionRows(listEl, breakdown);
}

/** Renders the 25 most recent check entries using safe DOM nodes (no innerHTML). */
function renderHistory(history) {
  const list = $('history-list');
  list.textContent = '';

  if (!history.length) {
    const empty = document.createElement('li');
    empty.className = 'history-empty';
    empty.textContent = 'No checks recorded yet.';
    list.appendChild(empty);
    return;
  }

  for (const item of history.slice(0, 25)) {
    const li = document.createElement('li');
    li.className = 'history-item';

    const meta = document.createElement('div');
    meta.className = 'history-meta';

    const tag = document.createElement('span');
    tag.className = `badge badge-${(item.state || 'paused').toLowerCase()}`;
    tag.textContent = (item.state || '').replace('_', ' ');

    const time = document.createElement('span');
    time.textContent = formatTime(item.at);

    meta.append(tag, time);

    const breakdown = Array.isArray(item.availabilityDetails?.sectionBreakdown)
      ? item.availabilityDetails.sectionBreakdown
      : [];

    if (breakdown.length > 0) {
      const chips = document.createElement('div');
      chips.className = 'avail-chips history-chips';
      populateAvailabilityChips(chips, item.availabilityDetails, { compact: true });

      const secList = document.createElement('ul');
      secList.className = 'avail-list history-avail-list';
      populateSectionRows(secList, breakdown, { compact: true });

      li.append(meta, chips, secList);
    } else {
      const summary = document.createElement('div');
      summary.textContent = item.summary || '';
      li.append(meta, summary);
    }

    list.appendChild(li);
  }
}

/** Populates the Settings form inputs from normalized persisted settings. */
function populateSettingsForm(settings) {
  $('input-targetUrl').value = settings.targetUrl;
  $('input-checkEveryMinutes').value = settings.checkEveryMinutes;
  $('input-jitterSeconds').value = settings.jitterSeconds;
  $('input-settleSeconds').value = settings.settleSeconds;
  $('input-keepAwake').checked = settings.keepAwake;
  $('input-autoFocusOnAlert').checked = settings.autoFocusOnAlert;
  $('input-soundEnabled').checked = settings.soundEnabled;
  $('input-soundVolume').value = settings.soundVolume;
  $('volume-label').textContent = `${Math.round(settings.soundVolume * 100)}%`;
  $('input-alertOnChangedUnknown').checked = settings.alertOnChangedUnknown;
  $('input-alertOnQueue').checked = settings.alertOnQueue;
  $('input-ntfyTopic').value = settings.ntfyTopic;
  $('input-discordWebhookUrl').value = settings.discordWebhookUrl;
}

/** Displays transient feedback text below the Dashboard buttons (used by Test Alert). */
function showFeedback(text) {
  const bar = $('feedback-bar');
  bar.textContent = text;
  bar.classList.remove('hidden');
}

/** Summarizes per-channel pass/fail output returned by `MSG.TEST_ALERT`. */
function formatTestResults(results) {
  const parts = [];
  if (results.desktop?.ok) parts.push('Desktop: OK');
  if (!results.audio?.skipped) parts.push(results.audio?.ok ? 'Audio: OK' : `Audio: ${results.audio?.error}`);
  if (!results.ntfy?.skipped) parts.push(results.ntfy?.ok ? 'ntfy: OK' : `ntfy: ${results.ntfy?.error}`);
  if (!results.discord?.skipped) {
    parts.push(results.discord?.ok ? 'Discord: OK' : `Discord: ${results.discord?.error}`);
  }
  return parts.join(' · ') || 'Test alert sent.';
}

/** Toggles between the Dashboard and Settings views inside the popup. */
function switchTab(activeName) {
  const isDash = activeName === 'dashboard';
  $('tab-dashboard').classList.toggle('active', isDash);
  $('tab-settings').classList.toggle('active', !isDash);
  $('view-dashboard').classList.toggle('active', isDash);
  $('view-settings').classList.toggle('active', !isDash);
}

/** Binds all DOM click/input/submit listeners and the live storage-change subscriber. */
function wireEvents() {
  $('tab-dashboard').addEventListener('click', () => switchTab('dashboard'));
  $('tab-settings').addEventListener('click', () => switchTab('settings'));

  $('btn-toggle').addEventListener('click', async () => {
    const type = latestState?.enabled ? MSG.PAUSE_WATCHING : MSG.START_WATCHING;
    const res = await send(type);
    if (res?.state && latestSettings) renderStatus(res.state, latestSettings);
  });

  $('btn-check-now').addEventListener('click', async () => {
    const res = await send(MSG.CHECK_NOW);
    if (res?.state && latestSettings) renderStatus(res.state, latestSettings);
  });

  $('btn-open-tab').addEventListener('click', () => send(MSG.OPEN_TAB));

  $('btn-silence').addEventListener('click', async () => {
    const res = await send(MSG.SILENCE_ALARM);
    if (res?.state && latestSettings) renderStatus(res.state, latestSettings);
  });

  $('btn-test-alert').addEventListener('click', async () => {
    showFeedback('Sending test alert...');
    const res = await send(MSG.TEST_ALERT);
    if (res?.ok) showFeedback(formatTestResults(res.results));
    else showFeedback(res?.error || 'Test alert failed.');
  });

  $('btn-clear-history').addEventListener('click', async () => {
    const res = await send(MSG.CLEAR_HISTORY);
    if (res?.state && latestSettings) renderStatus(res.state, latestSettings);
  });

  // Live-update the volume percentage label as the user drags the range slider.
  $('input-soundVolume').addEventListener('input', (e) => {
    $('volume-label').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });

  $('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      targetUrl: $('input-targetUrl').value,
      checkEveryMinutes: Number($('input-checkEveryMinutes').value),
      jitterSeconds: Number($('input-jitterSeconds').value),
      settleSeconds: Number($('input-settleSeconds').value),
      keepAwake: $('input-keepAwake').checked,
      autoFocusOnAlert: $('input-autoFocusOnAlert').checked,
      soundEnabled: $('input-soundEnabled').checked,
      soundVolume: Number($('input-soundVolume').value),
      alertOnChangedUnknown: $('input-alertOnChangedUnknown').checked,
      alertOnQueue: $('input-alertOnQueue').checked,
      ntfyTopic: $('input-ntfyTopic').value,
      discordWebhookUrl: $('input-discordWebhookUrl').value,
    };
    const res = await send(MSG.SAVE_SETTINGS, { settings: payload });
    if (res?.ok) {
      // Re-populate with server-sanitized values (e.g., clamped numbers or rejected invalid URLs).
      populateSettingsForm(res.settings);
      if (latestState) renderStatus(latestState, res.settings);
      const saved = $('settings-saved');
      saved.classList.remove('hidden');
      setTimeout(() => saved.classList.add('hidden'), 1800);
    }
  });

  // Automatically re-render whenever the background worker updates persisted state/settings.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[STORAGE_KEYS.STATE] || changes[STORAGE_KEYS.SETTINGS]) {
      refresh();
    }
  });
}

/** Fetches the latest state + settings from the background worker and refreshes the Dashboard. */
async function refresh() {
  const res = await send(MSG.GET_STATUS);
  if (res?.ok) {
    renderStatus(res.state, res.settings);
  }
}

/** Entry point: binds listeners, loads initial state/settings, and starts the 1s countdown ticker. */
async function init() {
  wireEvents();
  const res = await send(MSG.GET_STATUS);
  if (res?.ok) {
    populateSettingsForm(res.settings);
    renderStatus(res.state, res.settings);
  }
  // Tick the "Next Check" countdown every second while the popup remains open.
  countdownTimer = setInterval(() => {
    if (latestState) {
      $('metric-next').textContent = formatCountdown(latestState.nextCheckAt);
    }
  }, 1000);
}

window.addEventListener('unload', () => {
  if (countdownTimer) clearInterval(countdownTimer);
});

init();
