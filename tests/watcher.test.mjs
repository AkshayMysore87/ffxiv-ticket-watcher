/**
 * Unit and integration tests for `extension/src/background/watcher.js` state transitions
 * using mocked MV3 `chrome.*` APIs.
 *
 * Run with: `node --test tests/watcher.test.mjs`
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ALARMS, MSG, STATES, STORAGE_KEYS } from '../extension/src/shared/constants.js';
import { getState, saveSettings, updateState } from '../extension/src/shared/storage.js';
import {
  focusWatchedTab,
  handleDetectorHandshake,
  handleDetectorResult,
  handleRenotifyAlarm,
  handleTabRemoved,
  handleTabUpdated,
  handleWatchdogTimeout,
  pauseWatching,
  restoreOnStartup,
  runCheck,
  silenceAlarm,
  startWatching,
} from '../extension/src/background/watcher.js';
import { createChromeMock } from './helpers/chrome-mock.mjs';

const TARGET_URL = 'https://seatme.scfta.org/single/33058';

/** Installs a fresh Chrome mock (and optional fetch stub) for the duration of a test. */
async function withMockEnv(opts, fn) {
  const mock = createChromeMock(opts);
  const originalFetch = globalThis.fetch;
  const fetchCalls = [];

  mock.install();
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return { ok: true, status: 200 };
  };

  try {
    return await fn(mock, fetchCalls);
  } finally {
    globalThis.fetch = originalFetch;
    mock.restore();
  }
}

// --- Startup, tab lifecycle & keep-awake ---

test('startWatching creates a protected background tab, requests keep-awake, and arms watchdog', async () => {
  await withMockEnv({}, async (mock) => {
    const state = await startWatching();

    assert.equal(state.enabled, true);
    assert.equal(state.status, STATES.CHECKING);
    assert.ok(state.watchedTabId, 'expected a new watchedTabId');
    assert.ok(state.pendingCheckId, 'expected pendingCheckId');
    assert.equal(mock.keepAwakeLevel, 'system');

    // Newly created tab opens in background, is protected from discard, and is not redundantly reloaded.
    assert.equal(mock.createdTabs.length, 1);
    assert.equal(mock.createdTabs[0].url, TARGET_URL);
    assert.equal(mock.createdTabs[0].active, false);
    assert.equal(mock.tabs.get(state.watchedTabId).autoDiscardable, false);
    assert.equal(mock.reloadedTabs.length, 0);

    // Watchdog alarm armed and badge reflects CHECKING.
    assert.ok(mock.alarms.has(ALARMS.CHECK_WATCHDOG));
    assert.equal(mock.badge.text, '...');
  });
});

test('startWatching adopts an already-open matching SCFTA tab and reloads it without duplicates', async () => {
  await withMockEnv(
    {
      initialTabs: [
        { id: 42, url: `${TARGET_URL}?queueittoken=old123`, active: false },
      ],
    },
    async (mock) => {
      await saveSettings({ keepAwake: false });
      const state = await startWatching();

      assert.equal(state.watchedTabId, 42);
      assert.equal(mock.createdTabs.length, 0);
      assert.deepEqual(mock.reloadedTabs, [42]);
      assert.equal(mock.tabs.get(42).autoDiscardable, false);
      assert.equal(mock.keepAwakeLevel, null);
    }
  );
});

test('runCheck navigates tracked tab back to targetUrl if it drifted to another SCFTA event', async () => {
  await withMockEnv(
    {
      initialTabs: [{ id: 7, url: 'https://seatme.scfta.org/single/99999' }],
      initialStorage: {
        [STORAGE_KEYS.STATE]: { enabled: true, watchedTabId: 7, status: STATES.SOLD_OUT },
      },
    },
    async (mock) => {
      await runCheck();

      assert.equal(mock.reloadedTabs.length, 0);
      assert.equal(mock.tabs.get(7).url, TARGET_URL);
      assert.ok(
        mock.updatedTabs.some((u) => u.tabId === 7 && u.props.url === TARGET_URL)
      );
    }
  );
});

test('runCheck is a no-op when watcher is paused', async () => {
  await withMockEnv({}, async (mock) => {
    const state = await runCheck();
    assert.equal(state.enabled, false);
    assert.equal(mock.createdTabs.length, 0);
    assert.equal(mock.alarms.size, 0);
  });
});

// --- Full SOLD_OUT check cycle ---

