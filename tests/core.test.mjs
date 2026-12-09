/**
 * Offline Node.js unit tests for pure extension logic (no Chrome APIs required).
 * Run with: `node --test tests/core.test.mjs`
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { STATES } from '../extension/src/shared/constants.js';
import {
  classifyPageSnapshot,
  extractAvailabilityDetails,
  isQueueUrl,
  isTargetSeatUrl,
  parseScftaPerformanceInventory,
} from '../extension/src/shared/classifier.js';
import {
  computeNextDelayMs,
  computeWatchdogMinutes,
} from '../extension/src/shared/scheduler.js';
import { normalizeSettings } from '../extension/src/shared/storage.js';
import {
  sendDiscordWebhook,
  sendNtfyPush,
} from '../extension/src/background/notifier.js';

// --- URL matching & Queue-it detection ---

test('isQueueUrl detects Queue-it hosts without false-matching queueittoken query params', () => {
  assert.equal(isQueueUrl('https://scfta.queue-it.net/?c=scfta&e=ffxiv'), true);
  assert.equal(isQueueUrl('https://queue-it.net/waiting'), true);
  assert.equal(
    isQueueUrl('https://seatme.scfta.org/single/33058?queueittoken=abc123'),
    false
  );
  assert.equal(isQueueUrl('https://seatme.scfta.org/single/33058'), false);
});

test('isTargetSeatUrl matches origin and event path across query strings', () => {
  const target = 'https://seatme.scfta.org/single/33058';
  assert.equal(isTargetSeatUrl('https://seatme.scfta.org/single/33058', target), true);
  assert.equal(
    isTargetSeatUrl('https://seatme.scfta.org/single/33058?queueittoken=xyz', target),
    true
  );
  assert.equal(isTargetSeatUrl('https://seatme.scfta.org/single/99999', target), false);
  assert.equal(isTargetSeatUrl('https://scfta.queue-it.net/single/33058', target), false);
});

// --- 5-state page classification ---

test('classifyPageSnapshot returns SOLD_OUT when event title and no-tickets message are present', () => {
  const res = classifyPageSnapshot({
    url: 'https://seatme.scfta.org/single/33058',
    title: 'Segerstrom Center for the Arts',
    bodyText:
      'FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-\nThis event currently has no tickets available.',
    positiveSignals: [],
  });
  assert.equal(res.state, STATES.SOLD_OUT);
});

test('classifyPageSnapshot returns AVAILABLE when event title is present, sold-out is gone, and positive UI exists', () => {
  const res = classifyPageSnapshot({
    url: 'https://seatme.scfta.org/single/33058',
    title: 'FINAL FANTASY XIV - Eorzean Symphony',
    bodyText: 'FINAL FANTASY XIV ORCHESTRA CONCERT 2027\nChoose your seats below.',
    positiveSignals: ['seat map', 'button: "Select Seats"'],
  });
  assert.equal(res.state, STATES.AVAILABLE);
  assert.equal(res.positiveSignals.length, 2);
});

test('classifyPageSnapshot returns AVAILABLE for SCFTA hall overview with D2M map and canvas', () => {
  const res = classifyPageSnapshot({
    url: 'https://seatme.scfta.org/single/33058',
    title:
      'Segerstrom Center for the Arts - Select seats for FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-',
    bodyText: [
      'FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-',
      'Sat, Jul 10, 2027 7:30PM Segerstrom Hall View Seat Map (PDF)',
      'Choose Best Available',
      'Seats Selected 0',
      'ORDER NOW',
      "Map 'areamap'",
    ].join('\n'),
    positiveSignals: ['3D seat map canvas', 'seat map'],
  });
  assert.equal(res.state, STATES.AVAILABLE);
  assert.equal(res.positiveSignals.length, 2);
});

test('classifyPageSnapshot returns AVAILABLE for SCFTA 3D seat map legend even without buy buttons', () => {
  const res = classifyPageSnapshot({
    url: 'https://seatme.scfta.org/single/33058',
    title: 'Segerstrom Center for the Arts',
    bodyText: [
      'FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-',
      'Sat, Jul 10, 2027 7:30PM | Segerstrom Hall View Seat Map (PDF)',
      'Additional Dates and Times',
      'Available Platinum Seat Wheelchair Companion Wheelchair Accessible Selected In Cart',
    ].join('\n'),
    positiveSignals: [],
  });
  assert.equal(res.state, STATES.AVAILABLE);
  assert.ok(res.positiveSignals.includes('seat map legend'));
});

test('classifyPageSnapshot returns CHANGED_UNKNOWN when sold-out disappears without recognized purchase UI', () => {
  // Mentions only one legend term ("Wheelchair Accessible"), verifying the 2-hit threshold prevents false positives.
  const res = classifyPageSnapshot({
    url: 'https://seatme.scfta.org/single/33058',
    title: 'SCFTA',
    bodyText:
      'FINAL FANTASY XIV ORCHESTRA CONCERT 2027\nScheduled maintenance in progress.\nWheelchair Accessible information.',
    positiveSignals: [],
  });
  assert.equal(res.state, STATES.CHANGED_UNKNOWN);
});

test('classifyPageSnapshot returns IN_QUEUE for Queue-it URL or waiting room text', () => {
  const byHost = classifyPageSnapshot({
    url: 'https://scfta.queue-it.net/?c=scfta',
    title: 'Queue-it',
    bodyText: 'Please wait.',
  });
  assert.equal(byHost.state, STATES.IN_QUEUE);

  const byText = classifyPageSnapshot({
    url: 'https://seatme.scfta.org/single/33058',
    title: 'Waiting Room',
    bodyText: 'You are now in line. Number of users in line ahead of you: 120',
  });
  assert.equal(byText.state, STATES.IN_QUEUE);

  const byScftaQueueScreen = classifyPageSnapshot({
    url: 'https://seatme.scfta.org/single/33058',
    title: 'Segerstrom Center for the Arts',
    bodyText: [
      'Segerstrom Center for the Arts',
      'Your estimated wait time is: 51 minutes',
      'Queue ID: 00000000-0000-4000-8000-000000000000',
      'Queue•it',
    ].join('\n'),
  });
  assert.equal(byScftaQueueScreen.state, STATES.IN_QUEUE);
});

test('classifyPageSnapshot returns ERROR on timeout or missing event title', () => {
  const timedOut = classifyPageSnapshot({
    url: 'https://seatme.scfta.org/single/33058',
    title: '502 Bad Gateway',
    bodyText: 'Bad Gateway',
    timedOut: true,
  });
  assert.equal(timedOut.state, STATES.ERROR);

  const explicitError = classifyPageSnapshot({
    errorReason: 'Browser error page',
  });
  assert.equal(explicitError.state, STATES.ERROR);
});

// --- Polling scheduler & backoff math ---

test('computeNextDelayMs respects polite minimum, jitter bounds, and exponential backoff', () => {
  // random() = 0.5 produces zero jitter offset -> exact base interval (2 min = 120s).
  const mid = computeNextDelayMs({
    checkEveryMinutes: 2,
    jitterSeconds: 30,
    consecutiveErrors: 0,
    random: () => 0.5,
  });
  assert.equal(mid, 120_000);

  // random() = 0 subtracts full 60s jitter from 1 min -> clamped to 30s polite floor.
  const low = computeNextDelayMs({
    checkEveryMinutes: 1,
    jitterSeconds: 60,
    consecutiveErrors: 0,
    random: () => 0,
  });
  assert.equal(low, 30_000);

  // Consecutive errors scale interval by 1.5x per error (e.g., 2 min * 1.5 = 180s on error #1).
  const err1 = computeNextDelayMs({
    checkEveryMinutes: 2,
    jitterSeconds: 0,
    consecutiveErrors: 1,
    random: () => 0.5,
  });
  const err3 = computeNextDelayMs({
    checkEveryMinutes: 2,
    jitterSeconds: 0,
    consecutiveErrors: 3,
    random: () => 0.5,
  });
  assert.equal(err1, 180_000);
  assert.ok(err3 > err1);

  assert.ok(computeWatchdogMinutes(25) >= 0.75);
});

// --- Settings sanitization & clamping ---

test('normalizeSettings clamps numeric inputs and sanitizes URLs safely', () => {
  const normalized = normalizeSettings({
    targetUrl: 'https://evil.example.com/phish',
    checkEveryMinutes: 0.1,
    jitterSeconds: 999,
    settleSeconds: 3,
    discordWebhookUrl: 'https://evil.example.com/webhook',
    ntfyTopic: '  my-topic-123  ',
  });

  assert.equal(normalized.targetUrl, 'https://seatme.scfta.org/single/33058');
  assert.equal(normalized.checkEveryMinutes, 1);
  assert.equal(normalized.jitterSeconds, 60);
  assert.equal(normalized.settleSeconds, 10);
  assert.equal(normalized.discordWebhookUrl, '');
  assert.equal(normalized.ntfyTopic, 'my-topic-123');
  assert.equal(normalized.alertOnQueue, false);

  const validDiscord = normalizeSettings({
    discordWebhookUrl: 'https://discord.com/api/webhooks/12345/abcdef',
    alertOnQueue: true,
  });
  assert.equal(
    validDiscord.discordWebhookUrl,
    'https://discord.com/api/webhooks/12345/abcdef'
  );
  assert.equal(validDiscord.alertOnQueue, true);
});

test('normalizeSettings extracts bare ntfy topic from pasted ntfy.sh URLs', () => {
  assert.equal(
    normalizeSettings({ ntfyTopic: 'https://ntfy.sh/ff14-secret-topic/' }).ntfyTopic,
    'ff14-secret-topic'
  );
  assert.equal(
    normalizeSettings({ ntfyTopic: '  ntfy.sh/ff14-secret-topic  ' }).ntfyTopic,
    'ff14-secret-topic'
  );
});

test('sendNtfyPush publishes JSON to ntfy.sh so UTF-8 titles (em dashes) succeed', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = null;
  let capturedInit = null;

  globalThis.fetch = async (url, init) => {
    // Validate headers with real Web Fetch Headers to catch ByteString errors.
    new Headers(init.headers);
    capturedUrl = url;
    capturedInit = init;
    return { ok: true, status: 200 };
  };

  try {
    const res = await sendNtfyPush({
      topic: 'ff14-secret-topic',
      title: 'FFXIV Ticket Watcher — Test Alert',
      message: 'Notifications and audio are working!',
      clickUrl: 'https://seatme.scfta.org/single/33058',
      priority: 'urgent',
    });

    assert.deepEqual(res, { ok: true });
    assert.equal(capturedUrl, 'https://ntfy.sh/');
    assert.equal(capturedInit.method, 'POST');
    const body = JSON.parse(capturedInit.body);
    assert.equal(body.topic, 'ff14-secret-topic');
    assert.equal(body.title, 'FFXIV Ticket Watcher — Test Alert');
    assert.equal(body.priority, 5);
    assert.deepEqual(body.tags, ['rotating_light', 'musical_note']);
    assert.equal(body.click, 'https://seatme.scfta.org/single/33058');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- Seat availability detail extraction & alert formatting ---

test('extractAvailabilityDetails extracts sections, price range, and seat count while ignoring FFXIV title and $0 cart text', () => {
  // Event title contains "ORCHESTRA CONCERT" and cart shows "Seats Selected 0" / "$0.00" -> none should false-match.
  const noHints = extractAvailabilityDetails({
    bodyText: [
      'FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-',
      'Sat, Jul 10, 2027 7:30PM Segerstrom Hall',
      'Seats Selected 0',
      'Subtotal $0.00',
      'Available Platinum Seat Wheelchair Companion Wheelchair Accessible In Cart',
    ].join('\n'),
  });
  assert.equal(noHints, null);

  // Real sections, prices, and explicit seat count (with total + per-section deduplication).
  const rich = extractAvailabilityDetails({
    bodyText: [
      'FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-',
      '14 seats available across sections',
      'Orchestra Center - $189.00 (6 seats available)',
      'Terrace Left - $129.50 (8 seats available)',
      'Balcony - $69.00',
    ].join('\n'),
  });
  assert.ok(rich);
  assert.deepEqual(rich.sections, ['Orchestra Center', 'Terrace Left', 'Balcony']);
  assert.deepEqual(rich.prices, [69, 129.5, 189]);
  assert.equal(rich.priceRange, '$69–$189');
  assert.equal(rich.seatCount, 14);
  assert.equal(rich.seatCountText, '14 seats available');
  assert.equal(
    rich.summary,
    'Sections: Orchestra Center, Terrace Left, Balcony · Prices: $69–$189 · 14 seats available'
  );

  // Fallback to DOM available seat count when no explicit count phrase appears in text.
  const fallbackCount = extractAvailabilityDetails({
    bodyText: 'Price Level 2 $95.50',
    availableSeatElements: 1,
  });
  assert.deepEqual(fallbackCount.sections, ['Price Level 2']);
  assert.equal(fallbackCount.priceRange, '$95.50');
  assert.equal(fallbackCount.seatCount, 1);
  assert.equal(fallbackCount.seatCountText, '1 seat available');
  assert.equal(fallbackCount.summary, 'Section: Price Level 2 · Price: $95.50 · 1 seat available');

  // SCFTA renders 1-decimal floats (e.g., "$53.1", "$17.7") without trailing zeros.
  const oneDecimalRange = extractAvailabilityDetails({
    bodyText: 'By price range:\n$53.1\n$265.1',
  });
  assert.deepEqual(oneDecimalRange.prices, [53.1, 265.1]);
  assert.equal(oneDecimalRange.priceRange, '$53.10–$265.10');

  const dedupedSingle = extractAvailabilityDetails({
    bodyText: 'By price range:\n$17.7\n$17.7\nPrice Range:\n$17.70\n$17.70',
  });
  assert.deepEqual(dedupedSingle.prices, [17.7]);
  assert.equal(dedupedSingle.priceRange, '$17.70');
  assert.equal(dedupedSingle.summary, 'Price: $17.70');
});

test('classifyPageSnapshot enriches AVAILABLE summary and returns structured availabilityDetails', () => {
  const res = classifyPageSnapshot({
    url: 'https://seatme.scfta.org/single/33058',
    title: 'Segerstrom Center for the Arts',
    bodyText:
      'FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-\nLoge Center $149.00\n3 tickets left',
    positiveSignals: ['3D seat map canvas', 'seat map'],
    availabilityDetails: {
      domHints: ['Orchestra Pit - $199.00'],
      availableSeatElements: 0,
    },
  });
  assert.equal(res.state, STATES.AVAILABLE);
  assert.ok(res.availabilityDetails);
  assert.deepEqual(res.availabilityDetails.sections, ['Orchestra Pit', 'Loge Center']);
  assert.equal(res.availabilityDetails.priceRange, '$149–$199');
  assert.equal(res.availabilityDetails.seatCountText, '3 seats available');
  assert.match(res.summary, /Sections: Orchestra Pit, Loge Center/);
  assert.match(res.summary, /Prices: \$149–\$199/);
  assert.match(res.summary, /3 seats available/);
});

test('sendDiscordWebhook includes structured embed fields when availabilityDetails are provided', async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody = null;

  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return { ok: true, status: 204 };
  };

  try {
    const details = extractAvailabilityDetails({
      bodyText: 'Orchestra Left $159 · Balcony $69 · 9 seats available',
    });
    const res = await sendDiscordWebhook({
      webhookUrl: 'https://discord.com/api/webhooks/12345/token',
      title: 'FFXIV Eorzean Symphony — TICKETS AVAILABLE!',
      message: 'Tickets may be available (seat map).',
      targetUrl: 'https://seatme.scfta.org/single/33058',
      availabilityDetails: details,
    });

    assert.deepEqual(res, { ok: true });
    const embed = capturedBody.embeds[0];
    assert.deepEqual(embed.fields, [
      { name: 'Sections', value: 'Orchestra Left, Balcony', inline: true },
      { name: 'Price Range', value: '$69–$159', inline: true },
      { name: 'Availability', value: '9 seats available', inline: true },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('parseScftaPerformanceInventory merges duplicate section wings, classifies seat types, and calculates all-in prices', () => {
  const details = parseScftaPerformanceInventory({
    sectionAvailability: [
      {
        sectionGroupId: '1',
        sectionGroupName: 'Orchestra',
        totalAvailableSeats: 10,
        sectionSeatSummaries: [
          { sectionId: 21, zoneId: 7020, availableCount: 8 },
          { sectionId: 26, zoneId: 7027, availableCount: 2 },
        ],
        zoneIds: [7020, 7027],
      },
      {
        sectionGroupId: '2',
        sectionGroupName: 'Box Circle',
        totalAvailableSeats: 10,
        sectionSeatSummaries: [{ sectionId: 31, zoneId: 7031, availableCount: 10 }],
        zoneIds: [7031],
      },
      {
        sectionGroupId: '3',
        sectionGroupName: 'Box Circle',
        totalAvailableSeats: 6,
        sectionSeatSummaries: [{ sectionId: 32, zoneId: 7032, availableCount: 6 }],
        zoneIds: [7032],
      },
      {
        sectionGroupId: '4',
        sectionGroupName: 'Grand Tier',
        totalAvailableSeats: 0,
        sectionSeatSummaries: [],
        zoneIds: [7040],
      },
    ],
    pricing: [
      {
        zoneId: 7020,
        availableCount: 8,
        zoneDescription: 'Orchestra',
        isAccessible: false,
        prices: [{ isPromo: false, price: 117.8, feeAmount: 21.2, priceDescription: 'Standard' }],
      },
      {
        zoneId: 7027,
        availableCount: 2,
        zoneDescription: 'Accessibility Orchestra',
        isAccessible: true,
        prices: [{ isPromo: false, price: 88.14, feeAmount: 15.87, priceDescription: 'Standard' }],
      },
      {
        zoneId: 7031,
        availableCount: 10,
        zoneDescription: 'Price 1 Obstructed Box Circle',
        isAccessible: false,
        prices: [{ isPromo: false, price: 100, feeAmount: 20, priceDescription: 'Standard' }],
      },
      {
        zoneId: 7032,
        availableCount: 6,
        zoneDescription: 'Box Circle',
        isAccessible: false,
        prices: [{ isPromo: false, price: 150, feeAmount: 25, priceDescription: 'Standard' }],
      },
    ],
    settings: {
      performance: {
        id: 32684,
        bestSeatMap: { isGA: false },
        facility: { description: 'Segerstrom Hall' },
      },
      facilitySettings: { accessibleZones: [7027] },
      additionalPerformances: [
        { performanceId: 32684, hasAvailability: true },
        { performanceId: 32685, hasAvailability: true },
        { performanceId: 32686, hasAvailability: false },
      ],
    },
  });

  assert.equal(details.source, 'scfta-api');
  assert.equal(details.seatCount, 26);
  assert.equal(details.priceRange, '$104.01–$175');
  assert.equal(details.availableSectionsCount, 2);
  assert.equal(details.totalSectionsCount, 3);
  assert.equal(details.additionalAvailableDatesCount, 1);
  assert.deepEqual(details.sections, ['Orchestra', 'Box Circle']);

  // Orchestra: 8 standard + 2 accessible
  assert.equal(details.sectionBreakdown[0].availableSeats, 10);
  assert.equal(details.sectionBreakdown[0].priceRange, '$104.01–$139');
  assert.equal(details.sectionBreakdown[0].seatTypesLabel, '8 standard, 2 accessible');

  // Merged Box Circle wings: 6 standard + 10 obstructed
  assert.equal(details.sectionBreakdown[1].availableSeats, 16);
  assert.equal(details.sectionBreakdown[1].priceRange, '$120–$175');
  assert.equal(details.sectionBreakdown[1].seatTypesLabel, '6 standard, 10 obstructed');

  assert.match(details.multilineSummary, /26 seats available across 2 sections \(\$104\.01–\$175\)/);
  assert.match(details.multilineSummary, /• Orchestra: 10 \(\$104\.01–\$139; 8 standard, 2 accessible\)/);
  assert.match(details.multilineSummary, /• Box Circle: 16 \(\$120–\$175; 6 standard, 10 obstructed\)/);
  assert.match(details.multilineSummary, /Also open on 1 other date\./);
});

test('parseScftaPerformanceInventory handles GA pricing-only and free-event responses', () => {
  const ga = parseScftaPerformanceInventory({
    sectionAvailability: [],
    pricing: [
      {
        zoneId: 9001,
        availableCount: 150,
        zoneDescription: 'General Admission Standing',
        isAccessible: false,
        prices: [{ isPromo: false, price: 32, feeAmount: 8, priceDescription: 'Standard' }],
      },
      {
        zoneId: 9002,
        availableCount: 25,
        zoneDescription: 'VIP General Admission',
        isAccessible: false,
        prices: [{ isPromo: false, price: 65, feeAmount: 10, priceDescription: 'VIP' }],
      },
    ],
    settings: {
      performance: { id: 32839, bestSeatMap: { isGA: true }, facility: { description: 'General Admission' } },
      facilitySettings: { accessibleZones: [] },
      additionalPerformances: [],
    },
  });

  assert.equal(ga.isGA, true);
  assert.equal(ga.seatCount, 175);
  assert.equal(ga.priceRange, '$40–$75');
  assert.equal(ga.sectionBreakdown[0].seatTypesLabel, 'standing only');
  assert.equal(ga.sectionBreakdown[1].seatTypesLabel, 'VIP only');

  const freeEvent = parseScftaPerformanceInventory({
    sectionAvailability: [],
    pricing: [
      {
        zoneId: 9999,
        availableCount: 40,
        zoneDescription: 'General Admission',
        isAccessible: false,
        prices: [{ isPromo: false, price: 0, feeAmount: 0, priceDescription: 'Free' }],
      },
    ],
  });
  assert.equal(freeEvent.priceRange, 'Free');
  assert.equal(freeEvent.seatCount, 40);

  // Empty pricing[] with open sectionAvailability (e.g. relocated event 32463) omits unknown price/seatType cleanly.
  const unpriced = parseScftaPerformanceInventory({
    sectionAvailability: [
      {
        sectionGroupId: '1',
        sectionGroupName: 'Orchestra',
        totalAvailableSeats: 318,
        sectionSeatSummaries: [{ zoneId: 999, availableCount: 318 }],
        zoneIds: [999],
      },
    ],
    pricing: [],
  });
  assert.equal(unpriced.seatCount, 318);
  assert.equal(unpriced.priceRange, null);
  assert.equal(unpriced.sectionBreakdown[0].seatTypesLabel, '');
  assert.equal(unpriced.multilineSummary, '318 seats available across 1 section\n• Orchestra: 318');
});
