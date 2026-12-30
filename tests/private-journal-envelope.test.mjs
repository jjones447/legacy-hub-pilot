import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fixtureKey, reviewVault } from './helpers/private-journal-envelope.mjs';
import {
  privateJournal,
  journalSessionTransition,
  journalScope,
} from '../functions/_lib/private-journal.mjs';
import { supportSessionProof } from '../functions/_lib/support-session-proof.mjs';
const text = 'FICTIONAL journal entry 🌳';
const plain = new TextEncoder().encode(text),
  scope = ['owner-fixture', 'entry-fixture', 1];
const refused = (p) => assert.rejects(p, { message: 'unavailable' });
async function fixture() {
  const a = await fixtureKey(),
    b = await fixtureKey();
  const old = reviewVault(1, new Map([[1, a]]));
  const both = reviewVault(
    2,
    new Map([
      [1, a],
      [2, b],
    ]),
  );
  const current = reviewVault(2, new Map([[2, b]]));
  const sealed = await old.seal(plain, scope);
  return { a, b, old, both, current, sealed };
}
test('independent envelopes, no plaintext or owner fields, typed array offsets', async () => {
  const { old, sealed } = await fixture();
  assert.equal(sealed.length, plain.length + 73);
  assert.notDeepEqual(await old.seal(plain, scope), sealed);
  for (const marker of [text, ...scope.slice(0, 2)])
    assert.ok(!Buffer.from(sealed).includes(marker));
  assert.deepEqual(await old.open(new Uint8Array([0, ...sealed]).subarray(1), scope), plain);
});
test('new writes require active key even when older keys remain readable', async () => {
  const { a, sealed } = await fixture();
  const vault = reviewVault(2, new Map([[1, a]]));
  await refused(vault.seal(plain, scope));
  await refused(vault.rotate(sealed, scope));
  assert.deepEqual(await vault.open(sealed, scope), plain);
});
test('restore requires exact retained key, never an ID substitution', async () => {
  const { a, b, current, sealed } = await fixture();
  await refused(current.open(sealed, scope));
  await refused(reviewVault(1, new Map([[1, b]])).open(sealed, scope));
  const restored = reviewVault(1, new Map([[1, a]]));
  assert.deepEqual(await restored.open(sealed, scope), plain);
});
test('rotation opens under current only, old recovery copy remains distinct', async () => {
  const { old, both, current, sealed } = await fixture();
  const copy = sealed.slice();
  const rotated = await both.rotate(sealed, scope);
  assert.deepEqual(copy, sealed);
  const next = [scope[0], scope[1], scope[2] + 1];
  assert.deepEqual(await current.open(rotated, next), plain);
  await refused(current.open(rotated, scope));
  await refused(old.open(rotated, next));
  await refused(current.open(sealed, scope));
});
test('caller mutations do not add retired keys to the active snapshot', async () => {
  const { a, b, sealed } = await fixture();
  const keys = new Map([[2, b]]),
    v = reviewVault(2, keys);
  keys.set(1, a);
  await refused(v.open(sealed, scope));
});
for (const index of [0, 4, 5, 44, 45, 56, 57, -1])
  test('reject changed envelope byte ' + index, async () => {
    const { both, sealed } = await fixture();
    sealed[index < 0 ? sealed.length - 1 : index] ^= 1;
    await refused(both.open(sealed, scope));
  });
for (const field of [0, 1, 2])
  test('reject changed identity field ' + field, async () => {
    const { both, sealed } = await fixture();
    const other = scope.slice();
    other[field] = field === 2 ? 2 : 'different';
    await refused(both.open(sealed, other));
    await refused(both.rotate(sealed, other));
  });
test('no legacy plaintext fallback, truncation or extension', async () => {
  const { old, sealed } = await fixture();
  for (const value of [
    plain,
    new Uint8Array(120),
    sealed.slice(0, -1),
    new Uint8Array([...sealed, 1]),
  ])
    await refused(old.open(value, scope));
});
test('strict bounds and malformed key refusal', async () => {
  const { old } = await fixture();
  const bytes = new Uint8Array(8192);
  assert.deepEqual(await old.open(await old.seal(bytes, scope), scope), bytes);
  for (const n of [0, 8193]) await refused(old.seal(new Uint8Array(n), scope));
  await refused(reviewVault(1, new Map([[1, {}]])).seal(plain, scope));
  for (const bad of [0, -1, 1.5, 2 ** 32, '1']) assert.throws(() => reviewVault(bad, new Map()));
});