test('handshake -> SOLD_OUT detector result logs history, resets errors, and schedules NEXT_CHECK', async () => {
  await withMockEnv({}, async (mock) => {
    const checking = await startWatching();
    await updateState({ consecutiveErrors: 3 });

    const handshake = await handleDetectorHandshake(checking.watchedTabId, TARGET_URL);
    assert.equal(handshake.shouldInspect, true);
    assert.equal(handshake.checkId, checking.pendingCheckId);
    assert.equal(handshake.settleSeconds, 25);

    await handleDetectorResult(checking.watchedTabId, {
      checkId: handshake.checkId,
      url: TARGET_URL,
      title: 'Segerstrom Center for the Arts',
      bodyText:
        'FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-\nThis event currently has no tickets available.',
      positiveSignals: [],
      timedOut: false,
    });

    const state = await getState();
    assert.equal(state.status, STATES.SOLD_OUT);
    assert.equal(state.checkCount, 1);
    assert.equal(state.consecutiveErrors, 0);
    assert.equal(state.pendingCheckId, null);
    assert.ok(state.lastCheckedAt > 0);
    assert.ok(state.nextCheckAt > Date.now());
    assert.equal(state.alarmActive, false);
    assert.equal(state.history.length, 1);
    assert.equal(state.history[0].state, STATES.SOLD_OUT);

    assert.equal(mock.alarms.has(ALARMS.CHECK_WATCHDOG), false);
    assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), true);
    assert.equal(mock.badge.text, 'OK');
  });
});

// --- AVAILABLE alert cycle, renotify & silence ---

test('AVAILABLE result stops reloads, fires multi-channel alerts, focuses tab, renotifies, and silences cleanly', async () => {
  await withMockEnv({}, async (mock, fetchCalls) => {
    await saveSettings({
      ntfyTopic: 'secret-ffxiv-topic',
      discordWebhookUrl: 'https://discord.com/api/webhooks/12345/token',
      soundEnabled: true,
      soundVolume: 0.8,
      autoFocusOnAlert: true,
    });

    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    await handleDetectorResult(tabId, {
      checkId: checking.pendingCheckId,
      url: TARGET_URL,
      title: 'FINAL FANTASY XIV - Eorzean Symphony',
      bodyText:
        'FINAL FANTASY XIV ORCHESTRA CONCERT 2027\nOrchestra Center $169.00\nBalcony $69.00\n5 seats available',
      positiveSignals: ['3D seat map canvas', 'seat map'],
      timedOut: false,
    });

    const availState = await getState();
    assert.equal(availState.status, STATES.AVAILABLE);
    assert.equal(availState.alarmActive, true);
    assert.equal(availState.alarmMode, 'available');
    assert.equal(
      availState.lastAvailabilitySummary,
      'Sections: Orchestra Center, Balcony · Prices: $69–$169 · 5 seats available'
    );
    assert.equal(availState.nextCheckAt, null);
    assert.equal(availState.pendingCheckId, null);

    // Reload alarms cleared; 1-minute renotify alarm created.
    assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), false);
    assert.equal(mock.alarms.has(ALARMS.CHECK_WATCHDOG), false);
    assert.deepEqual(mock.alarms.get(ALARMS.RENOTIFY), {
      name: ALARMS.RENOTIFY,
      periodInMinutes: 1,
    });

    // Toolbar badge, desktop notification, offscreen audio, ntfy & Discord all triggered with seat details.
    assert.equal(mock.badge.text, 'GO!');
    assert.equal(mock.notifications.length, 1);
    assert.equal(mock.notifications[0].id, 'ffxiv-alert-available');
    assert.match(mock.notifications[0].options.message, /Sections: Orchestra Center, Balcony/);
    assert.match(mock.notifications[0].options.message, /Prices: \$69–\$169/);
    assert.match(mock.notifications[0].options.message, /5 seats available/);
    assert.equal(mock.offscreenOpen, true);
    assert.ok(
      mock.runtimeMessages.some(
        (m) => m.type === MSG.OFFSCREEN_AUDIO_START && m.mode === 'available' && m.volume === 0.8
      )
    );
    assert.equal(fetchCalls.length, 2);
    const ntfyCall = fetchCalls.find((c) => c.url === 'https://ntfy.sh/');
    const discordCall = fetchCalls.find(
      (c) => c.url === 'https://discord.com/api/webhooks/12345/token'
    );
    assert.ok(ntfyCall);
    assert.ok(discordCall);
    assert.match(JSON.parse(ntfyCall.init.body).message, /Prices: \$69–\$169/);
    assert.equal(JSON.parse(discordCall.init.body).embeds[0].fields.length, 3);

    // Auto-focus brought tab and window to front.
    assert.equal(mock.tabs.get(tabId).active, true);
    assert.ok(mock.updatedWindows.some((w) => w.props.focused === true));

    // Renotify alarm includes the detected seat availability summary while alarmActive is true.
    await handleRenotifyAlarm();
    assert.equal(mock.notifications.length, 2);
    assert.equal(mock.notifications[1].id, 'ffxiv-renotify');
    assert.match(mock.notifications[1].options.message, /Sections: Orchestra Center, Balcony/);

    // Handshake is suppressed while alarm is ringing.
    const suppressed = await handleDetectorHandshake(tabId, TARGET_URL);
    assert.deepEqual(suppressed, { shouldInspect: false, alarmActive: true });

    // Silencing stops audio, clears renotify & cached availability summary, resets alarmActive, preserves AVAILABLE.
    const silenced = await silenceAlarm();
    assert.equal(silenced.alarmActive, false);
    assert.equal(silenced.alarmMode, null);
    assert.equal(silenced.lastAvailabilitySummary, null);
    assert.equal(silenced.status, STATES.AVAILABLE);
    assert.equal(mock.alarms.has(ALARMS.RENOTIFY), false);
    assert.equal(mock.offscreenOpen, false);
    assert.ok(mock.runtimeMessages.some((m) => m.type === MSG.OFFSCREEN_AUDIO_STOP));

    // Renotify after silencing does not emit another notification.
    await handleRenotifyAlarm();
    assert.equal(mock.notifications.length, 2);
  });
});

