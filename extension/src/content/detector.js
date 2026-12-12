/**
 * Content script injected on `https://seatme.scfta.org/single/*` at `document_idle`.
 *
 * Wrapped in an IIFE (classic script, not an ES module, as required for MV3
 * manifest content scripts), so key regexes from `shared/classifier.js` are
 * mirrored locally for fast early-exit checks while observing DOM mutations.
 *
 * Lifecycle:
 *   1. Registers a passive `pointerdown` listener so clicking the tab silences alarms.
 *   2. Sends `DETECTOR_HANDSHAKE` to the background service worker.
 *   3. If the worker replies `shouldInspect: true`, watches DOM mutations + a 1s
 *      interval until a decisive state settles or `settleSeconds` expires, then
 *      sends a full page snapshot back via `DETECTOR_RESULT`.
 */
(() => {
  'use strict';

  // Mirrored from shared/classifier.js for early-exit evaluation inside the page.
  const EVENT_TITLE_RE = /FINAL FANTASY XIV|Eorzean Symphony/i;
  const SOLD_OUT_RE =
    /no tickets available|currently has no tickets|sold out|currently off sale|not currently available for purchase/i;
  const QUEUE_TEXT_RE =
    /you are now in line|number of users in line ahead of you|your estimated wait time|queue\s*id\s*:|waiting room|the line is paused|queue[·•-]it/i;

  // Labels on interactive buttons/links that indicate purchasable ticket flow.
  const BUY_ACTION_RE =
    /\b(select seats?|choose seats?|find tickets?|best available|add to cart|buy tickets?|continue to seats?|select section)\b/i;

  // SCFTA seat-map legend entries (require 2+ matches to avoid false positives).
  const SEAT_LEGEND_PATTERNS = [
    /\bplatinum seat\b/i,
    /\bwheelchair companion\b/i,
    /\bwheelchair accessible\b/i,
    /\bin cart\b/i,
  ];

  // CSS selectors targeting SCFTA's D2M / SYOS seat map widgets and generic seat-map containers.
  const SEATMAP_SELECTOR = [
    '.d2m-main',
    '[aria-roledescription="interactive map" i]',
    '[aria-label="Map viewer" i]',
    'svg .section.available',
    '[class*="seat-map" i]',
    '[class*="seatmap" i]',
    '[id*="seatmap" i]',
    '[class*="seat-chart" i]',
    '[class*="seating" i]',
    '[class*="venue-map" i]',
    '[class*="syos" i]',
    '[data-testid*="seat" i]',
  ].join(',');

  // Minimum canvas dimensions to qualify as a 3D venue seat map rather than a tiny icon/spinner.
  const MIN_CANVAS_WIDTH = 250;
  const MIN_CANVAS_HEIGHT = 150;

  // CSS selectors for ticket quantity steppers, price-level pickers, and zone lists.
  const PRICE_QTY_SELECTOR = [
    'button[aria-label*="increase number of seats" i]',
    'select[name*="quantity" i]',
    'select[name*="price" i]',
    '[class*="price-level" i]',
    '[class*="pricelevel" i]',
    '[class*="zone-list" i]',
    '[class*="ticket-quantity" i]',
  ].join(',');

  // CSS selectors for section/price-tier containers and labels used to enrich AVAILABLE alerts.
  // Avoid `[class*="available"]` substring matching because "unavailable" contains "available".
  const AVAILABILITY_HINT_SELECTOR = [
    'svg .section.available',
    '.section.available',
    '[class*="price-level" i]',
    '[class*="pricelevel" i]',
    '[class*="zone-list" i] li',
    '[class*="zone-item" i]',
    '[data-section]',
    '[data-zone]',
    '[data-price-level]',
  ].join(',');

  // Dropdown options that list available price tiers, sections, or seating zones.
  const AVAILABILITY_OPTION_SELECTOR = [
    'select[name*="price" i] option',
    'select[name*="section" i] option',
    'select[name*="zone" i] option',
  ].join(',');

  // Individual rendered available seat nodes (fallback seat-count hint when no text count exists).
  const AVAILABLE_SEAT_NODE_SELECTOR = [
    'svg .seat.available',
    '.seat.available',
    '[data-seat-status="available" i]',
  ].join(',');

  // SCFTA D2M overview map (`areamap`) SVG section paths for open-section counts (e.g. 9 of 15).
  const AVAILABLE_SECTION_NODE_SELECTOR = 'svg .section.available';
  const TOTAL_SECTION_NODE_SELECTOR = 'svg .section';

  const PLACEHOLDER_OPTION_RE = /^(select|choose|pick|any|all)\b/i;
  const MAX_DOM_HINTS = 30;
  const MAX_DOM_HINT_LEN = 120;
  // 6.5s provides comfortable headroom for SCFTA's `/api/settings` on large multi-date runs (max observed ~4.3s).
  const API_FETCH_TIMEOUT_MS = 6500;

  // Hold positive availability signals for 2.5s before finishing so a slow SPA
  // hydration that briefly renders seat chrome before the "no tickets" banner doesn't false-alarm.
  const POSITIVE_GRACE_MS = 2500;

  /**
   * Returns true only if the element is enabled, styled as visible, and occupies
   * non-zero layout box dimensions on screen.
   */
  function isElementVisible(el) {
    if (!el || el.disabled) return false;
    if (el.getAttribute('aria-disabled') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /** Returns true if at least two SCFTA seat-map legend phrases appear in `bodyText`. */
  function hasSeatMapLegend(bodyText) {
    if (!bodyText) return false;
    let hits = 0;
    for (const pattern of SEAT_LEGEND_PATTERNS) {
      if (pattern.test(bodyText)) hits += 1;
      if (hits >= 2) return true;
    }
    return false;
  }

  /** Detects large rendered `<canvas>` elements used by SCFTA's interactive 3D venue map. */
  function hasVisibleSeatCanvas() {
    const canvases = document.querySelectorAll('canvas');
    for (const canvas of canvases) {
      if (!isElementVisible(canvas)) continue;
      const rect = canvas.getBoundingClientRect();
      if (rect.width >= MIN_CANVAS_WIDTH && rect.height >= MIN_CANVAS_HEIGHT) {
        return true;
      }
    }
    return false;
  }

  /**
   * Scans the live DOM for independent positive signals that ticket selection UI
   * is actually rendered: seat-map legend, 3D canvas, seat-map DOM containers,
   * price/quantity pickers, and visible purchase buttons.
   */
  function collectPositiveSignals(bodyText = '') {
    const signals = new Set();

    if (hasSeatMapLegend(bodyText)) {
      signals.add('seat map legend');
    }

    if (hasVisibleSeatCanvas()) {
      signals.add('3D seat map canvas');
    }

    const seatMapEls = document.querySelectorAll(SEATMAP_SELECTOR);
    for (const el of seatMapEls) {
      if (isElementVisible(el)) {
        signals.add('seat map');
        break;
      }
    }

    const priceEls = document.querySelectorAll(PRICE_QTY_SELECTOR);
    for (const el of priceEls) {
      if (isElementVisible(el)) {
        signals.add('price/quantity selector');
        break;
      }
    }

    const actionEls = document.querySelectorAll('button, a, input[type="submit"], input[type="button"]');
    for (const el of actionEls) {
      // Skip tab headers (e.g., "Best Available" / "Select Seats" navigation tabs that may exist even when empty).
      if (el.getAttribute('role') === 'tab') continue;
      if (!isElementVisible(el)) continue;
      const label = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
      // Cap label length at 80 chars to avoid matching large container links.
      if (label && label.length <= 80 && BUY_ACTION_RE.test(label)) {
        signals.add(`button: "${label.slice(0, 32)}"`);
        break;
      }
    }

    return Array.from(signals);
  }

  /**
   * Extracts bounded section, price-tier, and available-seat DOM hints to enrich
   * AVAILABLE alerts (parsed and deduplicated in `shared/classifier.js`).
   */
  function collectAvailabilityDetails() {
    const hints = new Set();

    function addHint(raw) {
      if (hints.size >= MAX_DOM_HINTS) return;
      const cleaned = String(raw || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleaned || cleaned.length > MAX_DOM_HINT_LEN) return;
      hints.add(cleaned);
    }

    const hintEls = document.querySelectorAll(AVAILABILITY_HINT_SELECTOR);
    for (const el of hintEls) {
      if (hints.size >= MAX_DOM_HINTS) break;
      if (!isElementVisible(el)) continue;
      addHint(el.getAttribute('data-section'));
      addHint(el.getAttribute('data-zone'));
      addHint(el.getAttribute('data-price-level'));
      addHint(el.getAttribute('aria-label'));
      addHint(el.innerText || el.textContent);
    }

    const optionEls = document.querySelectorAll(AVAILABILITY_OPTION_SELECTOR);
    for (const opt of optionEls) {
      if (hints.size >= MAX_DOM_HINTS) break;
      if (opt.disabled || opt.getAttribute('aria-disabled') === 'true') continue;
      if (opt.parentElement && !isElementVisible(opt.parentElement)) continue;
      const text = (opt.innerText || opt.textContent || opt.label || '').replace(/\s+/g, ' ').trim();
      if (!text || PLACEHOLDER_OPTION_RE.test(text)) continue;
      addHint(text);
    }

    let availableSeatElements = 0;
    const seatNodes = document.querySelectorAll(AVAILABLE_SEAT_NODE_SELECTOR);
    for (const node of seatNodes) {
      if (isElementVisible(node)) availableSeatElements += 1;
    }

    let availableSectionElements = 0;
    const availableSectionNodes = document.querySelectorAll(AVAILABLE_SECTION_NODE_SELECTOR);
    for (const node of availableSectionNodes) {
      if (isElementVisible(node)) availableSectionElements += 1;
    }

    let totalSectionElements = 0;
    const totalSectionNodes = document.querySelectorAll(TOTAL_SECTION_NODE_SELECTOR);
    for (const node of totalSectionNodes) {
      if (isElementVisible(node)) totalSectionElements += 1;
    }

    return {
      domHints: Array.from(hints),
      availableSeatElements,
      availableSectionElements,
      totalSectionElements,
    };
  }

  /** Extracts the numeric SCFTA performance ID from `/single/<id>` or `?id=<id>`. */
  function extractPerformanceId(rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      const pathMatch = parsed.pathname.match(/\/single\/(\d+)/i);
      if (pathMatch) return pathMatch[1];
      const queryId = parsed.searchParams.get('id');
      if (queryId && /^\d+$/.test(queryId)) return queryId;
    } catch {
      // Ignore malformed URLs.
    }
    return null;
  }

  /** Fetches JSON from a same-origin SCFTA endpoint with a strict timeout; returns null on failure. */
  async function fetchSameOriginJson(url, signal) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        signal,
      });
      if (!res || !res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  /**
   * Reads SCFTA's same-origin performance inventory endpoints after positive
   * availability UI is confirmed, or as a deadline fallback when the event title
   * rendered without sold-out copy (e.g. a minimized 0×0 window where the 3D seat
   * map cannot initialize). Fails open to `null` so alerts are never blocked.
   */
  async function fetchScftaInventory() {
    if (typeof fetch !== 'function') return null;
    const perfId = extractPerformanceId(window.location.href);
    if (!perfId) return null;

    let origin;
    try {
      const parsed = new URL(window.location.href);
      if (parsed.hostname !== 'seatme.scfta.org') return null;
      origin = parsed.origin;
    } catch {
      return null;
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer =
      controller && typeof setTimeout === 'function'
        ? setTimeout(() => controller.abort(), API_FETCH_TIMEOUT_MS)
        : null;

    try {
      const signal = controller?.signal;
      const [sectionAvailability, pricing, rawSettings] = await Promise.all([
        fetchSameOriginJson(`${origin}/api/sectionAvailability/performance/${perfId}`, signal),
        fetchSameOriginJson(`${origin}/api/pricing/performance/${perfId}`, signal),
        fetchSameOriginJson(`${origin}/api/settings/performance/${perfId}`, signal),
      ]);

      if (!Array.isArray(sectionAvailability) && !Array.isArray(pricing)) {
        return null;
      }

      // Trim settings to the compact subset needed by classifier.js to keep runtime messages small.
      const settings = rawSettings
        ? {
            performance: {
              id: rawSettings.performance?.id ?? rawSettings.performance?.performanceId ?? perfId,
              bestSeatMap: { isGA: Boolean(rawSettings.performance?.bestSeatMap?.isGA) },
              facility: { description: rawSettings.performance?.facility?.description || '' },
            },
            facilitySettings: {
              accessibleZones: Array.isArray(rawSettings.facilitySettings?.accessibleZones)
                ? rawSettings.facilitySettings.accessibleZones
                : [],
            },
            additionalPerformances: Array.isArray(rawSettings.additionalPerformances)
              ? rawSettings.additionalPerformances.map((p) => ({
                  performanceId: p?.performanceId,
                  performanceDate: p?.performanceDate,
                  hasAvailability: Boolean(p?.hasAvailability),
                }))
              : [],
          }
        : null;

      return { sectionAvailability, pricing, settings };
    } catch {
      return null;
    } finally {
      if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
    }
  }

  /** Serializes a bounded snapshot of the current page to send to the background classifier. */
  function buildSnapshot(checkId, timedOut, apiData = null) {
    // Truncate bodyText at 20k chars to keep Chrome runtime messages lightweight.
    const bodyText = document.body ? (document.body.innerText || '').slice(0, 20000) : '';
    const availabilityDetails = collectAvailabilityDetails();
    if (apiData) {
      availabilityDetails.apiData = apiData;
    }
    return {
      checkId,
      url: window.location.href,
      title: document.title || '',
      bodyText,
      positiveSignals: collectPositiveSignals(bodyText),
      availabilityDetails,
      timedOut,
    };
  }

  /**
   * Observes the page until one of four termination conditions is met:
   *   - Queue-it waiting room text appears (finish immediately)
   *   - Event title + sold-out message appear (finish immediately)
   *   - Event title + positive buy/seat UI persist for POSITIVE_GRACE_MS (finish immediately)
   *   - `settleSeconds` deadline expires (finish with `timedOut: true`)
   */
  function startInspection(checkId, settleSeconds) {
    const deadlineMs = Date.now() + Math.max(10, settleSeconds || 25) * 1000;
    let finished = false;
    let positiveSince = null;
    let observer = null;
    let intervalId = null;

    function finish(timedOut, { shouldFetchInventory = false } = {}) {
      if (finished) return;
      finished = true;
      if (observer) observer.disconnect();
      if (intervalId) clearInterval(intervalId);

      const sendSnapshot = (apiData) => {
        chrome.runtime
          .sendMessage({
            type: 'DETECTOR_RESULT',
            payload: buildSnapshot(checkId, timedOut, apiData),
          })
          .catch(() => {});
      };

      if (shouldFetchInventory) {
        fetchScftaInventory()
          .then((apiData) => sendSnapshot(apiData))
          .catch(() => sendSnapshot(null));
      } else {
        sendSnapshot(null);
      }
    }

    function evaluate() {
      if (finished) return;
      const bodyText = document.body ? document.body.innerText || '' : '';
      const combined = `${document.title}\n${bodyText}`;
      const hasTitle = EVENT_TITLE_RE.test(combined);
      const hasSoldOut = SOLD_OUT_RE.test(bodyText);
      const hasQueue = QUEUE_TEXT_RE.test(bodyText);

      // Early exit: Queue-it waiting room screen.
      if (!hasTitle && hasQueue) {
        finish(false);
        return;
      }

      // Early exit: event loaded and explicitly reports sold out.
      if (hasTitle && hasSoldOut) {
        finish(false);
        return;
      }

      // Potential availability: require positive UI to remain present across the grace window.
      if (hasTitle && !hasSoldOut) {
        const signals = collectPositiveSignals(bodyText);
        if (signals.length > 0) {
          if (!positiveSince) positiveSince = Date.now();
          if (Date.now() - positiveSince >= POSITIVE_GRACE_MS) {
            finish(false, { shouldFetchInventory: true });
            return;
          }
        } else {
          // Reset grace timer if signals vanish (e.g., transient skeleton/loading state).
          positiveSince = null;
        }
      }

      if (Date.now() >= deadlineMs) {
        // When the event rendered without sold-out copy but DOM seat controls never
        // initialized (e.g. a minimized 0x0 window stuck on "Loading seat map..."),
        // fall back to SCFTA's same-origin inventory API so classifier.js can still
        // distinguish ACCESSIBLE_ONLY and AVAILABLE from true CHANGED_UNKNOWN pages.
        finish(true, { shouldFetchInventory: hasTitle && !hasSoldOut });
      }
    }

    // Combine MutationObserver (instant reaction to DOM updates) with a 1s interval
    // (guarantees the grace period and deadline fire even if the DOM stops mutating).
    if (document.body) {
      observer = new MutationObserver(() => evaluate());
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
    intervalId = setInterval(evaluate, 1000);
    evaluate();
  }

  /** Notifies the background worker on any click/tap so an active alarm silences automatically. */
  function attachInteractionSilence() {
    window.addEventListener(
      'pointerdown',
      () => {
        chrome.runtime.sendMessage({ type: 'USER_INTERACTED' }).catch(() => {});
      },
      { passive: true }
    );
  }

  attachInteractionSilence();

  // Ask the background worker whether this tab load is part of an active watch cycle.
  chrome.runtime
    .sendMessage({ type: 'DETECTOR_HANDSHAKE', url: window.location.href })
    .then((response) => {
      if (response?.shouldInspect) {
        startInspection(response.checkId, response.settleSeconds);
      }
    })
    .catch(() => {});
})();
