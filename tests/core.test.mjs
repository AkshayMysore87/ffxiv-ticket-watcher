/**
 * Offline Node.js unit tests for pure extension logic (no Chrome APIs required).
 * Run with: `node --test tests/core.test.mjs`
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { STATES } from '../extension/src/shared/constants.js';
import {
  classifyPageSnapshot,
  isQueueUrl,
  isTargetSeatUrl,
} from '../extension/src/shared/classifier.js';
import {
  computeNextDelayMs,
  computeWatchdogMinutes,
} from '../extension/src/shared/scheduler.js';
import { normalizeSettings } from '../extension/src/shared/storage.js';
import { sendNtfyPush } from '../extension/src/background/notifier.js';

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

  const validDiscord = normalizeSettings({
    discordWebhookUrl: 'https://discord.com/api/webhooks/12345/abcdef',
  });
  assert.equal(
    validDiscord.discordWebhookUrl,
    'https://discord.com/api/webhooks/12345/abcdef'
  );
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