test('AVAILABLE respects autoFocusOnAlert: false and soundEnabled: false', async () => {
  await withMockEnv({}, async (mock) => {
    await saveSettings({ autoFocusOnAlert: false, soundEnabled: false });
    const checking = await startWatching();

    await handleDetectorResult(checking.watchedTabId, {
      checkId: checking.pendingCheckId,
      url: TARGET_URL,
      title: 'Eorzean Symphony',
      bodyText: 'FINAL FANTASY XIV\nPlatinum Seat Wheelchair Accessible',
      positiveSignals: ['seat map legend'],
      timedOut: false,
    });

    assert.equal(mock.tabs.get(checking.watchedTabId).active, false);
    assert.equal(mock.updatedWindows.length, 0);
    assert.equal(mock.offscreenOpen, false);
  });
});

// --- CHANGED_UNKNOWN handling ---

test('CHANGED_UNKNOWN fires soft alarm when alertOnChangedUnknown is true (without renotify or auto-focus)', async () => {
  await withMockEnv({}, async (mock) => {
    await saveSettings({ alertOnChangedUnknown: true, autoFocusOnAlert: true });
    const checking = await startWatching();

    await handleDetectorResult(checking.watchedTabId, {
      checkId: checking.pendingCheckId,
      url: TARGET_URL,
      title: 'SCFTA',
      bodyText: 'FINAL FANTASY XIV ORCHESTRA CONCERT 2027\nScheduled maintenance.',
      positiveSignals: [],
      timedOut: false,
    });

    const state = await getState();
    assert.equal(state.status, STATES.CHANGED_UNKNOWN);
    assert.equal(state.alarmActive, true);
    assert.equal(state.alarmMode, 'changed');
    assert.equal(state.nextCheckAt, null);
    assert.equal(mock.badge.text, '?!');
    assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), false);
    assert.equal(mock.alarms.has(ALARMS.RENOTIFY), false);
    assert.equal(mock.notifications.length, 1);
    assert.equal(mock.notifications[0].id, 'ffxiv-alert-changed');
    assert.equal(mock.tabs.get(checking.watchedTabId).active, false);
  });
});

test('CHANGED_UNKNOWN stops reloads silently when alertOnChangedUnknown is false', async () => {
  await withMockEnv({}, async (mock) => {
    await saveSettings({ alertOnChangedUnknown: false });
    const checking = await startWatching();

    await handleDetectorResult(checking.watchedTabId, {
      checkId: checking.pendingCheckId,
      url: TARGET_URL,
      title: 'SCFTA',
      bodyText: 'FINAL FANTASY XIV ORCHESTRA CONCERT 2027\nUnexpected page layout.',
      positiveSignals: [],
      timedOut: false,
    });

    const state = await getState();
    assert.equal(state.status, STATES.CHANGED_UNKNOWN);
    assert.equal(state.alarmActive, false);
    assert.equal(state.nextCheckAt, null);
    assert.equal(mock.badge.text, '?!');
    assert.equal(mock.notifications.length, 0);
    assert.equal(mock.offscreenOpen, false);
  });
});

// --- Queue-it protection ---

test('runCheck never reloads a tab sitting on Queue-it and enters IN_QUEUE instead', async () => {
  await withMockEnv(
    {
      initialTabs: [{ id: 55, url: 'https://scfta.queue-it.net/?c=scfta&e=ffxiv' }],
      initialStorage: {
        [STORAGE_KEYS.STATE]: { enabled: true, watchedTabId: 55, status: STATES.SOLD_OUT },
      },
    },
    async (mock) => {
      await saveSettings({ alertOnQueue: true });
      const state = await runCheck();

      assert.equal(state.status, STATES.IN_QUEUE);
      assert.equal(state.pendingCheckId, null);
      assert.equal(state.nextCheckAt, null);
      assert.equal(mock.reloadedTabs.length, 0);
      assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), false);
      assert.equal(mock.alarms.has(ALARMS.CHECK_WATCHDOG), false);
      assert.equal(mock.badge.text, 'Q');
      assert.equal(mock.notifications.length, 1);
      assert.equal(mock.notifications[0].id, 'ffxiv-queue-alert');
      assert.equal(state.history.length, 1);
      assert.equal(state.history[0].state, STATES.IN_QUEUE);
    }
  );
});

