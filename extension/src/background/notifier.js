/**
 * Multi-channel notification & feedback layer:
 *   - Toolbar icon badge (text + color per watcher state)
 *   - Offscreen Web Audio alarm chime (works without prior user gesture on the tab)
 *   - Chrome desktop notifications (with optional action buttons)
 *   - Optional remote alerts via ntfy.sh push and Discord webhooks
 */
import { MSG, STATES } from '../shared/constants.js';

const OFFSCREEN_URL = 'src/offscreen/offscreen.html';

// Visual badge text and background color shown on the browser toolbar icon for each state.
const BADGE_STYLES = Object.freeze({
  [STATES.PAUSED]: { text: '', color: '#475569' },
  [STATES.CHECKING]: { text: '...', color: '#0284c7' },
  [STATES.SOLD_OUT]: { text: 'OK', color: '#334155' },
  [STATES.AVAILABLE]: { text: 'GO!', color: '#16a34a' },
  [STATES.CHANGED_UNKNOWN]: { text: '?!', color: '#d97706' },
  [STATES.IN_QUEUE]: { text: 'Q', color: '#ca8a04' },
  [STATES.ERROR]: { text: 'ERR', color: '#dc2626' },
});

/** Updates the toolbar extension badge to reflect the current watcher state. */
export async function updateBadge(status, alarmActive = false) {
  const style = BADGE_STYLES[status] || BADGE_STYLES[STATES.PAUSED];
  const text = alarmActive && status === STATES.AVAILABLE ? 'GO!' : style.text;
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color: style.color });
}

/**
 * Checks whether our offscreen audio host document is already open.
 * Chrome only permits one offscreen document per extension at a time.
 */
async function hasOffscreenDocument() {
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    return contexts.length > 0;
  }
  return false;
}

/**
 * Lazily creates the hidden offscreen document needed to run Web Audio API
 * from an MV3 service worker (service workers have no AudioContext).
 */
async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Play ticket availability alarm audio reliably without page gesture.',
    });
  } catch (err) {
    // Ignore benign race if two alerts attempt to create the offscreen doc concurrently.
    if (!String(err?.message || '').includes('Only a single offscreen')) {
      throw err;
    }
  }
}

/** Starts synthesized alarm audio in the offscreen document ('available' | 'changed' | 'test'). */
export async function startAlarmAudio(mode, volume) {
  try {
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({
      type: MSG.OFFSCREEN_AUDIO_START,
      mode,
      volume,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'Audio playback failed.' };
  }
}

/** Stops any looping audio and closes the offscreen document to free resources. */
export async function stopAlarmAudio() {
  try {
    if (!(await hasOffscreenDocument())) return;
    await chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_AUDIO_STOP }).catch(() => {});
    await chrome.offscreen.closeDocument().catch(() => {});
  } catch {
    // Ignore cleanup errors when offscreen document is already closed.
  }
}

/** Displays a Chrome desktop notification with optional "Open Ticket Tab" / "Silence Alarm" buttons. */
export async function showDesktopNotification({
  id,
  title,
  message,
  requireInteraction = true,
  includeButtons = true,
}) {
  const options = {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title,
    message,
    priority: 2,
    requireInteraction,
  };
  if (includeButtons) {
    // Button indices (0 and 1) are matched in background/index.js onButtonClicked.
    options.buttons = [{ title: 'Open Ticket Tab' }, { title: 'Silence Alarm' }];
  }
  const notificationId = id || `ffxiv-alert-${Date.now()}`;
  await chrome.notifications.create(notificationId, options);
  return { ok: true, id: notificationId };
}

const NTFY_PRIORITY = Object.freeze({
  min: 1,
  low: 2,
  default: 3,
  high: 4,
  urgent: 5,
  max: 5,
});

/** Sends a push notification to an optional user-configured ntfy.sh topic. */
export async function sendNtfyPush({ topic, title, message, clickUrl, priority = 'urgent' }) {
  if (!topic) return { skipped: true };
  try {
    const numericPriority =
      typeof priority === 'number' ? priority : (NTFY_PRIORITY[priority] ?? 5);
    // Publish as JSON to the ntfy root endpoint so UTF-8 titles (e.g., em dashes)
    // never violate Fetch's ISO-8859-1 HTTP header ByteString restriction.
    const res = await fetch('https://ntfy.sh/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic,
        title,
        message: `${message}\n${clickUrl}`,
        priority: numericPriority,
        tags: numericPriority >= 5 ? ['rotating_light', 'musical_note'] : ['warning'],
        click: clickUrl,
      }),
    });
    if (!res.ok) return { ok: false, error: `ntfy HTTP ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'ntfy request failed' };
  }
}

/** Posts a formatted rich embed to an optional user-configured Discord webhook URL. */
export async function sendDiscordWebhook({ webhookUrl, title, message, targetUrl, color }) {
  if (!webhookUrl) return { skipped: true };
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [
          {
            title,
            description: `${message}\n\n[Open SCFTA Seat Page](${targetUrl})`,
            color: color ?? 0x16a34a,
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    });
    if (!res.ok) return { ok: false, error: `Discord HTTP ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'Discord webhook failed' };
  }
}

/**
 * Fans out an alert concurrently across all enabled channels (desktop, audio,
 * ntfy.sh, Discord) and returns per-channel status for UI feedback on test alerts.
 */
export async function dispatchAlert({ mode, title, message, settings, targetUrl, isTest = false }) {
  const isUrgent = mode === 'available' || mode === 'test';
  // Green for available tickets, amber for unknown page change, blue for test alerts.
  const embedColor = mode === 'available' ? 0x16a34a : mode === 'changed' ? 0xd97706 : 0x3b82f6;

  const tasks = [
    showDesktopNotification({
      id: isTest ? 'ffxiv-test-alert' : `ffxiv-alert-${mode}`,
      title,
      message,
      requireInteraction: !isTest,
      includeButtons: !isTest,
    }),
    settings.soundEnabled
      ? startAlarmAudio(isTest ? 'test' : mode, settings.soundVolume)
      : Promise.resolve({ skipped: true }),
    sendNtfyPush({
      topic: settings.ntfyTopic,
      title,
      message,
      clickUrl: targetUrl,
      priority: isUrgent ? 'urgent' : 'high',
    }),
    sendDiscordWebhook({
      webhookUrl: settings.discordWebhookUrl,
      title,
      message,
      targetUrl,
      color: embedColor,
    }),
  ];

  const [desktop, audio, ntfy, discord] = await Promise.all(tasks);
  return { desktop, audio, ntfy, discord };
}
