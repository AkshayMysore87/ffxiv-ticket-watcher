/**
 * DOM signal extraction, observer/grace-period lifecycle, and watcher integration tests
 * executing the real `extension/src/content/detector.js` content script inside `node:vm`.
 *
 * Run with: `node --test tests/detector.test.mjs`
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ALARMS, MSG, STATES } from '../extension/src/shared/constants.js';
import { classifyPageSnapshot } from '../extension/src/shared/classifier.js';
import { getState, saveSettings } from '../extension/src/shared/storage.js';
import {
  handleDetectorHandshake,
  handleDetectorResult,
  startWatching,
} from '../extension/src/background/watcher.js';
import { createChromeMock } from './helpers/chrome-mock.mjs';
import { FakeElement, createDetectorEnv } from './helpers/dom-mock.mjs';

const TARGET_URL = 'https://seatme.scfta.org/single/33058';
const EVENT_HEADER = 'FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-';

function handshakeReply(overrides = {}) {
  return (msg) => {
    if (msg.type === MSG.DETECTOR_HANDSHAKE) {
      return {
        shouldInspect: true,
        checkId: 'chk-1',
        settleSeconds: 25,
        alarmActive: false,
        ...overrides,
      };
    }
    return { ok: true };
  };
}

// --- Handshake & pointer interaction ---

test('sends DETECTOR_HANDSHAKE on load, respects shouldInspect: false, and forwards pointerdown', async () => {
  const env = createDetectorEnv({
    url: TARGET_URL,
    bodyText: `${EVENT_HEADER}\nThis event currently has no tickets available.`,
    onSendMessage: handshakeReply({ shouldInspect: false }),
  });

  await env.load();
  assert.equal(env.sentMessages.length, 1);
  assert.deepEqual(env.sentMessages[0], {
    type: MSG.DETECTOR_HANDSHAKE,
    url: TARGET_URL,
  });
  assert.equal(env.observers.length, 0);
  assert.equal(env.intervals.size, 0);

  // Clicking/tapping the page notifies background to silence any active alarm.
  env.window.dispatchEvent('pointerdown');
  assert.equal(env.sentMessages.length, 2);
  assert.deepEqual(env.sentMessages[1], { type: MSG.USER_INTERACTED });
});

// --- Early-exit detection (SOLD_OUT & IN_QUEUE) ---

test('exits immediately on SOLD_OUT without waiting for settle timeout and cleans up observers', async () => {
  const env = createDetectorEnv({
    url: TARGET_URL,
    bodyText: `${EVENT_HEADER}\nThis event currently has no tickets available.`,
    onSendMessage: handshakeReply({ checkId: 'chk-soldout' }),
  });

  await env.load();

  const results = env.getResults();
  assert.equal(results.length, 1);
  assert.equal(results[0].checkId, 'chk-soldout');
  assert.equal(results[0].timedOut, false);
  assert.deepEqual(results[0].positiveSignals, []);
  assert.equal(classifyPageSnapshot(results[0]).state, STATES.SOLD_OUT);

  // Observer disconnected & interval cleared; advancing time produces no duplicate reports.
  assert.equal(env.observers[0].connected, false);
  assert.equal(env.intervals.size, 0);
  await env.advanceTime(30_000);
  assert.equal(env.getResults().length, 1);
});

test('exits immediately on Queue-it waiting room screen without event title', async () => {
  const env = createDetectorEnv({
    url: TARGET_URL,
    title: 'Segerstrom Center for the Arts',
    bodyText: 'Your estimated wait time is: 12 minutes\nQueue ID: abc-123\nQueue•it',
    onSendMessage: handshakeReply({ checkId: 'chk-queue' }),
  });

  await env.load();

  const results = env.getResults();
  assert.equal(results.length, 1);
  assert.equal(results[0].timedOut, false);
  assert.equal(classifyPageSnapshot(results[0]).state, STATES.IN_QUEUE);
});

// --- Positive DOM signal extraction ---

test('extracts seat map legend only when 2+ legend terms are present', async () => {
  // Only 1 legend term -> should NOT trigger early positive exit; settles to timeout.
  const oneHitEnv = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nWheelchair Accessible seating policy.`,
    onSendMessage: handshakeReply({ settleSeconds: 10 }),
  });
  await oneHitEnv.load();
  await oneHitEnv.advanceTime(4_000);
  assert.equal(oneHitEnv.getResults().length, 0);
  await oneHitEnv.advanceTime(6_000);
  assert.equal(oneHitEnv.getResults().length, 1);
  assert.equal(oneHitEnv.getResults()[0].timedOut, true);
  assert.deepEqual(oneHitEnv.getResults()[0].positiveSignals, []);

  // 2 legend terms -> extracts 'seat map legend' after 2.5s grace period.
  const twoHitEnv = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nPlatinum Seat | Wheelchair Accessible`,
    onSendMessage: handshakeReply(),
  });
  await twoHitEnv.load();
  await twoHitEnv.advanceTime(3_000);
  const results = twoHitEnv.getResults();
  assert.equal(results.length, 1);
  assert.equal(results[0].timedOut, false);
  assert.ok(results[0].positiveSignals.includes('seat map legend'));
});

test('extracts 3D seat map canvas only for visible canvases >= 250x150', async () => {
  const tinyCanvas = new FakeElement('canvas', { rect: { width: 100, height: 100 } });
  const hiddenCanvas = new FakeElement('canvas', {
    rect: { width: 800, height: 600 },
    style: { display: 'none' },
  });
  const invisibleCanvas = new FakeElement('canvas', {
    rect: { width: 800, height: 600 },
    style: { visibility: 'hidden' },
  });
  const transparentCanvas = new FakeElement('canvas', {
    rect: { width: 800, height: 600 },
    style: { opacity: '0' },
  });

  // Only disqualified canvases -> no signal.
  const ignoredEnv = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nLoading venue...`,
    elements: [tinyCanvas, hiddenCanvas, invisibleCanvas, transparentCanvas],
    onSendMessage: handshakeReply({ settleSeconds: 10 }),
  });
  await ignoredEnv.load();
  await ignoredEnv.advanceTime(10_000);
  assert.deepEqual(ignoredEnv.getResults()[0].positiveSignals, []);

  // Visible 600x400 canvas -> detected.
  const validCanvas = new FakeElement('canvas', { rect: { width: 600, height: 400 } });
  const validEnv = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nSegerstrom Hall`,
    elements: [tinyCanvas, validCanvas],
    onSendMessage: handshakeReply(),
  });
  await validEnv.load();
  await validEnv.advanceTime(3_000);
  assert.deepEqual(validEnv.getResults()[0].positiveSignals, ['3D seat map canvas']);
});

test('extracts seat map containers including D2M, aria-label, and nested svg .section.available', async () => {
  const d2mEnv = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nHall Overview`,
    elements: [
      new FakeElement('div', {
        className: 'd2m-main',
        attributes: { 'aria-disabled': 'true' }, // ignored
      }),
      new FakeElement('svg', {
        children: [
          new FakeElement('g', {
            children: [
              new FakeElement('path', {
                className: 'section available',
                rect: { width: 120, height: 80 },
              }),
            ],
          }),
        ],
      }),
    ],
    onSendMessage: handshakeReply(),
  });
  await d2mEnv.load();
  await d2mEnv.advanceTime(3_000);
  assert.deepEqual(d2mEnv.getResults()[0].positiveSignals, ['seat map']);

  const ariaEnv = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nInteractive Map`,
    elements: [
      new FakeElement('div', {
        attributes: { 'aria-label': 'map viewer' }, // case-insensitive match
        rect: { width: 500, height: 300 },
      }),
    ],
    onSendMessage: handshakeReply(),
  });
  await ariaEnv.load();
  await ariaEnv.advanceTime(3_000);
  assert.deepEqual(ariaEnv.getResults()[0].positiveSignals, ['seat map']);
});

test('extracts price/quantity selectors and ignores disabled or hidden controls', async () => {
  const env = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nChoose Ticket Quantity`,
    elements: [
      new FakeElement('select', {
        attributes: { name: 'ticketQuantity' },
        disabled: true, // ignored
      }),
      new FakeElement('button', {
        attributes: { 'aria-label': 'Increase number of seats for Orchestra' },
        rect: { width: 32, height: 32 },
      }),
    ],
    onSendMessage: handshakeReply(),
  });
  await env.load();
  await env.advanceTime(3_000);
  assert.deepEqual(env.getResults()[0].positiveSignals, ['price/quantity selector']);
});

test('extracts buy action buttons while skipping role="tab", disabled, hidden, and overly long links', async () => {
  const tabButton = new FakeElement('button', {
    attributes: { role: 'tab' },
    innerText: 'Best Available',
  });
  const disabledBtn = new FakeElement('button', {
    disabled: true,
    innerText: 'Buy Tickets',
  });
  const zeroSizeBtn = new FakeElement('button', {
    rect: { width: 0, height: 0 },
    innerText: 'Add to Cart',
  });
  const hugeLink = new FakeElement('a', {
    innerText:
      'Click here to Select Seats for FINAL FANTASY XIV ORCHESTRA CONCERT 2027 at Segerstrom Center for the Arts in Costa Mesa California',
  });
  const validInput = new FakeElement('input', {
    attributes: { type: 'submit' },
    value: 'Continue to Seats for Orchestra Section A',
  });

  // Only invalid action controls -> no button signal.
  const invalidEnv = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nEvent Details`,
    elements: [tabButton, disabledBtn, zeroSizeBtn, hugeLink],
    onSendMessage: handshakeReply({ settleSeconds: 10 }),
  });
  await invalidEnv.load();
  await invalidEnv.advanceTime(10_000);
  assert.deepEqual(invalidEnv.getResults()[0].positiveSignals, []);

  // Valid input[type="submit"] -> detected and label truncated to 32 chars.
  const validEnv = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nEvent Details`,
    elements: [tabButton, disabledBtn, hugeLink, validInput],
    onSendMessage: handshakeReply(),
  });
  await validEnv.load();
  await validEnv.advanceTime(3_000);
  assert.deepEqual(validEnv.getResults()[0].positiveSignals, [
    'button: "Continue to Seats for Orchestra "',
  ]);
});

test('collects all five positive signals together on a full SCFTA on-sale DOM', async () => {
  const env = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nAvailable Platinum Seat | In Cart`,
    elements: [
      new FakeElement('div', { className: 'd2m-main', rect: { width: 900, height: 600 } }),
      new FakeElement('canvas', { rect: { width: 700, height: 450 } }),
      new FakeElement('div', { className: 'price-level-list', rect: { width: 200, height: 100 } }),
      new FakeElement('button', { innerText: 'Select Seats' }),
    ],
    onSendMessage: handshakeReply(),
  });

  await env.load();
  await env.advanceTime(3_000);

  const results = env.getResults();
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].positiveSignals, [
    'seat map legend',
    '3D seat map canvas',
    'seat map',
    'price/quantity selector',
    'button: "Select Seats"',
  ]);
  assert.equal(classifyPageSnapshot(results[0]).state, STATES.AVAILABLE);
});

// --- Positive grace period, transient resets & settle deadline ---

test('holds positive signals for 2.5s grace period and resets timer if signals disappear transiently', async () => {
  const mapEl = new FakeElement('div', { className: 'd2m-main', rect: { width: 500, height: 300 } });
  const env = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nLoading seats...`,
    elements: [mapEl],
    onSendMessage: handshakeReply({ settleSeconds: 20 }),
  });

  await env.load();

  // At t=2000ms (< 2500ms grace), positive UI has not yet fired.
  await env.advanceTime(2_000);
  assert.equal(env.getResults().length, 0);

  // Transient flicker: seat map disappears and MutationObserver fires -> resets positiveSince.
  env.body.removeChild(mapEl);
  await env.triggerMutation();
  await env.advanceTime(1_000);
  assert.equal(env.getResults().length, 0);

  // Seat map reappears at t=3000ms -> should not fire until >= 5500ms (2.5s after reappearance).
  env.body.appendChild(mapEl);
  await env.triggerMutation();
  await env.advanceTime(2_000); // t=5000ms (2.0s since reappear)
  assert.equal(env.getResults().length, 0);

  await env.advanceTime(1_000); // t=6000ms (3.0s since reappear >= 2.5s)
  const results = env.getResults();
  assert.equal(results.length, 1);
  assert.equal(results[0].timedOut, false);
  assert.deepEqual(results[0].positiveSignals, ['seat map']);
});

test('late sold-out banner during positive grace window prevents false AVAILABLE alert', async () => {
  const mapChrome = new FakeElement('div', {
    className: 'seat-map-shell',
    rect: { width: 500, height: 300 },
  });
  const env = createDetectorEnv({
    bodyText: `${EVENT_HEADER}\nInitializing...`,
    elements: [mapChrome],
    onSendMessage: handshakeReply(),
  });

  await env.load();
  await env.advanceTime(1_500); // Inside 2.5s grace window
  assert.equal(env.getResults().length, 0);

  // SPA finishes hydrating and reveals the sold-out notice.
  env.body.innerText = `${EVENT_HEADER}\nThis event currently has no tickets available.`;
  await env.triggerMutation();

  const results = env.getResults();
  assert.equal(results.length, 1);
  assert.equal(results[0].timedOut, false);
  assert.equal(classifyPageSnapshot(results[0]).state, STATES.SOLD_OUT);
});

test('enforces minimum 10s settle deadline and truncates bodyText to 20,000 characters', async () => {
  const hugeBody = `${EVENT_HEADER}\n${'X'.repeat(25_000)}`;
  const env = createDetectorEnv({
    bodyText: hugeBody,
    // settleSeconds: 2 is clamped up to 10s inside detector.js
    onSendMessage: handshakeReply({ settleSeconds: 2 }),
  });

  await env.load();
  await env.advanceTime(9_000);
  assert.equal(env.getResults().length, 0);

  await env.advanceTime(1_000);
  const results = env.getResults();
  assert.equal(results.length, 1);
  assert.equal(results[0].timedOut, true);
  assert.equal(results[0].bodyText.length, 20_000);
});

// --- End-to-end integration: detector.js <-> watcher.js ---

test('end-to-end integration: on-sale DOM drives detector.js -> watcher.js AVAILABLE alert & auto-focus', async () => {
  const chromeMock = createChromeMock();
  const originalFetch = globalThis.fetch;
  chromeMock.install();
  globalThis.fetch = async () => ({ ok: true, status: 200 });

  try {
    await saveSettings({ autoFocusOnAlert: true, soundEnabled: true });
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    const detector = createDetectorEnv({
      url: TARGET_URL,
      title: 'Segerstrom Center for the Arts',
      bodyText: `${EVENT_HEADER}\nSelect your seats below.`,
      elements: [
        new FakeElement('div', { className: 'd2m-main', rect: { width: 800, height: 500 } }),
        new FakeElement('canvas', { rect: { width: 640, height: 400 } }),
      ],
      onSendMessage: async (message) => {
        if (message.type === MSG.DETECTOR_HANDSHAKE) {
          return handleDetectorHandshake(tabId, message.url);
        }
        if (message.type === MSG.DETECTOR_RESULT) {
          await handleDetectorResult(tabId, message.payload);
          return { ok: true };
        }
        return { ok: true };
      },
    });

    await detector.load();
    // Still CHECKING during 2.5s positive grace window
    assert.equal((await getState()).status, STATES.CHECKING);

    await detector.advanceTime(3_000);

    const state = await getState();
    assert.equal(state.status, STATES.AVAILABLE);
    assert.equal(state.alarmActive, true);
    assert.equal(state.checkCount, 1);
    assert.equal(chromeMock.badge.text, 'GO!');
    assert.equal(chromeMock.offscreenOpen, true);
    assert.equal(chromeMock.notifications.length, 1);
    assert.equal(chromeMock.tabs.get(tabId).active, true);
    assert.equal(chromeMock.alarms.has(ALARMS.CHECK_WATCHDOG), false);
    assert.equal(chromeMock.alarms.has(ALARMS.RENOTIFY), true);
  } finally {
    globalThis.fetch = originalFetch;
    chromeMock.restore();
  }
});

test('end-to-end integration: sold-out DOM drives detector.js -> watcher.js SOLD_OUT & NEXT_CHECK', async () => {
  const chromeMock = createChromeMock();
  chromeMock.install();

  try {
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    const detector = createDetectorEnv({
      url: TARGET_URL,
      title: 'Segerstrom Center for the Arts',
      bodyText: `${EVENT_HEADER}\nThis event currently has no tickets available.`,
      onSendMessage: async (message) => {
        if (message.type === MSG.DETECTOR_HANDSHAKE) {
          return handleDetectorHandshake(tabId, message.url);
        }
        if (message.type === MSG.DETECTOR_RESULT) {
          await handleDetectorResult(tabId, message.payload);
          return { ok: true };
        }
        return { ok: true };
      },
    });

    await detector.load();

    const state = await getState();
    assert.equal(state.status, STATES.SOLD_OUT);
    assert.equal(state.alarmActive, false);
    assert.equal(state.checkCount, 1);
    assert.equal(chromeMock.badge.text, 'OK');
    assert.equal(chromeMock.alarms.has(ALARMS.CHECK_WATCHDOG), false);
    assert.equal(chromeMock.alarms.has(ALARMS.NEXT_CHECK), true);
  } finally {
    chromeMock.restore();
  }
});

test('detector.js extracts section/price DOM hints and available seat nodes, and feeds them to all alert channels', async () => {
  const chromeMock = createChromeMock();
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  chromeMock.install();
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };

  try {
    await saveSettings({
      ntfyTopic: 'ffxiv-seat-details-topic',
      discordWebhookUrl: 'https://discord.com/api/webhooks/999/secret',
      autoFocusOnAlert: false,
    });
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    const priceSelect = new FakeElement('select', {
      attributes: { name: 'priceLevel' },
      children: [
        new FakeElement('option', { innerText: 'Select a price level' }),
        new FakeElement('option', { innerText: 'Orchestra Center — $179.00' }),
        new FakeElement('option', { innerText: 'Balcony — $69.00' }),
        new FakeElement('option', { innerText: 'Terrace — $119.00', disabled: true }),
      ],
    });

    const svgMap = new FakeElement('svg', {
      children: [
        new FakeElement('path', {
          className: 'section available',
          attributes: { 'aria-label': 'Loge Left - $139.00' },
          rect: { width: 100, height: 60 },
        }),
        new FakeElement('circle', {
          className: 'seat available',
          rect: { width: 12, height: 12 },
        }),
        new FakeElement('circle', {
          className: 'seat available',
          rect: { width: 12, height: 12 },
        }),
        new FakeElement('circle', {
          className: 'seat available',
          style: { display: 'none' }, // hidden -> should not be counted
          rect: { width: 12, height: 12 },
        }),
      ],
    });

    const detector = createDetectorEnv({
      url: TARGET_URL,
      title: 'Segerstrom Center for the Arts',
      bodyText: `${EVENT_HEADER}\nSelect your seats below.`,
      elements: [priceSelect, svgMap],
      onSendMessage: async (message) => {
        if (message.type === MSG.DETECTOR_HANDSHAKE) {
          return handleDetectorHandshake(tabId, message.url);
        }
        if (message.type === MSG.DETECTOR_RESULT) {
          await handleDetectorResult(tabId, message.payload);
          return { ok: true };
        }
        return { ok: true };
      },
    });

    await detector.load();
    await detector.advanceTime(3_000);

    // Snapshot captured DOM hints (skipping disabled/placeholder options) and 2 visible seat nodes.
    const snapshot = detector.getResults()[0];
    assert.equal(snapshot.availabilityDetails.availableSeatElements, 2);
    assert.ok(snapshot.availabilityDetails.domHints.includes('Loge Left - $139.00'));
    assert.ok(snapshot.availabilityDetails.domHints.includes('Orchestra Center — $179.00'));
    assert.ok(snapshot.availabilityDetails.domHints.includes('Balcony — $69.00'));
    assert.ok(!snapshot.availabilityDetails.domHints.some((h) => /Terrace|Select a price/.test(h)));

    // Desktop notification includes sections, price range, and seat count.
    const desktopMsg = chromeMock.notifications[0].options.message;
    assert.match(desktopMsg, /Sections: Loge Left, Orchestra Center, Balcony/);
    assert.match(desktopMsg, /Prices: \$69–\$179/);
    assert.match(desktopMsg, /2 seats available/);

    // ntfy.sh payload includes the extracted details + target URL.
    const ntfyCall = fetchCalls.find((c) => c.url === 'https://ntfy.sh/');
    assert.ok(ntfyCall);
    assert.match(ntfyCall.body.message, /Sections: Loge Left, Orchestra Center, Balcony/);
    assert.match(ntfyCall.body.message, /Prices: \$69–\$179/);
    assert.match(ntfyCall.body.message, /2 seats available/);

    // Discord embed includes structured inline fields.
    const discordCall = fetchCalls.find((c) => c.url.includes('discord.com/api/webhooks/'));
    assert.ok(discordCall);
    assert.deepEqual(discordCall.body.embeds[0].fields, [
      { name: 'Sections', value: 'Loge Left, Orchestra Center, Balcony', inline: true },
      { name: 'Price Range', value: '$69–$179', inline: true },
      { name: 'Availability', value: '2 seats available', inline: true },
    ]);

    // Persisted state stores the compact summary for renotify reminders.
    const state = await getState();
    assert.equal(
      state.lastAvailabilitySummary,
      'Sections: Loge Left, Orchestra Center, Balcony · Prices: $69–$179 · 2 seats available'
    );
  } finally {
    globalThis.fetch = originalFetch;
    chromeMock.restore();
  }
});

test('live SCFTA 31719 D2M areamap regression: counts 9 of 15 open sections, ignores unavailable paths & static section filter', async () => {
  const chromeMock = createChromeMock();
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];
  chromeMock.install();
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };

  try {
    await saveSettings({
      ntfyTopic: 'ffxiv-live-regression',
      discordWebhookUrl: 'https://discord.com/api/webhooks/31719/token',
      autoFocusOnAlert: false,
    });
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    // Exact SVG structure observed live on https://seatme.scfta.org/single/31719:
    // 9 available paths + 6 unavailable paths (previously mis-matched by [class*="available"]).
    const svgPaths = [];
    for (let i = 1; i <= 9; i += 1) {
      svgPaths.push(
        new FakeElement('path', {
          id: `areamap__G_${i}`,
          className: `G_${i} section available none`,
          rect: { width: 120, height: 80 },
        })
      );
    }
    for (let i = 10; i <= 15; i += 1) {
      svgPaths.push(
        new FakeElement('path', {
          id: `areamap__G_${i}`,
          className: `G_${i} section unavailable none`,
          rect: { width: 120, height: 80 },
        })
      );
    }

    const d2mDom = [
      new FakeElement('div', {
        className: 'd2m-main',
        attributes: { 'aria-label': 'Map viewer' },
        rect: { width: 1200, height: 680 },
      }),
      new FakeElement('canvas', { rect: { width: 1200, height: 680 } }),
      new FakeElement('svg', {
        children: [new FakeElement('g', { children: svgPaths })],
      }),
    ];

    const liveLikeBodyText = [
      EVENT_HEADER,
      'Sat, Jul 10, 2027 7:30PM Segerstrom Hall View Seat Map (PDF)',
      'Choose Best Available',
      'Filters',
      'By price range:',
      '$48.38',
      '$270.38',
      'Reset',
      'Sections',
      'All Sections',
      'Orchestra',
      'Orchestra Terrace',
      'Terrace',
      'Box Circle',
      'Dress Circle',
      'Promenade Circle',
      'Grand Tier',
      'Seats Selected',
      '0',
      'You do not currently have any seats in your cart for this performance.',
      'ORDER NOW',
      "Map 'areamap'",
      '',
      'GRAND TIER',
      'Virtual View',
      'No seats available',
      'Close',
    ].join('\n');

    const detector = createDetectorEnv({
      url: TARGET_URL,
      title: 'Segerstrom Center for the Arts',
      bodyText: liveLikeBodyText,
      elements: d2mDom,
      onSendMessage: async (message) => {
        if (message.type === MSG.DETECTOR_HANDSHAKE) {
          return handleDetectorHandshake(tabId, message.url);
        }
        if (message.type === MSG.DETECTOR_RESULT) {
          await handleDetectorResult(tabId, message.payload);
          return { ok: true };
        }
        return { ok: true };
      },
    });

    await detector.load();
    await detector.advanceTime(3_000);

    const snapshot = detector.getResults()[0];
    assert.equal(snapshot.availabilityDetails.availableSectionElements, 9);
    assert.equal(snapshot.availabilityDetails.totalSectionElements, 15);
    assert.equal(snapshot.availabilityDetails.availableSeatElements, 0);

    const state = await getState();
    assert.equal(state.status, STATES.AVAILABLE);
    assert.equal(state.lastAvailabilitySummary, 'Prices: $48.38–$270.38 · 9 of 15 sections open');

    // Desktop notification has price range & open section count, and does NOT falsely list sold-out Grand Tier.
    const desktopMsg = chromeMock.notifications[0].options.message;
    assert.match(desktopMsg, /Prices: \$48\.38–\$270\.38 · 9 of 15 sections open/);
    assert.doesNotMatch(desktopMsg, /Grand Tier/i);

    // ntfy.sh & Discord embed match cleanly.
    const ntfyCall = fetchCalls.find((c) => c.url === 'https://ntfy.sh/');
    assert.match(ntfyCall.body.message, /Prices: \$48\.38–\$270\.38 · 9 of 15 sections open/);

    const discordCall = fetchCalls.find((c) => c.url.includes('discord.com/api/webhooks/'));
    assert.deepEqual(discordCall.body.embeds[0].fields, [
      { name: 'Price Range', value: '$48.38–$270.38', inline: true },
      { name: 'Availability', value: '9 of 15 sections open', inline: true },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    chromeMock.restore();
  }
});

test('Option 1 end-to-end: detector.js fetches SCFTA same-origin inventory ONLY on AVAILABLE and formats per-section alerts across all 3 channels', async () => {
  const chromeMock = createChromeMock();
  const originalFetch = globalThis.fetch;
  const alertFetches = [];
  const scftaApiRequests = [];
  chromeMock.install();
  globalThis.fetch = async (url, init) => {
    alertFetches.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };

  try {
    await saveSettings({
      targetUrl: TARGET_URL,
      ntfyTopic: 'ffxiv-option1-test',
      discordWebhookUrl: 'https://discord.com/api/webhooks/33058/option1',
      autoFocusOnAlert: false,
    });

    // 1. Verify SOLD_OUT makes ZERO SCFTA API requests.
    const soldOutEnv = createDetectorEnv({
      url: TARGET_URL,
      bodyText: `${EVENT_HEADER}\nThis event currently has no tickets available.`,
      onSendMessage: handshakeReply({ checkId: 'chk-so' }),
      fetchImpl: async (url) => {
        scftaApiRequests.push(url);
        return { ok: true, json: async () => [] };
      },
    });
    await soldOutEnv.load();
    assert.equal(scftaApiRequests.length, 0);

    // 2. On AVAILABLE, detector.js reads SCFTA same-origin inventory and formats rich per-section alerts.
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    const detector = createDetectorEnv({
      url: TARGET_URL,
      title: 'Segerstrom Center for the Arts',
      bodyText: `${EVENT_HEADER}\nBy price range:\n$44\n$139\nMap 'areamap'`,
      elements: [
        new FakeElement('div', { className: 'd2m-main', rect: { width: 1200, height: 680 } }),
        new FakeElement('canvas', { rect: { width: 1200, height: 680 } }),
      ],
      fetchImpl: async (url) => {
        scftaApiRequests.push(url);
        if (url.includes('/api/sectionAvailability/performance/33058')) {
          return {
            ok: true,
            json: async () => [
              {
                sectionGroupId: '1',
                sectionGroupName: 'Orchestra',
                totalAvailableSeats: 420,
                sectionSeatSummaries: [
                  { sectionId: 21, zoneId: 7020, availableCount: 418 },
                  { sectionId: 26, zoneId: 7027, availableCount: 2 },
                ],
                zoneIds: [7020, 7027],
              },
              {
                sectionGroupId: '4',
                sectionGroupName: 'Balcony',
                totalAvailableSeats: 16,
                sectionSeatSummaries: [{ sectionId: 40, zoneId: 7026, availableCount: 16 }],
                zoneIds: [7026],
              },
            ],
          };
        }
        if (url.includes('/api/pricing/performance/33058')) {
          return {
            ok: true,
            json: async () => [
              {
                zoneId: 7020,
                availableCount: 418,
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
                zoneId: 7026,
                availableCount: 16,
                zoneDescription: 'Balcony',
                isAccessible: false,
                prices: [{ isPromo: false, price: 37.29, feeAmount: 6.71, priceDescription: 'Standard' }],
              },
            ],
          };
        }
        if (url.includes('/api/settings/performance/33058')) {
          return {
            ok: true,
            json: async () => ({
              performance: {
                id: 33058,
                bestSeatMap: { isGA: false },
                facility: { description: 'Segerstrom Hall' },
              },
              facilitySettings: { accessibleZones: [7027] },
              additionalPerformances: [{ performanceId: 33059, hasAvailability: true }],
            }),
          };
        }
        return { ok: false, status: 404 };
      },
      onSendMessage: async (message) => {
        if (message.type === MSG.DETECTOR_HANDSHAKE) {
          return handleDetectorHandshake(tabId, message.url);
        }
        if (message.type === MSG.DETECTOR_RESULT) {
          await handleDetectorResult(tabId, message.payload);
          return { ok: true };
        }
        return { ok: true };
      },
    });

    await detector.load();
    await detector.advanceTime(3_000);

    assert.equal(scftaApiRequests.length, 3);

    // Desktop notification shows multi-line per-section bullet breakdown.
    const desktopMsg = chromeMock.notifications[0].options.message;
    assert.match(desktopMsg, /436 seats available across 2 sections \(\$44–\$139\)/);
    assert.match(desktopMsg, /• Orchestra: 420 \(\$104\.01–\$139; 418 standard, 2 accessible\)/);
    assert.match(desktopMsg, /• Balcony: 16 \(\$44; standard\)/);
    assert.match(desktopMsg, /Also open on 1 other date\./);

    // ntfy.sh push includes the same per-section bullet breakdown + click URL.
    const ntfyCall = alertFetches.find((c) => c.url === 'https://ntfy.sh/');
    assert.match(ntfyCall.body.message, /• Orchestra: 420 \(\$104\.01–\$139; 418 standard, 2 accessible\)/);
    assert.match(ntfyCall.body.message, /https:\/\/seatme\.scfta\.org\/single\/33058/);

    // Discord webhook embed includes clean overview description, single-column Open Sections field, and footer.
    const discordCall = alertFetches.find((c) => c.url.includes('discord.com/api/webhooks/'));
    const embed = discordCall.body.embeds[0];
    assert.match(embed.description, /\*\*436 seats available\*\* \(2 of 2 sections open\) · \*\*\$44–\$139\*\*/);
    assert.match(embed.description, /📍 Segerstrom Hall · 📅 1 other date open/);
    assert.match(embed.description, /👉 \*\*\[Open SCFTA Seat Page\]\(https:\/\/seatme\.scfta\.org\/single\/33058\)\*\*/);
    assert.deepEqual(embed.fields, [
      {
        name: 'Open Sections',
        value: [
          '• **Orchestra** — **420 seats** · `$104.01–$139` *(418 standard, 2 accessible)*',
          '• **Balcony** — **16 seats** · `$44` *(standard)*',
        ].join('\n'),
        inline: false,
      },
    ]);
    assert.match(embed.footer.text, /Reloads paused automatically/);

    // Persisted state & history carry compact summary + structured details for the popup breakdown UI.
    const state = await getState();
    assert.equal(state.statusMessage, 'Tickets detected! Reloads paused so you keep the seat page.');
    assert.equal(state.lastAvailabilityDetails.sectionBreakdown.length, 2);
    assert.equal(state.history[0].summary, '436 seats available · $44–$139 · 2 of 2 sections open · +1 other date.');
    assert.equal(state.history[0].availabilityDetails.sectionBreakdown.length, 2);
    assert.equal(state.history[0].availabilityDetails.venue, 'Segerstrom Hall');
    assert.equal(state.history[0].availabilityDetails.additionalAvailableDatesCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
    chromeMock.restore();
  }
});

