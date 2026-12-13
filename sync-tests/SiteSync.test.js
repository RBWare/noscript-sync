// Run: node --test sync-tests/
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const S = require("../src/sync/SiteSync.js");

const dry = (sites, extra = {}) => Object.assign({
  DEFAULT: { capabilities: ["frame"] }, TRUSTED: { capabilities: ["script"] }, UNTRUSTED: { capabilities: [] },
  sites, enforced: true, autoAllowTop: false,
}, extra);

test("entriesFromDry extracts trusted/untrusted/custom and skips temp", () => {
  const e = S.entriesFromDry(dry({
    trusted: ["§:example.com"], untrusted: ["evil.com"],
    custom: { "§:cdn.net": { capabilities: ["script", "font"], contextual: undefined, temp: false },
              "§:tmp.net": { capabilities: ["script"], temp: true } },
    temp: ["§:t.org"],
  }));
  assert.deepEqual(e, {
    "§:example.com": { p: "T" }, "evil.com": { p: "U" },
    "§:cdn.net": { p: "C", caps: ["font", "script"] },
  });
});

test("diffEntries finds additions, modifications and removals", () => {
  const prev = { a: { p: "T" }, b: { p: "U" }, c: { p: "C", caps: ["x"] } };
  const cur = { a: { p: "T" }, b: { p: "T" }, d: { p: "U" }, c: { p: "C", caps: ["x"] } };
  assert.deepEqual(S.diffEntries(prev, cur), { b: { p: "T" }, d: { p: "U" } });
  assert.deepEqual(S.diffEntries(cur, { a: { p: "T" } }), { b: null, d: null, c: null });
});

test("custom caps order does not count as a change", () => {
  assert.deepEqual(S.diffEntries({ c: { p: "C", caps: ["a", "b"] } }, { c: { p: "C", caps: ["b", "a"] } }), {});
});

test("recordChanges stamps entries and tombstones", () => {
  const p = S.recordChanges({}, { a: { p: "T" }, b: null }, 100, "laptop");
  assert.deepEqual(p, { a: { p: "T", ts: 100, dev: "laptop" }, b: { p: null, ts: 100, dev: "laptop" } });
});

test("merge: newest change wins per site, ties broken by device name", () => {
  const remote = { a: { p: "U", ts: 50, dev: "phone" }, b: { p: "T", ts: 200, dev: "phone" }, c: { p: "T", ts: 10, dev: "z" } };
  const pending = { a: { p: "T", ts: 100, dev: "laptop" }, b: { p: null, ts: 150, dev: "laptop" }, c: { p: "U", ts: 10, dev: "a" } };
  const m = S.merge(remote, pending);
  assert.equal(m.a.p, "T");   // local newer
  assert.equal(m.b.p, "T");   // remote newer
  assert.equal(m.c.dev, "z"); // tie -> higher device name
});

test("tombstone removes a site from live entries and is pruned when old", () => {
  const sites = { a: { p: null, ts: 0, dev: "x" }, b: { p: null, ts: 900, dev: "x" }, c: { p: "T", ts: 1, dev: "x" } };
  assert.deepEqual(S.liveEntries(sites), { c: { p: "T" } });
  assert.deepEqual(Object.keys(S.prune(sites, 1000, 500)).sort(), ["b", "c"]);
});

test("applyToDry rebuilds site lists and keeps presets and temp permissions", () => {
  const d = dry({ trusted: ["old.com"], untrusted: [], custom: { "tmp.net": { capabilities: ["script"], temp: true } }, temp: ["t.org", "new.com"] });
  const out = S.applyToDry(d, { "new.com": { p: "T" }, "bad.com": { p: "U" }, "c.net": { p: "C", caps: ["font"] } });
  assert.deepEqual(out.sites.trusted, ["new.com"]);
  assert.deepEqual(out.sites.untrusted, ["bad.com"]);
  assert.deepEqual(out.sites.custom["c.net"].capabilities, ["font"]);
  assert.ok(out.sites.custom["tmp.net"].temp);       // temp custom kept
  assert.deepEqual(out.sites.temp, ["t.org"]);      // temp conflicting with synced entry dropped
  assert.deepEqual(out.TRUSTED, d.TRUSTED);         // presets untouched
  assert.deepEqual(S.entriesFromDry(out), { "new.com": { p: "T" }, "bad.com": { p: "U" }, "c.net": { p: "C", caps: ["font"] } });
});

test("plan: first device uploads its pending entries to an empty repo", () => {
  const pending = { a: { p: "T", ts: 1, dev: "laptop" } };
  const r = S.plan({ remoteDoc: null, pending, localEntries: { a: { p: "T" } }, now: 1000 });
  assert.equal(r.upload, true);
  assert.equal(r.applyLocal, false);
});

test("plan: second device gets remote changes and keeps its own local-only sites", () => {
  const remoteDoc = S.newDocument({ a: { p: "T", ts: 500, dev: "laptop" }, gone: { p: null, ts: 500, dev: "laptop" } }, 500);
  // initial enable on the tablet: local sites journaled with ts=1 so real remote edits win
  const pending = { b: { p: "U", ts: 1, dev: "tablet" }, gone: { p: "T", ts: 1, dev: "tablet" } };
  const r = S.plan({ remoteDoc, pending, localEntries: { b: { p: "U" }, gone: { p: "T" } }, now: 1000 });
  assert.deepEqual(r.live, { a: { p: "T" }, b: { p: "U" } });
  assert.equal(r.applyLocal, true);
  assert.equal(r.upload, true);
});

test("plan: nothing to do when in sync", () => {
  const remoteDoc = S.newDocument({ a: { p: "T", ts: 5, dev: "x" } }, 5);
  const r = S.plan({ remoteDoc, pending: {}, localEntries: { a: { p: "T" } }, now: 10 });
  assert.equal(r.upload, false);
  assert.equal(r.applyLocal, false);
});

test("two devices converge regardless of sync order", () => {
  const A = { a: { p: "T", ts: 10, dev: "laptop" }, x: { p: "U", ts: 30, dev: "laptop" } };
  const B = { a: { p: "U", ts: 20, dev: "phone" }, x: { p: null, ts: 25, dev: "phone" } };
  const ab = S.merge(S.merge({}, A), B), ba = S.merge(S.merge({}, B), A);
  assert.equal(S.stableStringify(ab), S.stableStringify(ba));
  assert.deepEqual(S.liveEntries(ab), { a: { p: "U" }, x: { p: "U" } });
});
