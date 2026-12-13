/*
 * NoScript Sync - end-to-end encryption of the synced document.
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * The whole document (site names, permissions, timestamps, device names) is
 * encrypted with AES-256-GCM under a key derived from the user's sync passphrase
 * (PBKDF2-SHA256). The salt and KDF parameters are stored next to the ciphertext;
 * they are not secret. Uses WebCrypto only (browser or Node >= 19).
 */
"use strict";

var SyncCrypto = (() => {
  const FORMAT = "noscript-sync/enc1";
  const ITERATIONS = 600000;
  const subtle = () => globalThis.crypto.subtle;
  const enc = new TextEncoder(), dec = new TextDecoder();

  class PassphraseError extends Error {}

  function toB64(bytes) {
    let bin = "";
    bytes = new Uint8Array(bytes);
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  const fromB64 = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const randomBytes = n => globalThis.crypto.getRandomValues(new Uint8Array(n));

  function isEncrypted(doc) {
    return !!doc && doc.format === FORMAT;
  }

  function newSalt() {
    return toB64(randomBytes(16));
  }

  /** Derive an AES-GCM key from passphrase + salt (b64). Returns { key, raw (b64) }. */
  async function deriveKey(passphrase, saltB64, iterations = ITERATIONS) {
    if (!passphrase) throw new PassphraseError("Missing sync passphrase");
    const base = await subtle().importKey("raw", enc.encode(passphrase.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
    const key = await subtle().deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: fromB64(saltB64), iterations },
      base, { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    return { key, raw: toB64(await subtle().exportKey("raw", key)) };
  }

  function importRawKey(rawB64) {
    return subtle().importKey("raw", fromB64(rawB64), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  }

  /** Encrypt a plain document. kdf = { salt, iterations } of the key in use. */
  async function encryptDoc(doc, key, kdf) {
    const iv = randomBytes(12);
    const ct = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(FORMAT) },
      key, enc.encode(JSON.stringify(doc)));
    return {
      format: FORMAT,
      kdf: { name: "PBKDF2", hash: "SHA-256", iterations: kdf.iterations || ITERATIONS, salt: kdf.salt },
      cipher: "AES-256-GCM",
      iv: toB64(iv),
      data: toB64(ct),
    };
  }

  /** Decrypt an encrypted document; throws PassphraseError on a wrong key or tampering. */
  async function decryptDoc(encDoc, key) {
    let plain;
    try {
      plain = await subtle().decrypt({ name: "AES-GCM", iv: fromB64(encDoc.iv), additionalData: enc.encode(FORMAT) },
        key, fromB64(encDoc.data));
    } catch (e) {
      throw new PassphraseError("Cannot decrypt the synced file: wrong sync passphrase (or the file was altered)");
    }
    return JSON.parse(dec.decode(plain));
  }

  return { FORMAT, ITERATIONS, PassphraseError, isEncrypted, newSalt, deriveKey, importRawKey, encryptDoc, decryptDoc };
})();

if (typeof module !== "undefined" && module.exports) module.exports = SyncCrypto;