test('Option 1 fails open to DOM hints if SCFTA same-origin inventory fetch errors', async () => {
  const env = createDetectorEnv({
    url: TARGET_URL,
    bodyText: `${EVENT_HEADER}\nBy price range:\n$49\n$199`,
    elements: [
      new FakeElement('div', { className: 'd2m-main', rect: { width: 1200, height: 680 } }),
      new FakeElement('canvas', { rect: { width: 1200, height: 680 } }),
    ],
    onSendMessage: handshakeReply(),
    fetchImpl: async () => {
      throw new Error('Network error');
    },
  });

  await env.load();
  await env.advanceTime(3_000);

  const snapshot = env.getResults()[0];
  assert.equal(snapshot.availabilityDetails.apiData, undefined);
  const classified = classifyPageSnapshot(snapshot);
  assert.equal(classified.state, STATES.AVAILABLE);
  assert.equal(classified.availabilityDetails.source, 'dom');
  assert.equal(classified.availabilityDetails.priceRange, '$49–$199');
});

test('minimized 0x0 window regression: deadline API fallback classifies accessible-only seats as ACCESSIBLE_ONLY instead of CHANGED_UNKNOWN', async () => {
  const chromeMock = createChromeMock();
  const scftaApiRequests = [];
  chromeMock.install();

  try {
    await saveSettings({ targetUrl: TARGET_URL, settleSeconds: 10, alertOnChangedUnknown: true });
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    // Exact DOM observed in a minimized 0x0 Chrome window: no canvas/SVG/D2M, only role="tab" CTA and "Loading seat map...".
    const detector = createDetectorEnv({
      url: TARGET_URL,
      title: 'Segerstrom Center for the Arts',
      bodyText: `${EVENT_HEADER}\nChoose Best Available\nFilters\n$64.9\n$164.9\nLoading seat map...`,
      elements: [
        new FakeElement('button', {
          attributes: { role: 'tab', type: 'button' },
          innerText: 'Choose Best Available',
          rect: { width: 64, height: 64 },
        }),
      ],
      fetchImpl: async (url) => {
        scftaApiRequests.push(url);
        if (url.includes('/api/sectionAvailability/performance/33058')) {
          return {
            ok: true,
            json: async () => [
              {
                sectionGroupId: '1',
                sectionGroupName: 'Orchestra',
                totalAvailableSeats: 8,
                sectionSeatSummaries: [{ sectionId: 26, zoneId: 11303, availableCount: 8 }],
              },
              {
                sectionGroupId: '2',
                sectionGroupName: 'Orchestra Terrace',
                totalAvailableSeats: 4,
                sectionSeatSummaries: [{ sectionId: 35, zoneId: 11304, availableCount: 4 }],
              },
            ],
          };
        }
        if (url.includes('/api/pricing/performance/33058')) {
          return {
            ok: true,
            json: async () => [
              {
                zoneId: 11303,
                availableCount: 8,
                zoneDescription: 'Obstructed Accessible Orch',
                isAccessible: true,
                prices: [{ isPromo: false, price: 95, feeAmount: 17.1, priceDescription: 'Standard' }],
              },
              {
                zoneId: 11304,
                availableCount: 4,
                zoneDescription: 'Obstructed Accessible OrchTerr',
                isAccessible: true,
                prices: [{ isPromo: false, price: 55, feeAmount: 9.9, priceDescription: 'Standard' }],
              },
            ],
          };
        }
        if (url.includes('/api/settings/performance/33058')) {
          return {
            ok: true,
            json: async () => ({
              performance: { id: 33058, bestSeatMap: { isGA: false }, facility: { description: 'Segerstrom Hall' } },
              facilitySettings: { accessibleZones: [11303, 11304] },
              additionalPerformances: [{ performanceId: 33058, hasAvailability: true }],
            }),
          };
        }
        return { ok: false, status: 404 };
      },
      onSendMessage: async (message) => {
        if (message.type === MSG.DETECTOR_HANDSHAKE) {
          return handleDetectorHandshake(tabId, message.url);
        }
        if (message.type === MSG.DETECTOR_RESULT) {
          await handleDetectorResult(tabId, message.payload);
          return { ok: true };
        }
        return { ok: true };
      },
    });

    await detector.load();
    await detector.advanceTime(10_000);

    assert.equal(scftaApiRequests.length, 3);
    const state = await getState();
    assert.equal(state.status, STATES.ACCESSIBLE_ONLY);
    assert.equal(state.alarmActive, false);
    assert.equal(chromeMock.badge.text, 'ADA');
    assert.equal(chromeMock.offscreenOpen, false);
    assert.equal(chromeMock.notifications.length, 0);
    assert.equal(chromeMock.alarms.has(ALARMS.NEXT_CHECK), true);
  } finally {
    chromeMock.restore();
  }
});

