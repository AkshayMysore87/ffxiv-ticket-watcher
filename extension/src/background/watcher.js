/**
 * Core watcher state machine and tab lifecycle orchestrator.
 *
 * Typical check cycle:
 *   1. `runCheck()` ensures an SCFTA tab exists, checks for Queue-it, arms a watchdog
 *      alarm, and reloads the tab.
 *   2. Once the page loads, `content/detector.js` sends `DETECTOR_HANDSHAKE` and receives
 *      `checkId` + `settleSeconds`.
 *   3. After inspecting the rendered DOM, `detector.js` sends `DETECTOR_RESULT`.
 *   4. `handleDetectorResult()` classifies the snapshot via `classifier.js` and calls
 *      `applyClassification()`, which either schedules the next jittered check (`SOLD_OUT` /
 *      `ERROR`), pauses reloads (`IN_QUEUE`), or stops reloads and fires alerts (`AVAILABLE` /
 *      `CHANGED_UNKNOWN`).
 */
import { ALARMS, STATES } from '../shared/constants.js';
import {
  buildAvailabilitySignature,
  classifyPageSnapshot,
  isAccessibleOnlyAvailability,
  isQueueUrl,
  isTargetSeatUrl,
} from '../shared/classifier.js';
import { computeNextDelayMs, computeWatchdogMinutes } from '../shared/scheduler.js';
import { appendHistory, getSettings, getState, updateState } from '../shared/storage.js';
import {
  dispatchAlert,
  dispatchQueueAlert,
  sendAccessibleOnlyNote,
  showDesktopNotification,
  stopAlarmAudio,
  updateBadge,
} from './notifier.js';

/**
 * Keeps the OS awake (while still allowing the monitor to turn off via 'system' mode)
 * whenever watching is enabled and the user opted in.
 */
export function syncKeepAwake(enabled, settings) {
  if (!chrome.power) return;
  if (enabled && settings.keepAwake) {
    chrome.power.requestKeepAwake('system');
  } else {
    chrome.power.releaseKeepAwake();
  }
}

/** Prevents Chrome/Edge Memory Saver from discarding/sleeping the watched seat tab. */
async function protectTabFromDiscard(tabId) {
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch {
    // Ignore if tab closed mid-operation.
  }
}

/** Safely looks up a tab by ID, returning null if it no longer exists. */
async function getExistingTab(tabId) {
  if (!tabId) return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

/**
 * Resolves the tab to watch using a 3-step lookup:
 *   1. Reuse the previously tracked `existingTabId` if it's still open.
 *   2. Adopt any already-open tab matching `targetUrl` so we don't spawn duplicates.
 *   3. Create a new tab (in the background unless `focus` is true).
 */
async function ensureWatchedTab(targetUrl, existingTabId, { focus = false } = {}) {
  let tab = await getExistingTab(existingTabId);
  let created = false;

  if (!tab) {
    const candidates = await chrome.tabs.query({ url: 'https://seatme.scfta.org/single/*' });
    tab = candidates.find((candidate) => isTargetSeatUrl(candidate.url, targetUrl)) || null;
  }

  if (!tab) {
    tab = await chrome.tabs.create({ url: targetUrl, active: focus });
    created = true;
  } else if (focus) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }

  await protectTabFromDiscard(tab.id);
  return { tab, created };
}

/** Brings the watched SCFTA tab (and its browser window) to the foreground, opening it if closed. */
export async function focusWatchedTab() {
  const [settings, state] = await Promise.all([getSettings(), getState()]);
  const { tab } = await ensureWatchedTab(settings.targetUrl, state.watchedTabId, { focus: true });
  await updateState({ watchedTabId: tab.id });
  return tab;
}

