/**
 * Multi-channel notification & feedback layer:
 *   - Toolbar icon badge (text + color per watcher state)
 *   - Offscreen Web Audio alarm chime (works without prior user gesture on the tab)
 *   - Chrome desktop notifications (with optional action buttons)
 *   - Optional remote alerts via ntfy.sh push and Discord webhooks
 */
import { MSG, STATES } from '../shared/constants.js';
import {
  formatAvailabilityDetails,
  formatAvailabilityMultiline,
} from '../shared/classifier.js';

const OFFSCREEN_URL = 'src/offscreen/offscreen.html';

// Visual badge text and background color shown on the browser toolbar icon for each state.
const BADGE_STYLES = Object.freeze({
  [STATES.PAUSED]: { text: '', color: '#475569' },
  [STATES.CHECKING]: { text: '...', color: '#0284c7' },
  [STATES.SOLD_OUT]: { text: 'OK', color: '#334155' },
  [STATES.ACCESSIBLE_ONLY]: { text: 'ADA', color: '#0369a1' },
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

const MAX_DISCORD_SECTION_FIELDS = 10;

/**
 * Formats the body for desktop notifications and ntfy.sh pushes.
 * Uses the scannable multi-line per-section breakdown when API inventory data is present,
 * otherwise appends any DOM-extracted availability hints without duplication.
 */
function formatNotificationBody(message, availabilityDetails) {
  if (Array.isArray(availabilityDetails?.sectionBreakdown) && availabilityDetails.sectionBreakdown.length > 0) {
    return availabilityDetails.multilineSummary || formatAvailabilityMultiline(availabilityDetails);
  }
  const detailsText = availabilityDetails?.summary || formatAvailabilityDetails(availabilityDetails);
  if (!detailsText) return message;
  if (String(message || '').includes(detailsText)) return message;
  return `${message}\n${detailsText}`;
}

/** Formats a single section row in Discord Markdown for clean, aligned single-column scanning. */
function formatDiscordSectionLine(sec) {
  const seatCount = `${sec.availableSeats.toLocaleString('en-US')} ${
    sec.availableSeats === 1 ? 'seat' : 'seats'
  }`;
  const pricePart = sec.priceRange ? ` · \`${sec.priceRange}\`` : '';
  const typePart = sec.seatTypesLabel ? ` *(${sec.seatTypesLabel})*` : '';
  return `• **${sec.name}** — **${seatCount}**${pricePart}${typePart}`;
}

/** Builds structured Discord embed fields for per-section breakdowns or DOM-extracted hints. */
function buildDiscordAvailabilityFields(availabilityDetails) {
  if (!availabilityDetails) return [];

  if (
    Array.isArray(availabilityDetails.sectionBreakdown) &&
    availabilityDetails.sectionBreakdown.length > 0
  ) {
    const visible = availabilityDetails.sectionBreakdown.slice(0, MAX_DISCORD_SECTION_FIELDS);
    const lines = visible.map(formatDiscordSectionLine);
    const overflow = availabilityDetails.sectionBreakdown.length - visible.length;
    if (overflow > 0) {
      lines.push(`• *+${overflow} more open ${overflow === 1 ? 'section' : 'sections'} on page*`);
    }
    return [
      {
        name: availabilityDetails.isGA ? 'General Admission' : 'Open Sections',
        value: lines.join('\n'),
        inline: false,
      },
    ];
  }

  const fields = [];
  if (Array.isArray(availabilityDetails.sections) && availabilityDetails.sections.length > 0) {
    fields.push({
      name: availabilityDetails.sections.length === 1 ? 'Section' : 'Sections',
      value: availabilityDetails.sections.join(', '),
      inline: true,
    });
  }
  if (availabilityDetails.priceRange) {
    fields.push({
      name: availabilityDetails.prices?.length > 1 ? 'Price Range' : 'Price',
      value: availabilityDetails.priceRange,
      inline: true,
    });
  }
  const availabilityText =
    availabilityDetails.seatCountText || availabilityDetails.sectionCountText;
  if (availabilityText) {
    fields.push({
      name: 'Availability',
      value: availabilityText,
      inline: true,
    });
  }
  return fields;
}

/** Builds a clean, scannable Discord embed description without repeating overview stats. */
function buildDiscordDescription(message, targetUrl, availabilityDetails) {
  const hasRichBreakdown =
    Array.isArray(availabilityDetails?.sectionBreakdown) &&
    availabilityDetails.sectionBreakdown.length > 0;

  if (!hasRichBreakdown) {
    return `${message}\n\n[Open SCFTA Seat Page](${targetUrl})`;
  }

  const topParts = [];
  if (availabilityDetails.seatCountText) {
    if (availabilityDetails.isGA) {
      topParts.push(`**${availabilityDetails.seatCountText}** · **General Admission**`);
    } else if (availabilityDetails.sectionCountText) {
      topParts.push(
        `**${availabilityDetails.seatCountText}** (${availabilityDetails.sectionCountText})`
      );
    } else {
      topParts.push(`**${availabilityDetails.seatCountText}**`);
    }
  }
  if (availabilityDetails.priceRange) {
    topParts.push(`**${availabilityDetails.priceRange}**`);
  }

  const metaParts = [];
  if (availabilityDetails.venue) {
    metaParts.push(`📍 ${availabilityDetails.venue}`);
  }
  if (availabilityDetails.additionalAvailableDatesCount > 0) {
    const n = availabilityDetails.additionalAvailableDatesCount;
    metaParts.push(`📅 ${n} other ${n === 1 ? 'date' : 'dates'} open`);
  }

  const lines = [topParts.join(' · ') || message];
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' · '));
  }
  lines.push('', `👉 **[Open SCFTA Seat Page](${targetUrl})**`);
  return lines.join('\n');
}

