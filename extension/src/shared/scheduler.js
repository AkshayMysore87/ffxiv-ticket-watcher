/**
 * Pure timing and backoff calculations for scheduling checks and watchdogs.
 * Accepts an injectable `random` function so unit tests can assert exact delays.
 */
import { MAX_BACKOFF_MS, MIN_DELAY_MS } from './constants.js';

/**
 * Coerces `value` to a finite number and clamps it to [min, max], returning
 * `fallback` if the input is NaN/Infinity/non-numeric.
 */
export function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Computes the delay (in ms) until the next scheduled page reload:
 *   - Applies capped exponential backoff (1.5x per consecutive error, up to 4x and MAX_BACKOFF_MS).
 *   - Adds uniform random jitter in [-jitterSeconds, +jitterSeconds] so requests aren't robotic.
 *   - Enforces MIN_DELAY_MS (30s) so even high jitter on a 1-minute interval stays polite.
 */
export function computeNextDelayMs({
  checkEveryMinutes = 2,
  jitterSeconds = 30,
  consecutiveErrors = 0,
  random = Math.random,
} = {}) {
  const baseMinutes = clampNumber(checkEveryMinutes, 1, 60, 2);
  const jitterSec = clampNumber(jitterSeconds, 0, 60, 30);
  const errors = Math.max(0, Math.floor(Number(consecutiveErrors) || 0));

  // Scale interval by 1.5^errors (max exponent 4, multiplier capped at 4x) when retrying errors.
  const backoffMultiplier =
    errors === 0 ? 1 : Math.min(4, Math.pow(1.5, Math.min(errors, 4)));
  const baseMs = Math.min(MAX_BACKOFF_MS, baseMinutes * 60_000 * backoffMultiplier);
  // Map random() in [0, 1) to [-jitterSec, +jitterSec] in milliseconds.
  const jitterMs = (random() * 2 - 1) * jitterSec * 1000;

  return Math.max(MIN_DELAY_MS, Math.round(baseMs + jitterMs));
}

/**
 * Computes the background watchdog duration (in minutes) for an in-flight check.
 * Adds 25 seconds of headroom beyond `settleSeconds` to allow for network/load latency,
 * with a minimum floor of 45 seconds (0.75 minutes).
 */
export function computeWatchdogMinutes(settleSeconds = 25) {
  const settle = clampNumber(settleSeconds, 10, 90, 25);
  return Math.max(0.75, (settle + 25) / 60);
}