/** Schedules the next `NEXT_CHECK` Chrome alarm using jitter + error backoff and returns its timestamp. */
async function scheduleNextCheck(settings, consecutiveErrors) {
  const delayMs = computeNextDelayMs({
    checkEveryMinutes: settings.checkEveryMinutes,
    jitterSeconds: settings.jitterSeconds,
    consecutiveErrors,
  });
  const nextCheckAt = Date.now() + delayMs;
  await chrome.alarms.create(ALARMS.NEXT_CHECK, { delayInMinutes: delayMs / 60_000 });
  return nextCheckAt;
}

/** Cancels both the polling alarm and any in-flight check watchdog. */
async function clearCheckAlarms() {
  await Promise.all([
    chrome.alarms.clear(ALARMS.NEXT_CHECK),
    chrome.alarms.clear(ALARMS.CHECK_WATCHDOG),
  ]);
}

/** Stops alarm audio and repeating notifications without changing the current watcher status. */
export async function silenceAlarm() {
  await chrome.alarms.clear(ALARMS.RENOTIFY);
  await stopAlarmAudio();
  const state = await updateState({
    alarmActive: false,
    alarmMode: null,
    lastAvailabilitySummary: null,
  });
  await updateBadge(state.status, false);
  return state;
}

/** Halts all scheduled checks, silences any active alarm, and releases PC keep-awake. */
export async function pauseWatching() {
  await clearCheckAlarms();
  await chrome.alarms.clear(ALARMS.RENOTIFY);
  await stopAlarmAudio();
  const settings = await getSettings();
  syncKeepAwake(false, settings);

  const state = await updateState({
    enabled: false,
    status: STATES.PAUSED,
    statusMessage: 'Paused. Click Start Watching to resume.',
    nextCheckAt: null,
    pendingCheckId: null,
    pendingCheckStartedAt: null,
    alarmActive: false,
    alarmMode: null,
    lastAvailabilitySummary: null,
    lastAvailabilityDetails: null,
    lastAccessibleOnlyNotifiedSignature: null,
  });
  await updateBadge(state.status, false);
  return state;
}

/** Enables monitoring, clears prior error/alarm state, enables keep-awake, and runs an immediate check. */
export async function startWatching() {
  const settings = await getSettings();
  await chrome.alarms.clear(ALARMS.RENOTIFY);
  await stopAlarmAudio();
  syncKeepAwake(true, settings);
  await updateState({
    enabled: true,
    alarmActive: false,
    alarmMode: null,
    lastAvailabilitySummary: null,
    lastAvailabilityDetails: null,
    lastAccessibleOnlyNotifiedSignature: null,
    consecutiveErrors: 0,
  });
  return runCheck();
}

/**
 * Executes a single check cycle: ensures the target tab exists, verifies it isn't
 * in a Queue-it waiting room, arms the watchdog timeout, and reloads/navigates the tab.
 */
export async function runCheck() {
  const [settings, state] = await Promise.all([getSettings(), getState()]);
  if (!state.enabled) return state;

  await clearCheckAlarms();
  const { tab, created } = await ensureWatchedTab(settings.targetUrl, state.watchedTabId);

  // Never reload a tab that is currently sitting inside Queue-it.
  if (isQueueUrl(tab.url)) {
    return enterQueueState(tab.id, tab.url, settings, state);
  }

  // Generate a unique ID so stale results from an earlier reload can be ignored.
  const checkId = String(Date.now());
  const nextState = await updateState({
    watchedTabId: tab.id,
    status: STATES.CHECKING,
    statusMessage: 'Reloading SCFTA page and waiting for it to settle...',
    pendingCheckId: checkId,
    pendingCheckStartedAt: Date.now(),
    nextCheckAt: null,
  });
  await updateBadge(STATES.CHECKING, false);
  // Watchdog triggers an ERROR state if the tab hangs or the content script never responds.
  await chrome.alarms.create(ALARMS.CHECK_WATCHDOG, {
    delayInMinutes: computeWatchdogMinutes(settings.settleSeconds),
  });

  // Newly created tabs already load targetUrl; existing tabs need navigation or reload.
  if (!created) {
    if (!isTargetSeatUrl(tab.url, settings.targetUrl)) {
      await chrome.tabs.update(tab.id, { url: settings.targetUrl });
    } else {
      await chrome.tabs.reload(tab.id);
    }
  }
  return nextState;
}

