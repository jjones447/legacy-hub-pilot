import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportDatabase } from '../scripts/export-all.mjs';
import {
  privateJournal,
  journalScope,
  journalSessionTransition,
} from '../functions/_lib/private-journal.mjs';
import { supportSessionProof } from '../functions/_lib/support-session-proof.mjs';

const schema = readFileSync(
  new URL('../schema/candidates/private_journal.sql', import.meta.url),
  'utf8',
);
const origin = 'https://portal.invalid';
const base = origin + '/api/portal/journal';
const secretText = 'SYNTHETIC PRIVATE ENTRY';
const utf8 = (value) => new TextEncoder().encode(value);
const aad = (scope) => utf8(JSON.stringify(scope));

// Test key lives only in this test. No production key model or D1 connection.
async function setup(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('CREATE TABLE caregiver(id TEXT PRIMARY KEY,status TEXT NOT NULL,source TEXT);' + schema);
  const expiresAtMs = Date.now() + 600000;
  for (const owner of ['one', 'two']) {
    sql.prepare("INSERT INTO caregiver VALUES(?,'active','customer_test_synthetic_fixture')").run(owner);
  }
  const db = {
    prepare(text) {
      return {
        bind(...values) {
          const args = values.map((value) =>
            value instanceof ArrayBuffer ? new Uint8Array(value) : value,
          );
          const stmt = sql.prepare(text);
          return {
            first: async () => stmt.get(...args),
            all: async () => ({ results: stmt.all(...args) }),
          };
        },
      };
    },
  };
  for (const caregiverId of ['one', 'two']) {
    assert.equal(
      await journalSessionTransition(
        db,
        'fixture-' + caregiverId,
        { caregiverId, expiresAtMs },
        'issue',
      ),
      true,
    );
  }
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  let seals = 0,
    opens = 0;
  const vault = {
    async seal(plain, scope) {
      seals++;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad(scope) },
        key,
        plain,
      );
      return new Uint8Array([...iv, ...new Uint8Array(data)]);
    },
    async open(sealed, scope) {
      opens++;
      return new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: sealed.slice(0, 12),
            additionalData: aad(scope),
          },
          key,
          sealed.slice(12),
        ),
      );
    },
  };
  async function call(method = 'GET', suffix = '', options = {}) {
    const { owner = 'one', body, headers = {}, revision, session = {}, adapter = vault } = options;
    const cookie = 'portal_session=fixture-' + owner;
    const proof = await supportSessionProof(
      new Request(base, { headers: { Cookie: cookie } }),
      'owner',
      owner,
      journalScope,
    );
    const request = new Request(base + suffix, {
      method,
      body: options.raw ?? JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        Origin: origin,
        'X-Journal-Session': proof,
        ...(revision ? { 'If-Match': '"' + revision + '"' } : {}),
        ...headers,
      },
    });
    const response = await privateJournal(request, {
      origin,
      db,
      vault: adapter,
      readOwnerSession: async () => ({ caregiverId: owner, expiresAtMs, ...session }),
    });
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    const data = await response.json();
    if (response.status >= 400) assert.deepEqual(data, { error: 'unavailable' });
    return { status: response.status, data };
  }
  async function create(body = secretText, owner = 'one') {
    const result = await call('POST', '', { body, owner });
    assert.equal(result.status, 201);
    assert.equal(result.data.revision, 1);
    assert.deepEqual(Object.keys(result.data).sort(), [
      'created_at',
      'id',
      'revision',
      'updated_at',
    ]);
    return '/' + result.data.id;
  }
  function revoke() {
    sql.exec("UPDATE private_journal_session SET revoked_ms=1 WHERE caregiver_id='one'");
  }
  return { sql, call, create, vault, revoke, db, expiresAtMs, counters: () => [seals, opens] };
}

