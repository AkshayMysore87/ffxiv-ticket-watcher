/**
 * Offscreen Web Audio chime synthesizer.
 *
 * Runs inside the hidden `offscreen.html` document created via `chrome.offscreen`
 * so the extension can play alarm chimes reliably without needing a user gesture
 * on the reloaded ticket tab (and without bundling external audio files).
 */
import { MSG } from '../shared/constants.js';

let audioCtx = null;
let loopTimer = null;

/** Lazily creates (or recreates) the Web Audio context. */
function getAudioContext() {
  if (!audioCtx || audioCtx.state === 'closed') {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    audioCtx = new AudioCtx();
  }
  return audioCtx;
}

/**
 * Schedules a sequence of synthesized notes using an exponential attack/decay
 * gain envelope to prevent harsh speaker clicks/pops.
 */
function playNotes(notes, volume) {
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }

  // Tiny scheduling lead-in (20ms) ensures the first note starts cleanly on the audio clock.
  const baseTime = ctx.currentTime + 0.02;
  const clampedVol = Math.min(1, Math.max(0.05, Number(volume) || 0.6));

  for (const { freq, offset, duration, type } of notes) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type || 'triangle';
    osc.frequency.setValueAtTime(freq, baseTime + offset);

    // Ramp up from near-silence (0.001, since exponential ramps can't target 0) then decay.
    gain.gain.setValueAtTime(0.001, baseTime + offset);
    gain.gain.exponentialRampToValueAtTime(clampedVol * 0.35, baseTime + offset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, baseTime + offset + duration);

    osc.connect(gain).connect(ctx.destination);
    osc.start(baseTime + offset);
    osc.stop(baseTime + offset + duration + 0.02);
  }
}

// Distinct melodies per alert mode (frequencies in Hz):
const PATTERNS = {
  // Urgent C-major arpeggio (C5 -> E5 -> G5 -> C6) for verified ticket availability.
  available: [
    { freq: 523.25, offset: 0.0, duration: 0.2, type: 'triangle' },
    { freq: 659.25, offset: 0.2, duration: 0.2, type: 'triangle' },
    { freq: 783.99, offset: 0.4, duration: 0.2, type: 'triangle' },
    { freq: 1046.5, offset: 0.62, duration: 0.45, type: 'sine' },
  ],
  // Softer two-tone fifth (D5 -> A5) for CHANGED_UNKNOWN manual verification alerts.
  changed: [
    { freq: 587.33, offset: 0.0, duration: 0.25, type: 'sine' },
    { freq: 880.0, offset: 0.3, duration: 0.35, type: 'sine' },
  ],
  // Short three-note triad (C5 -> E5 -> G5) played once for "Test Alert".
  test: [
    { freq: 523.25, offset: 0.0, duration: 0.16, type: 'triangle' },
    { freq: 659.25, offset: 0.17, duration: 0.16, type: 'triangle' },
    { freq: 783.99, offset: 0.34, duration: 0.32, type: 'sine' },
  ],
};

/** Cancels any repeat timer and closes the AudioContext immediately. */
function stopPlayback() {
  if (loopTimer) {
    clearInterval(loopTimer);
    loopTimer = null;
  }
  if (audioCtx && audioCtx.state !== 'closed') {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
}

/** Starts playing the requested chime pattern; loops continuously except in `test` mode. */
function startPlayback(mode, volume) {
  stopPlayback();
  const notes = PATTERNS[mode] || PATTERNS.available;
  playNotes(notes, volume);

  if (mode === 'test') return;
  const intervalMs = mode === 'changed' ? 4000 : 2200;
  loopTimer = setInterval(() => playNotes(notes, volume), intervalMs);
}

// Listen for audio start/stop commands sent by background/notifier.js.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === MSG.OFFSCREEN_AUDIO_START) {
    startPlayback(message.mode, message.volume);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === MSG.OFFSCREEN_AUDIO_STOP) {
    stopPlayback();
    sendResponse({ ok: true });
    return false;
  }
  return false;
});
