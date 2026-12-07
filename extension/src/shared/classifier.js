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

// Recognized concert-hall seating sections (Segerstrom Hall, Concert Hall & standard SCFTA naming).
// Negative lookahead prevents "Orchestra Concert" in the event title from matching as a section.
const SECTION_RE =
  /\b((?:orchestra(?!\s+concert\b)|terrace|loge|balcony|mezzanine|grand tier|dress circle|box circle|promenade circle|founders?\s*box|box\s*tier|parterre)(?:\s+(?:center|left|right|front|rear|pit|terrace|box|upper|lower|[A-Z](?=\b)))?|tier\s+[1-4]|price\s+(?:level|tier)\s+[A-Z0-9]+|zone\s+[A-Z0-9]+)\b/gi;

// Event title phrase stripped from bodyText before section scanning so "FFXIV Orchestra Concert"
// is never misidentified as the "Orchestra" seating section.
const EVENT_TITLE_STRIP_RE = /FINAL FANTASY XIV\s+ORCHESTRA(?:\s+CONCERT)?/gi;

// SCFTA's static "Filters -> Sections -> All Sections" drawer lists every section of the hall
// regardless of whether it has open seats; strip it before extracting available section names.
const STATIC_SECTION_FILTER_RE =
  /\bAll Sections\b[\s\S]*?(?=\bSeats Selected\b|\bORDER NOW\b|\bMap\s*'|$)/gi;

// Hovered/selected unavailable section popup (e.g., "GRAND TIER\nVirtual View\nNo seats available").
const UNAVAILABLE_SECTION_POPUP_RE = /[^\n]+\n(?:Virtual View\n)?No seats available\b/gi;

// Ticket dollar amounts (e.g., $69, $53.1, $129.50, $1,250.00).
// SCFTA renders raw JS floats without .toFixed(2), so 1-decimal prices like "$53.1" or "$17.7" occur.
const PRICE_RE = /\$([1-9]\d{0,3}(?:,\d{3})*(?:\.\d{1,2})?)(?!\d)/g;

// Explicit available seat/ticket count phrases (intentionally ignores "Seats Selected 0").
const SEAT_COUNT_PATTERNS = [
  /\b(?:only\s+)?([1-9]\d{0,3})\s+(?:seats?|tickets?)\s+(?:available|left|remaining|open)\b/gi,
  /\b(?:available|remaining|open)\s+(?:seats?|tickets?)\s*[:\-–—]?\s*([1-9]\d{0,3})\b/gi,
];

const MAX_SECTIONS_IN_ALERT = 5;

/** Formats a numeric USD amount cleanly (omits `.00`, keeps non-zero cents). */
function formatUsd(amount) {
  const rounded = Math.round(amount * 100) / 100;
  const hasCents = Math.abs(rounded - Math.trunc(rounded)) > 0.001;
  return hasCents
    ? `$${rounded.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `$${Math.trunc(rounded).toLocaleString('en-US')}`;
}

/** Normalizes section label casing and whitespace for deduplication. */
function normalizeSectionName(raw) {
  const cleaned = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned
    .split(' ')
    .map((word) => {
      if (/^[A-Z0-9]{1,2}$/.test(word)) return word.toUpperCase();
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

/**
 * Extracts seat availability hints (seating sections/price tiers, price range,
 * and seat count) from page `bodyText` and optional DOM hints collected by `detector.js`.
 */
export function extractAvailabilityDetails({
  bodyText = '',
  domHints = [],
  availableSeatElements = 0,
  availableSectionElements = 0,
  totalSectionElements = 0,
} = {}) {
  const domSources = [];
  if (Array.isArray(domHints)) {
    for (const hint of domHints) {
      if (typeof hint === 'string' && hint.trim()) domSources.push(hint.trim());
    }
  }
  const hasBodyText = typeof bodyText === 'string' && bodyText.trim().length > 0;
  const priceSources = hasBodyText ? [...domSources, bodyText] : domSources;
  const sectionSources = hasBodyText
    ? [
        ...domSources,
        bodyText
          .replace(EVENT_TITLE_STRIP_RE, ' ')
          .replace(STATIC_SECTION_FILTER_RE, ' ')
          .replace(UNAVAILABLE_SECTION_POPUP_RE, ' '),
      ]
    : domSources;

  // 1. Collect unique section / price-tier names (preserving DOM-first order).
  const sectionMap = new Map();
  for (const text of sectionSources) {
    SECTION_RE.lastIndex = 0;
    let match;
    while ((match = SECTION_RE.exec(text)) !== null) {
      const normalized = normalizeSectionName(match[1]);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (!sectionMap.has(key)) {
        sectionMap.set(key, normalized);
      }
      if (sectionMap.size >= MAX_SECTIONS_IN_ALERT) break;
    }
    if (sectionMap.size >= MAX_SECTIONS_IN_ALERT) break;
  }
  const sections = Array.from(sectionMap.values());

  // 2. Collect unique positive USD ticket prices within a sane ticket range ($1–$10,000).
  const priceSet = new Set();
  for (const text of priceSources) {
    PRICE_RE.lastIndex = 0;
    let match;
    while ((match = PRICE_RE.exec(text)) !== null) {
      const value = Number(match[1].replace(/,/g, ''));
      if (Number.isFinite(value) && value >= 1 && value <= 10_000) {
        priceSet.add(Math.round(value * 100) / 100);
      }
    }
  }
  const prices = Array.from(priceSet).sort((a, b) => a - b);
  let priceRange = null;
  if (prices.length === 1) {
    priceRange = formatUsd(prices[0]);
  } else if (prices.length > 1) {
    priceRange = `${formatUsd(prices[0])}–${formatUsd(prices[prices.length - 1])}`;
  }

  // 3. Extract seat-count hints (prefer explicit text/DOM counts; fall back to DOM seat nodes).
  // Check DOM hints first (e.g. per-section badges), then bodyText to avoid double-counting.
  const extractCountsFromText = (text) => {
    const found = [];
    for (const pattern of SEAT_COUNT_PATTERNS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        const count = Number(match[1]);
        if (Number.isInteger(count) && count > 0 && count <= 5000) {
          found.push(count);
        }
      }
    }
    return found;
  };

  let counts = [];
  if (Array.isArray(domHints) && domHints.length > 0) {
    counts = domHints.flatMap((h) => (typeof h === 'string' ? extractCountsFromText(h) : []));
  }
  if (counts.length === 0 && typeof bodyText === 'string') {
    counts = extractCountsFromText(bodyText);
  }

  let seatCount = null;
  if (counts.length === 1) {
    seatCount = counts[0];
  } else if (counts.length > 1) {
    // If the largest reported number equals the sum of the rest, it is already an overall total.
    const sorted = [...counts].sort((a, b) => b - a);
    const restSum = sorted.slice(1).reduce((acc, n) => acc + n, 0);
    seatCount = sorted[0] === restSum ? sorted[0] : sorted[0] + restSum;
  } else if (Number.isInteger(availableSeatElements) && availableSeatElements > 0) {
    seatCount = availableSeatElements;
  }

  const seatCountText =
    seatCount !== null
      ? `${seatCount} ${seatCount === 1 ? 'seat' : 'seats'} available`
      : null;

  let sectionCountText = null;
  if (Number.isInteger(availableSectionElements) && availableSectionElements > 0) {
    if (
      Number.isInteger(totalSectionElements) &&
      totalSectionElements >= availableSectionElements
    ) {
      sectionCountText = `${availableSectionElements} of ${totalSectionElements} sections open`;
    } else {
      sectionCountText = `${availableSectionElements} ${
        availableSectionElements === 1 ? 'section' : 'sections'
      } open`;
    }
  }

  const details = {
    sections,
    prices,
    priceRange,
    seatCount,
    seatCountText,
    availableSectionsCount: availableSectionElements > 0 ? availableSectionElements : null,
    totalSectionsCount: totalSectionElements > 0 ? totalSectionElements : null,
    sectionCountText,
  };

  const summary = formatAvailabilityDetails(details);
  return summary ? { ...details, summary } : null;
}

/**
 * Formats extracted availability details into a compact single-line hint string
 * suitable for desktop notifications, ntfy.sh pushes, and dashboard summaries.
 */
export function formatAvailabilityDetails(details) {
  if (!details) return '';
  const parts = [];
  if (Array.isArray(details.sections) && details.sections.length > 0) {
    const label = details.sections.length === 1 ? 'Section' : 'Sections';
    parts.push(`${label}: ${details.sections.join(', ')}`);
  }
  if (details.priceRange) {
    const label = details.prices?.length > 1 ? 'Prices' : 'Price';
    parts.push(`${label}: ${details.priceRange}`);
  }
  if (details.seatCountText) {
    parts.push(details.seatCountText);
  } else if (details.sectionCountText) {
    parts.push(details.sectionCountText);
  }
  return parts.join(' · ');
}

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
    availabilityDetails: rawAvailability = null,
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
      const availabilityDetails = extractAvailabilityDetails({
        bodyText,
        domHints: rawAvailability?.domHints,
        availableSeatElements: rawAvailability?.availableSeatElements,
        availableSectionElements: rawAvailability?.availableSectionElements,
        totalSectionElements: rawAvailability?.totalSectionElements,
      });
      const baseSummary = `Tickets may be available (${cleanSignals.slice(0, 3).join(', ')})`;
      return {
        state: STATES.AVAILABLE,
        summary: availabilityDetails?.summary
          ? `${baseSummary} — ${availabilityDetails.summary}.`
          : `${baseSummary}.`,
        positiveSignals: cleanSignals,
        availabilityDetails,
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
