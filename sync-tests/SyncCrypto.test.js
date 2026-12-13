// Run: node --test sync-tests/SyncCrypto.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../src/sync/SyncCrypto.js");

test("round trip, fresh IV per encryption, wrong passphrase and tampering rejected", async () => {
  const salt = C.newSalt();
  const { key, raw } = await C.deriveKey("correct horse", salt);
  const doc = { format: "noscript-sync/1", sites: { "§:ünïcode.example": { p: "T" } } };
  const e1 = await C.encryptDoc(doc, key, { salt }), e2 = await C.encryptDoc(doc, key, { salt });
  assert.notEqual(e1.iv, e2.iv);
  assert.notEqual(e1.data, e2.data);
  assert.deepEqual(await C.decryptDoc(e1, key), doc);
  assert.deepEqual(await C.decryptDoc(e1, await C.importRawKey(raw)), doc);
  const { key: bad } = await C.deriveKey("wrong horse", salt);
  await assert.rejects(C.decryptDoc(e1, bad), C.PassphraseError);
  const tampered = Object.assign({}, e1, { data: e1.data.slice(0, -4) + "AAAA" });
  await assert.rejects(C.decryptDoc(tampered, key), C.PassphraseError);
  assert.equal(e1.kdf.iterations, 600000);
});

test("same passphrase + salt derives the same key; different salt does not", async () => {
  const s = C.newSalt();
  assert.equal((await C.deriveKey("p", s)).raw, (await C.deriveKey("p", s)).raw);
  assert.notEqual((await C.deriveKey("p", s)).raw, (await C.deriveKey("p", C.newSalt())).raw);
});