/**
 * Transitions into `IN_QUEUE`, stopping all scheduled reloads so the browser
 * preserves the user's Queue-it position. Deduplicates history/notifications
 * if the tab was already known to be in queue.
 */
async function enterQueueState(tabId, url, settings, prevState) {
  await clearCheckAlarms();
  const alreadyQueued = prevState.status === STATES.IN_QUEUE;
  const message = 'Queue-it waiting room active. Reloads paused to keep your spot.';

  let nextState = await updateState({
    watchedTabId: tabId,
    status: STATES.IN_QUEUE,
    statusMessage: message,
    pendingCheckId: null,
    pendingCheckStartedAt: null,
    nextCheckAt: null,
    consecutiveErrors: 0,
  });
  await updateBadge(STATES.IN_QUEUE, false);

  if (!alreadyQueued) {
    nextState = await appendHistory({ at: Date.now(), state: STATES.IN_QUEUE, summary: message, url });
    if (settings.alertOnQueue) {
      await dispatchQueueAlert({
        title: 'FFXIV Watcher — Queue-it Active',
        message,
        settings,
        targetUrl: settings.targetUrl,
      });
    }
  }
  return nextState;
}

/**
 * Applies a 5-state classification result: logs to history, updates persisted state
 * and badge, and decides whether to schedule the next check, pause, or fire an alarm.
 */
