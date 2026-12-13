/*
 * NoScript Sync - pure site-list sync logic (no browser APIs).
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * A NoScript policy (Policy.dry()) keeps per-site permissions as:
 *   sites: { trusted: [key...], untrusted: [key...], custom: {key: {capabilities, contextual, temp}}, temp?: [...] }
 * We sync only those site lists, as flat "entries":
 *   { p: "T" }                                   trusted
 *   { p: "U" }                                   untrusted
 *   { p: "C", caps: [...sorted], ctx: <dry> }    custom
 * Synced documents and pending journals carry timestamps and device names:
 *   { p, caps?, ctx?, ts, dev }    and tombstones for removed sites: { p: null, ts, dev }
 * Merge rule: per site, the newest change (ts, then device name) wins.
 */
"use strict";

var SiteSync = (() => {
  const FORMAT = "noscript-sync/1";
  const TOMBSTONE_MAX_AGE = 90 * 24 * 60 * 60 * 1000; // 90 days

  // Deterministic JSON (sorted object keys), for comparisons and stable file output.
  function stableStringify(value, indent) {
    const sortDeep = v => {
      if (Array.isArray(v)) return v.map(sortDeep);
      if (v && typeof v === "object") {
        const out = {};
        for (const k of Object.keys(v).sort()) {
          if (v[k] !== undefined) out[k] = sortDeep(v[k]);
        }
        return out;
      }
      return v;
    };
    return JSON.stringify(sortDeep(value), null, indent);
  }

  // The permission part of an entry (no ts/dev), canonicalized.
  function core(entry) {
    if (!entry || entry.p == null) return null;
    const c = { p: entry.p };
    if (entry.p === "C") {
      c.caps = [...(entry.caps || [])].sort();
      if (entry.ctx && Object.keys(entry.ctx).length) c.ctx = entry.ctx;
    }
    return c;
  }

  function sameCore(a, b) {
    return stableStringify(core(a)) === stableStringify(core(b));
  }

  /**
   * Extract syncable entries from a Policy.dry() object (temporary permissions excluded).
   * normalizeUntrusted: optional key normalizer matching how NoScript stores untrusted keys.
   */
  function entriesFromDry(dry, normalizeUntrusted = k => k) {
    const entries = {};
    const sites = (dry && dry.sites) || {};
    for (const key of sites.trusted || []) entries[key] = { p: "T" };
    for (const key of sites.untrusted || []) entries[normalizeUntrusted(key)] = { p: "U" };
    for (const [key, perms] of Object.entries(sites.custom || {})) {
      if (perms && perms.temp) continue;
      entries[key] = core({ p: "C", caps: perms.capabilities || [], ctx: perms.contextual });
    }
    return entries;
  }

  /** Changes from prev to cur: {key: entry} for added/modified sites, {key: null} for removed ones. */
  function diffEntries(prev, cur) {
    const changes = {};
    for (const [key, entry] of Object.entries(cur)) {
      if (!prev[key] || !sameCore(prev[key], entry)) changes[key] = core(entry);
    }
    for (const key of Object.keys(prev)) {
      if (!(key in cur)) changes[key] = null;
    }
    return changes;
  }

  /** Record local changes into the pending journal, stamped with time and device. */
  function recordChanges(pending, changes, ts, dev) {
    const out = Object.assign({}, pending);
    for (const [key, entry] of Object.entries(changes)) {
      out[key] = entry ? Object.assign(core(entry), { ts, dev }) : { p: null, ts, dev };
    }
    return out;
  }

  function newer(a, b) {
    // true if a should win over b
    if (!b) return true;
    if (!a) return false;
    if (a.ts !== b.ts) return a.ts > b.ts;
    return String(a.dev || "") > String(b.dev || "");
  }

  /** Merge remote synced sites with the local pending journal. Returns a new sites map. */
  function merge(remoteSites, pending) {
    const merged = Object.assign({}, remoteSites || {});
    for (const [key, change] of Object.entries(pending || {})) {
      if (newer(change, merged[key])) merged[key] = change;
    }
    return merged;
  }

  /** Drop tombstones older than maxAge. */
  function prune(sites, now, maxAge = TOMBSTONE_MAX_AGE) {
    const out = {};
    for (const [key, entry] of Object.entries(sites)) {
      if (entry.p == null && now - entry.ts > maxAge) continue;
      out[key] = entry;
    }
    return out;
  }

  /** The live (non-tombstone) permission entries of a synced sites map. */
  function liveEntries(sites) {
    const live = {};
    for (const [key, entry] of Object.entries(sites)) {
      const c = core(entry);
      if (c) live[key] = c;
    }
    return live;
  }

  function sameEntries(a, b) {
    return stableStringify(a) === stableStringify(b);
  }

  /**
   * Build a new Policy.dry() whose site lists equal `live`, keeping everything else
   * (presets, options, temporary permissions) from `dry`.
   */
  function applyToDry(dry, live) {
    const out = JSON.parse(JSON.stringify(dry));
    const oldSites = out.sites || {};
    const sites = { trusted: [], untrusted: [], custom: {} };
    for (const [key, entry] of Object.entries(live)) {
      switch (entry.p) {
        case "T": sites.trusted.push(key); break;
        case "U": sites.untrusted.push(key); break;
        case "C":
          sites.custom[key] = { capabilities: entry.caps || [], contextual: entry.ctx, temp: false };
          break;
      }
    }
    // keep temporary permissions that don't conflict with a synced entry
    if (oldSites.temp) sites.temp = oldSites.temp.filter(k => !(k in live));
    for (const [key, perms] of Object.entries(oldSites.custom || {})) {
      if (perms && perms.temp && !(key in live)) sites.custom[key] = perms;
    }
    out.sites = sites;
    return out;
  }

  function newDocument(sites, now) {
    return { format: FORMAT, updated: now, sites };
  }

  function isDocument(doc) {
    return !!doc && doc.format === FORMAT && typeof doc.sites === "object";
  }

  /**
   * One sync round, pure: given the remote document (or null), the local pending
   * journal and local entries, compute what to apply locally and what to upload.
   */
  function plan({ remoteDoc, pending, localEntries, now }) {
    const remoteSites = isDocument(remoteDoc) ? remoteDoc.sites : {};
    const merged = prune(merge(remoteSites, pending), now);
    const live = liveEntries(merged);
    const applyLocal = !sameEntries(live, localEntries);
    const upload = !remoteDoc || stableStringify(merged) !== stableStringify(remoteSites);
    return { merged, live, applyLocal, upload };
  }

  return {
    FORMAT, TOMBSTONE_MAX_AGE,
    stableStringify, core, sameCore, entriesFromDry, diffEntries, recordChanges,
    merge, prune, liveEntries, sameEntries, applyToDry, newDocument, isDocument, plan,
  };
})();

if (typeof module !== "undefined" && module.exports) module.exports = SiteSync;
