/**
 * Settings validation/sanitization and chrome.storage.local persistence helpers.
 *
 * Because MV3 background service workers are ephemeral and can be terminated
 * when idle, all mutable watcher state and user settings live in chrome.storage.local.
 */
import {
  DEFAULT_SETTINGS,
  DEFAULT_STATE,
  DEFAULT_UPDATE_INFO,
  MAX_HISTORY_ITEMS,
  STORAGE_KEYS,
} from './constants.js';
import { clampNumber } from './scheduler.js';

/**
 * Restricts the watched URL to HTTPS on `seatme.scfta.org` to match manifest
 * host_permissions and prevent accidental navigation to unrelated domains.
 */
function sanitizeTargetUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return DEFAULT_SETTINGS.targetUrl;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'seatme.scfta.org') {
      return DEFAULT_SETTINGS.targetUrl;
    }
    return parsed.toString();
  } catch {
    return DEFAULT_SETTINGS.targetUrl;
  }
}

/**
 * Validates that an optional Discord webhook URL uses HTTPS on an official
 * Discord webhook endpoint; invalid values are cleared rather than failing sends later.
 */
function sanitizeDiscordWebhook(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const validHost =
      parsed.hostname === 'discord.com' || parsed.hostname === 'discordapp.com';
    if (parsed.protocol === 'https:' && validHost && parsed.pathname.startsWith('/api/webhooks/')) {
      return parsed.toString();
    }
  } catch {
    // Fall through to empty string.
  }
  return '';
}

/**
 * Extracts a clean ntfy.sh topic name even if the user pastes a full `https://ntfy.sh/<topic>` URL.
 */
function sanitizeNtfyTopic(rawTopic) {
  const trimmed = String(rawTopic || '').trim();
  if (!trimmed) return '';
  return trimmed
    .replace(/^https?:\/\/ntfy\.sh\/+/i, '')
    .replace(/^ntfy\.sh\/+/i, '')
    .replace(/^\/+|\/+$/g, '')
    .trim();
}

/**
 * Merges a partial settings object with defaults, clamping all numeric ranges
 * and sanitizing URLs so downstream code can trust every field.
 */
export function normalizeSettings(partial = {}) {
  const merged = { ...DEFAULT_SETTINGS, ...partial };
  return {
    targetUrl: sanitizeTargetUrl(merged.targetUrl),
    checkEveryMinutes: clampNumber(merged.checkEveryMinutes, 1, 60, DEFAULT_SETTINGS.checkEveryMinutes),
    jitterSeconds: clampNumber(merged.jitterSeconds, 0, 60, DEFAULT_SETTINGS.jitterSeconds),
    settleSeconds: clampNumber(merged.settleSeconds, 10, 90, DEFAULT_SETTINGS.settleSeconds),
    keepAwake: Boolean(merged.keepAwake),
    autoFocusOnAlert: Boolean(merged.autoFocusOnAlert),
    soundEnabled: Boolean(merged.soundEnabled),
    soundVolume: clampNumber(merged.soundVolume, 0.1, 1.0, DEFAULT_SETTINGS.soundVolume),
    alertOnChangedUnknown: Boolean(merged.alertOnChangedUnknown),
    alertOnQueue: Boolean(merged.alertOnQueue),
    checkForUpdates: Boolean(merged.checkForUpdates),
    ntfyTopic: sanitizeNtfyTopic(merged.ntfyTopic),
    discordWebhookUrl: sanitizeDiscordWebhook(merged.discordWebhookUrl),
  };
}

/** Reads and normalizes persisted user settings from local extension storage. */
export async function getSettings() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return normalizeSettings(data[STORAGE_KEYS.SETTINGS]);
}

/** Merges `partial` into existing settings, normalizes, and writes back to storage. */
export async function saveSettings(partial) {
  const current = await getSettings();
  const next = normalizeSettings({ ...current, ...partial });
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
  return next;
}

/** Reads runtime watcher state, filling in any newly added default fields. */
export async function getState() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.STATE);
  return { ...DEFAULT_STATE, ...(data[STORAGE_KEYS.STATE] || {}) };
}

/** Applies a shallow `patch` to persisted watcher state and returns the updated object. */
export async function updateState(patch) {
  const current = await getState();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEYS.STATE]: next });
  return next;
}

/** Prepends a check record to the rolling history list (newest first, capped at MAX_HISTORY_ITEMS). */
export async function appendHistory(entry) {
  const state = await getState();
  const history = [entry, ...(state.history || [])].slice(0, MAX_HISTORY_ITEMS);
  return updateState({ history });
}

/** Empties the recorded check history while leaving all other watcher state intact. */
export async function clearHistory() {
  return updateState({ history: [] });
}

/** Reads persisted extension update-check metadata, filling in any newly added defaults. */
export async function getUpdateInfo() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.UPDATE_INFO);
  return { ...DEFAULT_UPDATE_INFO, ...(data[STORAGE_KEYS.UPDATE_INFO] || {}) };
}

/** Applies a shallow `patch` to persisted update-check metadata and returns the updated object. */
export async function updateUpdateInfo(patch) {
  const current = await getUpdateInfo();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEYS.UPDATE_INFO]: next });
  return next;
}
