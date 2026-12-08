/**
 * Manifest V3 background service worker entry point.
 *
 * Registers all top-level Chrome event listeners (messages, alarms, tabs,
 * notifications, and install/startup hooks) and delegates business logic to
 * `watcher.js`, `notifier.js`, and `storage.js`.
 */
import { ALARMS, MSG } from '../shared/constants.js';
import {
  clearHistory,
  getSettings,
  getState,
  getUpdateInfo,
  saveSettings,
} from '../shared/storage.js';
import { dispatchAlert } from './notifier.js';
import {
  checkForUpdates,
  dismissJustUpdated,
  dismissUpdate,
  getInstalledVersion,
  initUpdater,
  syncUpdateSchedule,
} from './updater.js';
import {
  focusWatchedTab,
  handleDetectorHandshake,
  handleDetectorResult,
  handleRenotifyAlarm,
  handleTabRemoved,
  handleTabUpdated,
  handleWatchdogTimeout,
  pauseWatching,
  restoreOnStartup,
  runCheck,
  silenceAlarm,
  startWatching,
  syncKeepAwake,
} from './watcher.js';

/**
 * Central RPC router for messages coming from the popup UI and content scripts.
 */
async function handleMessage(message, sender) {
  switch (message?.type) {
    case MSG.GET_STATUS: {
      const [settings, state, rawUpdateInfo] = await Promise.all([
        getSettings(),
        getState(),
        getUpdateInfo(),
      ]);
      const updateInfo = {
        ...rawUpdateInfo,
        currentVersion: rawUpdateInfo.currentVersion || getInstalledVersion(),
      };
      return { ok: true, settings, state, updateInfo };
    }
    case MSG.START_WATCHING:
      return { ok: true, state: await startWatching() };
    case MSG.PAUSE_WATCHING:
      return { ok: true, state: await pauseWatching() };
    case MSG.CHECK_NOW: {
      // If currently paused, "Check Now" enables watching as well as running a check.
      const current = await getState();
      const state = current.enabled ? await runCheck() : await startWatching();
      return { ok: true, state };
    }
    case MSG.OPEN_TAB:
      await focusWatchedTab();
      return { ok: true };
    case MSG.SILENCE_ALARM:
      return { ok: true, state: await silenceAlarm() };
    case MSG.CLEAR_HISTORY:
      return { ok: true, state: await clearHistory() };
    case MSG.SAVE_SETTINGS: {
      const settings = await saveSettings(message.settings || {});
      const state = await getState();
      // Immediately apply changes to keep-awake and automatic update checks.
      syncKeepAwake(state.enabled, settings);
      await syncUpdateSchedule(settings);
      return { ok: true, settings };
    }
    case MSG.CHECK_FOR_UPDATES: {
      const updateInfo = await checkForUpdates({ force: Boolean(message.force) });
      return { ok: true, updateInfo };
    }
    case MSG.DISMISS_UPDATE: {
      const updateInfo = await dismissUpdate(message.version);
      return { ok: true, updateInfo };
    }
    case MSG.DISMISS_JUST_UPDATED: {
      const updateInfo = await dismissJustUpdated();
      return { ok: true, updateInfo };
    }
    case MSG.TEST_ALERT: {
      const settings = await getSettings();
      const results = await dispatchAlert({
        mode: 'test',
        title: 'FFXIV Ticket Watcher — Test Alert',
        message: 'Notifications and audio are working!',
        settings,
        targetUrl: settings.targetUrl,
        isTest: true,
      });
      return { ok: true, results };
    }
    case MSG.DETECTOR_HANDSHAKE:
      // Sent by content/detector.js on page load to ask whether it should inspect this tab.
      return handleDetectorHandshake(sender?.tab?.id, sender?.tab?.url || message.url);
    case MSG.DETECTOR_RESULT:
      // Sent by content/detector.js once the page settles or times out.
      await handleDetectorResult(sender?.tab?.id, message.payload || {});
      return { ok: true };
    case MSG.USER_INTERACTED: {
      // Clicking anywhere in the watched SCFTA tab automatically silences an active alarm.
      const state = await getState();
      if (state.alarmActive && sender?.tab?.id === state.watchedTabId) {
        await silenceAlarm();
      }
      return { ok: true };
    }
    default:
      return { ok: false, error: 'Unknown message type' };
  }
}

// Listen for runtime messages from the popup and content scripts.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Ignore messages intended for the offscreen audio document so its listener handles them.
  if (
    message?.type === MSG.OFFSCREEN_AUDIO_START ||
    message?.type === MSG.OFFSCREEN_AUDIO_STOP
  ) {
    return false;
  }

  handleMessage(message, sender)
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  // Returning true keeps the Chrome message channel open for the async sendResponse call.
  return true;
});

// Dispatch scheduled polling, check watchdog timeouts, alarm re-notification reminders, and update checks.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARMS.NEXT_CHECK) {
    runCheck().catch(console.error);
  } else if (alarm.name === ALARMS.CHECK_WATCHDOG) {
    handleWatchdogTimeout().catch(console.error);
  } else if (alarm.name === ALARMS.RENOTIFY) {
    handleRenotifyAlarm().catch(console.error);
  } else if (alarm.name === ALARMS.UPDATE_CHECK) {
    checkForUpdates({ force: false }).catch(console.error);
  }
});

// Watch tab navigation to catch Queue-it redirects and browser network error pages early.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  handleTabUpdated(tabId, changeInfo, tab).catch(console.error);
});

// Clear the tracked tab ID if the user manually closes the watched tab.
chrome.tabs.onRemoved.addListener((tabId) => {
  handleTabRemoved(tabId).catch(console.error);
});

// Clicking the notification body silences the alarm and jumps straight to the seat tab.
chrome.notifications.onClicked.addListener(() => {
  silenceAlarm().catch(console.error);
  focusWatchedTab().catch(console.error);
});

// Notification action buttons: index 0 = "Open Ticket Tab", index 1 = "Silence Alarm".
chrome.notifications.onButtonClicked.addListener((_notifId, buttonIndex) => {
  silenceAlarm().catch(console.error);
  if (buttonIndex === 0) {
    focusWatchedTab().catch(console.error);
  }
});

// Restore badge, keep-awake state, polling schedule, and update checker after install/reload or browser restart.
chrome.runtime.onInstalled.addListener((details) => {
  restoreOnStartup().catch(console.error);
  initUpdater({ details }).catch(console.error);
});

chrome.runtime.onStartup.addListener(() => {
  restoreOnStartup().catch(console.error);
  initUpdater().catch(console.error);
});