test('owner-only lifecycle, no plaintext in storage or list, stale edits fail', async (t) => {
  const { sql, call, create } = await setup(t);
  const path = await create();
  const row = sql.prepare('SELECT * FROM private_journal_entry').get();
  assert.ok(!Buffer.from(row.sealed).includes(secretText));
  const list = (await call()).data;
  assert.equal(list.entries.length, 1);
  assert.deepEqual(Object.keys(list.entries[0]).sort(), [
    'created_at',
    'id',
    'revision',
    'updated_at',
  ]);
  assert.equal((await call('GET', path)).data.text, secretText);
  const edited = await call('PUT', path, { revision: 1, body: 'new' });
  assert.equal(edited.data.revision, 2);
  assert.equal((await call('GET', path)).data.text, 'new');
  assert.equal((await call('PUT', path, { revision: 1, body: 'stale' })).status, 404);
  assert.equal((await call('DELETE', path, { revision: 1 })).status, 404);
  assert.equal((await call('DELETE', path, { revision: 2 })).status, 200);
  assert.equal((await call('GET', path)).status, 404);
  assert.equal((await call('PUT', path, { revision: 3, body: 'late' })).status, 404);
  assert.deepEqual((await call()).data.entries, []);
  const removed = sql.prepare('SELECT sealed,deleted_at FROM private_journal_entry').get();
  assert.equal(removed.sealed, null);
  assert.ok(removed.deleted_at);
  assert.throws(() => sql.exec('UPDATE private_journal_entry SET revision=revision+1'));
});

test('foreign owner cannot enumerate, open, update, or delete', async (t) => {
  const { call, create, counters } = await setup(t);
  const path = await create();
  const other = { owner: 'two' };
  assert.deepEqual((await call('GET', '', other)).data.entries, []);
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const args = { ...other, revision: 1, body: method === 'PUT' ? 'other' : undefined };
    const response = await call(method, path, args);
    assert.equal(response.status, 404);
    assert.deepEqual(response, await call(method, '/' + crypto.randomUUID(), args));
  }
  assert.deepEqual(counters(), [1, 0]);
  assert.equal((await call('GET', path)).data.text, secretText);
});

for (const change of [
  { session: { role: 'staff' } },
  { session: { role: 'admin' } },
  { session: { caregiverId: 'two' } },
  { session: { expiresAtMs: 1 } },
  { session: { expiresAtMs: Date.now() + 9999999 } },
  { headers: { Cookie: '' } },
  { headers: { Cookie: 'portal_session=fixture-one; portal_session=fixture-one' } },
  { headers: { Cookie: 'portal_session=fixture-two' } },
  { headers: { 'X-Journal-Session': '' } },
  { headers: { Origin: 'https://other.invalid' } },
  { headers: { 'Sec-Fetch-Site': 'cross-site' } },
].entries())
  test('invalid owner/session/origin ' + change[0], async (t) => {
    const { call, create, counters } = await setup(t);
    const path = await create();
    for (const [method, suffix] of [
      ['GET', ''],
      ['GET', path],
      ['POST', ''],
      ['PUT', path],
      ['DELETE', path],
    ]) {
      const result = await call(method, suffix, {
        ...change[1],
        body: ['PUT', 'POST'].includes(method) ? 'text' : undefined,
        revision: method === 'PUT' || method === 'DELETE' ? 1 : undefined,
      });
      assert.ok([401, 403].includes(result.status));
    }
    assert.deepEqual(counters(), [1, 0]);
  });

for (const status of ['inactive', 'archived'])
  test(status + ' owner denied', async (t) => {
    const { sql, call, create } = await setup(t);
    const path = await create();
    sql.prepare('UPDATE caregiver SET status=?').run(status);
    assert.equal((await call()).status, 401);
    assert.equal((await call('GET', path)).status, 401);
    assert.equal((await call('POST', '', { body: 'text' })).status, 401);
  });

test('revocation during seal prevents insert', async (t) => {
  const { vault, call, revoke, sql } = await setup(t);
  const adapter = {
    seal(...args) {
      revoke();
      return vault.seal(...args);
    },
  };
  assert.equal((await call('POST', '', { body: secretText, adapter })).status, 401);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM private_journal_entry').get().n, 0);
});

for (const change of ['logout', 'edit', 'delete'])
  test('fence read during ' + change, async (t) => {
    const { vault, call, create, revoke } = await setup(t);
    const path = await create();
    let changed = false;
    const adapter = {
      async open(...args) {
        const bytes = await vault.open(...args);
        if (change === 'logout') revoke();
        else if (change === 'edit') await call('PUT', path, { body: 'replacement', revision: 1 });
        else await call('DELETE', path, { revision: 1 });
        changed = true;
        return bytes;
      },
    };
    assert.equal((await call('GET', path, { adapter })).status, 404);
    assert.ok(changed);
  });

