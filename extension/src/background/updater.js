/**
 * Lightweight, non-intrusive extension update checker (`Approach B`: static
 * `updates.json` hosted on GitHub Raw + GitHub Releases for `.zip` downloads).
 *
 * Design principles:
 *   - Never interrupts ticket monitoring, toolbar badge alerts, or audio alarms.
 *   - Runs at most once every 12 hours automatically (opt-out via Settings) and
 *     supports on-demand manual checks from the Settings tab.
 *   - Requires no extra `host_permissions` because `raw.githubusercontent.com`
 *     serves `Access-Control-Allow-Origin: *`.
 */

import { ALARMS, UPDATE_CONFIG } from '../shared/constants.js';
import { getSettings, getUpdateInfo, updateUpdateInfo } from '../shared/storage.js';
import {
  isUpdateAvailable,
  normalizeVersion,
  sanitizeUpdateUrl,
} from '../shared/version.js';

const VALID_URGENCIES = new Set(['optional', 'recommended', 'critical']);

/**
 * Reads the currently installed extension version from `manifest.json`.
 * Falls back to `'0.0.0'` if unavailable so unversioned/legacy copies still detect updates.
 */
export function getInstalledVersion() {
  try {
    const raw = chrome.runtime?.getManifest?.()?.version;
    return normalizeVersion(raw) || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Ensures the periodic background update-check alarm matches the user's
 * `checkForUpdates` preference.
 */
export async function syncUpdateSchedule(settings) {
  const resolved = settings || (await getSettings());
  if (!resolved.checkForUpdates) {
    await chrome.alarms.clear(ALARMS.UPDATE_CHECK);
    return;
  }

  const existing = await chrome.alarms.get(ALARMS.UPDATE_CHECK);
  if (!existing) {
    await chrome.alarms.create(ALARMS.UPDATE_CHECK, {
      periodInMinutes: UPDATE_CONFIG.CHECK_INTERVAL_MINUTES,
    });
  }
}

/**
 * Validates and normalizes the JSON payload fetched from `updates.json`.
 * Throws if `latestVersion` is missing or not a valid version string.
 */
export function parseRemoteUpdatePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid update manifest payload');
  }

  const latestVersion = normalizeVersion(payload.latestVersion);
  if (!latestVersion) {
    throw new Error('Update manifest is missing a valid latestVersion');
  }

  const urgency = VALID_URGENCIES.has(payload.urgency) ? payload.urgency : 'optional';
  const releasedAt =
    typeof payload.releasedAt === 'string' && payload.releasedAt.trim()
      ? payload.releasedAt.trim().slice(0, 32)
      : null;
  const summary =
    typeof payload.summary === 'string'
      ? payload.summary.trim().slice(0, 200)
      : '';

  const downloadUrl = sanitizeUpdateUrl(payload.downloadUrl, UPDATE_CONFIG.RELEASES_URL);
  const zipUrl = payload.zipUrl
    ? sanitizeUpdateUrl(payload.zipUrl, downloadUrl)
    : null;
  const changelogUrl = sanitizeUpdateUrl(payload.changelogUrl, UPDATE_CONFIG.CHANGELOG_URL);

  return {
    latestVersion,
    releasedAt,
    urgency,
    summary,
    downloadUrl,
    zipUrl,
    changelogUrl,
  };
}

/**
 * Checks `updates.json` on GitHub Raw for a newer extension version.
 *
 * @param {object} [options]
 * @param {boolean} [options.force=false] - Bypass cache TTL and the auto-check toggle (for manual clicks).
 * @param {typeof fetch} [options.fetchImpl=fetch] - Injectable fetch implementation for offline tests.
 * @param {number} [options.now=Date.now()] - Injectable clock for deterministic tests.
 */