test('handleTabUpdated detects Queue-it redirect and deduplicates repeated IN_QUEUE transitions', async () => {
  await withMockEnv({}, async (mock) => {
    await saveSettings({ alertOnQueue: true });
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    const queueUrl = 'https://queue.scfta.org/waiting-room';
    mock.setTabUrl(tabId, queueUrl);

    await handleTabUpdated(tabId, { url: queueUrl }, mock.tabs.get(tabId));
    let state = await getState();
    assert.equal(state.status, STATES.IN_QUEUE);
    assert.equal(state.history.length, 1);
    assert.equal(mock.notifications.length, 1);
    assert.equal(mock.alarms.has(ALARMS.CHECK_WATCHDOG), false);

    // Second update while still in queue does not spam history or desktop notifications.
    await handleTabUpdated(tabId, { status: 'complete' }, mock.tabs.get(tabId));
    state = await getState();
    assert.equal(state.history.length, 1);
    assert.equal(mock.notifications.length, 1);
  });
});

test('IN_QUEUE forwards alerts to desktop, ntfy.sh, and Discord when alertOnQueue is enabled (and skips all when off)', async () => {
  // Case 1: alertOnQueue: false -> neither desktop nor remote pushes fire even when configured.
  await withMockEnv({}, async (mock, fetchCalls) => {
    await saveSettings({
      alertOnQueue: false,
      ntfyTopic: 'secret-ffxiv-topic',
      discordWebhookUrl: 'https://discord.com/api/webhooks/12345/token',
    });
    const checking = await startWatching();
    const tabId = checking.watchedTabId;
    const queueUrl = 'https://scfta.queue-it.net/?c=scfta&e=ffxiv';
    mock.setTabUrl(tabId, queueUrl);

    await handleTabUpdated(tabId, { url: queueUrl }, mock.tabs.get(tabId));
    assert.equal((await getState()).status, STATES.IN_QUEUE);
    assert.equal(mock.notifications.length, 0);
    assert.equal(fetchCalls.length, 0);
    assert.equal(mock.offscreenOpen, false);
  });

  // Case 2: alertOnQueue: true with ntfy + Discord configured -> all three channels fire once and deduplicate.
  await withMockEnv({}, async (mock, fetchCalls) => {
    await saveSettings({
      alertOnQueue: true,
      ntfyTopic: 'secret-ffxiv-topic',
      discordWebhookUrl: 'https://discord.com/api/webhooks/12345/token',
    });
    const checking = await startWatching();
    const tabId = checking.watchedTabId;
    const queueUrl = 'https://queue.scfta.org/waiting-room';
    mock.setTabUrl(tabId, queueUrl);

    await handleTabUpdated(tabId, { url: queueUrl }, mock.tabs.get(tabId));
    assert.equal((await getState()).status, STATES.IN_QUEUE);
    assert.equal(mock.notifications.length, 1);
    assert.equal(mock.notifications[0].id, 'ffxiv-queue-alert');
    assert.equal(mock.offscreenOpen, false);
    assert.equal(fetchCalls.length, 2);

    const ntfyCall = fetchCalls.find((c) => c.url === 'https://ntfy.sh/');
    const discordCall = fetchCalls.find(
      (c) => c.url === 'https://discord.com/api/webhooks/12345/token'
    );
    assert.ok(ntfyCall);
    assert.ok(discordCall);

    const ntfyBody = JSON.parse(ntfyCall.init.body);
    assert.equal(ntfyBody.topic, 'secret-ffxiv-topic');
    assert.equal(ntfyBody.title, 'FFXIV Watcher — Queue-it Active');
    assert.equal(ntfyBody.priority, 4);
    assert.deepEqual(ntfyBody.tags, ['hourglass_flowing_sand', 'ticket']);
    assert.equal(ntfyBody.click, TARGET_URL);
    assert.match(ntfyBody.message, /Queue-it waiting room active/);

    const discordEmbed = JSON.parse(discordCall.init.body).embeds[0];
    assert.equal(discordEmbed.title, 'FFXIV Watcher — Queue-it Active');
    assert.equal(discordEmbed.color, 0xca8a04);
    assert.match(discordEmbed.description, /Queue-it waiting room active/);
    assert.match(discordEmbed.description, /Open SCFTA Seat Page/);
    assert.match(discordEmbed.footer.text, /Keep the watched browser tab open/);

    // Subsequent tab update while already in queue must not resend ntfy/Discord or desktop alerts.
    await handleTabUpdated(tabId, { status: 'complete' }, mock.tabs.get(tabId));
    assert.equal(mock.notifications.length, 1);
    assert.equal(fetchCalls.length, 2);
  });
});