async function journal(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(
    "CREATE TABLE caregiver(id TEXT PRIMARY KEY,status TEXT,source TEXT); INSERT INTO caregiver VALUES('fixture','active','customer_test_synthetic_fixture');" +
      readFileSync(new URL('../schema/candidates/private_journal.sql', import.meta.url), 'utf8'),
  );
  const db = {
    prepare(query) {
      return {
        bind(...args) {
          return {
            first: async () =>
              sql
                .prepare(query)
                .get(...args.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x) : x))),
          };
        },
      };
    },
  };
  const origin = 'https://journal.invalid',
    cookie = 'fictional-session';
  const session = { caregiverId: 'fixture', expiresAtMs: Date.now() + 60000 };
  assert.ok(await journalSessionTransition(db, cookie, session, 'issue'));
  async function call(vault, method, suffix = '', revision) {
    const headers = new Headers({
      Cookie: 'portal_session=' + cookie,
      Origin: origin,
      'Content-Type': 'application/json',
    });
    const url = origin + '/api/portal/journal' + suffix;
    headers.set(
      'X-Journal-Session',
      await supportSessionProof(new Request(url, { headers }), 'owner', 'fixture', journalScope),
    );
    if (revision) headers.set('If-Match', '"' + revision + '"');
    const request = new Request(url, {
      headers,
      method,
      body: method === 'GET' ? undefined : JSON.stringify(text),
    });
    const result = await privateJournal(request, {
      db,
      origin,
      readOwnerSession: async () => session,
      vault,
    });
    const data = await result.json();
    if (result.status !== 200) assert.ok(!JSON.stringify(data).includes(text));
    if (result.status === 503) assert.deepEqual(data, { error: 'unavailable' });
    return { status: result.status, data };
  }
  return { sql, call };
}

test('real handler with injected vault: failures expose no text or plaintext writes', async (t) => {
  const { sql, call } = await journal(t);
  const { old, current, both } = await fixture(),
    missing = reviewVault(1, new Map());
  const row = () => sql.prepare('SELECT sealed,revision FROM private_journal_entry').get();
  assert.equal((await call(missing, 'POST')).status, 503);
  assert.equal(row(), undefined);
  const create = await call(old, 'POST');
  assert.equal(create.status, 201);
  const path = '/' + create.data.id,
    before = row();
  assert.ok(!Buffer.from(before.sealed).includes(text));
  assert.equal((await call(current, 'GET', path)).status, 503);
  assert.equal((await call(missing, 'PUT', path, 1)).status, 503);
  assert.deepEqual(row(), before);
  assert.equal((await call(both, 'GET', path)).data.text, text);
  assert.equal((await call(both, 'PUT', path, 1)).status, 200);
  assert.equal(row().revision, 2);
  assert.equal((await call(current, 'GET', path)).data.text, text);
  assert.equal((await call(old, 'GET', path)).status, 503);
});

test('persisted rotation advances once and the owner can read with the current key alone', async (t) => {
  const { sql, call } = await journal(t);
  const { old, current, both } = await fixture();
  const { id } = (await call(old, 'POST')).data;
  const path = '/' + id;
  const identity = ['fixture', id, 1];
  assert.equal(await both.rotateEntry(sql, ['other', id, 1]), 0);
  assert.equal(await both.rotateEntry(sql, ['fixture', crypto.randomUUID(), 1]), 0);
  assert.equal(await both.rotateEntry(sql, identity), 1);
  assert.equal(await both.rotateEntry(sql, identity), 0);
  const result = await call(current, 'GET', path);
  assert.equal(result.status, 200);
  assert.equal(result.data.text, text);
  assert.equal((await call(old, 'GET', path)).status, 503);
  const pending = both.rotateEntry(sql, ['fixture', id, 2]);
  sql.prepare(
    "UPDATE private_journal_entry SET revision=3,sealed=NULL,deleted_at='deleted' WHERE id=?",
  ).run(id);
  assert.equal(await pending, 0);
  assert.equal(await both.rotateEntry(sql, ['fixture', id, 3]), 0);
  assert.equal((await call(current, 'GET', path)).status, 404);
});

test('an intervening edit wins over pending rotation', async (t) => {
  const { sql, call } = await journal(t);
  const { old, both } = await fixture();
  const { id } = (await call(old, 'POST')).data;
  const edited = await old.seal(plain, ['fixture', id, 2]);
  const pending = both.rotateEntry(sql, ['fixture', id, 1]);
  sql.prepare('UPDATE private_journal_entry SET revision=2,sealed=? WHERE id=?').run(edited, id);
  assert.equal(await pending, 0);
  assert.deepEqual(sql.prepare('SELECT sealed FROM private_journal_entry').get().sealed, edited);
});

test('unexpected readback rolls back rotation without closing the caller transaction', async (t) => {
  const { sql, call } = await journal(t);
  const { old, both } = await fixture();
  const { id } = (await call(old, 'POST')).data;
  const row = () => sql.prepare('SELECT revision,sealed FROM private_journal_entry').get();
  const before = row();
  sql.exec(`BEGIN;
    CREATE TEMP TRIGGER bad_readback AFTER UPDATE ON private_journal_entry
    BEGIN
      DELETE FROM private_journal_entry WHERE id=NEW.id;
      INSERT INTO private_journal_entry(id,caregiver_id,revision,sealed)
        VALUES(NEW.id,NEW.caregiver_id,NEW.revision,OLD.sealed);
    END;`);
  await refused(both.rotateEntry(sql, ['fixture', id, 1]));
  assert.deepEqual(row(), before);
  sql.exec('ROLLBACK');
  assert.equal((await call(old, 'GET', '/' + id)).data.text, text);
});