/** Displays a Chrome desktop notification with optional "Open Ticket Tab" / "Silence Alarm" buttons. */
export async function showDesktopNotification({
  id,
  title,
  message,
  requireInteraction = true,
  includeButtons = true,
  availabilityDetails = null,
}) {
  const options = {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title,
    message: formatNotificationBody(message, availabilityDetails),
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
export async function sendNtfyPush({
  topic,
  title,
  message,
  clickUrl,
  priority = 'urgent',
  tags = null,
  availabilityDetails = null,
  footerNote = '',
}) {
  if (!topic) return { skipped: true };
  try {
    const numericPriority =
      typeof priority === 'number' ? priority : (NTFY_PRIORITY[priority] ?? 5);
    const resolvedTags =
      Array.isArray(tags) && tags.length > 0
        ? tags
        : numericPriority >= 5
          ? ['rotating_light', 'musical_note']
          : ['warning'];
    const enrichedMessage = formatNotificationBody(message, availabilityDetails);
    const messageLines = [enrichedMessage];
    if (footerNote) messageLines.push(footerNote);
    messageLines.push(clickUrl);
    // Publish as JSON to the ntfy root endpoint so UTF-8 titles (e.g., em dashes)
    // never violate Fetch's ISO-8859-1 HTTP header ByteString restriction.
    const res = await fetch('https://ntfy.sh/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic,
        title,
        message: messageLines.join('\n'),
        priority: numericPriority,
        tags: resolvedTags,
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
export async function sendDiscordWebhook({
  webhookUrl,
  title,
  message,
  targetUrl,
  color,
  footerText = null,
  availabilityDetails = null,
}) {
  if (!webhookUrl) return { skipped: true };
  try {
    const fields = buildDiscordAvailabilityFields(availabilityDetails);
    const hasRichBreakdown =
      Array.isArray(availabilityDetails?.sectionBreakdown) &&
      availabilityDetails.sectionBreakdown.length > 0;
    const embed = {
      title,
      description: buildDiscordDescription(message, targetUrl, availabilityDetails),
      color: color ?? 0x16a34a,
      timestamp: new Date().toISOString(),
    };
    if (fields.length > 0) {
      embed.fields = fields;
    }
    if (footerText) {
      embed.footer = { text: footerText };
    } else if (hasRichBreakdown) {
      embed.footer = { text: 'Reloads paused automatically · Click the link to pick seats' };
    }
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed] }),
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
export async function dispatchAlert({
  mode,
  title,
  message,
  settings,
  targetUrl,
  isTest = false,
  availabilityDetails = null,
}) {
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
      availabilityDetails,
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
      availabilityDetails,
    }),
    sendDiscordWebhook({
      webhookUrl: settings.discordWebhookUrl,
      title,
      message,
      targetUrl,
      color: embedColor,
      availabilityDetails,
    }),
  ];

  const [desktop, audio, ntfy, discord] = await Promise.all(tasks);
  return { desktop, audio, ntfy, discord };
}

/**
 * Dispatches a Queue-it waiting room heads-up notification across desktop and any
 * configured remote channels (ntfy.sh / Discord). Does not start looping alarm audio.
 */
export async function dispatchQueueAlert({ title, message, settings, targetUrl }) {
  const [desktop, ntfy, discord] = await Promise.all([
    showDesktopNotification({
      id: 'ffxiv-queue-alert',
      title,
      message,
      requireInteraction: false,
      includeButtons: true,
    }),
    sendNtfyPush({
      topic: settings.ntfyTopic,
      title,
      message,
      clickUrl: targetUrl,
      priority: 'high',
      tags: ['hourglass_flowing_sand', 'ticket'],
    }),
    sendDiscordWebhook({
      webhookUrl: settings.discordWebhookUrl,
      title,
      message,
      targetUrl,
      color: 0xca8a04,
      footerText: 'Reloads paused automatically · Keep the watched browser tab open',
    }),
  ]);

  return { desktop, ntfy, discord };
}

/**
 * Sends a low-priority `ntfy.sh` informational note when every open seat is
 * accessible-only while the watcher continues polling for standard seats.
 */
export async function sendAccessibleOnlyNote({ settings, targetUrl, availabilityDetails = null }) {
  return sendNtfyPush({
    topic: settings.ntfyTopic,
    title: 'FFXIV Watcher — Accessible-Only Seats Open',
    message: 'Only accessible seats are currently open.',
    clickUrl: targetUrl,
    priority: 'low',
    tags: ['wheelchair', 'information_source'],
    availabilityDetails,
    footerNote: 'Still watching for standard seats (reloads continuing).',
  });
}