test('handshake after exiting Queue-it (no pendingCheckId) starts a fresh inspection cycle', async () => {
  await withMockEnv({}, async (mock) => {
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    // Enter IN_QUEUE (clears pendingCheckId & watchdog).
    await handleTabUpdated(
      tabId,
      { url: 'https://scfta.queue-it.net/?c=scfta' },
      { id: tabId, url: 'https://scfta.queue-it.net/?c=scfta' }
    );
    assert.equal((await getState()).pendingCheckId, null);

    // Queue-it redirects user back to SCFTA with a queueittoken; detector handshakes.
    const resumedUrl = `${TARGET_URL}?queueittoken=pass123`;
    mock.setTabUrl(tabId, resumedUrl);
    const reply = await handleDetectorHandshake(tabId, resumedUrl);

    assert.equal(reply.shouldInspect, true);
    assert.ok(reply.checkId);
    const state = await getState();
    assert.equal(state.status, STATES.CHECKING);
    assert.equal(state.pendingCheckId, reply.checkId);
    assert.equal(mock.alarms.has(ALARMS.CHECK_WATCHDOG), true);
  });
});

// --- Guards against stale/unrelated handshakes & results ---

test('handleDetectorHandshake rejects paused state and unrelated tabs, and adopts when watchedTabId is null', async () => {
  await withMockEnv({}, async (mock) => {
    // Paused -> rejected
    const whilePaused = await handleDetectorHandshake(10, TARGET_URL);
    assert.equal(whilePaused.shouldInspect, false);

    // Watching tab X -> unrelated tab Y rejected
    const checking = await startWatching();
    const unrelated = await handleDetectorHandshake(checking.watchedTabId + 99, TARGET_URL);
    assert.equal(unrelated.shouldInspect, false);

    // Clear watchedTabId (e.g. after tab closed) -> matching SCFTA tab can be adopted
    await updateState({ watchedTabId: null, pendingCheckId: null });
    mock.tabs.set(200, { id: 200, windowId: 1, url: TARGET_URL, active: false, autoDiscardable: true });
    const adopted = await handleDetectorHandshake(200, TARGET_URL);
    assert.equal(adopted.shouldInspect, true);
    assert.equal((await getState()).watchedTabId, 200);
    assert.equal(mock.tabs.get(200).autoDiscardable, false);
  });
});

test('handleDetectorResult ignores stale checkId and non-tracked tab results', async () => {
  await withMockEnv({}, async () => {
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    // Stale checkId
    await handleDetectorResult(tabId, {
      checkId: 'stale-check-id-000',
      url: TARGET_URL,
      title: 'Eorzean Symphony',
      bodyText: 'FINAL FANTASY XIV\nChoose seats',
      positiveSignals: ['seat map'],
    });
    assert.equal((await getState()).status, STATES.CHECKING);

    // Wrong tabId
    await handleDetectorResult(tabId + 1, {
      checkId: checking.pendingCheckId,
      url: TARGET_URL,
      title: 'Eorzean Symphony',
      bodyText: 'FINAL FANTASY XIV\nChoose seats',
      positiveSignals: ['seat map'],
    });
    assert.equal((await getState()).status, STATES.CHECKING);
  });
});

// --- Watchdog timeout, browser error page & tab removal ---

test('handleWatchdogTimeout increments consecutiveErrors with backoff, honors Queue-it, and handles closed tab', async () => {
  await withMockEnv({}, async (mock) => {
    await saveSettings({ checkEveryMinutes: 2, jitterSeconds: 0 });
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    // Timeout #1: tab still open on SCFTA -> ERROR with retry #1
    await handleWatchdogTimeout();
    let state = await getState();
    assert.equal(state.status, STATES.ERROR);
    assert.equal(state.consecutiveErrors, 1);
    assert.match(state.statusMessage, /Timed out.*retry #1/);
    assert.equal(mock.badge.text, 'ERR');
    const firstDelay = mock.alarms.get(ALARMS.NEXT_CHECK).delayInMinutes;
    assert.equal(firstDelay, 3); // 2 min * 1.5

    // Timeout #2: closed tab -> ERROR with retry #2 and larger backoff
    await updateState({ pendingCheckId: 'check-2', status: STATES.CHECKING });
    mock.removeTab(tabId);
    await handleWatchdogTimeout();
    state = await getState();
    assert.equal(state.status, STATES.ERROR);
    assert.equal(state.consecutiveErrors, 2);
    assert.match(state.statusMessage, /closed.*retry #2/i);
    const secondDelay = mock.alarms.get(ALARMS.NEXT_CHECK).delayInMinutes;
    assert.ok(secondDelay > firstDelay, `expected ${secondDelay} > ${firstDelay}`);

    // Timeout #3 when tab redirected to Queue-it -> IN_QUEUE instead of ERROR
    mock.tabs.set(300, {
      id: 300,
      windowId: 1,
      url: 'https://scfta.queue-it.net/?c=scfta',
      active: false,
      autoDiscardable: false,
    });
    await updateState({ watchedTabId: 300, pendingCheckId: 'check-3', status: STATES.CHECKING });
    await handleWatchdogTimeout();
    state = await getState();
    assert.equal(state.status, STATES.IN_QUEUE);
    assert.equal(state.consecutiveErrors, 0);
  });
});

test('handleTabUpdated catches chrome-error:// pages immediately without waiting for watchdog', async () => {
  await withMockEnv({}, async (mock) => {
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    await handleTabUpdated(
      tabId,
      { status: 'complete', url: 'chrome-error://chromewebdata/' },
      { id: tabId, url: 'chrome-error://chromewebdata/' }
    );

    const state = await getState();
    assert.equal(state.status, STATES.ERROR);
    assert.equal(state.consecutiveErrors, 1);
    assert.match(state.statusMessage, /Browser error page/i);
    assert.equal(mock.alarms.has(ALARMS.CHECK_WATCHDOG), false);
    assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), true);
  });
});

