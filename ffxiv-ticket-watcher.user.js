// ==UserScript==
// @name         FFXIV Eorzean Symphony 2027 - Ticket Watcher (SCFTA)
// @namespace    ff-symphony-tracking
// @version      1.0.0
// @description  Reloads the SCFTA seat page on a timer and alerts you when the "no tickets available" message disappears.
// @match        https://seatme.scfta.org/single/33058*
// @grant        GM_notification
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      ntfy.sh
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ======================= SETTINGS (edit these) =======================
  const CHECK_EVERY_MINUTES = 2;     // how often to reload. Keep >= 1 to be polite / avoid bot flags.
  const JITTER_SECONDS = 30;         // random +/- so reloads aren't perfectly regular.
  const SETTLE_SECONDS = 25;         // how long to wait for the page to finish rendering before deciding.
  const NTFY_TOPIC = '';             // optional phone push: install the "ntfy" app, subscribe to a long random
                                     // topic name (e.g. 'ffxiv-akx93jq2'), and paste the same name here.
  // =====================================================================

  const NO_TICKETS_RE = /no tickets available/i;
  const PAGE_READY_RE = /FINAL FANTASY XIV/i;      // the event title proves the page actually rendered
  const KEY_ENABLED = 'watcherEnabled';
  const KEY_CHECKS = 'watcherChecks';

  let enabled = GM_getValue(KEY_ENABLED, true);
  let alarmTimer = null;

  // ---------- small status panel (bottom-right) ----------
  const panel = document.createElement('div');
  panel.style.cssText =
    'position:fixed;right:16px;bottom:16px;z-index:2147483647;font:13px/1.4 system-ui,sans-serif;' +
    'background:#111;color:#fff;padding:10px 12px;border-radius:10px;box-shadow:0 4px 16px rgba(0,0,0,.35);' +
    'max-width:320px';
  panel.innerHTML =
    '<div style="font-weight:700;margin-bottom:4px">🎻 Ticket Watcher</div>' +
    '<div id="tw-status">Starting…</div>' +
    '<div id="tw-meta" style="opacity:.7;font-size:12px;margin-top:2px"></div>' +
    '<div style="margin-top:8px;display:flex;gap:6px">' +
    '<button id="tw-toggle" style="flex:1;padding:4px 8px;border-radius:6px;border:0;cursor:pointer"></button>' +
    '<button id="tw-test" style="padding:4px 8px;border-radius:6px;border:0;cursor:pointer">Test alert</button>' +
    '</div>';
  document.body.appendChild(panel);

  const $status = panel.querySelector('#tw-status');
  const $meta = panel.querySelector('#tw-meta');
  const $toggle = panel.querySelector('#tw-toggle');
  const $test = panel.querySelector('#tw-test');

  function renderToggle() {
    $toggle.textContent = enabled ? '⏸ Pause watching' : '▶ Resume watching';
    $toggle.style.background = enabled ? '#f59e0b' : '#22c55e';
  }
  renderToggle();

  $toggle.addEventListener('click', () => {
    enabled = !enabled;
    GM_setValue(KEY_ENABLED, enabled);
    stopAlarm();
    renderToggle();
    if (enabled) location.reload();
    else setStatus('Paused. Click Resume to start again.');
  });
  $test.addEventListener('click', () => fireAlert(true));

  function setStatus(text, color) {
    $status.textContent = text;
    panel.style.background = color || '#111';
  }

  // ---------- alerting ----------
  function beep() {
    // May be blocked by Chrome autoplay rules if you haven't clicked the page; the OS notification still fires.
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.35, 0.7].forEach((t) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'square';
        o.frequency.value = 880;
        g.gain.value = 0.25;
        o.connect(g).connect(ctx.destination);
        o.start(ctx.currentTime + t);
        o.stop(ctx.currentTime + t + 0.25);
      });
    } catch (e) { /* ignore */ }
  }

  function pushPhone(msg) {
    if (!NTFY_TOPIC) return;
    GM_xmlhttpRequest({
      method: 'POST',
      url: 'https://ntfy.sh/' + encodeURIComponent(NTFY_TOPIC),
      headers: { Title: 'FFXIV tickets!', Priority: 'urgent', Tags: 'rotating_light', Click: location.href },
      data: msg,
    });
  }

  function fireAlert(isTest) {
    const msg = isTest
      ? 'Test alert from the ticket watcher.'
      : 'The "no tickets available" message is gone. Go buy now!';
    GM_notification({ title: '🎻 FFXIV Eorzean Symphony', text: msg, timeout: 0, onclick: () => window.focus() });
    pushPhone(msg + ' ' + location.href);
    beep();
  }

  function startAlarm() {
    fireAlert(false);
    let flash = false;
    const original = document.title;
    alarmTimer = setInterval(() => {
      flash = !flash;
      document.title = flash ? '🚨 TICKETS AVAILABLE 🚨' : original;
      beep();
    }, 1000);
    // repeat the desktop notification every 60s until stopped (phone push only once)
    const renotify = setInterval(() => {
      if (!alarmTimer) return clearInterval(renotify);
      GM_notification({ title: '🎻 Still available?', text: 'Tickets may be on sale. Check the tab!', timeout: 0 });
    }, 60000);
  }

  function stopAlarm() {
    if (alarmTimer) clearInterval(alarmTimer);
    alarmTimer = null;
  }

  // ---------- main check ----------
  function scheduleReload() {
    const ms = (CHECK_EVERY_MINUTES * 60 + (Math.random() * 2 - 1) * JITTER_SECONDS) * 1000;
    const at = new Date(Date.now() + ms);
    $meta.textContent += ' · next check ' + at.toLocaleTimeString();
    setTimeout(() => { if (GM_getValue(KEY_ENABLED, true)) location.reload(); }, ms);
  }

  function check() {
    if (!enabled) { setStatus('Paused. Click Resume to start again.'); return; }

    const checks = GM_getValue(KEY_CHECKS, 0) + 1;
    GM_setValue(KEY_CHECKS, checks);
    $meta.textContent = 'Check #' + checks + ' at ' + new Date().toLocaleTimeString();
    setStatus('Waiting for page to finish loading…');

    const started = Date.now();
    const poll = setInterval(() => {
      const text = document.body ? document.body.innerText : '';
      const ready = PAGE_READY_RE.test(text);
      const soldOut = NO_TICKETS_RE.test(text);

      if (ready && soldOut) {
        clearInterval(poll);
        setStatus('❌ No tickets yet. Will keep checking.');
        scheduleReload();
        return;
      }

      if (Date.now() - started > SETTLE_SECONDS * 1000) {
        clearInterval(poll);
        if (ready && !soldOut) {
          setStatus('✅ "No tickets" message is GONE. Tickets may be available! Reloading stopped.', '#15803d');
          startAlarm();
          // stop the alarm (but stay on the page) when you interact with the page
          window.addEventListener('pointerdown', stopAlarm, { once: true });
        } else {
          setStatus('⚠️ Page did not load as expected (error or still in queue). Retrying.', '#92400e');
          scheduleReload();
        }
      }
    }, 1000);
  }

  check();
})();
