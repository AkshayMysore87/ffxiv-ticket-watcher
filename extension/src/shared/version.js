/**
 * Pure semantic-version parsing, comparison, and update-URL validation helpers.
 *
 * Used by the background update checker (`updater.js`), popup UI, release script,
 * and offline unit tests. Chrome MV3 manifest versions consist of 1–4 dot-separated
 * integers (`major.minor.patch[.build]`), while Git tags often include a leading `v`.
 */

import { UPDATE_CONFIG } from './constants.js';

const REPO_ORIGIN = 'https://github.com';
const REPO_PATH_PREFIX = '/AkshayMysore87/ffxiv-ticket-watcher';

/**
 * Parses a version string (e.g. `"1.2.0"`, `"v1.2.3"`, `"1.2.0-beta.1"`) into a
 * normalized 4-element integer tuple `[major, minor, patch, build]`, or `null`
 * if the input is missing or not a valid dot-separated numeric version.
 */
export function parseVersion(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const trimmed = String(raw).trim().replace(/^v/i, '');
  if (!trimmed) return null;

  // Strip optional SemVer pre-release / build metadata (e.g. "-beta.1", "+20261207").
  const core = trimmed.split(/[-+]/)[0];
  if (!core) return null;

  const parts = core.split('.');
  if (parts.length < 1 || parts.length > 4) return null;

  const nums = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n < 0 || n > 65535) return null;
    nums.push(n);
  }

  while (nums.length < 4) nums.push(0);
  return nums;
}

/**
 * Normalizes a valid version string into canonical `major.minor.patch` format
 * (preserving a 4th numeric segment only if non-zero). Returns `null` if invalid.
 */
export function normalizeVersion(raw) {
  const parsed = parseVersion(raw);
  if (!parsed) return null;
  const [major, minor, patch, build] = parsed;
  return build > 0 ? `${major}.${minor}.${patch}.${build}` : `${major}.${minor}.${patch}`;
}

/**
 * Compares two version strings numerically.
 * Returns `-1` if `a < b`, `0` if equal, or `1` if `a > b`.
 * Invalid or missing values are treated as `[0, 0, 0, 0]`.
 */
export function compareVersions(a, b) {
  const pa = parseVersion(a) || [0, 0, 0, 0];
  const pb = parseVersion(b) || [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

/**
 * Returns `true` when `latestVersion` is a valid version strictly greater than
 * `currentVersion`.
 *
 * - If `latestVersion` is missing or malformed, safely returns `false`.
 * - If `currentVersion` is missing or malformed ("no version"), treats it as `0.0.0`
 *   so any valid positive release triggers an update notice.
 */
export function isUpdateAvailable(currentVersion, latestVersion) {
  const parsedLatest = parseVersion(latestVersion);
  if (!parsedLatest) return false;
  const parsedCurrent = parseVersion(currentVersion) || [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    if (parsedCurrent[i] < parsedLatest[i]) return true;
    if (parsedCurrent[i] > parsedLatest[i]) return false;
  }
  return false;
}

/**
 * Restricts remote release/changelog URLs to HTTPS links under this extension's
 * official GitHub repository so malformed remote metadata can never redirect users
 * to an untrusted origin.
 */
export function sanitizeUpdateUrl(rawUrl, fallbackUrl = UPDATE_CONFIG.RELEASES_URL) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return fallbackUrl;
  try {
    const parsed = new URL(trimmed);
    const matchesRepo =
      parsed.origin === REPO_ORIGIN &&
      (parsed.pathname === REPO_PATH_PREFIX ||
        parsed.pathname.startsWith(`${REPO_PATH_PREFIX}/`));
    if (matchesRepo) {
      return parsed.toString();
    }
  } catch {
    // Fall through to fallbackUrl.
  }
  return fallbackUrl;
}
