/**
 * Pure page-classification and URL-matching utilities.
 *
 * Kept free of Chrome/DOM APIs so the exact same classification rules run in
 * the background service worker and in offline Node.js unit tests.
 */
import { STATES } from './constants.js';

// Confirms we are actually looking at the FFXIV concert page (not an error or generic redirect).
const EVENT_TITLE_RE = /FINAL FANTASY XIV|Eorzean Symphony/i;

// Phrases SCFTA displays when the event has no purchasable inventory.
const SOLD_OUT_RE =
  /no tickets available|currently has no tickets|sold out|currently off sale|not currently available for purchase/i;

// Phrases that appear on Queue-it waiting room pages (even when hosted on SCFTA's domain).
const QUEUE_TEXT_RE =
  /you are now in line|number of users in line ahead of you|your estimated wait time|queue\s*id\s*:|waiting room|the line is paused|queue[·•-]it/i;

// Hostname-only check avoids false positives on `?queueittoken=...` query params after exiting the queue.
const QUEUE_HOST_RE = /(^|\.)queue-it\.net$|^queue\.scfta\.org$/i;

// Labels from SCFTA's interactive seat-map legend. Requiring 2+ matches avoids
// false positives if a maintenance/info page mentions a single phrase like "Wheelchair Accessible".
const SEAT_LEGEND_PATTERNS = [
  /\bplatinum seat\b/i,
  /\bwheelchair companion\b/i,
  /\bwheelchair accessible\b/i,
  /\bin cart\b/i,
];

/**
 * Returns true if at least two distinct SCFTA seat-map legend terms appear in the page text.
 */
export function hasSeatMapLegend(bodyText) {
  if (!bodyText || typeof bodyText !== 'string') return false;
  let hits = 0;
  for (const pattern of SEAT_LEGEND_PATTERNS) {
    if (pattern.test(bodyText)) hits += 1;
    if (hits >= 2) return true;
  }
  return false;
}

/**
 * Checks whether a URL belongs to a Queue-it waiting room host.
 */
export function isQueueUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    return QUEUE_HOST_RE.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Checks whether `rawUrl` points to the configured SCFTA event page, ignoring
 * query parameters (such as Queue-it tokens) or trailing subpaths.
 */
export function isTargetSeatUrl(rawUrl, targetUrl) {
  if (!rawUrl || !targetUrl) return false;
  try {
    const current = new URL(rawUrl);
    const target = new URL(targetUrl);
    return (
      current.origin === target.origin &&
      current.pathname.startsWith(target.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Classifies a DOM snapshot collected by the content script (or synthesized on error)
 * into one of 5 watcher states:
 *   1. ERROR           — explicit error reason, timeout, or unrecognized page
 *   2. IN_QUEUE        — Queue-it host or waiting-room copy detected
 *   3. SOLD_OUT        — event title present alongside sold-out copy
 *   4. AVAILABLE       — event title present, sold-out copy gone, and >=1 positive UI signal
 *   5. CHANGED_UNKNOWN — event title present and sold-out copy gone, but no seat/buy UI found
 */
export function classifyPageSnapshot(snapshot = {}) {
  const {
    url = '',
    title = '',
    bodyText = '',
    positiveSignals = [],
    timedOut = false,
    errorReason = '',
  } = snapshot;

  // 1. Explicit transport/browser/watchdog errors short-circuit immediately.
  if (errorReason) {
    return {
      state: STATES.ERROR,
      summary: errorReason,
      positiveSignals: [],
    };
  }

  const combinedText = `${title}\n${bodyText}`;
  const hasEventTitle = EVENT_TITLE_RE.test(combinedText);
  const hasSoldOut = SOLD_OUT_RE.test(bodyText);
  const hasQueueHost = isQueueUrl(url);
  const hasQueueText = QUEUE_TEXT_RE.test(bodyText);

  // 2. Queue-it takes priority so we never reload a tab while waiting in line.
  if (hasQueueHost || (!hasEventTitle && hasQueueText)) {
    return {
      state: STATES.IN_QUEUE,
      summary: 'Queue-it waiting room detected. Pausing reloads to keep your spot.',
      positiveSignals: [],
    };
  }

  // 3. Normal baseline: event rendered and explicitly states no tickets are available.
  if (hasEventTitle && hasSoldOut) {
    return {
      state: STATES.SOLD_OUT,
      summary: 'No tickets available yet.',
      positiveSignals: [],
    };
  }

  // 4 & 5. Event rendered without sold-out copy: distinguish verified seat UI from unknown changes.
  if (hasEventTitle && !hasSoldOut) {
    const signalSet = new Set(
      Array.isArray(positiveSignals) ? positiveSignals.filter(Boolean) : []
    );
    // Also check bodyText directly in case the snapshot was built without legend pre-detection.
    if (hasSeatMapLegend(bodyText)) {
      signalSet.add('seat map legend');
    }
    const cleanSignals = Array.from(signalSet);

    if (cleanSignals.length > 0) {
      return {
        state: STATES.AVAILABLE,
        summary: `Tickets may be available (${cleanSignals.slice(0, 3).join(', ')}).`,
        positiveSignals: cleanSignals,
      };
    }

    return {
      state: STATES.CHANGED_UNKNOWN,
      summary:
        '"No tickets" message disappeared, but no seat/buy controls were recognized. Verify the tab.',
      positiveSignals: [],
    };
  }

  // Fallback: page did not render the expected event title (e.g., 502 error or blank SPA shell).
  return {
    state: STATES.ERROR,
    summary: timedOut
      ? 'Page timed out before rendering event details.'
      : 'Event page did not load as expected.',
    positiveSignals: [],
  };
}