async function applyClassification(classification, url, settings, state) {
  const now = Date.now();
  const checkCount = (state.checkCount || 0) + 1;

  // Keep polling whenever authoritative SCFTA API data confirms every open seat is accessible-only.
  const isAccessibleOnlyIgnored =
    classification.state === STATES.AVAILABLE &&
    isAccessibleOnlyAvailability(classification.availabilityDetails);
  const effectiveState = isAccessibleOnlyIgnored ? STATES.ACCESSIBLE_ONLY : classification.state;

  const historyEntry = {
    at: now,
    state: effectiveState,
    summary: isAccessibleOnlyIgnored
      ? `Accessible-only: ${classification.summary}`
      : classification.summary,
    url,
  };
  if (
    (effectiveState === STATES.AVAILABLE || effectiveState === STATES.ACCESSIBLE_ONLY) &&
    classification.availabilityDetails?.sectionBreakdown?.length > 0
  ) {
    const d = classification.availabilityDetails;
    historyEntry.availabilityDetails = {
      seatCountText: d.seatCountText,
      priceRange: d.priceRange,
      sectionCountText: d.sectionCountText,
      isGA: Boolean(d.isGA),
      venue: d.venue || null,
      additionalAvailableDatesCount: d.additionalAvailableDatesCount || 0,
      sectionBreakdown: d.sectionBreakdown,
    };
  }
  await appendHistory(historyEntry);

  if (classification.state === STATES.IN_QUEUE) {
    return enterQueueState(state.watchedTabId, url, settings, state);
  }

  // Baseline sold-out state: reset error streak and schedule the next normal jittered check.
  if (classification.state === STATES.SOLD_OUT) {
    const nextCheckAt = await scheduleNextCheck(settings, 0);
    const updated = await updateState({
      status: STATES.SOLD_OUT,
      statusMessage: classification.summary,
      checkCount,
      consecutiveErrors: 0,
      lastCheckedAt: now,
      nextCheckAt,
      pendingCheckId: null,
      pendingCheckStartedAt: null,
      lastAvailabilityDetails: null,
      lastAccessibleOnlyNotifiedSignature: null,
    });
    await updateBadge(STATES.SOLD_OUT, false);
    return updated;
  }

  // Accessible-only seats: keep polling for standard seats and send a deduplicated low-priority ntfy note if configured.
  if (isAccessibleOnlyIgnored) {
    const nextCheckAt = await scheduleNextCheck(settings, 0);
    const signature = buildAvailabilitySignature(classification.availabilityDetails);
    let notifiedSignature = state.lastAccessibleOnlyNotifiedSignature || null;

    if (settings.ntfyTopic && signature && signature !== notifiedSignature) {
      const noteRes = await sendAccessibleOnlyNote({
        settings,
        targetUrl: settings.targetUrl,
        availabilityDetails: classification.availabilityDetails,
      });
      if (noteRes?.ok) {
        notifiedSignature = signature;
      }
    }

    const updated = await updateState({
      status: STATES.ACCESSIBLE_ONLY,
      statusMessage: 'Accessible-only seats open — continuing to watch for standard seats.',
      checkCount,
      consecutiveErrors: 0,
      lastCheckedAt: now,
      nextCheckAt,
      pendingCheckId: null,
      pendingCheckStartedAt: null,
      lastAvailabilityDetails: classification.availabilityDetails,
      lastAccessibleOnlyNotifiedSignature: notifiedSignature,
    });
    await updateBadge(STATES.ACCESSIBLE_ONLY, false);
    return updated;
  }

  // Positive ticket availability: stop reloads and fire full multi-channel alarm.
  if (classification.state === STATES.AVAILABLE) {
    return triggerTicketAlarm(
      'available',
      classification.summary,
      checkCount,
      now,
      settings,
      classification.availabilityDetails || null
    );
  }

  // Sold-out copy vanished without recognized seat UI: stop reloads so user can inspect,
  // and optionally fire a softer alert.
  if (classification.state === STATES.CHANGED_UNKNOWN) {
    if (settings.alertOnChangedUnknown) {
      return triggerTicketAlarm('changed', classification.summary, checkCount, now, settings);
    }
    const updated = await updateState({
      status: STATES.CHANGED_UNKNOWN,
      statusMessage: `${classification.summary} Reloads stopped.`,
      checkCount,
      consecutiveErrors: 0,
      lastCheckedAt: now,
      nextCheckAt: null,
      pendingCheckId: null,
      pendingCheckStartedAt: null,
    });
    await updateBadge(STATES.CHANGED_UNKNOWN, false);
    return updated;
  }

  // ERROR state: increment error streak and retry with capped exponential backoff.
  const nextErrors = (state.consecutiveErrors || 0) + 1;
  const nextCheckAt = await scheduleNextCheck(settings, nextErrors);
  const updated = await updateState({
    status: STATES.ERROR,
    statusMessage: `${classification.summary} (retry #${nextErrors})`,
    checkCount,
    consecutiveErrors: nextErrors,
    lastCheckedAt: now,
    nextCheckAt,
    pendingCheckId: null,
    pendingCheckStartedAt: null,
  });
  await updateBadge(STATES.ERROR, false);
  return updated;
}

/**
 * Stops automatic reloads to preserve the live seat page, updates state/badge,
 * dispatches all configured alerts, and (for `available`) starts a 1-minute
 * re-notification reminder plus optional tab auto-focus.
 */
