/**
 * Offline unit and integration tests for extension versioning (`version.js`),
 * background update checking (`updater.js`), settings persistence, and
 * release changelog/manifest packaging (`scripts/package-release.mjs`).
 *
 * Run with: `node --test` (requires Node.js 22+).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALARMS,
  STORAGE_KEYS,
  UPDATE_CONFIG,
} from '../extension/src/shared/constants.js';
import { getUpdateInfo, normalizeSettings } from '../extension/src/shared/storage.js';
import {
  compareVersions,
  isUpdateAvailable,
  normalizeVersion,
  parseVersion,
  sanitizeUpdateUrl,
} from '../extension/src/shared/version.js';
import {
  checkForUpdates,
  dismissJustUpdated,
  dismissUpdate,
  getInstalledVersion,
  initUpdater,
  parseRemoteUpdatePayload,
  recordInstalledUpdate,
  syncUpdateSchedule,
} from '../extension/src/background/updater.js';
import {
  buildChangelogAnchor,
  buildUpdatesManifest,
  extractChangelogSection,
} from '../scripts/package-release.mjs';
import { createChromeMock } from './helpers/chrome-mock.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('version.js — semantic version parsing, comparison & URL sanitization', () => {
  it('parses standard, prefixed, 2-part, 4-part, and prerelease version strings', () => {
    assert.deepEqual(parseVersion('1.2.3'), [1, 2, 3, 0]);
    assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3, 0]);
    assert.deepEqual(parseVersion('V2.0'), [2, 0, 0, 0]);
    assert.deepEqual(parseVersion('1.2.3.4'), [1, 2, 3, 4]);
    assert.deepEqual(parseVersion('1.2.0-beta.1'), [1, 2, 0, 0]);
    assert.equal(parseVersion(''), null);
    assert.equal(parseVersion(null), null);
    assert.equal(parseVersion('abc'), null);
    assert.equal(parseVersion('1.2.3.4.5'), null);
    assert.equal(parseVersion('1.70000.0'), null);
  });

  it('normalizes versions and compares numerically (not lexicographically)', () => {
    assert.equal(normalizeVersion('v1.10.0'), '1.10.0');
    assert.equal(normalizeVersion('1.2'), '1.2.0');
    assert.equal(normalizeVersion('1.2.3.4'), '1.2.3.4');
    assert.equal(compareVersions('1.2.0', '1.10.0'), -1);
    assert.equal(compareVersions('1.10.0', '1.2.0'), 1);
    assert.equal(compareVersions('v1.1.0', '1.1'), 0);
  });

  it('detects updates for older and unversioned ("no version") installs safely', () => {
    assert.equal(isUpdateAvailable('1.0.0', '1.1.0'), true);
    assert.equal(isUpdateAvailable('1.1.0', '1.1.0'), false);
    assert.equal(isUpdateAvailable('1.2.0', '1.1.0'), false);
    // Missing or invalid local version defaults to 0.0.0 so any valid release triggers an update.
    assert.equal(isUpdateAvailable(null, '1.1.0'), true);
    assert.equal(isUpdateAvailable('', '1.0.0'), true);
    // Corrupt remote version never causes a false update banner.
    assert.equal(isUpdateAvailable('1.0.0', 'not-a-version'), false);
    assert.equal(isUpdateAvailable(null, null), false);
  });

  it('restricts remote release/changelog URLs to the official GitHub repo', () => {
    const validRelease =
      'https://github.com/AkshayMysore87/ffxiv-ticket-watcher/releases/tag/v1.2.0';
    assert.equal(sanitizeUpdateUrl(validRelease), validRelease);
    assert.equal(
      sanitizeUpdateUrl('https://evil.example.com/download.zip', UPDATE_CONFIG.RELEASES_URL),
      UPDATE_CONFIG.RELEASES_URL,
    );
    assert.equal(
      sanitizeUpdateUrl(
        'https://github.com/AkshayMysore87/ffxiv-ticket-watcher-fake/releases',
        UPDATE_CONFIG.RELEASES_URL,
      ),
      UPDATE_CONFIG.RELEASES_URL,
    );
    assert.equal(
      sanitizeUpdateUrl('javascript:alert(1)', UPDATE_CONFIG.CHANGELOG_URL),
      UPDATE_CONFIG.CHANGELOG_URL,
    );
  });
});

describe('updater.js — background update check, caching, dismissal & upgrade tracking', () => {
  let mock;

  afterEach(() => {
    if (mock) {
      mock.restore();
      mock = null;
    }
  });

  it('normalizes checkForUpdates setting (defaults true, respects opt-out)', () => {
    assert.equal(normalizeSettings().checkForUpdates, true);
    assert.equal(normalizeSettings({ checkForUpdates: false }).checkForUpdates, false);
  });

  it('detects a newer release from updates.json and respects 12h cache unless forced', async () => {
    mock = createChromeMock({ manifestVersion: '1.0.0' });
    mock.install();

    let fetchCount = 0;
    const mockFetch = async () => {
      fetchCount += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            latestVersion: '1.2.0',
            releasedAt: '2026-12-10',
            urgency: 'recommended',
            summary: 'Added Queue-it remote alerts.',
            downloadUrl:
              'https://github.com/AkshayMysore87/ffxiv-ticket-watcher/releases/tag/v1.2.0',
            zipUrl:
              'https://github.com/AkshayMysore87/ffxiv-ticket-watcher/releases/download/v1.2.0/ffxiv-ticket-watcher-v1.2.0.zip',
            changelogUrl:
              'https://github.com/AkshayMysore87/ffxiv-ticket-watcher/blob/main/CHANGELOG.md#120---2026-12-10',
          };
        },
      };
    };

    const t0 = 1_700_000_000_000;
    const first = await checkForUpdates({ force: false, fetchImpl: mockFetch, now: t0 });
    assert.equal(fetchCount, 1);
    assert.equal(first.currentVersion, '1.0.0');
    assert.equal(first.latestVersion, '1.2.0');
    assert.equal(first.updateAvailable, true);
    assert.equal(first.urgency, 'recommended');
    assert.equal(first.summary, 'Added Queue-it remote alerts.');
    assert.equal(first.lastError, null);

    // Within 12 hours, a non-forced check returns cached state without fetching.
    const cached = await checkForUpdates({
      force: false,
      fetchImpl: mockFetch,
      now: t0 + 60_000,
    });
    assert.equal(fetchCount, 1);
    assert.equal(cached.latestVersion, '1.2.0');

    // A manual forced check bypasses the cache.
    await checkForUpdates({ force: true, fetchImpl: mockFetch, now: t0 + 120_000 });
    assert.equal(fetchCount, 2);
  });

  it('treats missing manifest version ("no version") as 0.0.0 and flags update available', async () => {
    mock = createChromeMock({ manifestVersion: null });
    mock.install();

    assert.equal(getInstalledVersion(), '0.0.0');

    const res = await checkForUpdates({
      force: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { latestVersion: '1.1.0', summary: 'New version' };
        },
      }),
    });

    assert.equal(res.currentVersion, '0.0.0');
    assert.equal(res.updateAvailable, true);
  });

  it('skips automatic checks when checkForUpdates is disabled but still allows forced manual checks', async () => {
    mock = createChromeMock({
      manifestVersion: '1.1.0',
      initialStorage: {
        [STORAGE_KEYS.SETTINGS]: { checkForUpdates: false },
      },
    });
    mock.install();

    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return { latestVersion: '1.1.0' };
        },
      };
    };

    await syncUpdateSchedule();
    assert.equal(mock.alarms.has(ALARMS.UPDATE_CHECK), false);

    await checkForUpdates({ force: false, fetchImpl });
    assert.equal(calls, 0);

    const manual = await checkForUpdates({ force: true, fetchImpl });
    assert.equal(calls, 1);
    assert.equal(manual.updateAvailable, false);
  });

  it('preserves previously discovered update state when a later check fails offline', async () => {
    mock = createChromeMock({
      manifestVersion: '1.0.0',
      initialStorage: {
        [STORAGE_KEYS.UPDATE_INFO]: {
          currentVersion: '1.0.0',
          latestVersion: '1.2.0',
          updateAvailable: true,
          downloadUrl: UPDATE_CONFIG.RELEASES_URL,
          lastCheckedAt: 1000,
        },
      },
    });
    mock.install();

    const afterErr = await checkForUpdates({
      force: true,
      fetchImpl: async () => {
        throw new Error('Network offline');
      },
      now: 5000,
    });

    assert.equal(afterErr.updateAvailable, true);
    assert.equal(afterErr.latestVersion, '1.2.0');
    assert.equal(afterErr.lastError, 'Network offline');
  });

  it('tracks dismissed version and records one-time post-update notice on upgrade', async () => {
    mock = createChromeMock({ manifestVersion: '1.0.0' });
    mock.install();

    await checkForUpdates({
      force: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { latestVersion: '1.1.0' };
        },
      }),
    });

    const dismissed = await dismissUpdate('1.1.0');
    assert.equal(dismissed.dismissedVersion, '1.1.0');

    // Simulate user upgrading extension from 1.0.0 -> 1.1.0 and Chrome firing onInstalled.
    mock.setManifestVersion('1.1.0');
    const upgraded = await recordInstalledUpdate({
      reason: 'update',
      previousVersion: '1.0.0',
    });
    assert.equal(upgraded.currentVersion, '1.1.0');
    assert.equal(upgraded.justUpdatedFrom, '1.0.0');
    assert.equal(upgraded.updateAvailable, false);
    assert.equal(upgraded.dismissedVersion, null);

    const cleared = await dismissJustUpdated();
    assert.equal(cleared.justUpdatedFrom, null);
  });

  it('schedules the 12-hour update alarm on initUpdater when enabled', async () => {
    mock = createChromeMock({ manifestVersion: '1.1.0' });
    mock.install();

    await initUpdater({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { latestVersion: '1.1.0' };
        },
      }),
    });

    const alarm = mock.alarms.get(ALARMS.UPDATE_CHECK);
    assert.ok(alarm, 'UPDATE_CHECK alarm should be scheduled');
    assert.equal(alarm.periodInMinutes, UPDATE_CONFIG.CHECK_INTERVAL_MINUTES);

    const stored = await getUpdateInfo();
    assert.equal(stored.currentVersion, '1.1.0');
    assert.equal(stored.updateAvailable, false);
  });

  it('rejects malformed remote update payloads', () => {
    assert.throws(() => parseRemoteUpdatePayload(null), /Invalid update manifest/);
    assert.throws(() => parseRemoteUpdatePayload({ latestVersion: 'bad' }), /valid latestVersion/);
  });
});

describe('package-release.mjs & repo release metadata consistency', () => {
  it('extracts changelog sections and builds valid updates.json entries', () => {
    const sample = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '## [1.2.0] - 2026-12-15',
      '',
      '### Added',
      '- **Queue alerts**: Forward Queue-it notifications to Discord.',
      '- Extra polish.',
      '',
      '## [1.1.0] - 2026-12-07',
      '- Earlier release.',
    ].join('\n');

    const section = extractChangelogSection(sample, '1.2.0');
    assert.ok(section);
    assert.equal(section.releasedAt, '2026-12-15');
    assert.equal(section.bullets[0], 'Queue alerts: Forward Queue-it notifications to Discord.');
    assert.equal(buildChangelogAnchor('1.2.0', '2026-12-15'), '120---2026-12-15');

    const manifest = buildUpdatesManifest({
      version: '1.2.0',
      releasedAt: section.releasedAt,
      urgency: 'critical',
      summary: section.defaultSummary,
    });
    assert.equal(manifest.latestVersion, '1.2.0');
    assert.equal(manifest.urgency, 'critical');
    assert.match(manifest.downloadUrl, /\/releases\/tag\/v1\.2\.0$/);
    assert.match(manifest.changelogUrl, /CHANGELOG\.md#120---2026-12-15$/);
  });

  it('keeps extension/manifest.json, CHANGELOG.md, and updates.json in sync', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, 'extension', 'manifest.json'), 'utf8'),
    );
    const updates = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'updates.json'), 'utf8'));
    const changelog = fs.readFileSync(path.join(ROOT_DIR, 'CHANGELOG.md'), 'utf8');

    const section = extractChangelogSection(changelog, manifest.version);
    assert.ok(
      section,
      `CHANGELOG.md must contain a section for manifest version ${manifest.version}`,
    );
    assert.equal(updates.latestVersion, manifest.version);
    assert.equal(updates.releasedAt, section.releasedAt);
    assert.ok(sanitizeUpdateUrl(updates.downloadUrl, '') !== '');
    assert.ok(sanitizeUpdateUrl(updates.changelogUrl, '') !== '');
  });
});
