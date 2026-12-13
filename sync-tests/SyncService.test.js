// End-to-end tests of SyncService + GitHubStore against an in-memory fake GitHub.
// Run: node --test sync-tests/SyncService.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

const SRC = path.join(__dirname, "..", "src", "sync");
const code = f => fs.readFileSync(path.join(SRC, f), "utf8");
const SyncCrypto = require("../src/sync/SyncCrypto.js");

// decrypt the remote file with a passphrase, as a test oracle
async function plain(gh, pass = "pw") {
  const enc = gh.doc();
  assert.equal(enc.format, SyncCrypto.FORMAT, "remote file must be encrypted");
  const { key } = await SyncCrypto.deriveKey(pass, enc.kdf.salt, enc.kdf.iterations);
  return SyncCrypto.decryptDoc(enc, key);
}

// ---- fake GitHub contents API (one repo, one file) ----
function fakeGitHub({ token = "tok" } = {}) {
  const gh = { content: null, sha: null, n: 0, writes: 0, fullReads: 0, notModified: 0, conflictNext: false };
  gh.fetch = async (url, opts = {}) => {
    const res = (status, body, hdrs = {}) => ({ status, ok: status < 300, json: async () => body, headers: { get: h => hdrs[h] || null } });
    if (opts.headers.Authorization !== `Bearer ${token}`) return res(401, { message: "Bad credentials" });
    if (!/\/repos\/me\/data\/contents\/sites\.json/.test(url)) return res(404, { message: "Not Found" });
    if (!opts.method || opts.method === "GET") {
      if (!gh.content) return res(404, { message: "Not Found" });
      const etag = `"${gh.sha}"`;
      if (opts.headers["If-None-Match"] === etag) { gh.notModified++; return res(304, null); }
      gh.fullReads++;
      return res(200, { content: Buffer.from(gh.content).toString("base64"), sha: gh.sha }, { ETag: etag });
    }
    const body = JSON.parse(opts.body);
    if (gh.conflictNext) { // simulate another device writing first
      gh.conflictNext = false;
      return res(409, { message: "is at x but expected y" });
    }
    if ((body.sha || null) !== gh.sha) return res(409, { message: "sha mismatch" });
    gh.content = Buffer.from(body.content, "base64").toString("utf8");
    gh.sha = `sha${++gh.n}`;
    gh.writes++;
    return res(200, { content: { sha: gh.sha } });
  };
  gh.doc = () => JSON.parse(gh.content);
  return gh;
}

