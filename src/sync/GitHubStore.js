/*
 * NoScript Sync - GitHub repository backend (contents API).
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Reads/writes one JSON file in a (private) repository, using a fine-grained
 * personal access token limited to that repository ("Contents: read and write").
 * Optimistic concurrency: every write passes the blob sha it was based on;
 * GitHub rejects it (409/422) if another device wrote in between.
 */
"use strict";

var GitHubStore = (() => {
  const API = "https://api.github.com";

  class ConflictError extends Error {}
  class AuthError extends Error {}

  function b64EncodeUtf8(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  function b64DecodeUtf8(b64) {
    const bin = atob(b64.replace(/\s/g, ""));
    const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  function validRepo(repo) {
    return /^[\w.-]+\/[\w.-]+$/.test(repo || "");
  }

  class Store {
    constructor({ repo, branch = "main", path = "sites.json", token, fetchImpl }) {
      if (!validRepo(repo)) throw new Error(`Invalid repository "${repo}" (expected owner/name)`);
      if (!token) throw new Error("Missing GitHub access token");
      this.repo = repo;
      this.branch = branch || "main";
      this.path = (path || "sites.json").replace(/^\/+/, "");
      this.token = token;
      this.fetch = fetchImpl || ((...a) => fetch(...a));
    }

    get url() {
      const path = this.path.split("/").map(encodeURIComponent).join("/");
      return `${API}/repos/${this.repo}/contents/${path}`;
    }

    headers() {
      return {
        "Accept": "application/vnd.github+json",
        "Authorization": `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      };
    }

    async check(res, what) {
      if (res.ok) return;
      let detail = "";
      try { detail = (await res.json()).message || ""; } catch (e) {}
      if (res.status === 401 || res.status === 403) {
        throw new AuthError(`GitHub ${what}: access denied (${res.status}) ${detail}`);
      }
      if (res.status === 409 || res.status === 422) {
        throw new ConflictError(`GitHub ${what}: conflict (${res.status}) ${detail}`);
      }
      throw new Error(`GitHub ${what} failed: ${res.status} ${detail}`);
    }

    /**
     * @param etag  optional ETag of the last read; if unchanged, returns {notModified: true}
     *              (GitHub doesn't count 304 answers against the rate limit)
     * @returns {{doc: object|null, sha: string|null, etag: string|null, notModified?: boolean}}
     */
    async read(etag = null) {
      const headers = this.headers();
      if (etag) headers["If-None-Match"] = etag;
      const res = await this.fetch(`${this.url}?ref=${encodeURIComponent(this.branch)}`, {
        headers, cache: "no-store",
      });
      if (res.status === 304) return { notModified: true, etag };
      if (res.status === 404) return { doc: null, sha: null, etag: null };
      await this.check(res, "read");
      const newEtag = (res.headers && res.headers.get && res.headers.get("ETag")) || null;
      const json = await res.json();
      let doc = null;
      try {
        doc = JSON.parse(b64DecodeUtf8(json.content || ""));
      } catch (e) {
        throw new Error(`${this.path} in ${this.repo} is not valid JSON`);
      }
      return { doc, sha: json.sha, etag: newEtag };
    }

    /** Write doc, based on sha (null when creating). Throws ConflictError on concurrent writes. */
    async write(doc, sha, message) {
      const body = {
        message: message || "NoScript sync",
        content: b64EncodeUtf8(SiteSync.stableStringify(doc, 1) + "\n"),
        branch: this.branch,
      };
      if (sha) body.sha = sha;
      const res = await this.fetch(this.url, {
        method: "PUT",
        headers: Object.assign({ "Content-Type": "application/json" }, this.headers()),
        body: JSON.stringify(body),
      });
      await this.check(res, "write");
      const json = await res.json();
      return json.content && json.content.sha;
    }
  }

  return { Store, ConflictError, AuthError, validRepo, b64EncodeUtf8, b64DecodeUtf8 };
})();

if (typeof module !== "undefined" && module.exports) module.exports = GitHubStore;