async function triggerTicketAlarm(
  mode,
  summary,
  checkCount,
  now,
  settings,
  availabilityDetails = null
) {
  await clearCheckAlarms();
  const isAvailable = mode === 'available';
  const status = isAvailable ? STATES.AVAILABLE : STATES.CHANGED_UNKNOWN;
  const title = isAvailable
    ? 'FFXIV Eorzean Symphony — TICKETS AVAILABLE!'
    : 'FFXIV Watcher — Page Changed (Verify Tab)';

  const hasRichBreakdown =
    Array.isArray(availabilityDetails?.sectionBreakdown) &&
    availabilityDetails.sectionBreakdown.length > 0;
  const statusMessage = hasRichBreakdown
    ? 'Tickets detected! Reloads paused so you keep the seat page.'
    : `${summary} Reloads stopped so you keep the page.`;

  const updated = await updateState({
    status,
    statusMessage,
    checkCount,
    consecutiveErrors: 0,
    lastCheckedAt: now,
    nextCheckAt: null,
    pendingCheckId: null,
    pendingCheckStartedAt: null,
    alarmActive: true,
    alarmMode: mode,
    lastAvailabilitySummary: availabilityDetails?.summary || null,
    lastAvailabilityDetails: isAvailable && availabilityDetails ? availabilityDetails : null,
    lastAccessibleOnlyNotifiedSignature: null,
  });
  await updateBadge(status, true);

  await dispatchAlert({
    mode,
    title,
    message: summary,
    settings,
    targetUrl: settings.targetUrl,
    availabilityDetails,
  });

  if (isAvailable) {
    // Re-ping desktop notifications every minute until the user silences the alarm.
    await chrome.alarms.create(ALARMS.RENOTIFY, { periodInMinutes: 1 });
    if (settings.autoFocusOnAlert) {
      await focusWatchedTab();
    }
  }
  return updated;
}

/**
 * Handles the initial handshake sent by `content/detector.js` whenever an SCFTA
 * page loads. Grants inspection permission only for the tracked tab (or adopts a
 * matching tab if none is tracked yet, e.g., after exiting Queue-it or a manual reload).
 */
export async function handleDetectorHandshake(tabId, url) {
  const [settings, state] = await Promise.all([getSettings(), getState()]);
  if (!state.enabled) {
    return { shouldInspect: false, alarmActive: state.alarmActive };
  }

  const isTracked = state.watchedTabId === tabId;
  const canAdopt = !state.watchedTabId && isTargetSeatUrl(url, settings.targetUrl);
  if (!isTracked && !canAdopt) {
    return { shouldInspect: false, alarmActive: state.alarmActive };
  }

  // Don't re-inspect while an alarm is already ringing.
  if (state.alarmActive) {
    return { shouldInspect: false, alarmActive: true };
  }

  // If the page loaded without a pending check (e.g., user refreshed or Queue-it released them),
  // start a fresh check context so the result is tracked and protected by a watchdog.
  let checkId = state.pendingCheckId;
  if (!checkId) {
    checkId = String(Date.now());
    await updateState({
      watchedTabId: tabId,
      status: STATES.CHECKING,
      statusMessage: 'Inspecting loaded SCFTA page...',
      pendingCheckId: checkId,
      pendingCheckStartedAt: Date.now(),
    });
    await updateBadge(STATES.CHECKING, false);
    await chrome.alarms.create(ALARMS.CHECK_WATCHDOG, {
      delayInMinutes: computeWatchdogMinutes(settings.settleSeconds),
    });
  }

  await protectTabFromDiscard(tabId);
  return {
    shouldInspect: true,
    checkId,
    settleSeconds: settings.settleSeconds,
    alarmActive: false,
  };
}

/**
 * Receives the DOM snapshot reported by `content/detector.js`, verifies it matches
 * the active tab and in-flight `checkId`, cancels the watchdog, and classifies it.
 */
export async function handleDetectorResult(tabId, payload) {
  const [settings, state] = await Promise.all([getSettings(), getState()]);
  if (!state.enabled || state.watchedTabId !== tabId || state.alarmActive) return;
  if (state.pendingCheckId && payload.checkId && payload.checkId !== state.pendingCheckId) {
    // Discard late reports from superseded reloads.
    return;
  }

  await chrome.alarms.clear(ALARMS.CHECK_WATCHDOG);
  const classification = classifyPageSnapshot(payload);
  await applyClassification(classification, payload.url || settings.targetUrl, settings, state);
}