test('handleTabRemoved clears watchedTabId only for the tracked tab', async () => {
  await withMockEnv({}, async () => {
    const checking = await startWatching();
    const tabId = checking.watchedTabId;

    await handleTabRemoved(tabId + 50);
    assert.equal((await getState()).watchedTabId, tabId);

    await handleTabRemoved(tabId);
    const state = await getState();
    assert.equal(state.watchedTabId, null);
    assert.match(state.statusMessage, /closed/i);
  });
});

// --- pauseWatching, focusWatchedTab & restoreOnStartup ---

test('pauseWatching clears all alarms, stops audio, releases keep-awake, and resets badge', async () => {
  await withMockEnv({}, async (mock) => {
    const checking = await startWatching();
    await handleDetectorResult(checking.watchedTabId, {
      checkId: checking.pendingCheckId,
      url: TARGET_URL,
      title: 'Eorzean Symphony',
      bodyText: 'FINAL FANTASY XIV\nChoose seats',
      positiveSignals: ['seat map'],
    });
    assert.equal(mock.offscreenOpen, true);
    assert.equal(mock.alarms.has(ALARMS.RENOTIFY), true);

    const paused = await pauseWatching();
    assert.equal(paused.enabled, false);
    assert.equal(paused.status, STATES.PAUSED);
    assert.equal(paused.alarmActive, false);
    assert.equal(paused.nextCheckAt, null);
    assert.equal(paused.pendingCheckId, null);
    assert.equal(mock.alarms.size, 0);
    assert.equal(mock.offscreenOpen, false);
    assert.equal(mock.keepAwakeLevel, null);
    assert.equal(mock.badge.text, '');
  });
});

test('focusWatchedTab opens and tracks an active tab when none exists, or focuses existing tab', async () => {
  await withMockEnv({}, async (mock) => {
    const tab = await focusWatchedTab();
    assert.equal(tab.active, true);
    assert.equal(tab.url, TARGET_URL);
    assert.equal((await getState()).watchedTabId, tab.id);

    // Focus again when already tracked -> updates tab active & focuses window without creating a 2nd tab.
    mock.tabs.get(tab.id).active = false;
    const focused = await focusWatchedTab();
    assert.equal(focused.id, tab.id);
    assert.equal(mock.createdTabs.length, 1);
    assert.equal(mock.tabs.get(tab.id).active, true);
    assert.ok(mock.updatedWindows.some((w) => w.windowId === tab.windowId && w.props.focused));
  });
});

test('restoreOnStartup syncs keep-awake/badge and re-arms NEXT_CHECK only when appropriate', async () => {
  // Case 1: Active watching with missing alarm -> re-arms NEXT_CHECK
  await withMockEnv(
    {
      initialStorage: {
        [STORAGE_KEYS.STATE]: {
          enabled: true,
          status: STATES.SOLD_OUT,
          alarmActive: false,
          consecutiveErrors: 0,
        },
      },
    },
    async (mock) => {
      await restoreOnStartup();
      assert.equal(mock.keepAwakeLevel, 'system');
      assert.equal(mock.badge.text, 'OK');
      assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), true);
      assert.ok((await getState()).nextCheckAt > Date.now());
    }
  );

  // Case 2: Active watching in IN_QUEUE -> does NOT arm NEXT_CHECK
  await withMockEnv(
    {
      initialStorage: {
        [STORAGE_KEYS.STATE]: {
          enabled: true,
          status: STATES.IN_QUEUE,
          alarmActive: false,
        },
      },
    },
    async (mock) => {
      await restoreOnStartup();
      assert.equal(mock.badge.text, 'Q');
      assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), false);
    }
  );

  // Case 3: Active alarm ringing -> does NOT arm NEXT_CHECK
  await withMockEnv(
    {
      initialStorage: {
        [STORAGE_KEYS.STATE]: {
          enabled: true,
          status: STATES.AVAILABLE,
          alarmActive: true,
        },
      },
    },
    async (mock) => {
      await restoreOnStartup();
      assert.equal(mock.badge.text, 'GO!');
      assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), false);
    }
  );

  // Case 4: Existing NEXT_CHECK alarm is preserved rather than overwritten
  await withMockEnv(
    {
      initialStorage: {
        [STORAGE_KEYS.STATE]: {
          enabled: true,
          status: STATES.SOLD_OUT,
          alarmActive: false,
        },
      },
    },
    async (mock) => {
      await mock.chrome.alarms.create(ALARMS.NEXT_CHECK, { delayInMinutes: 7.5 });
      await restoreOnStartup();
      assert.equal(mock.alarms.get(ALARMS.NEXT_CHECK).delayInMinutes, 7.5);
    }
  );

  // Case 5: Active watching in ACCESSIBLE_ONLY -> restores ADA badge and re-arms NEXT_CHECK
  await withMockEnv(
    {
      initialStorage: {
        [STORAGE_KEYS.STATE]: {
          enabled: true,
          status: STATES.ACCESSIBLE_ONLY,
          alarmActive: false,
          consecutiveErrors: 0,
        },
      },
    },
    async (mock) => {
      await restoreOnStartup();
      assert.equal(mock.badge.text, 'ADA');
      assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), true);
    }
  );
});

