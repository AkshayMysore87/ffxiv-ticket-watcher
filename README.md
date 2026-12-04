# FFXIV Eorzean Symphony 2027: Ticket Watcher

This is a free browser userscript. It watches the Segerstrom Center for the Arts seat page for
**FINAL FANTASY XIV ORCHESTRA CONCERT 2027 -Eorzean Symphony-** (Sat, Jul 10, 2027, 7:30 PM, Segerstrom Hall).
It alerts you when tickets become available.

- Seat page: https://seatme.scfta.org/single/33058
- Event page: https://www.scfta.org/events/2027/final-fantasy-xiv-orchestra-concert-2027-eorzean-symphony

## How it works

The script runs inside your own browser tab, so it gets through the site's Queue-it waiting room normally.
About every 2 minutes it reloads the seat page and reads it:

| What the page shows | What the script does |
|---|---|
| Event title + "This event currently has no tickets available" | ❌ Shows "no tickets yet" and reloads in about 2 min (with a random ±30 s) |
| Event title, but **no** "no tickets" message after 25 s | ✅ **Alarm:** Windows notification, beeping, flashing tab title, optional phone push. Stops reloading so you keep the page |
| No event title (error, or still in the waiting room) | ⚠️ Reloads again later without raising an alarm |

A small panel in the bottom-right corner shows the status, how many checks have run, the next check time,
a **Pause/Resume** button and a **Test alert** button.

It **only alerts you**. It never buys tickets or picks seats for you.

## Setup (about 5 minutes)

1. Install the **Tampermonkey** extension from the Chrome Web Store.
2. In Chrome, go to `chrome://extensions` → Tampermonkey → **Details** → turn on **Allow User Scripts**.
   On older Chrome versions, turn on **Developer mode** instead.
3. Install the script, using either way:
   - Open the raw [`ffxiv-ticket-watcher.user.js`](ffxiv-ticket-watcher.user.js) file. Tampermonkey offers to install it; click **Install**.
   - Or: Tampermonkey icon → **Create a new script**. Delete the template, paste in the file's contents, and press **Ctrl+S**.
4. Open https://seatme.scfta.org/single/33058, wait through the queue, then **click anywhere on the page once**.
   Chrome only lets a page play sound after you've interacted with it.
5. Click **Test alert** in the panel. You should get a Windows notification. If Tampermonkey asks for permissions, allow them.
6. *(Optional) Phone alerts:*
   1. Install the **ntfy** app (Android/iOS).
   2. Subscribe to a long random topic name, e.g. `ffxiv-k93jq2x`.
      Anyone who knows the name can read the topic, so make it hard to guess.
   3. Put the same name in `NTFY_TOPIC` near the top of the script and save.
7. Leave the tab open. Your PC can't sleep, but the screen can turn off.
   To make sure Chrome doesn't put the tab to sleep, go to **Settings → Performance**
   and add `seatme.scfta.org` under "Always keep these sites active".

## Settings

These are at the top of the script:

| Setting | Default | Meaning |
|---|---|---|
| `CHECK_EVERY_MINUTES` | `2` | How often the page reloads. Keep it at 1 or more so you aren't flagged as a bot. |
| `JITTER_SECONDS` | `30` | Random ± offset so the reloads aren't perfectly regular. |
| `SETTLE_SECONDS` | `25` | How long to wait for the page to finish loading before deciding. |
| `NTFY_TOPIC` | `''` | ntfy topic for phone pushes. Leave it empty to turn phone pushes off. |

## Caveats

- **Sound is the least reliable alert.** Chrome may block it after a reload. That's why the script also sends
  the Windows notification, the flashing tab title and the phone push.
- **The trigger is "the message disappeared."** That could also happen if the site changes its wording.
  Treat an alert as "go look now", not as a guarantee that tickets are available.
- **The PC and the browser tab have to stay on.**
- **Don't lower the interval to hammer the site.** Checking too often may put you back in the queue or get you blocked.
- **Also sign up for the official announcements**, like Segerstrom's email list or a membership presale.
  They're the most reliable way to learn the on-sale date.
