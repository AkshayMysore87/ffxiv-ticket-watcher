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
const MAX_BREAKDOWN_LINES_IN_TEXT = 7;

/** Formats a numeric USD amount cleanly (omits `.00`, keeps non-zero cents). */
function formatUsd(amount) {
  const rounded = Math.round(amount * 100) / 100;
  const hasCents = Math.abs(rounded - Math.trunc(rounded)) > 0.001;
  return hasCents
    ? `$${rounded.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `$${Math.trunc(rounded).toLocaleString('en-US')}`;
}

/** Formats a sorted array of numeric prices into a concise label (`$44–$139`, `$40`, or `Free`). */
function formatPriceList(prices, hasFreeOption = false) {
  if (!Array.isArray(prices) || prices.length === 0) {
    return hasFreeOption ? 'Free' : null;
  }
  const min = prices[0];
  const max = prices[prices.length - 1];
  if (Math.abs(max - min) < 0.005) {
    return formatUsd(min);
  }
  return `${formatUsd(min)}–${formatUsd(max)}`;
}

/** Classifies an SCFTA pricing zone into a primary seat-type bucket. */
function classifyZoneSeatType(zone, accessibleZoneIds) {
  const zoneId = Number(zone?.zoneId);
  const desc = String(zone?.zoneDescription || '');
  const priceDescs = Array.isArray(zone?.prices)
    ? zone.prices.map((p) => String(p?.priceDescription || '')).join(' ')
    : '';
  const combined = `${desc} ${priceDescs}`;

  if (
    zone?.isAccessible === true ||
    accessibleZoneIds.has(zoneId) ||
    /\b(accessib\w*|wheelchair|ada)\b/i.test(combined)
  ) {
    return 'accessible';
  }
  if (/\blistening\s*only\b/i.test(combined)) return 'listeningOnly';
  if (/\b(obstruct\w*|partial\s*view|limited\s*view|restricted\s*view)\b/i.test(combined)) {
    return 'obstructed';
  }
  if (/\bstanding\b/i.test(combined)) return 'standing';
  if (/\bvip\b/i.test(combined)) return 'vip';
  return 'standard';
}

const SEAT_TYPE_LABELS = Object.freeze({
  standard: 'standard',
  accessible: 'accessible',
  obstructed: 'obstructed',
  listeningOnly: 'listening-only',
  standing: 'standing',
  vip: 'VIP',
});

/** Formats a per-section seat-type count map into a concise human-readable label. */
function formatSeatTypesLabel(seatTypes) {
  if (!seatTypes) return '';
  const entries = Object.entries(SEAT_TYPE_LABELS)
    .map(([key, label]) => ({ key, label, count: seatTypes[key] || 0 }))
    .filter((entry) => entry.count > 0);

  if (entries.length === 0) return '';
  if (entries.length === 1) {
    const only = entries[0];
    return only.key === 'standard' ? 'standard' : `${only.label} only`;
  }
  return entries.map((e) => `${e.count} ${e.label}`).join(', ');
}

/** Extracts positive all-in prices (`price + feeAmount`) from an SCFTA pricing zone. */
function extractZonePrices(zone) {
  const rawPrices = Array.isArray(zone?.prices) ? zone.prices : [];
  if (rawPrices.length === 0) return { prices: [], hasFree: false };

  const nonPromo = rawPrices.filter((p) => !p?.isPromo);
  const candidates = nonPromo.length > 0 ? nonPromo : rawPrices;

  const prices = [];
  let hasFree = false;
  for (const p of candidates) {
    const base = Number(p?.price);
    const fee = Number(p?.feeAmount || 0);
    if (!Number.isFinite(base)) continue;
    const total = Math.round((base + (Number.isFinite(fee) ? fee : 0)) * 100) / 100;
    if (total === 0) {
      hasFree = true;
    } else if (total > 0 && total <= 10_000) {
      prices.push(total);
    }
  }
  return { prices, hasFree };
}

/**
 * Parses SCFTA's read-only performance inventory JSON endpoints
 * (`/api/sectionAvailability/performance/<id>`, `/api/pricing/performance/<id>`,
 * and `/api/settings/performance/<id>`) into a rich per-section availability breakdown.
 */
export function parseScftaPerformanceInventory({
  sectionAvailability = null,
  pricing = null,
  settings = null,
} = {}) {
  const hasSectionAvail = Array.isArray(sectionAvailability);
  const hasPricing = Array.isArray(pricing);
  if (!hasSectionAvail && !hasPricing) return null;

  const accessibleZoneIds = new Set(
    (settings?.facilitySettings?.accessibleZones || []).map((id) => Number(id))
  );
  const zoneById = new Map();
  if (hasPricing) {
    for (const zone of pricing) {
      if (zone && zone.zoneId !== undefined && zone.zoneId !== null) {
        zoneById.set(Number(zone.zoneId), zone);
      }
    }
  }

  const isGA = Boolean(settings?.performance?.bestSeatMap?.isGA);
  const venue = String(settings?.performance?.facility?.description || '').trim() || null;
  const currentPerfId =
    settings?.performance?.id ?? settings?.performance?.performanceId ?? null;
  const additionalAvailableDatesCount = Array.isArray(settings?.additionalPerformances)
    ? settings.additionalPerformances.filter(
        (p) =>
          p?.hasAvailability === true &&
          (currentPerfId === null || String(p.performanceId) !== String(currentPerfId))
      ).length
    : 0;

  const mergedBySection = new Map();
  const distinctTotalSectionNames = new Set();

  function getOrCreateSection(rawName) {
    const cleanName = String(rawName || '')
      .replace(/\s+/g, ' ')
      .trim();
    const displayName = cleanName || 'General Admission';
    const key = displayName.toLowerCase();
    if (!mergedBySection.has(key)) {
      mergedBySection.set(key, {
        name: displayName,
        availableSeats: 0,
        priceSet: new Set(),
        hasFree: false,
        seatTypes: {
          standard: 0,
          accessible: 0,
          obstructed: 0,
          listeningOnly: 0,
          standing: 0,
          vip: 0,
        },
      });
    }
    return mergedBySection.get(key);
  }

  // Primary path: join sectionAvailability groups with pricing zones by zoneId.
  if (hasSectionAvail) {
    for (const group of sectionAvailability) {
      if (!group) continue;
      const groupName = String(group.sectionGroupName || '').trim();
      if (groupName) distinctTotalSectionNames.add(groupName.toLowerCase());

      const summaries = Array.isArray(group.sectionSeatSummaries)
        ? group.sectionSeatSummaries.filter((s) => Number(s?.availableCount) > 0)
        : [];
      const summarySeatTotal = summaries.reduce((acc, s) => acc + Number(s.availableCount), 0);
      const groupTotal = Number(group.totalAvailableSeats) || summarySeatTotal;
      if (groupTotal <= 0) continue;

      const entry = getOrCreateSection(groupName);
      entry.availableSeats += groupTotal;

      if (summaries.length > 0) {
        let attributedSeats = 0;
        for (const s of summaries) {
          const count = Number(s.availableCount) || 0;
          if (count <= 0) continue;
          const zone = zoneById.get(Number(s.zoneId));
          if (zone) {
            const typeKey = classifyZoneSeatType(zone, accessibleZoneIds);
            entry.seatTypes[typeKey] += count;
            attributedSeats += count;
            const { prices, hasFree } = extractZonePrices(zone);
            for (const p of prices) entry.priceSet.add(p);
            if (hasFree) entry.hasFree = true;
          }
        }
        // Only attribute unmapped remainder to standard when pricing metadata actually matched this section.
        if (attributedSeats > 0 && groupTotal > attributedSeats) {
          entry.seatTypes.standard += groupTotal - attributedSeats;
        }
      } else {
        // Group lacks per-zone summaries: infer prices/types from group.zoneIds.
        const zoneIds = Array.isArray(group.zoneIds) ? group.zoneIds : [];
        const matchedZones = zoneIds.map((id) => zoneById.get(Number(id))).filter(Boolean);
        const openZones = matchedZones.filter((z) => Number(z.availableCount) > 0);
        const priceZones = openZones.length > 0 ? openZones : matchedZones;
        for (const z of priceZones) {
          const { prices, hasFree } = extractZonePrices(z);
          for (const p of prices) entry.priceSet.add(p);
          if (hasFree) entry.hasFree = true;
        }
        if (priceZones.length > 0) {
          const primaryType =
            priceZones.length === 1
              ? classifyZoneSeatType(priceZones[0], accessibleZoneIds)
              : 'standard';
          entry.seatTypes[primaryType] += groupTotal;
        }
      }
    }
  }

  // Fallback path (e.g. GA events where sectionAvailability is empty but pricing has open zones).
  if (mergedBySection.size === 0 && hasPricing) {
    for (const zone of pricing) {
      const count = Number(zone?.availableCount) || 0;
      if (count <= 0) continue;
      const entry = getOrCreateSection(zone.zoneDescription || (isGA ? 'General Admission' : 'Section'));
      entry.availableSeats += count;
      const typeKey = classifyZoneSeatType(zone, accessibleZoneIds);
      entry.seatTypes[typeKey] += count;
      const { prices, hasFree } = extractZonePrices(zone);
      for (const p of prices) entry.priceSet.add(p);
      if (hasFree) entry.hasFree = true;
    }
  }

  if (mergedBySection.size === 0) return null;

  const allPricesSet = new Set();
  let anyFree = false;
  let totalSeats = 0;

  const sectionBreakdown = Array.from(mergedBySection.values()).map((entry) => {
    const sortedPrices = Array.from(entry.priceSet).sort((a, b) => a - b);
    for (const p of sortedPrices) allPricesSet.add(p);
    if (entry.hasFree) anyFree = true;
    totalSeats += entry.availableSeats;

    return {
      name: entry.name,
      availableSeats: entry.availableSeats,
      minPrice: sortedPrices.length > 0 ? sortedPrices[0] : null,
      maxPrice: sortedPrices.length > 0 ? sortedPrices[sortedPrices.length - 1] : null,
      priceRange: formatPriceList(sortedPrices, entry.hasFree),
      seatTypes: { ...entry.seatTypes },
      seatTypesLabel: formatSeatTypesLabel(entry.seatTypes),
    };
  });

  const prices = Array.from(allPricesSet).sort((a, b) => a - b);
  const priceRange = formatPriceList(prices, anyFree);
  const sections = sectionBreakdown.map((s) => s.name);
  const availableSectionsCount = sectionBreakdown.length;
  const totalSectionsCount =
    distinctTotalSectionNames.size >= availableSectionsCount
      ? distinctTotalSectionNames.size
      : availableSectionsCount;

  const seatCountText = `${totalSeats.toLocaleString('en-US')} ${
    totalSeats === 1 ? 'seat' : 'seats'
  } available`;
  const sectionCountText =
    isGA
      ? 'General Admission'
      : totalSectionsCount > 0
        ? `${availableSectionsCount} of ${totalSectionsCount} ${
            totalSectionsCount === 1 ? 'section' : 'sections'
          } open`
        : `${availableSectionsCount} ${availableSectionsCount === 1 ? 'section' : 'sections'} open`;

  const details = {
    source: 'scfta-api',
    sections,
    sectionBreakdown,
    prices,
    priceRange,
    seatCount: totalSeats,
    seatCountText,
    availableSectionsCount,
    totalSectionsCount,
    sectionCountText,
    isGA,
    venue,
    additionalAvailableDatesCount,
  };

  return {
    ...details,
    summary: formatAvailabilityDetails(details),
    multilineSummary: formatAvailabilityMultiline(details),
  };
}

/**
 * Returns true ONLY when authoritative SCFTA API inventory data proves every
 * currently available seat belongs to an accessible/ADA zone (zero standard,
 * obstructed, listening-only, standing, or VIP seats). Fails open (returns false)
 * on DOM fallback or incomplete/unpriced metadata so standard drops are never missed.
 */
export function isAccessibleOnlyAvailability(availabilityDetails) {
  if (!availabilityDetails || availabilityDetails.source !== 'scfta-api') {
    return false;
  }
  const breakdown = availabilityDetails.sectionBreakdown;
  if (!Array.isArray(breakdown) || breakdown.length === 0) {
    return false;
  }

  let totalSeats = 0;
  let accessibleSeats = 0;
  for (const sec of breakdown) {
    const seats = Number(sec?.availableSeats) || 0;
    if (seats <= 0) continue;
    totalSeats += seats;

    const types = sec?.seatTypes;
    if (!types || typeof types !== 'object') return false;

    const acc = Number(types.accessible) || 0;
    const other =
      (Number(types.standard) || 0) +
      (Number(types.obstructed) || 0) +
      (Number(types.listeningOnly) || 0) +
      (Number(types.standing) || 0) +
      (Number(types.vip) || 0);

    // Fail open if any non-accessible seat exists or if seat types were unattributed (e.g. empty pricing[]).
    if (other > 0 || acc !== seats) {
      return false;
    }
    accessibleSeats += acc;
  }

  return totalSeats > 0 && accessibleSeats === totalSeats;
}

/**
 * Builds a deterministic fingerprint of per-section availability so repeated polls
 * showing identical accessible-only inventory do not resend low-priority notes.
 */
export function buildAvailabilitySignature(availabilityDetails) {
  const breakdown = availabilityDetails?.sectionBreakdown;
  if (!Array.isArray(breakdown) || breakdown.length === 0) return '';
  return breakdown
    .map(
      (sec) =>
        `${sec.name}:${Number(sec.availableSeats) || 0}:${sec.priceRange || ''}:${sec.seatTypesLabel || ''}`
    )
    .sort()
    .join('|');
}

/** Formats a single sectionBreakdown item as e.g. `Orchestra: 420 ($104.01–$139; 418 standard, 2 accessible)`. */
function formatSectionItem(section) {
  const meta = [];
  if (section.priceRange) meta.push(section.priceRange);
  if (section.seatTypesLabel) meta.push(section.seatTypesLabel);
  const countStr = section.availableSeats.toLocaleString('en-US');
  return meta.length > 0
    ? `${section.name}: ${countStr} (${meta.join('; ')})`
    : `${section.name}: ${countStr}`;
}

/**
 * Formats rich per-section availability details as a scannable multi-line block
 * for desktop notifications and ntfy.sh phone pushes.
 */
export function formatAvailabilityMultiline(details) {
  if (!details) return '';
  if (!Array.isArray(details.sectionBreakdown) || details.sectionBreakdown.length === 0) {
    return formatAvailabilityDetails(details);
  }

  const headerParts = [];
  if (details.seatCountText) {
    const scope = details.isGA
      ? ' · General Admission'
      : ` across ${details.sectionBreakdown.length} ${
          details.sectionBreakdown.length === 1 ? 'section' : 'sections'
        }`;
    headerParts.push(`${details.seatCountText}${scope}`);
  }
  if (details.priceRange) {
    headerParts.push(`(${details.priceRange})`);
  }

  const lines = [headerParts.join(' ')];
  const visible = details.sectionBreakdown.slice(0, MAX_BREAKDOWN_LINES_IN_TEXT);
  for (const sec of visible) {
    lines.push(`• ${formatSectionItem(sec)}`);
  }
  const hiddenCount = details.sectionBreakdown.length - visible.length;
  if (hiddenCount > 0) {
    lines.push(`• +${hiddenCount} more ${hiddenCount === 1 ? 'section' : 'sections'}`);
  }
  if (details.additionalAvailableDatesCount > 0) {
    lines.push(
      `Also open on ${details.additionalAvailableDatesCount} other ${
        details.additionalAvailableDatesCount === 1 ? 'date' : 'dates'
      }.`
    );
  }
  return lines.join('\n');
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
  apiData = null,
} = {}) {
  // Prefer SCFTA's exact per-section inventory JSON when available, falling back to DOM extraction.
  if (apiData) {
    const apiDetails = parseScftaPerformanceInventory(apiData);
    if (apiDetails) return apiDetails;
  }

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
    source: 'dom',
    sections,
    sectionBreakdown: [],
    prices,
    priceRange,
    seatCount,
    seatCountText,
    availableSectionsCount: availableSectionElements > 0 ? availableSectionElements : null,
    totalSectionsCount: totalSectionElements > 0 ? totalSectionElements : null,
    sectionCountText,
    isGA: false,
    venue: null,
    additionalAvailableDatesCount: 0,
  };

  const summary = formatAvailabilityDetails(details);
  return summary ? { ...details, summary, multilineSummary: summary } : null;
}

/**
 * Formats extracted availability details into a crisp single-line summary
 * suitable for popup status, check history, and fallback notifications.
 */
export function formatAvailabilityDetails(details) {
  if (!details) return '';

  if (Array.isArray(details.sectionBreakdown) && details.sectionBreakdown.length > 0) {
    const parts = [];
    if (details.seatCountText) parts.push(details.seatCountText);
    if (details.priceRange) parts.push(details.priceRange);
    if (details.sectionCountText) parts.push(details.sectionCountText);
    if (details.additionalAvailableDatesCount > 0) {
      parts.push(
        `+${details.additionalAvailableDatesCount} other ${
          details.additionalAvailableDatesCount === 1 ? 'date' : 'dates'
        }`
      );
    }
    return parts.join(' · ');
  }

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
 * Returns true only when SCFTA's same-origin inventory API confirms purchasable
 * open inventory (at least one pricing zone with `availableCount > 0`, and not
 * explicitly flagged `hasAvailability: false` for this performance).
 *
 * Used as a fallback positive signal when the event page rendered without sold-out
 * copy but the 3D seat map could not mount (e.g. a minimized 0x0 browser window),
 * while avoiding false positives on pre-on-sale staged inventory where `pricing` is empty.
 */
function hasConfirmedApiAvailability(apiData) {
  if (!apiData || !Array.isArray(apiData.pricing) || apiData.pricing.length === 0) {
    return false;
  }
  const hasOpenPricedZone = apiData.pricing.some((zone) => Number(zone?.availableCount) > 0);
  if (!hasOpenPricedZone) {
    return false;
  }

  const currentPerfId =
    apiData.settings?.performance?.id ?? apiData.settings?.performance?.performanceId ?? null;
  if (currentPerfId !== null && Array.isArray(apiData.settings?.additionalPerformances)) {
    const selfEntry = apiData.settings.additionalPerformances.find(
      (p) => p && String(p.performanceId) === String(currentPerfId)
    );
    if (selfEntry && selfEntry.hasAvailability === false) {
      return false;
    }
  }
  return true;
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

    // Fallback when DOM seat controls never initialized (e.g., minimized 0x0 window):
    // trust verified SCFTA API inventory so ACCESSIBLE_ONLY and AVAILABLE still classify accurately.
    let apiDetails = null;
    if (signalSet.size === 0 && hasConfirmedApiAvailability(rawAvailability?.apiData)) {
      apiDetails = parseScftaPerformanceInventory(rawAvailability.apiData);
      if (apiDetails) {
        signalSet.add('SCFTA inventory API');
      }
    }

    const cleanSignals = Array.from(signalSet);

    if (cleanSignals.length > 0) {
      const availabilityDetails =
        apiDetails ||
        extractAvailabilityDetails({
          bodyText,
          domHints: rawAvailability?.domHints,
          availableSeatElements: rawAvailability?.availableSeatElements,
          availableSectionElements: rawAvailability?.availableSectionElements,
          totalSectionElements: rawAvailability?.totalSectionElements,
          apiData: rawAvailability?.apiData || null,
        });
      const hasRichBreakdown =
        Array.isArray(availabilityDetails?.sectionBreakdown) &&
        availabilityDetails.sectionBreakdown.length > 0;
      const baseSummary = `Tickets may be available (${cleanSignals.slice(0, 3).join(', ')})`;
      return {
        state: STATES.AVAILABLE,
        summary: hasRichBreakdown
          ? `${availabilityDetails.summary}.`
          : availabilityDetails?.summary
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
