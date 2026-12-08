/**
 * Reusable in-memory mock of the Chrome Extension Manifest V3 APIs used by
 * `watcher.js`, `notifier.js`, and `storage.js`.
 *
 * Allows running offline unit/integration tests in Node.js with deterministic
 * inspection of storage, alarms, tabs, windows, badge, notifications,
 * offscreen audio, runtime messages, and power keep-awake state.
 */

function matchesUrlPattern(url, pattern) {
  if (!pattern) return true;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(url || '');
}

export function createChromeMock({
  initialStorage = {},
  initialTabs = [],
  manifestVersion = '1.1.0',
} = {}) {
  const storage = structuredClone(initialStorage);
  let currentManifestVersion = manifestVersion;
  const alarms = new Map();
  const tabs = new Map();
  const notifications = [];
  const runtimeMessages = [];
  const reloadedTabs = [];
  const updatedTabs = [];
  const updatedWindows = [];
  const createdTabs = [];
  const powerCalls = [];
  const offscreenCalls = [];

  let nextTabId = 100;
  let offscreenOpen = false;
  let keepAwakeLevel = null;
  const badge = { text: '', color: '' };

  for (const rawTab of initialTabs) {
    const id = rawTab.id ?? nextTabId++;
    tabs.set(id, {
      id,
      windowId: rawTab.windowId ?? 1,
      url: rawTab.url || '',
      active: Boolean(rawTab.active),
      autoDiscardable: rawTab.autoDiscardable ?? true,
    });
    if (id >= nextTabId) nextTabId = id + 1;
  }

  const chrome = {
    storage: {
      local: {
        async get(key) {
          if (key === undefined || key === null) {
            return structuredClone(storage);
          }
          if (typeof key === 'string') {
            return key in storage ? { [key]: structuredClone(storage[key]) } : {};
          }
          if (Array.isArray(key)) {
            const out = {};
            for (const k of key) {
              if (k in storage) out[k] = structuredClone(storage[k]);
            }
            return out;
          }
          const out = {};
          for (const [k, fallback] of Object.entries(key)) {
            out[k] = k in storage ? structuredClone(storage[k]) : fallback;
          }
          return out;
        },
        async set(patch) {
          for (const [k, v] of Object.entries(patch || {})) {
            storage[k] = structuredClone(v);
          }
        },
      },
    },

    alarms: {
      async create(name, info = {}) {
        alarms.set(name, { name, ...structuredClone(info) });
      },
      async clear(name) {
        return alarms.delete(name);
      },
      async get(name) {
        const entry = alarms.get(name);
        return entry ? structuredClone(entry) : undefined;
      },
      async getAll() {
        return Array.from(alarms.values(), (a) => structuredClone(a));
      },
    },

    tabs: {
      async get(tabId) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return structuredClone(tab);
      },
      async query(queryInfo = {}) {
        const results = [];
        for (const tab of tabs.values()) {
          if (queryInfo.url && !matchesUrlPattern(tab.url, queryInfo.url)) continue;
          if (queryInfo.active !== undefined && tab.active !== queryInfo.active) continue;
          results.push(structuredClone(tab));
        }
        return results;
      },
      async create(props = {}) {
        const id = nextTabId++;
        const tab = {
          id,
          windowId: props.windowId ?? 1,
          url: props.url || '',
          active: Boolean(props.active),
          autoDiscardable: true,
        };
        tabs.set(id, tab);
        createdTabs.push(structuredClone(tab));
        return structuredClone(tab);
      },
      async update(tabId, props = {}) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        Object.assign(tab, props);
        updatedTabs.push({ tabId, props: structuredClone(props) });
        return structuredClone(tab);
      },
      async reload(tabId) {
        if (!tabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`);
        reloadedTabs.push(tabId);
      },
    },

    windows: {
      async update(windowId, props = {}) {
        updatedWindows.push({ windowId, props: structuredClone(props) });
        return { id: windowId, ...props };
      },
    },

    action: {
      async setBadgeText({ text }) {
        badge.text = text;
      },
      async setBadgeBackgroundColor({ color }) {
        badge.color = color;
      },
    },

    notifications: {
      async create(id, options) {
        notifications.push({ id, options: structuredClone(options) });
        return id;
      },
    },

    offscreen: {
      async createDocument(options) {
        if (offscreenOpen) {
          throw new Error('Only a single offscreen document may be created.');
        }
        offscreenOpen = true;
        offscreenCalls.push({ action: 'create', options: structuredClone(options) });
      },
      async closeDocument() {
        offscreenOpen = false;
        offscreenCalls.push({ action: 'close' });
      },
    },

    runtime: {
      getManifest() {
        return currentManifestVersion == null
          ? {}
          : { version: currentManifestVersion };
      },
      getURL(path) {
        return `chrome-extension://test-ext-id/${String(path || '').replace(/^\/+/, '')}`;
      },
      async getContexts(filter = {}) {
        if (filter.contextTypes?.includes('OFFSCREEN_DOCUMENT') && offscreenOpen) {
          return [{ contextType: 'OFFSCREEN_DOCUMENT' }];
        }
        return [];
      },
      async sendMessage(message) {
        runtimeMessages.push(structuredClone(message));
        return { ok: true };
      },
    },

    power: {
      requestKeepAwake(level) {
        keepAwakeLevel = level;
        powerCalls.push({ action: 'request', level });
      },
      releaseKeepAwake() {
        keepAwakeLevel = null;
        powerCalls.push({ action: 'release' });
      },
    },
  };

  let previousChrome = undefined;
  let hadChrome = false;

  return {
    chrome,
    storage,
    alarms,
    tabs,
    badge,
    notifications,
    runtimeMessages,
    reloadedTabs,
    updatedTabs,
    updatedWindows,
    createdTabs,
    powerCalls,
    offscreenCalls,
    get offscreenOpen() {
      return offscreenOpen;
    },
    get keepAwakeLevel() {
      return keepAwakeLevel;
    },
    setManifestVersion(version) {
      currentManifestVersion = version;
    },
    setTabUrl(tabId, url) {
      const tab = tabs.get(tabId);
      if (tab) tab.url = url;
    },
    removeTab(tabId) {
      tabs.delete(tabId);
    },
    install() {
      hadChrome = 'chrome' in globalThis;
      previousChrome = globalThis.chrome;
      globalThis.chrome = chrome;
    },
    restore() {
      if (hadChrome) {
        globalThis.chrome = previousChrome;
      } else {
        delete globalThis.chrome;
      }
    },
  };
}