// ---- a simulated device running the extension background ----
function device(gh, name, sites) {
  const store = {};
  const handlers = {};
  const timers = [];
  const ctx = {
    console, TextEncoder, TextDecoder, atob, btoa, Date, JSON, Promise, Object, Array, String, Error,
    setTimeout: (f) => { timers.push(f); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 0, clearInterval: () => {},
    fetch: gh.fetch, crypto: globalThis.crypto,
    browser: { storage: { local: {
      get: async k => ({ [k]: store[k] && JSON.parse(JSON.stringify(store[k])) }),
      set: async o => { for (const [k, v] of Object.entries(o)) store[k] = JSON.parse(JSON.stringify(v)); },
    } } },
    Messages: { addHandler: (ns, impl) => { handlers[ns] = impl; } },
  };
  // minimal NoScript stand-ins
  ctx.Policy = class { constructor(dry) { this._dry = JSON.parse(JSON.stringify(dry)); } dry() { return JSON.parse(JSON.stringify(this._dry)); } };
  const dryPolicy = { DEFAULT: { capabilities: ["frame"] }, TRUSTED: { capabilities: ["script"] }, UNTRUSTED: { capabilities: [] },
    sites: Object.assign({ trusted: [], untrusted: [], custom: {} }, sites), enforced: true, autoAllowTop: false };
  ctx.ns = {
    initializing: Promise.resolve(),
    policy: new ctx.Policy(dryPolicy),
    saves: 0,
    async savePolicy() { this.saves++; await ctx.NoScriptSync.onPolicySaved(); },
  };
  vm.createContext(ctx);
  for (const f of ["SiteSync.js", "SyncCrypto.js", "GitHubStore.js", "SyncService.js"]) vm.runInContext(code(f), ctx, { filename: f });
  const api = {
    ctx, handlers,
    sites: () => ctx.ns.policy.dry().sites,
    // simulate the user changing permissions in the popup
    async edit(fn) { const d = ctx.ns.policy.dry(); fn(d.sites); ctx.ns.policy = new ctx.Policy(d); await ctx.ns.savePolicy(); },
    enable: (passphrase = "pw") => handlers.nsSync.saveConfig({ config: { enabled: true, repo: "me/data", token: "tok", device: name, passphrase } }),
    sync: () => handlers.nsSync.now(),
    status: () => handlers.nsSync.status(),
  };
  return api;
}

const tick = () => new Promise(r => setImmediate(r));

test("first device seeds the repo; second device merges both ways", async () => {
  const gh = fakeGitHub();
  const laptop = device(gh, "laptop", { trusted: ["§:a.com"], untrusted: ["bad.com"] });
  await tick();
  await laptop.enable();
  const r1 = await laptop.sync();
  assert.equal(r1.uploaded, true);
  assert.deepEqual(Object.keys((await plain(gh)).sites).sort(), ["bad.com", "§:a.com"]);

  const tablet = device(gh, "tablet", { trusted: ["§:b.org"] });
  await tick();
  await tablet.enable();
  const r2 = await tablet.sync();
  assert.equal(r2.applied, true);
  assert.deepEqual(tablet.sites().trusted.sort(), ["§:a.com", "§:b.org"]);
  assert.deepEqual(tablet.sites().untrusted, ["bad.com"]);

  await laptop.sync();
  assert.deepEqual(laptop.sites().trusted.sort(), ["§:a.com", "§:b.org"]);
});

test("edits and removals propagate; applying remote state doesn't echo back", async () => {
  const gh = fakeGitHub();
  const laptop = device(gh, "laptop", { trusted: ["§:a.com", "§:b.com"] });
  const phone = device(gh, "phone", {});
  await tick();
  await laptop.enable(); await laptop.sync();
  await phone.enable(); await phone.sync();
  assert.deepEqual(phone.sites().trusted.sort(), ["§:a.com", "§:b.com"]);

  await laptop.edit(s => { s.trusted = ["§:a.com"]; s.untrusted = ["c.net"]; s.custom["§:d.io"] = { capabilities: ["font", "script"], temp: false }; });
  assert.equal((await laptop.status()).pending, 3);
  await laptop.sync();
  assert.equal((await laptop.status()).pending, 0);

  const writesBefore = gh.writes;
  await phone.sync();
  assert.deepEqual(phone.sites().trusted, ["§:a.com"]);
  assert.deepEqual(phone.sites().untrusted, ["c.net"]);
  assert.deepEqual(phone.sites().custom["§:d.io"].capabilities, ["font", "script"]);
  assert.equal(gh.writes, writesBefore, "phone should not re-upload what it just applied");
  assert.equal((await phone.status()).pending, 0);
  assert.equal((await plain(gh)).sites["§:b.com"].p, null, "removal kept as tombstone");
});

test("write conflict is retried after re-reading", async () => {
  const gh = fakeGitHub();
  const laptop = device(gh, "laptop", { trusted: ["§:a.com"] });
  await tick();
  await laptop.enable();
  gh.conflictNext = true;
  const r = await laptop.sync();
  assert.equal(r.uploaded, true);
  assert.ok((await plain(gh)).sites["§:a.com"]);
});

test("bad token reports an error and keeps pending changes", async () => {
  const gh = fakeGitHub({ token: "right" });
  const laptop = device(gh, "laptop", { trusted: ["§:a.com"] });
  await tick();
  await laptop.enable();
  await assert.rejects(laptop.sync(), /access denied/);
  const s = await laptop.status();
  assert.equal(s.pending, 1);
  assert.match(s.status.lastError, /access denied/);
  assert.equal(s.config.hasToken, true);
  assert.equal(s.config.token, undefined, "token never exposed to the UI");
});

test("temporary permissions are never synced", async () => {
  const gh = fakeGitHub();
  const laptop = device(gh, "laptop", { trusted: ["§:a.com"], custom: { "§:t.com": { capabilities: ["script"], temp: true } } });
  await tick();
  await laptop.enable(); await laptop.sync();
  assert.equal((await plain(gh)).sites["§:t.com"], undefined);
});

test("remote file holds no plaintext site names, devices or timestamps", async () => {
  const gh = fakeGitHub();
  const laptop = device(gh, "laptop", { trusted: ["§:secret-site.example"], untrusted: ["other.example"] });
  await tick();
  await laptop.enable(); await laptop.sync();
  assert.doesNotMatch(gh.content, /secret-site|other\.example|laptop/);
  assert.deepEqual(Object.keys(gh.doc()).sort(), ["cipher", "data", "format", "iv", "kdf"]);
  assert.equal((await laptop.status()).config.hasKey, true);
});

test("wrong passphrase on a second device fails without touching the remote file", async () => {
  const gh = fakeGitHub();
  const laptop = device(gh, "laptop", { trusted: ["§:a.com"] });
  const phone = device(gh, "phone", { trusted: ["§:p.com"] });
  await tick();
  await laptop.enable("right"); await laptop.sync();
  const before = gh.content, writes = gh.writes;
  await phone.enable("wrong");
  await assert.rejects(phone.sync(), /wrong sync passphrase/);
  assert.equal(gh.content, before);
  assert.equal(gh.writes, writes);
  const s = await phone.status();
  assert.equal(s.config.hasKey, false);
  assert.deepEqual(phone.sites().trusted, ["§:p.com"], "local lists untouched");
  // retry with the right one
  await phone.enable("right");
  await phone.sync();
  assert.deepEqual(phone.sites().trusted.sort(), ["§:a.com", "§:p.com"]);
  assert.deepEqual(Object.keys((await plain(gh, "right")).sites).sort(), ["§:a.com", "§:p.com"]);
});

test("stored key keeps working without re-entering the passphrase", async () => {
  const gh = fakeGitHub();
  const laptop = device(gh, "laptop", { trusted: ["§:a.com"] });
  await tick();
  await laptop.enable(); await laptop.sync();
  const salt = gh.doc().kdf.salt;
  await laptop.edit(s => { s.trusted.push("§:b.com"); });
  await laptop.handlers.nsSync.saveConfig({ config: { enabled: true } }); // no passphrase given
  await laptop.sync();
  assert.equal(gh.doc().kdf.salt, salt, "same key/salt reused");
  assert.ok((await plain(gh)).sites["§:b.com"]);
});

test("an existing unencrypted file is replaced by an encrypted one", async () => {
  const gh = fakeGitHub();
  gh.content = JSON.stringify({ format: "noscript-sync/1", updated: 1, sites: { "§:old.com": { p: "T", ts: 5, dev: "x" } } });
  gh.sha = "sha0";
  const laptop = device(gh, "laptop", {});
  await tick();
  await laptop.enable(); await laptop.sync();
  assert.deepEqual(laptop.sites().trusted, ["§:old.com"]);
  assert.ok((await plain(gh)).sites["§:old.com"]);
});

test("repeat checks with no changes anywhere are cheap 304s; a remote change is picked up", async () => {
  const gh = fakeGitHub();
  const laptop = device(gh, "laptop", { trusted: ["§:a.com"] });
  const tablet = device(gh, "tablet", {});
  await tick();
  await laptop.enable(); await laptop.sync();
  await tablet.enable(); await tablet.sync();
  await laptop.sync(); // full read after tablet's upload
  const reads = gh.fullReads, writes = gh.writes;
  assert.equal((await laptop.sync()).unchanged, true);
  assert.equal((await laptop.sync()).unchanged, true);
  assert.equal(gh.fullReads, reads);
  assert.equal(gh.writes, writes);
  assert.equal(gh.notModified, 2);

  await tablet.edit(s => { s.trusted.push("§:new.org"); });
  await tablet.sync();
  const r = await laptop.sync();
  assert.equal(r.applied, true);
  assert.ok(laptop.sites().trusted.includes("§:new.org"));
});