test('concurrent edits have exactly one winner', async (t) => {
  const { call, create } = await setup(t);
  const path = await create();
  const results = await Promise.all(
    ['first', 'second'].map((body) => call('PUT', path, { revision: 1, body })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 404]);
  assert.equal((await call('GET', path)).data.revision, 2);
});

test('bounded UTF-8 stream, no extra fields or actor payload', async (t) => {
  const { call, create } = await setup(t);
  await create('é'.repeat(4096));
  for (const body of ['é'.repeat(4097), ' ', new Uint8Array([255])])
    assert.equal((await call('POST', '', { body })).status, 400);
  assert.equal((await call('POST', '', { raw: '{"owner":"two"}' })).status, 400);
  assert.equal(
    (await call('POST', '', { body: 'x', headers: { 'Content-Length': '99999' } })).status,
    400,
  );
});

test('strict route, methods, query, revision and session preconditions', async (t) => {
  const { call, create } = await setup(t);
  const path = await create();
  for (const suffix of [
    '/',
    '/search',
    '/share',
    '/export',
    path + '/ai',
    '?owner=two',
    '?before=x',
    path + '?share=true',
  ])
    assert.ok([400, 404].includes((await call('GET', suffix)).status));
  assert.equal((await call('PATCH', path)).status, 405);
  assert.equal((await call('POST', path)).status, 405);
  assert.equal((await call('DELETE', path)).status, 428);
  assert.equal(
    (await call('PUT', path, { body: 'new', headers: { 'If-Match': '*' } })).status,
    428,
  );
  assert.equal((await call('POST', '', { body: 'note', headers: { Origin: '' } })).status, 403);
});

test('bounded metadata pagination, including ties and foreign cursor', async (t) => {
  const { call, create } = await setup(t);
  for (let i = 0; i < 21; i++) await create();
  const foreign = await create('other', 'two');
  const page = (await call()).data;
  assert.equal(page.entries.length, 20);
  const next = (await call('GET', '?before=' + page.next)).data;
  assert.equal(next.entries.length, 1);
  assert.equal(next.next, null);
  assert.equal(new Set([...page.entries, ...next.entries].map((e) => e.id)).size, 21);
  assert.deepEqual((await call('GET', '?before=' + foreign.slice(1))).data.entries, []);
});

test('missing adapter, failure or swapped sealed bytes cannot disclose data', async (t) => {
  const { call, create, sql } = await setup(t);
  const path = await create();
  assert.equal((await call('POST', '', { body: secretText, adapter: null })).status, 503);
  assert.equal(
    (
      await call('GET', path, {
        adapter: {
          open() {
            throw Error(secretText);
          },
        },
      })
    ).status,
    503,
  );
  assert.throws(() =>
    sql.exec("UPDATE private_journal_entry SET caregiver_id='two', revision=revision+1"),
  );
  sql.exec('UPDATE private_journal_entry SET sealed=randomblob(64),revision=revision+1');
  assert.equal((await call('GET', path)).status, 503);
});

test('revocation fences reissuance, including delayed enrollment', async (t) => {
  const { db, call, expiresAtMs } = await setup(t);
  const session = { caregiverId: 'one', expiresAtMs };
  for (const cookie of ['fixture-one', 'late']) {
    assert.equal(await journalSessionTransition(db, cookie, session, 'revoke'), true);
    assert.equal(await journalSessionTransition(db, cookie, session, 'revoke'), true);
    assert.equal(await journalSessionTransition(db, cookie, session, 'issue'), false);
  }
  assert.equal((await call()).status, 401);
});

test('bounded JSON reader refuses malformed, unknown and extra fields', async (t) => {
  const { call, counters } = await setup(t);
  for (const raw of [
    '{',
    'null',
    '["entry"]',
    '{"text":"x","shared":true}',
    new Uint8Array([255]),
    JSON.stringify('x'.repeat(18000)),
    JSON.stringify(String.fromCharCode(0xd800)),
  ]) {
    assert.equal((await call('POST', '', { raw })).status, 400);
  }
  assert.equal(
    (await call('POST', '', { body: 'note', headers: { 'Content-Type': 'text/plain' } })).status,
    400,
  );
  assert.deepEqual(counters(), [0, 0]);
});