/**
 * Fires if an in-flight check never hears back from the content script in time
 * (e.g., network stall, non-SCFTA redirect, or closed tab).
 */
export async function handleWatchdogTimeout() {
  const [settings, state] = await Promise.all([getSettings(), getState()]);
  if (!state.enabled || !state.pendingCheckId) return;

  const tab = await getExistingTab(state.watchedTabId);
  // If the tab was redirected into Queue-it while we waited, honor the queue instead of erroring.
  if (tab && isQueueUrl(tab.url)) {
    await enterQueueState(tab.id, tab.url, settings, state);
    return;
  }

  const classification = classifyPageSnapshot({
    url: tab?.url || settings.targetUrl,
    errorReason: tab
      ? 'Timed out waiting for SCFTA page to finish loading.'
      : 'Watched tab was closed before check finished. Will reopen.',
  });
  await applyClassification(classification, tab?.url || settings.targetUrl, settings, state);
}

/** Fires every minute while an `AVAILABLE` alarm is active to remind the user until silenced. */
export async function handleRenotifyAlarm() {
  const state = await getState();
  if (!state.alarmActive) {
    await chrome.alarms.clear(ALARMS.RENOTIFY);
    return;
  }
  const reminderMessage = state.lastAvailabilitySummary
    ? `${state.lastAvailabilitySummary}\nCheck the open SCFTA tab to see available seats.`
    : 'Check the open SCFTA tab to see available seats.';
  await showDesktopNotification({
    id: 'ffxiv-renotify',
    title: 'FFXIV Tickets — Still Waiting for You!',
    message: reminderMessage,
    requireInteraction: true,
    includeButtons: true,
  });
}

/**
 * Monitors navigation events on the watched tab so we immediately detect:
 *   1. Redirects onto Queue-it hosts (pause reloads right away).
 *   2. Chrome network/DNS error pages (`chrome-error://`), avoiding waiting for the full watchdog.
 */
export async function handleTabUpdated(tabId, changeInfo, tab) {
  const [settings, state] = await Promise.all([getSettings(), getState()]);
  if (!state.enabled || state.watchedTabId !== tabId) return;

  const currentUrl = changeInfo.url || tab?.url || '';
  if (isQueueUrl(currentUrl)) {
    await enterQueueState(tabId, currentUrl, settings, state);
    return;
  }

  if (
    changeInfo.status === 'complete' &&
    currentUrl.startsWith('chrome-error://') &&
    state.pendingCheckId
  ) {
    await chrome.alarms.clear(ALARMS.CHECK_WATCHDOG);
    const classification = classifyPageSnapshot({
      url: settings.targetUrl,
      errorReason: 'Browser error page (network or server error).',
    });
    await applyClassification(classification, settings.targetUrl, settings, state);
  }
}

/** Clears `watchedTabId` when the watched tab is closed so the next check opens a fresh one. */
export async function handleTabRemoved(tabId) {
  const state = await getState();
  if (state.watchedTabId !== tabId) return;
  await updateState({
    watchedTabId: null,
    statusMessage: state.enabled
      ? 'Watched tab was closed. It will reopen on the next check.'
      : state.statusMessage,
  });
}

/**
 * Re-synchronizes keep-awake, toolbar badge, and the polling alarm after Chrome
 * starts up or the extension is installed/reloaded.
 */
export async function restoreOnStartup() {
  const [settings, state] = await Promise.all([getSettings(), getState()]);
  syncKeepAwake(state.enabled, settings);
  await updateBadge(state.status, state.alarmActive);

  // If watching was active before restart and no alarm survived, re-arm the next check.
  if (state.enabled && !state.alarmActive && state.status !== STATES.IN_QUEUE) {
    const existing = await chrome.alarms.get(ALARMS.NEXT_CHECK);
    if (!existing) {
      const nextCheckAt = await scheduleNextCheck(settings, state.consecutiveErrors);
      await updateState({ nextCheckAt });
    }
  }
}