test('minimized 0x0 window regression: deadline API fallback fires full AVAILABLE alarm & auto-focuses when standard seats drop', async () => {
  const chromeMock = createChromeMock();
  const originalFetch = globalThis.fetch;
  chromeMock.install();
  globalThis.fetch = async () => ({ ok: true, status: 200 });

  try {
    await saveSettings({ targetUrl: TARGET_URL, settleSeconds: 10, autoFocusOnAlert: true });
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    const detector = createDetectorEnv({
      url: TARGET_URL,
      title: 'Segerstrom Center for the Arts',
      bodyText: `${EVENT_HEADER}\nChoose Best Available\nLoading seat map...`,
      elements: [],
      fetchImpl: async (url) => {
        if (url.includes('/api/sectionAvailability/performance/33058')) {
          return {
            ok: true,
            json: async () => [
              {
                sectionGroupId: '1',
                sectionGroupName: 'Orchestra',
                totalAvailableSeats: 2,
                sectionSeatSummaries: [{ sectionId: 21, zoneId: 11277, availableCount: 2 }],
              },
            ],
          };
        }
        if (url.includes('/api/pricing/performance/33058')) {
          return {
            ok: true,
            json: async () => [
              {
                zoneId: 11277,
                availableCount: 2,
                zoneDescription: 'Orchestra',
                isAccessible: false,
                prices: [{ isPromo: false, price: 140, feeAmount: 25.2, priceDescription: 'Standard' }],
              },
            ],
          };
        }
        if (url.includes('/api/settings/performance/33058')) {
          return {
            ok: true,
            json: async () => ({
              performance: { id: 33058, bestSeatMap: { isGA: false }, facility: { description: 'Segerstrom Hall' } },
              facilitySettings: { accessibleZones: [11303, 11304] },
              additionalPerformances: [{ performanceId: 33058, hasAvailability: true }],
            }),
          };
        }
        return { ok: false, status: 404 };
      },
      onSendMessage: async (message) => {
        if (message.type === MSG.DETECTOR_HANDSHAKE) {
          return handleDetectorHandshake(tabId, message.url);
        }
        if (message.type === MSG.DETECTOR_RESULT) {
          await handleDetectorResult(tabId, message.payload);
          return { ok: true };
        }
        return { ok: true };
      },
    });

    await detector.load();
    await detector.advanceTime(10_000);

    const state = await getState();
    assert.equal(state.status, STATES.AVAILABLE);
    assert.equal(state.alarmActive, true);
    assert.equal(chromeMock.badge.text, 'GO!');
    assert.equal(chromeMock.tabs.get(tabId).active, true);
    assert.equal(chromeMock.alarms.has(ALARMS.RENOTIFY), true);
    assert.match(chromeMock.notifications[0].options.message, /• Orchestra: 2 \(\$165\.20; standard\)/);
  } finally {
    globalThis.fetch = originalFetch;
    chromeMock.restore();
  }
});