test('delete or revoke during edit prevents stale write', async (t) => {
  const { vault, call, create, revoke, sql } = await setup(t);
  const path = await create();
  const adapter = {
    async seal(...args) {
      await call('DELETE', path, { revision: 1 });
      return vault.seal(...args);
    },
  };
  assert.equal(
    (await call('PUT', path, { body: 'replacement', revision: 1, adapter })).status,
    404,
  );
  const next = await create();
  const revoking = {
    async seal(...args) {
      revoke();
      return vault.seal(...args);
    },
  };
  assert.equal(
    (await call('PUT', next, { body: 'replacement', revision: 1, adapter: revoking })).status,
    404,
  );
  assert.equal(
    sql.prepare('SELECT revision FROM private_journal_entry WHERE id=?').get(next.slice(1))
      .revision,
    1,
  );
});

test('reactivation does not recreate old session authority', async (t) => {
  const { sql, call, create } = await setup(t);
  const path = await create();
  sql.exec("UPDATE caregiver SET status='inactive'; UPDATE caregiver SET status='active'");
  assert.equal((await call('GET', path)).status, 401);
});

test('identity adapter cannot store plaintext', async (t) => {
  const { sql, call } = await setup(t);
  const adapter = { seal: async (plain) => plain };
  assert.equal((await call('POST', '', { body: secretText, adapter })).status, 503);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM private_journal_entry').get().n, 0);
});

// Slice 2. Use separate, concurrently eligible accounts with actual entries.
for (const owner of ['one', 'two']) {
  const other = owner === 'one' ? 'two' : 'one';
  test(owner + ' cannot use another owner’s proofs, cursors or version history', async (t) => {
    const { create, call, counters } = await setup(t);
    const victim = await create(secretText, other);
    const mine = await create('mine', owner);
    const edit = await call('PUT', victim, { owner: other, revision: 1, body: 'revised' });
    assert.equal(edit.status, 200);
    const proof = await supportSessionProof(
      new Request(base, { headers: { Cookie: 'portal_session=fixture-' + other } }),
      'owner', other, journalScope,
    );
    assert.equal((await call('GET', victim, { owner, headers: { 'X-Journal-Session': proof } })).status, 403);
    const page = (await call('GET', '', { owner })).data;
    assert.deepEqual(page.entries.map(e => '/' + e.id), [mine]);
    assert.equal(page.next, null);
    assert.deepEqual((await call('GET', '?before=' + victim.slice(1), { owner })).data, { entries: [], next: null });
    for (const revision of [1, 2, 3]) {
      for (const method of ['PUT', 'DELETE']) {
        const opts = { owner, revision, body: method === 'PUT' ? 'overwrite' : undefined };
        assert.equal((await call(method, victim, opts)).status, 404);
      }
    }
    assert.deepEqual(counters(), [3, 0]);
    assert.equal((await call('GET', victim, { owner: other })).data.text, 'revised');
    assert.equal((await call('GET', mine, { owner })).data.text, 'mine');
  });
}

for (const suffix of ['/export', '/download', '/search', '/usage', '/share', '/staff', '/export.json']) {
  test('no implicit route for ' + suffix, async (t) => {
    const { call, create, counters } = await setup(t);
    const entry = await create();
    for (const owner of ['one', 'two']) {
      for (const path of [suffix, entry + suffix]) {
        assert.equal((await call('GET', path, { owner })).status, 404);
        assert.equal((await call('POST', path, { owner, body: secretText })).status, 404);
      }
    }
    assert.deepEqual(counters(), [1, 0]);
  });
}

test('no expanded projection, caller-selected account or export through query flags', async (t) => {
  const { call, create, counters } = await setup(t);
  const path = await create();
  for (const query of ['?export=1', '?format=csv', '?owner=one', '?include=text', '?q=x',
    '?before=' + path.slice(1) + '&export=true']) {
    for (const suffix of ['', path]) {
      for (const owner of ['one', 'two']) {
        assert.equal((await call('GET', suffix + query, { owner })).status, 400);
      }
    }
  }
  assert.deepEqual(counters(), [1, 0]);
});

