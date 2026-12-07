/**
 * Lightweight zero-dependency DOM, fake-timer, and MutationObserver harness
 * for running the real MV3 content script (`extension/src/content/detector.js`)
 * inside `node:vm`.
 */
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const DETECTOR_PATH = fileURLToPath(
  new URL('../../extension/src/content/detector.js', import.meta.url)
);
const DETECTOR_SOURCE = fs.readFileSync(DETECTOR_PATH, 'utf8');

/**
 * Matches a single simple compound selector (e.g. `button[aria-label*="seat" i]`,
 * `.section.available`, `input[type="submit"]`, `[class*="seat-map" i]`).
 */
function matchesSimpleSelector(el, simpleSelector) {
  let remaining = simpleSelector.trim();
  if (!remaining) return false;

  // Optional leading tag name
  const tagMatch = remaining.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    remaining = remaining.slice(tagMatch[0].length);
  }

  // Remaining tokens: .className, #id, [attr], [attr="val" i], [attr*="val" i]
  const tokenRe =
    /\.([a-zA-Z0-9_-]+)|#([a-zA-Z0-9_-]+)|\[\s*([a-zA-Z0-9_-]+)(?:\s*(\*?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]"']+))(?:\s+([iI]))?)?\s*\]/g;
  let consumed = 0;
  let match;
  while ((match = tokenRe.exec(remaining)) !== null) {
    if (match.index !== consumed) return false;
    consumed = tokenRe.lastIndex;

    const [, className, idVal, attrName, operator, dqVal, sqVal, bareVal, ciFlag] = match;
    if (className) {
      const classes = String(el.getAttribute('class') || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (!classes.includes(className)) return false;
    } else if (idVal) {
      if (el.getAttribute('id') !== idVal) return false;
    } else if (attrName) {
      const rawAttr = el.getAttribute(attrName);
      if (rawAttr === null || rawAttr === undefined) return false;
      if (operator) {
        const expected = dqVal ?? sqVal ?? bareVal ?? '';
        const actualStr = ciFlag ? String(rawAttr).toLowerCase() : String(rawAttr);
        const expectedStr = ciFlag ? expected.toLowerCase() : expected;
        if (operator === '=' && actualStr !== expectedStr) return false;
        if (operator === '*=' && !actualStr.includes(expectedStr)) return false;
      }
    }
  }

  return consumed === remaining.length;
}