// --- Ignore accessible-only availability ---

function buildAccessibleOnlySnapshot(checkId, { orchSeats = 8, terraceSeats = 6, standardSeats = 0 } = {}) {
  const orchSummaries = [];
  if (orchSeats > 0) orchSummaries.push({ sectionId: 26, zoneId: 11303, availableCount: orchSeats });
  if (standardSeats > 0) orchSummaries.push({ sectionId: 21, zoneId: 11277, availableCount: standardSeats });

  return {
    checkId,
    url: TARGET_URL,
    title: 'FINAL FANTASY XIV - Eorzean Symphony',
    bodyText: 'FINAL FANTASY XIV ORCHESTRA CONCERT 2027\nPlatinum Seat Wheelchair Accessible',
    positiveSignals: ['3D seat map canvas', 'seat map legend'],
    availabilityDetails: {
      domHints: [],
      apiData: {
        sectionAvailability: [
          {
            sectionGroupId: '1',
            sectionGroupName: 'Orchestra',
            totalAvailableSeats: orchSeats + standardSeats,
            sectionSeatSummaries: orchSummaries,
          },
          {
            sectionGroupId: '2',
            sectionGroupName: 'Orchestra Terrace',
            totalAvailableSeats: terraceSeats,
            sectionSeatSummaries:
              terraceSeats > 0 ? [{ sectionId: 35, zoneId: 11304, availableCount: terraceSeats }] : [],
          },
        ],
        pricing: [
          {
            zoneId: 11303,
            availableCount: orchSeats,
            zoneDescription: 'Obstructed Accessible Orch',
            isAccessible: true,
            prices: [{ isPromo: false, price: 95, feeAmount: 17.1, priceDescription: 'Standard' }],
          },
          {
            zoneId: 11304,
            availableCount: terraceSeats,
            zoneDescription: 'Obstructed Accessible OrchTerr',
            isAccessible: true,
            prices: [{ isPromo: false, price: 55, feeAmount: 9.9, priceDescription: 'Standard' }],
          },
          {
            zoneId: 11277,
            availableCount: standardSeats,
            zoneDescription: 'Orchestra',
            isAccessible: false,
            prices: [{ isPromo: false, price: 140, feeAmount: 25.2, priceDescription: 'Standard' }],
          },
        ],
        settings: {
          performance: {
            id: 33058,
            bestSeatMap: { isGA: false },
            facility: { description: 'Segerstrom Hall' },
          },
          facilitySettings: { accessibleZones: [11288, 11289, 11290, 11303, 11304] },
          additionalPerformances: [],
        },
      },
    },
    timedOut: false,
  };
}