test('tied timestamps paginate only live owner metadata, even after cursor deletion', async (t) => {
  const { call, create, sql, counters } = await setup(t);
  const ids = [];
  // Equal timestamps via an insert-only test fixture. Use real sealing for every payload.
  sql.exec(`CREATE TEMP TABLE staging AS SELECT * FROM private_journal_entry WHERE 0`);
  for (let i = 0; i < 23; i++) {
    ids.push((await create()).slice(1));
    await create('other', 'two');
  }
  sql.exec(`INSERT INTO staging SELECT * FROM private_journal_entry;
    DELETE FROM private_journal_entry;
    INSERT INTO private_journal_entry(id,caregiver_id,revision,sealed,created_at)
      SELECT id,caregiver_id,revision,sealed,'2026-01-01T00:00:00.000Z' FROM staging;
    DROP TABLE staging;`);
  ids.sort().reverse();
  const first = (await call()).data;
  assert.deepEqual(first.entries.map(e => e.id), ids.slice(0, 20));
  assert.equal(first.next, ids[19]);
  assert.equal((await call('DELETE', '/' + ids[20], { revision: 1 })).status, 200);
  const tail = (await call('GET', '?before=' + first.next)).data;
  assert.deepEqual(tail.entries.map(e => e.id), ids.slice(21));
  for (const entry of [...first.entries, ...tail.entries]) {
    assert.deepEqual(Object.keys(entry).sort(), ['created_at', 'id', 'revision', 'updated_at']);
  }
  assert.equal((await call('DELETE', '/' + first.next, { revision: 1 })).status, 200);
  // Deletion must not expose the anchor or strand the two older live entries.
  assert.equal((await call('GET', '/' + first.next)).status, 404);
  const foreign = await call('GET', '?before=' + first.next, { owner: 'two' });
  assert.deepEqual(foreign.data, { entries: [], next: null });
  const resumed = (await call('GET', '?before=' + first.next)).data;
  assert.deepEqual(resumed, tail);
  assert.equal(resumed.next, null);
  assert.deepEqual(counters(), [46, 0]);
});

test('parallel deletes remove the current payload once, never another account’s', async (t) => {
  const { call, create, sql } = await setup(t);
  const path = await create();
  const other = await create('survives', 'two');
  const remove = () => call('DELETE', path, { revision: 1 });
  const pair = await Promise.all([remove(), remove()]);
  assert.deepEqual(pair.map(r => r.status).sort(), [200, 404]);
  assert.deepEqual(pair.find(r => r.status === 200).data, { deleted: true });
  const row = sql.prepare('SELECT * FROM private_journal_entry WHERE id=?').get(path.slice(1));
  assert.ok(row.deleted_at);
  assert.equal(row.sealed, null);
  assert.equal(row.revision, 2);
  assert.throws(() => sql.prepare('UPDATE private_journal_entry SET sealed=randomblob(32),deleted_at=NULL,revision=3 WHERE id=?').run(row.id));
  assert.equal((await call('GET', other, { owner: 'two' })).data.text, 'survives');
  assert.deepEqual((await call()).data, { entries: [], next: null });
});

for (const status of ['inactive', 'archived']) {
  test(status + ' fences pending plaintext and deletion without disabling another owner', async (t) => {
    const { call, create, vault, sql } = await setup(t);
    const mine = await create();
    const other = await create('other', 'two');
    const adapter = {
      async open(...args) {
        const bytes = await vault.open(...args);
        sql.prepare("UPDATE caregiver SET status=? WHERE id='one'").run(status);
        return bytes;
      },
    };
    assert.equal((await call('GET', mine, { adapter })).status, 404);
    assert.equal((await call('DELETE', mine, { revision: 1 })).status, 401);
    assert.equal((await call('GET', other, { owner: 'two' })).data.text, 'other');
  });
}