/** Splits a selector branch on whitespace outside `[...]` attribute brackets. */
function splitDescendantParts(branch) {
  const parts = [];
  let current = '';
  let bracketDepth = 0;
  let quote = null;

  for (const ch of branch.trim()) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '[') {
      bracketDepth += 1;
      current += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
    } else if (/\s/.test(ch) && bracketDepth === 0) {
      if (current) {
        parts.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

/** Matches a single selector branch, supporting space-separated descendant combinators. */
function matchesSelectorBranch(el, branch) {
  const parts = splitDescendantParts(branch);
  if (parts.length === 0) return false;
  if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;

  let ancestor = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (ancestor && !matchesSimpleSelector(ancestor, parts[i])) {
      ancestor = ancestor.parentElement;
    }
    if (!ancestor) return false;
    ancestor = ancestor.parentElement;
  }
  return true;
}

/** Matches a comma-separated CSS selector list against `el`. */
function matchesSelectorList(el, selectorList) {
  return selectorList
    .split(',')
    .some((branch) => matchesSelectorBranch(el, branch));
}

export class FakeElement {
  constructor(tagName, opts = {}) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.attributes = new Map();
    this.children = [];
    this.parentElement = null;
    this.disabled = Boolean(opts.disabled);
    this.innerText = opts.innerText ?? opts.text ?? '';
    this.textContent = opts.textContent ?? this.innerText;
    this.value = opts.value ?? '';
    this.label = opts.label ?? '';
    this.style = {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      ...(opts.style || {}),
    };
    this.rect = {
      width: 100,
      height: 40,
      ...(opts.rect || {}),
    };

    if (opts.id) this.setAttribute('id', opts.id);
    if (opts.className) this.setAttribute('class', opts.className);
    if (opts.attributes) {
      for (const [k, v] of Object.entries(opts.attributes)) {
        this.setAttribute(k, v);
      }
    }
    if (Array.isArray(opts.children)) {
      for (const child of opts.children) {
        this.appendChild(child);
      }
    }
  }

  setAttribute(name, value) {
    this.attributes.set(String(name).toLowerCase(), String(value));
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  getBoundingClientRect() {
    return { ...this.rect };
  }

  walk(visitor) {
    for (const child of this.children) {
      visitor(child);
      child.walk(visitor);
    }
  }
}

export function createDetectorEnv({
  url = 'https://seatme.scfta.org/single/33058',
  title = 'Segerstrom Center for the Arts',
  bodyText = '',
  elements = [],
  now = 1_700_000_000_000,
  onSendMessage,
  fetchImpl = null,
} = {}) {
  let currentTime = now;
  let nextTimerId = 1;
  const intervals = new Map();
  const observers = [];
  const windowListeners = new Map();
  const sentMessages = [];

  const body = new FakeElement('body', { innerText: bodyText });
  for (const el of elements) {
    body.appendChild(el);
  }

  const document = {
    title,
    body,
    querySelectorAll(selector) {
      const matched = [];
      if (body) {
        body.walk((el) => {
          if (matchesSelectorList(el, selector)) {
            matched.push(el);
          }
        });
      }
      return matched;
    },
  };

  const window = {
    location: { href: url },
    getComputedStyle(el) {
      return el?.style || { display: 'block', visibility: 'visible', opacity: '1' };
    },
    addEventListener(type, fn, opts) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push({ fn, opts });
    },
    dispatchEvent(type) {
      const list = windowListeners.get(type) || [];
      for (const entry of list) {
        entry.fn({ type });
      }
    },
  };

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.connected = false;
      this.target = null;
      this.options = null;
      observers.push(this);
    }
    observe(target, options) {
      this.connected = true;
      this.target = target;
      this.options = options;
    }
    disconnect() {
      this.connected = false;
    }
  }

  class FakeDate extends Date {
    static now() {
      return currentTime;
    }
  }

  const fakeSetInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, {
      id,
      fn,
      ms: Math.max(1, Number(ms) || 1),
      nextRunAt: currentTime + Math.max(1, Number(ms) || 1),
    });
    return id;
  };

  const fakeClearInterval = (id) => {
    intervals.delete(id);
  };

  const pendingMessages = new Set();

  const chrome = {
    runtime: {
      sendMessage(message) {
        sentMessages.push(structuredClone(message));
        const promise =
          typeof onSendMessage === 'function'
            ? Promise.resolve().then(() => onSendMessage(message))
            : Promise.resolve(undefined);
        pendingMessages.add(promise);
        promise.finally(() => pendingMessages.delete(promise));
        return promise;
      },
    },
  };

  const pendingFetches = new Set();
  const trackPromise = (p) => {
    pendingFetches.add(p);
    p.then(
      () => pendingFetches.delete(p),
      () => pendingFetches.delete(p)
    );
    return p;
  };
  const wrappedFetch =
    typeof fetchImpl === 'function'
      ? (urlArg, initArg) =>
          trackPromise(
            Promise.resolve()
              .then(() => fetchImpl(urlArg, initArg))
              .then((res) => {
                if (res && typeof res.json === 'function') {
                  const origJson = res.json.bind(res);
                  return { ...res, json: () => trackPromise(Promise.resolve().then(origJson)) };
                }
                return res;
              })
          )
      : undefined;

  const context = vm.createContext({
    window,
    document,
    chrome,
    MutationObserver: FakeMutationObserver,
    Date: FakeDate,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    ...(wrappedFetch ? { fetch: wrappedFetch } : {}),
    Math,
    Set,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Object,
    Promise,
    console,
  });

  const drainMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

  async function flushMicrotasks() {
    await drainMicrotasks();
    while (pendingFetches.size > 0 || pendingMessages.size > 0) {
      if (pendingFetches.size > 0) {
        await Promise.allSettled(Array.from(pendingFetches));
      }
      if (pendingMessages.size > 0) {
        await Promise.allSettled(Array.from(pendingMessages));
      }
      await drainMicrotasks();
    }
  }

  return {
    window,
    document,
    body,
    sentMessages,
    observers,
    intervals,
    get now() {
      return currentTime;
    },
    async load() {
      vm.runInContext(DETECTOR_SOURCE, context, { filename: 'detector.js' });
      await flushMicrotasks();
    },
    async advanceTime(ms) {
      const targetTime = currentTime + ms;
      while (true) {
        let nextTimer = null;
        for (const timer of intervals.values()) {
          if (timer.nextRunAt <= targetTime) {
            if (!nextTimer || timer.nextRunAt < nextTimer.nextRunAt) {
              nextTimer = timer;
            }
          }
        }
        if (!nextTimer) break;
        currentTime = nextTimer.nextRunAt;
        nextTimer.nextRunAt += nextTimer.ms;
        nextTimer.fn();
        await flushMicrotasks();
      }
      currentTime = targetTime;
      await flushMicrotasks();
    },
    async triggerMutation() {
      for (const obs of observers) {
        if (obs.connected) {
          obs.callback([], obs);
        }
      }
      await flushMicrotasks();
    },
    getResults() {
      return sentMessages
        .filter((m) => m.type === 'DETECTOR_RESULT')
        .map((m) => m.payload);
    },
  };
}
