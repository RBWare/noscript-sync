/*
 * NoScript Sync - background service.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Hooks: ns.savePolicy() calls NoScriptSync.onPolicySaved() after every policy change.
 * State (storage.local "nsSync", never synced by the browser):
 *   config:    { enabled, repo, branch, path, token, device }
 *   lastLocal: site entries as of the last sync/journal update
 *   pending:   journal of local changes not yet uploaded {key: {p|null, caps?, ctx?, ts, dev}}
 *   status:    { lastSync, lastResult, lastError }
 *   crypto:    { salt, iterations, key } derived AES key for the remote file's salt (never the passphrase)
 * A newly entered passphrase lives only in memory (pendingPassphrase) until it opens/creates the remote file.
 */
"use strict";

var NoScriptSync = (() => {
  const STORAGE_KEY = "nsSync";
  const DEBOUNCE_MS = 30 * 1000;
  const POLL_MINUTES = 2;                // background check (browser.alarms survives event-page suspension)
  const ACTIVITY_THROTTLE_MS = 30 * 1000; // check at most this often on tab/window/navigation activity
  const PUSH_ALARM = "nsSync-push", POLL_ALARM = "nsSync-poll";
  const MAX_ATTEMPTS = 3;

  let state = null;
  let loading = null;
  let applying = false;
  let running = null;
  let debounceTimer = 0;
  let lastCheck = 0;
  let remoteEtag = null; // ETag of the remote file as of our last read (memory only)
  let pendingPassphrase = "";

  const defaults = () => ({
    config: { enabled: false, repo: "", branch: "main", path: "sites.json", token: "", device: "" },
    lastLocal: null,
    pending: {},
    status: { lastSync: 0, lastResult: "", lastError: "" },
    crypto: null,
  });

  async function load() {
    if (state) return state;
    if (!loading) {
      loading = (async () => {
        const stored = (await browser.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
        state = Object.assign(defaults(), stored || {});
        state.config = Object.assign(defaults().config, state.config);
        return state;
      })();
    }
    return loading;
  }

  async function persist() {
    await browser.storage.local.set({ [STORAGE_KEY]: state });
  }

  const normalizeUntrusted = key =>
    (typeof Sites !== "undefined") ? Sites.toggleSecureDomainKey(key, false) : key;

  function currentEntries() {
    return SiteSync.entriesFromDry(ns.policy.dry(), normalizeUntrusted);
  }

  function hasKeyMaterial() {
    return !!(pendingPassphrase || (state.crypto && state.crypto.key));
  }

  function configured(cfg = state.config) {
    return cfg.enabled && GitHubStore.validRepo(cfg.repo) && !!cfg.token && !!cfg.device && hasKeyMaterial();
  }

  /**
   * Turn the raw remote file into a plain sync document plus the key to write with.
   * Never stores a passphrase-derived key unless it successfully decrypted the remote file
   * (or there was no encrypted file to check it against).
   */
  async function openRemote(remote) {
    let salt, iterations = SyncCrypto.ITERATIONS;
    if (SyncCrypto.isEncrypted(remote)) {
      ({ salt, iterations } = remote.kdf);
    } else if (remote && !SiteSync.isDocument(remote)) {
      throw new Error(`${state.config.path} in ${state.config.repo} is not a NoScript Sync file`);
    }

    let key, raw, fresh = false;
    if (pendingPassphrase) {
      salt = salt || SyncCrypto.newSalt();
      ({ key, raw } = await SyncCrypto.deriveKey(pendingPassphrase, salt, iterations));
      fresh = true;
    } else if (state.crypto && state.crypto.key && (!salt || salt === state.crypto.salt)) {
      salt = state.crypto.salt;
      iterations = state.crypto.iterations || iterations;
      key = await SyncCrypto.importRawKey(state.crypto.key);
    } else {
      throw new SyncCrypto.PassphraseError("The synced file uses a different passphrase: enter the sync passphrase on the Sync page");
    }

    let doc = remote;
    if (SyncCrypto.isEncrypted(remote)) {
      try {
        doc = await SyncCrypto.decryptDoc(remote, key);
      } catch (e) {
        if (fresh) pendingPassphrase = ""; // wrong passphrase: make the user enter it again
        throw e;
      }
    }
    if (doc && !SiteSync.isDocument(doc)) throw new Error("Decrypted data is not a NoScript Sync document");
    const commitKey = () => {
      if (fresh) {
        state.crypto = { salt, iterations, key: raw };
        pendingPassphrase = "";
      }
    };
    return { doc, key, kdf: { salt, iterations }, plaintextRemote: !!remote && !SyncCrypto.isEncrypted(remote), commitKey };
  }

  const syncQuietly = () => syncNow().catch(e => console.error("NoScript Sync", e));

  function schedule(delay = DEBOUNCE_MS) {
    clearTimeout(debounceTimer);
    if (delay >= DEBOUNCE_MS && browser.alarms) {
      browser.alarms.create(PUSH_ALARM, { delayInMinutes: delay / 60000 });
    } else {
      debounceTimer = setTimeout(syncQuietly, delay);
    }
  }

  /** Cheap remote check on user activity, throttled. */
  async function checkSoon() {
    await load();
    if (!configured() || running || Date.now() - lastCheck < ACTIVITY_THROTTLE_MS) return;
    lastCheck = Date.now();
    await syncQuietly();
  }

  /** Called by ns.savePolicy() after every policy save. */
  async function onPolicySaved() {
    if (applying) return; // our own write of merged remote state
    await load();
    if (!state.config.enabled || !ns.policy) return;
    const cur = currentEntries();
    if (!state.lastLocal) {
      state.lastLocal = cur;
      await persist();
      return;
    }
    const changes = SiteSync.diffEntries(state.lastLocal, cur);
    if (!Object.keys(changes).length) return;
    state.pending = SiteSync.recordChanges(state.pending, changes, Date.now(), state.config.device);
    state.lastLocal = cur;
    await persist();
    if (configured()) schedule();
  }

  async function applyLive(live) {
    const dry = SiteSync.applyToDry(ns.policy.dry(true), live);
    applying = true;
    try {
      ns.policy = new Policy(dry);
      await ns.savePolicy();
    } finally {
      applying = false;
    }
  }

  async function syncOnce() {
    const cfg = state.config;
    const store = new GitHubStore.Store(cfg);
    for (let attempt = 1; ; attempt++) {
      const pendingSnapshot = state.pending;
      const nothingLocal = !Object.keys(pendingSnapshot).length;
      const read = await store.read(attempt === 1 && nothingLocal ? remoteEtag : null);
      if (read.notModified) return { unchanged: true };
      const { doc: remote, sha } = read;
      remoteEtag = read.etag;
      const { doc, key, kdf, plaintextRemote, commitKey } = await openRemote(remote);
      const now = Date.now();
      const localEntries = currentEntries();
      const r = SiteSync.plan({ remoteDoc: doc, pending: pendingSnapshot, localEntries, now });
      const upload = r.upload || plaintextRemote; // always replace an unencrypted file

      if (upload) {
        try {
          const encrypted = await SyncCrypto.encryptDoc(SiteSync.newDocument(r.merged, now), key, kdf);
          remoteEtag = null; // our own write changed the file; next read must be a full one
          await store.write(encrypted, sha, "NoScript sync"); // no site or device details in git metadata
        } catch (e) {
          if (e instanceof GitHubStore.ConflictError && attempt < MAX_ATTEMPTS) continue; // re-read, re-merge
          throw e;
        }
      }
      commitKey();

      if (r.applyLocal) await applyLive(r.live);

      // Clear only the journal entries we uploaded; keep changes made meanwhile.
      const pending = {};
      for (const [key, entry] of Object.entries(state.pending)) {
        if (pendingSnapshot[key] !== entry) pending[key] = entry;
      }
      state.pending = pending;
      state.lastLocal = currentEntries();
      return { uploaded: upload, applied: r.applyLocal, sites: Object.keys(r.live).length };
    }
  }

  async function syncNow() {
    await load();
    if (!configured()) return { skipped: "not configured" };
    if (running) return running;
    running = (async () => {
      await ns.initializing;
      lastCheck = Date.now();
      try {
        const res = await syncOnce();
        state.status = { lastSync: Date.now(), lastResult: res.unchanged ? state.status.lastResult : JSON.stringify(res), lastError: "" };
        return res;
      } catch (e) {
        state.status = Object.assign({}, state.status, { lastError: `${new Date().toISOString()} ${e.message}` });
        throw e;
      } finally {
        await persist();
        running = null;
      }
    })();
    return running;
  }

  /** Save configuration from the options page. Enabling journals all local sites (ts=1). */
  async function saveConfig(cfg) {
    await load();
    const wasEnabled = state.config.enabled;
    cfg = Object.assign({}, cfg);
    if (!cfg.token) delete cfg.token; // blank token field = keep the stored one
    const passphrase = cfg.passphrase || "";
    delete cfg.passphrase;
    if (passphrase) pendingPassphrase = passphrase; // verified at the next sync, never stored
    const next = Object.assign({}, state.config, cfg);
    next.repo = (next.repo || "").trim();
    next.device = (next.device || "").trim();
    next.branch = (next.branch || "main").trim();
    next.path = (next.path || "sites.json").trim();
    if (next.enabled && !GitHubStore.validRepo(next.repo)) throw new Error("Repository must look like owner/name");
    if (next.enabled && !next.device) throw new Error("Please give this device a name");
    if (next.enabled && !passphrase && !hasKeyMaterial()) throw new Error("Please enter the sync passphrase");
    const repoChanged = next.repo !== state.config.repo || next.path !== state.config.path || next.branch !== state.config.branch;
    state.config = next;
    if (next.enabled && (!wasEnabled || repoChanged)) {
      // Initial merge: local sites lose to any real remote change, but sites missing remotely get added.
      await ns.initializing;
      const cur = currentEntries();
      state.pending = SiteSync.recordChanges({}, cur, 1, next.device);
      state.lastLocal = cur;
    }
    await persist();
    if (configured()) schedule(1000);
    return status();
  }

  async function status() {
    await load();
    const { token, ...cfg } = state.config;
    return {
      config: Object.assign(cfg, { hasToken: !!token, hasKey: !!(state.crypto && state.crypto.key), passphrasePending: !!pendingPassphrase }),
      pending: Object.keys(state.pending).length,
      status: state.status,
      running: !!running,
    };
  }

  async function init() {
    await load();
    Messages.addHandler("nsSync", {
      status: () => status(),
      saveConfig: ({ config }) => saveConfig(config),
      now: () => syncNow(),
    });
    if (browser.alarms) {
      browser.alarms.create(POLL_ALARM, { periodInMinutes: POLL_MINUTES });
      browser.alarms.onAlarm.addListener(alarm => {
        if (alarm.name === PUSH_ALARM) syncQuietly();
        else if (alarm.name === POLL_ALARM && configured()) syncQuietly();
      });
    }
    // pick up other devices' changes as soon as the user does something
    const onActivity = () => { checkSoon().catch(() => {}); };
    browser.tabs?.onActivated?.addListener(onActivity);
    browser.windows?.onFocusChanged?.addListener(id => { if (id !== browser.windows.WINDOW_ID_NONE) onActivity(); });
    browser.webNavigation?.onBeforeNavigate?.addListener(d => { if (d.frameId === 0) onActivity(); });
    if (configured()) schedule(3 * 1000); // shortly after startup
  }

  init().catch(e => console.error("NoScript Sync init", e));

  return { onPolicySaved, syncNow, saveConfig, status };
})();