test('accessible-only availability keeps reloading by default, deduplicates low-priority ntfy notes, and alerts fully on standard seats', async () => {
  await withMockEnv({}, async (mock, fetchCalls) => {
    await saveSettings({
      ntfyTopic: 'secret-ffxiv-topic',
      discordWebhookUrl: 'https://discord.com/api/webhooks/12345/token',
      soundEnabled: true,
      autoFocusOnAlert: true,
    });

    // Poll #1: 14 accessible-only seats -> ACCESSIBLE_ONLY, keeps polling, sends 1 low-priority ntfy note.
    const check1 = await startWatching();
    const tabId = check1.watchedTabId;
    await handleDetectorResult(
      tabId,
      buildAccessibleOnlySnapshot(check1.pendingCheckId, { orchSeats: 8, terraceSeats: 6 })
    );

    let state = await getState();
    assert.equal(state.status, STATES.ACCESSIBLE_ONLY);
    assert.equal(state.alarmActive, false);
    assert.ok(state.nextCheckAt > Date.now());
    assert.equal(state.lastAvailabilityDetails.seatCount, 14);
    assert.equal(state.history[0].state, STATES.ACCESSIBLE_ONLY);
    assert.equal(state.history[0].availabilityDetails.sectionBreakdown.length, 2);
    assert.equal(mock.badge.text, 'ADA');
    assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), true);
    assert.equal(mock.alarms.has(ALARMS.RENOTIFY), false);
    assert.equal(mock.notifications.length, 0);
    assert.equal(mock.offscreenOpen, false);
    assert.equal(mock.tabs.get(tabId).active, false);

    // Only ntfy low-priority note sent (no Discord webhook).
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://ntfy.sh/');
    const noteBody = JSON.parse(fetchCalls[0].init.body);
    assert.equal(noteBody.priority, 2);
    assert.deepEqual(noteBody.tags, ['wheelchair', 'information_source']);
    assert.match(noteBody.title, /Accessible-Only/i);
    assert.match(noteBody.message, /Orchestra: 8 \(\$112\.10; accessible only\)/);
    assert.match(noteBody.message, /Still watching for standard seats/);

    // Poll #2: identical 14 accessible-only seats -> deduplicated (no 2nd ntfy push), continues polling.
    const check2 = await runCheck();
    await handleDetectorResult(
      tabId,
      buildAccessibleOnlySnapshot(check2.pendingCheckId, { orchSeats: 8, terraceSeats: 6 })
    );
    assert.equal((await getState()).status, STATES.ACCESSIBLE_ONLY);
    assert.equal(fetchCalls.length, 1);

    // Poll #3: count changes to 12 accessible-only seats -> sends 1 updated low-priority ntfy note.
    const check3 = await runCheck();
    await handleDetectorResult(
      tabId,
      buildAccessibleOnlySnapshot(check3.pendingCheckId, { orchSeats: 8, terraceSeats: 4 })
    );
    assert.equal((await getState()).status, STATES.ACCESSIBLE_ONLY);
    assert.equal(fetchCalls.length, 2);

    // Poll #4: returns to SOLD_OUT -> clears notified signature so a future accessible drop notifies once again.
    const check4 = await runCheck();
    await handleDetectorResult(tabId, {
      checkId: check4.pendingCheckId,
      url: TARGET_URL,
      title: 'Segerstrom Center for the Arts',
      bodyText: 'FINAL FANTASY XIV\nThis event currently has no tickets available.',
      positiveSignals: [],
      timedOut: false,
    });
    state = await getState();
    assert.equal(state.status, STATES.SOLD_OUT);
    assert.equal(state.lastAccessibleOnlyNotifiedSignature, null);

    // Poll #5: 1 standard seat drops alongside 8 accessible -> FULL AVAILABLE alert fires and pauses reloads.
    const check5 = await runCheck();
    await handleDetectorResult(
      tabId,
      buildAccessibleOnlySnapshot(check5.pendingCheckId, {
        orchSeats: 8,
        terraceSeats: 0,
        standardSeats: 1,
      })
    );
    state = await getState();
    assert.equal(state.status, STATES.AVAILABLE);
    assert.equal(state.alarmActive, true);
    assert.equal(mock.badge.text, 'GO!');
    assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), false);
    assert.equal(mock.alarms.has(ALARMS.RENOTIFY), true);
    assert.equal(mock.notifications.length, 1);
    assert.equal(mock.offscreenOpen, true);
    assert.equal(mock.tabs.get(tabId).active, true);
    // Both urgent ntfy and Discord fired on top of the 2 earlier low-priority notes.
    assert.equal(fetchCalls.length, 4);
    const urgentNtfy = JSON.parse(fetchCalls[2].init.body);
    assert.equal(urgentNtfy.priority, 5);
  });
});

test('accessible-only skips ntfy when topic is unconfigured and fails open to full AVAILABLE on DOM fallback', async () => {
  await withMockEnv({}, async (mock, fetchCalls) => {
    // Accessible-only API snapshot without ntfyTopic -> keeps polling silently with zero network calls.
    const check1 = await startWatching();
    await handleDetectorResult(
      check1.watchedTabId,
      buildAccessibleOnlySnapshot(check1.pendingCheckId, { orchSeats: 8, terraceSeats: 4 })
    );
    assert.equal((await getState()).status, STATES.ACCESSIBLE_ONLY);
    assert.equal(fetchCalls.length, 0);
    assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), true);

    // DOM-only fallback (API failed/timed out) -> fails open to full AVAILABLE alert.
    const check2 = await runCheck();
    await handleDetectorResult(check2.watchedTabId, {
      checkId: check2.pendingCheckId,
      url: TARGET_URL,
      title: 'FINAL FANTASY XIV - Eorzean Symphony',
      bodyText: 'FINAL FANTASY XIV\nOrchestra $112.10\n8 seats available',
      positiveSignals: ['3D seat map canvas'],
      timedOut: false,
    });
    const state = await getState();
    assert.equal(state.status, STATES.AVAILABLE);
    assert.equal(state.alarmActive, true);
    assert.equal(mock.alarms.has(ALARMS.NEXT_CHECK), false);
  });
});
