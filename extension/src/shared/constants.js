/**
 * Shared constants, enums, and default structures used across the background
 * service worker, popup UI, offscreen audio host, and offline unit tests.
 */

// Keys used to persist configuration and runtime state in chrome.storage.local.
export const STORAGE_KEYS = Object.freeze({
  SETTINGS: 'watcherSettings',
  STATE: 'watcherState',
});

// Finite set of states the ticket watcher can be in at any time.
export const STATES = Object.freeze({
  PAUSED: 'PAUSED',                   // Monitoring is disabled by the user
  CHECKING: 'CHECKING',               // Reloading the seat page and waiting for DOM inspection
  SOLD_OUT: 'SOLD_OUT',               // Event page loaded and still reports no tickets
  AVAILABLE: 'AVAILABLE',             // Sold-out text gone AND positive seat/buy UI detected
  CHANGED_UNKNOWN: 'CHANGED_UNKNOWN', // Sold-out text gone, but no recognized seat/buy UI found
  IN_QUEUE: 'IN_QUEUE',               // Queue-it waiting room active; reloads paused to keep spot
  ERROR: 'ERROR',                     // Timeout, network failure, or unexpected page load
});

// Named Chrome alarms (survive MV3 service-worker suspension between events).
export const ALARMS = Object.freeze({
  NEXT_CHECK: 'ffxiv-next-check',         // Schedules the next jittered page refresh
  CHECK_WATCHDOG: 'ffxiv-check-watchdog', // Failsafe if the content script never reports back
  RENOTIFY: 'ffxiv-renotify',             // Repeats desktop notifications every minute during an alarm
});

// Message types exchanged via chrome.runtime.sendMessage between popup, content, offscreen, and background.
export const MSG = Object.freeze({
  // Popup -> Background commands
  GET_STATUS: 'GET_STATUS',
  START_WATCHING: 'START_WATCHING',
  PAUSE_WATCHING: 'PAUSE_WATCHING',
  CHECK_NOW: 'CHECK_NOW',
  OPEN_TAB: 'OPEN_TAB',
  TEST_ALERT: 'TEST_ALERT',
  SILENCE_ALARM: 'SILENCE_ALARM',
  SAVE_SETTINGS: 'SAVE_SETTINGS',
  CLEAR_HISTORY: 'CLEAR_HISTORY',

  // Content script (detector.js) -> Background lifecycle & interaction messages
  DETECTOR_HANDSHAKE: 'DETECTOR_HANDSHAKE',
  DETECTOR_RESULT: 'DETECTOR_RESULT',
  USER_INTERACTED: 'USER_INTERACTED',

  // Background -> Offscreen document audio controls
  OFFSCREEN_AUDIO_START: 'OFFSCREEN_AUDIO_START',
  OFFSCREEN_AUDIO_STOP: 'OFFSCREEN_AUDIO_STOP',
});

// Default user-configurable settings (empty strings keep remote alert channels opt-in).
export const DEFAULT_SETTINGS = Object.freeze({
  targetUrl: 'https://seatme.scfta.org/single/33058',
  checkEveryMinutes: 2,
  jitterSeconds: 30,
  settleSeconds: 25,
  keepAwake: true,
  autoFocusOnAlert: true,
  soundEnabled: true,
  soundVolume: 0.6,
  alertOnChangedUnknown: true,
  alertOnQueue: false,
  ntfyTopic: '',
  discordWebhookUrl: '',
});

// Initial runtime state persisted in chrome.storage.local so service worker restarts keep context.
export const DEFAULT_STATE = Object.freeze({
  enabled: false,
  watchedTabId: null,
  status: STATES.PAUSED,
  statusMessage: 'Paused. Click Start Watching to begin.',
  checkCount: 0,
  consecutiveErrors: 0,
  lastCheckedAt: null,
  nextCheckAt: null,
  alarmActive: false,
  alarmMode: null,            // 'available' | 'changed' | null
  lastAvailabilitySummary: null, // Formatted section/price/seat hint from latest AVAILABLE alert
  lastAvailabilityDetails: null, // Structured per-section breakdown rendered in the popup dashboard
  pendingCheckId: null,       // Matches an in-flight check to its detector response
  pendingCheckStartedAt: null,
  history: [],                // Most-recent-first log of check outcomes
});

export const MAX_HISTORY_ITEMS = 50;       // Rolling cap on stored check history entries
export const MIN_DELAY_MS = 30_000;        // Hard floor (30s) to keep polling polite
export const MAX_BACKOFF_MS = 15 * 60_000; // Cap exponential error backoff at 15 minutes