export async function checkForUpdates({
  force = false,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
} = {}) {
  const [settings, existing] = await Promise.all([getSettings(), getUpdateInfo()]);
  const currentVersion = getInstalledVersion();

  if (!force && !settings.checkForUpdates) {
    if (existing.currentVersion !== currentVersion) {
      return updateUpdateInfo({ currentVersion });
    }
    return existing;
  }

  const cacheIsFresh =
    existing.lastCheckedAt &&
    now - existing.lastCheckedAt < UPDATE_CONFIG.STALE_AFTER_MS &&
    existing.currentVersion === currentVersion &&
    !existing.lastError;

  if (!force && cacheIsFresh) {
    return existing;
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timeoutId = controller
    ? setTimeout(() => controller.abort(), UPDATE_CONFIG.FETCH_TIMEOUT_MS)
    : null;

  try {
    const response = await fetchImpl(UPDATE_CONFIG.MANIFEST_URL, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller?.signal,
    });

    if (!response?.ok) {
      throw new Error(`HTTP ${response?.status || 'error'}`);
    }

    const rawPayload = await response.json();
    const parsed = parseRemoteUpdatePayload(rawPayload);
    const updateAvailable = isUpdateAvailable(currentVersion, parsed.latestVersion);

    return await updateUpdateInfo({
      currentVersion,
      latestVersion: parsed.latestVersion,
      updateAvailable,
      releasedAt: parsed.releasedAt,
      urgency: parsed.urgency,
      summary: parsed.summary,
      downloadUrl: parsed.downloadUrl,
      zipUrl: parsed.zipUrl,
      changelogUrl: parsed.changelogUrl,
      lastCheckedAt: now,
      lastError: null,
    });
  } catch (err) {
    const message =
      err?.name === 'AbortError'
        ? 'Update check timed out'
        : err?.message || 'Unable to check for updates';

    return await updateUpdateInfo({
      currentVersion,
      lastCheckedAt: now,
      lastError: message,
    });
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/**
 * Dismisses the update banner for a specific version (defaults to the latest
 * known version). A future higher version will show the banner again.
 */
export async function dismissUpdate(version) {
  const existing = await getUpdateInfo();
  const target = normalizeVersion(version) || existing.latestVersion;
  return updateUpdateInfo({ dismissedVersion: target || null });
}

/** Clears the one-time post-update "Updated to vX.Y.Z" banner. */
export async function dismissJustUpdated() {
  return updateUpdateInfo({ justUpdatedFrom: null });
}

/**
 * Records extension install/upgrade metadata from `chrome.runtime.onInstalled`
 * so users who just upgraded see a one-time link to the changelog.
 */
export async function recordInstalledUpdate(details = {}) {
  const currentVersion = getInstalledVersion();
  const existing = await getUpdateInfo();
  const patch = { currentVersion };

  if (
    details?.reason === 'update' &&
    details.previousVersion &&
    isUpdateAvailable(details.previousVersion, currentVersion)
  ) {
    patch.justUpdatedFrom = normalizeVersion(details.previousVersion) || details.previousVersion;
    patch.dismissedVersion = null;
    patch.updateAvailable = existing.latestVersion
      ? isUpdateAvailable(currentVersion, existing.latestVersion)
      : false;
  } else if (existing.latestVersion) {
    // Re-evaluate cached availability in case the user manually reloaded a newer unpacked folder.
    patch.updateAvailable = isUpdateAvailable(currentVersion, existing.latestVersion);
  }

  return updateUpdateInfo(patch);
}

/**
 * Initializes the update checker on install or browser startup: records version
 * transitions, syncs the periodic alarm, and runs a non-forced check if due.
 */
export async function initUpdater({ details, fetchImpl } = {}) {
  if (details) {
    await recordInstalledUpdate(details);
  } else {
    const currentVersion = getInstalledVersion();
    const existing = await getUpdateInfo();
    if (existing.currentVersion !== currentVersion) {
      await updateUpdateInfo({
        currentVersion,
        updateAvailable: existing.latestVersion
          ? isUpdateAvailable(currentVersion, existing.latestVersion)
          : false,
      });
    }
  }

  const settings = await getSettings();
  await syncUpdateSchedule(settings);

  if (settings.checkForUpdates) {
    await checkForUpdates({ force: false, fetchImpl });
  }
}