test('shared export excludes journal entries and sessions before and after delete', async (t) => {
  const { call, create, sql, counters } = await setup(t);
  const path = await create();
  const root = mkdtempSync(join(tmpdir(), 'journal-synthetic-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Always inject a local SQLite instance. No Wrangler, network or real backup.
  async function dump(label) {
    const outputDir = join(root, label);
    const result = await exportDatabase({ db: sql, outputDir, schemaDir: root });
    assert.deepEqual(result.tables, { caregiver: 2 });
    assert.deepEqual(readdirSync(outputDir).sort(), ['caregiver.json', 'manifest.json']);
    for (const file of readdirSync(outputDir)) {
      const raw = readFileSync(join(outputDir, file), 'utf8');
      assert.ok(!raw.includes(secretText) && !raw.includes('fixture-one'));
    }
  }
  // Check the actual owner storage as well as absence from shared dumps.
  const entry = () => sql.prepare('SELECT * FROM private_journal_entry').get();
  assert.ok(entry().sealed.byteLength > 16);
  assert.equal(entry().caregiver_id, 'one');
  await dump('before');
  assert.equal((await call('DELETE', path, { revision: 1 })).status, 200);
  assert.equal(entry().sealed, null);
  assert.ok(entry().deleted_at);
  await dump('after');
  assert.deepEqual(counters(), [1, 0]);
});

// #174 L30. Rejected requests must not reach the sealing adapter or mutate a row.
test('Journal rejects scalar, array and object substitutions on create and edit', async t => {
  const {sql, call, create, counters} = await setup(t);
  const path = await create();
  const row = () => sql.prepare('SELECT * FROM private_journal_entry').all();
  const before = row();
  for (const body of [true, false, 0, 1, 1.5, null, ['entry'], {}, {id:1, text:'entry'}]) {
    assert.equal((await call('POST', '', {body})).status, 400);
    assert.equal((await call('PUT', path, {body, revision:1})).status, 400);
  }
  assert.deepEqual(counters(), [1,0]);
  assert.deepEqual(row(), before);
});

test('Journal IDs, cursors and owner identities require the declared types', async t => {
  const {sql, call, counters} = await setup(t);
  for (const id of ['true','false','1','1.5','null','%20','1e0']) {
    assert.equal((await call('GET', '/'+id)).status, 404);
    assert.equal((await call('GET', '?before='+id)).status, 400);
  }
  for (const caregiverId of [true,false,0,1,1.5,['one'],{},null]) {
    assert.equal((await call('POST','',{body:'entry',session:{caregiverId}})).status,401);
  }
  assert.deepEqual(counters(), [0,0]);
  assert.equal(sql.prepare('SELECT count(*) n FROM private_journal_entry').get().n,0);
});

test('Journal update and deletion reject noncanonical revision headers', async t => {
  const {sql, call, create, counters} = await setup(t);
  const path = await create();
  const before = sql.prepare('SELECT * FROM private_journal_entry').get();
  for (const value of ['1','"true"','"0"','"01"','"1.0"','"1.5"','"1e0"','"-1"','"2147483647"','"1", "2"']) {
    const headers = {'If-Match':value};
    assert.equal((await call('PUT', path, {body:'changed',headers})).status,428);
    assert.equal((await call('DELETE', path, {headers})).status,428);
  }
  assert.deepEqual(counters(),[1,0]);
  assert.deepEqual(sql.prepare('SELECT * FROM private_journal_entry').get(),before);
});

test('Journal rejects blank and formatting-only strings and preserves meaningful whitespace', async t => {
  const {call,create,counters} = await setup(t);
  for (const body of ['', ' \t\r\n', '\u00a0\u3000','\u0085','\u200b','\u2060\u200d \ufeff']) {
    assert.equal((await call('POST','',{body})).status,400);
  }
  assert.deepEqual(counters(),[0,0]);
  const body = '  Café 👩‍👧\n';
  const path = await create(body);
  assert.equal((await call('GET',path)).data.text,body);
});

test('Journal independently bounds decoded UTF-8 at 8192 bytes and JSON at 16384', async t => {
  const {call,counters} = await setup(t);
  const body = '🙂'.repeat(2048);
  const json = JSON.stringify(body);
  const limit = json+' '.repeat(16384-Buffer.byteLength(json));
  assert.equal(Buffer.byteLength(body),8192);
  assert.equal(Buffer.byteLength(limit),16384);
  assert.equal((await call('POST','',{body:body+'a'})).status,400);
  assert.equal((await call('POST','',{raw:limit+' ',headers:{'Content-Length':'1'}})).status,400);
  assert.equal((await call('POST','',{raw:'"'+'\\u0061'.repeat(2731)+'"'})).status,400);
  assert.deepEqual(counters(),[0,0]);
  assert.equal((await call('POST','',{raw:limit})).status,201);
  assert.deepEqual(counters(),[1,0]);
});

test('issuance checks synthetic eligibility inside the insert after a prior eligibility read', async t => {
  const {db, sql, expiresAtMs} = await setup(t);
  const session = {caregiverId:'one', expiresAtMs};
  for (const source of ['site_form', null]) {
    sql.prepare("UPDATE caregiver SET source=? WHERE id='one'").run(source);
    assert.equal(await journalSessionTransition(db, 'fresh-' + source, session, 'issue'), false);
  }
  sql.exec("UPDATE caregiver SET source='customer_test_synthetic_fixture' WHERE id='one'");
  assert.equal(await journalSessionTransition(db, 'fresh-eligible', session, 'issue'), true);
});
