// Staging-only daily purge Worker for stale email list sign-ups (legacy-caregiver-hub #158, SEC2
// condition 3 on legacy-hub-pilot #417). Inert: real schema over node:sqlite, no Cloudflare, no
// network, no hosted database. All addresses are fictional (example.invalid).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, {
  runPendingPurge, refusalReason, logLine, MAX_BATCHES, STAGING_DATABASE_NAME, PRODUCTION_DATABASE_NAME,
} from '../workers/newsletter-purge-staging/src/index.mjs';
import { PENDING_RETENTION_DAYS, PURGE_BATCH } from '../functions/_lib/newsletter-optin.mjs';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const SCHEMA_1 = read('schema/0001_init.sql');
const SCHEMA_20 = read('schema/0020_email_subscriber.sql');
const SCHEMA_23 = read('schema/candidates/0023_email_subscriber_pending.sql');
const TOML = read('workers/newsletter-purge-staging/wrangler.toml');
const SOURCE = read('workers/newsletter-purge-staging/src/index.mjs');
const ROOT_TOML = read('wrangler.toml');
const STAGING_ID = '42be536c-e354-44c7-b246-2dcac18d8ac6';
const PRODUCTION_ID = '3c06c3cb-e1a6-426c-ad85-0b8c94616ed2';

function d1(db) {
  const wrap = (sql, params) => ({
    async first() { return db.prepare(sql).get(...params) ?? null; },
    async run() { const r = db.prepare(sql).run(...params); return { success: true, meta: { changes: r.changes } }; },
    async all() { return { results: db.prepare(sql).all(...params) }; },
  });
  const binding = {
    prepared: 0,
    prepare(sql) { binding.prepared++; return { bind: (...p) => wrap(sql, p), ...wrap(sql, []) }; },
  };
  return binding;
}

let raw;
let db;
let logs;
const realLog = console.log;
const realError = console.error;
const DAY = 24 * 3600 * 1000;
const sqlAt = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const STAGING = (extra = {}) => ({ LEGACY_DB: db, ENVIRONMENT: 'staging', PURGE_DATABASE_NAME: 'legacy-hub-db-staging', ...extra });

beforeEach(() => {
  raw = new DatabaseSync(':memory:');
  raw.exec(SCHEMA_1);
  raw.exec(SCHEMA_20);
  raw.exec(SCHEMA_23);
  db = d1(raw);
  logs = [];
  console.log = (...args) => { logs.push(['log', args.map(String).join(' ')]); };
  console.error = (...args) => { logs.push(['error', args.map(String).join(' ')]); };
});
afterEach(() => {
  console.log = realLog;
  console.error = realError;
});

function seedPending(id, expiresAt) {
  raw.prepare(`INSERT INTO email_subscriber_pending (id, email, source, external_ref, consent_text, confirm_token_hash, expires_at, last_sent_at)
    VALUES (?, ?, 'seed', ?, 'c', ?, ?, '2026-01-01 00:00:00')`).run(id, `${id}@example.invalid`, id, id.padEnd(64, '0'), expiresAt);
}
const left = () => raw.prepare(`SELECT id FROM email_subscriber_pending ORDER BY id`).all().map((r) => r.id);
const count = () => raw.prepare(`SELECT COUNT(*) AS n FROM email_subscriber_pending`).get().n;

test('deletes only rows more than 7 days past expiry; keeps expired-within-bound and live rows', async () => {
  const now = Date.now();
  seedPending('past_bound', sqlAt(now - 8 * DAY));
  seedPending('just_past_bound', sqlAt(now - PENDING_RETENTION_DAYS * DAY - 60 * 1000));
  seedPending('inside_bound', sqlAt(now - PENDING_RETENTION_DAYS * DAY + 3600 * 1000));
  seedPending('just_expired', sqlAt(now - DAY));
  seedPending('live', sqlAt(now + DAY));
  const result = await runPendingPurge(STAGING(), { now });
  assert.deepEqual(result, { ran: true, deleted: 2, batches: 1, capped: false });
  assert.deepEqual(left(), ['inside_bound', 'just_expired', 'live']);
  // Subscribers and the audit log are never touched; purged rows leave no audit.
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM audit_log`).get().n, 0);
  // Nothing left past the bound: a second run is a no-op.
  assert.deepEqual(await runPendingPurge(STAGING(), { now }), { ran: true, deleted: 0, batches: 1, capped: false });
});

test('loops batch by batch and stops at the cap (10 x 100); the next run continues', async () => {
  assert.equal(MAX_BATCHES, 10);
  assert.equal(PURGE_BATCH, 100);
  const now = Date.now();
  const backlog = MAX_BATCHES * PURGE_BATCH + 50;
  for (let i = 0; i < backlog; i++) seedPending(`stale_${String(i).padStart(4, '0')}`, sqlAt(now - 30 * DAY));
  seedPending('live', sqlAt(now + DAY));
  assert.deepEqual(await runPendingPurge(STAGING(), { now }), { ran: true, deleted: 1000, batches: 10, capped: true });
  assert.equal(count(), 51);
  assert.deepEqual(await runPendingPurge(STAGING(), { now }), { ran: true, deleted: 50, batches: 1, capped: false });
  assert.deepEqual(left(), ['live']);
  // An exact multiple of the batch size needs one extra, empty batch to know it is done.
  for (let i = 0; i < 2 * PURGE_BATCH; i++) seedPending(`again_${String(i).padStart(4, '0')}`, sqlAt(now - 30 * DAY));
  assert.deepEqual(await runPendingPurge(STAGING(), { now }), { ran: true, deleted: 200, batches: 3, capped: false });
  // A smaller cap is honoured too.
  for (let i = 0; i < 3 * PURGE_BATCH; i++) seedPending(`more_${String(i).padStart(4, '0')}`, sqlAt(now - 30 * DAY));
  assert.deepEqual(await runPendingPurge(STAGING(), { now, maxBatches: 2 }), { ran: true, deleted: 200, batches: 2, capped: true });
});

test('refuses production, the production database and anything not clearly staging, without touching the database', async () => {
  const now = Date.now();
  seedPending('past_bound', sqlAt(now - 30 * DAY));
  const cases = [
    [{ ENVIRONMENT: 'production' }, 'production_environment'],
    [{ ENVIRONMENT: ' Production ' }, 'production_environment'],
    [{ ENVIRONMENT: 'production', PURGE_DATABASE_NAME: 'legacy-hub-db' }, 'production_environment'],
    [{ PURGE_DATABASE_NAME: 'legacy-hub-db' }, 'production_database'],
    [{ PURGE_DATABASE_NAME: 'LEGACY-HUB-DB' }, 'production_database'],
    [{ ENVIRONMENT: undefined }, 'environment_not_staging'],
    [{ ENVIRONMENT: '' }, 'environment_not_staging'],
    [{ ENVIRONMENT: 'development' }, 'environment_not_staging'],
    [{ ENVIRONMENT: 'prod' }, 'environment_not_staging'],
    [{ PURGE_DATABASE_NAME: undefined }, 'database_not_staging'],
    [{ PURGE_DATABASE_NAME: 'legacy-hub-db-staging-old' }, 'database_not_staging'],
    [{ LEGACY_DB: undefined }, 'no_database_binding'],
  ];
  for (const [extra, reason] of cases) {
    const env = STAGING(extra);
    assert.equal(refusalReason(env), reason, JSON.stringify(extra));
    assert.deepEqual(await runPendingPurge(env, { now }), { ran: false, reason, deleted: 0, batches: 0 });
  }
  assert.equal(db.prepared, 0, 'no statement was even prepared');
  assert.deepEqual(left(), ['past_bound']);
  assert.equal(refusalReason(STAGING()), null);
  assert.equal(refusalReason(STAGING({ ENVIRONMENT: 'preview' })), null, 'the Pages staging name is accepted too');
  assert.equal(STAGING_DATABASE_NAME, 'legacy-hub-db-staging');
  assert.equal(PRODUCTION_DATABASE_NAME, 'legacy-hub-db');
});

test('scheduled run: waits on the purge, logs counts only, and a refusal or failure is logged without data', async () => {
  const now = Date.now();
  seedPending('stale.reader', sqlAt(now - 30 * DAY));
  const fire = async (env) => {
    const waits = [];
    await worker.scheduled({ cron: '30 4 * * *', scheduledTime: now }, env, { waitUntil: (p) => waits.push(p) });
    assert.equal(waits.length, 1, 'work is handed to waitUntil');
    await Promise.all(waits);
  };
  await fire(STAGING());
  assert.deepEqual(logs, [['log', 'newsletter-purge {"ran":true,"deleted":1,"batches":1,"capped":false}']]);
  logs = [];
  await fire(STAGING({ ENVIRONMENT: 'production' }));
  assert.deepEqual(logs, [['error', 'newsletter-purge {"ran":false,"reason":"production_environment","deleted":0,"batches":0}']]);
  // Candidate 0023 not applied: the run fails closed, never throws, and logs the error class only.
  logs = [];
  const bare = new DatabaseSync(':memory:');
  bare.exec(SCHEMA_1);
  db = d1(bare);
  await fire(STAGING());
  assert.deepEqual(logs, [['error', 'newsletter-purge {"ran":true,"reason":"purge_failed","error":"Error","deleted":0,"batches":0}']]);
  assert.equal(logLine({ ran: true, deleted: 3, batches: 1, capped: false }), 'newsletter-purge {"ran":true,"deleted":3,"batches":1,"capped":false}');
  for (const [, line] of logs) assert.doesNotMatch(line, /@|stale\.reader|pend_|[0-9a-f]{32}/);
});

test('has no public address: fetch answers 404', async () => {
  const res = await worker.fetch(new Request('https://example.invalid/'), STAGING(), {});
  assert.equal(res.status, 404);
});

test('reuses the request-path purge instead of its own DELETE', () => {
  assert.match(SOURCE, /import \{ purgeStalePending, PURGE_BATCH \} from '\.\.\/\.\.\/\.\.\/functions\/_lib\/newsletter-optin\.mjs';/);
  const code = SOURCE.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /DELETE|\.prepare\(|\.batch\(|\.exec\(/, 'no SQL of its own');
});

test('wrangler.toml binds only the staging database, with a daily cron and no public URL or secret', () => {
  const blocks = [...TOML.matchAll(/\[\[d1_databases\]\]\s*\nbinding = "([^"]+)"\s*\ndatabase_name = "([^"]+)"\s*\ndatabase_id = "([^"]+)"/g)];
  assert.equal(blocks.length, 1, 'exactly one D1 binding');
  assert.equal((TOML.match(/d1_databases/g) || []).length, 1, 'no other D1 or env-specific binding');
  const [, binding, name, id] = blocks[0];
  assert.equal(binding, 'LEGACY_DB');
  assert.equal(name, 'legacy-hub-db-staging');
  assert.equal(id, STAGING_ID);
  // The same staging database the Pages preview environment uses.
  assert.ok(ROOT_TOML.includes(`database_name = "legacy-hub-db-staging"\ndatabase_id = "${STAGING_ID}"`));
  assert.ok(!TOML.includes(PRODUCTION_ID), 'never the production database id');
  assert.doesNotMatch(TOML, /database_name = "legacy-hub-db"/);
  assert.doesNotMatch(TOML, /^\[env\./m, 'no environment that could rebind the database');
  // The runtime guard's declared name matches the binding.
  assert.match(TOML, /\[vars\]\s*\nENVIRONMENT = "staging"\s*\nPURGE_DATABASE_NAME = "legacy-hub-db-staging"/);
  assert.equal(refusalReason({ LEGACY_DB: db, ENVIRONMENT: 'staging', PURGE_DATABASE_NAME: name }), null);
  // Daily: one cron with a fixed minute and hour.
  assert.deepEqual(TOML.match(/crons = \[([^\]]*)\]/)[1].split(',').map((c) => c.trim()), ['"30 4 * * *"']);
  assert.match(TOML, /^workers_dev = false$/m);
  assert.match(TOML, /^preview_urls = false$/m);
  assert.match(TOML, /^name = "legacy-hub-newsletter-purge-staging"$/m);
  assert.match(TOML, /^main = "src\/index\.mjs"$/m);
  assert.doesNotMatch(TOML, /KEY|SECRET|TOKEN|re_[A-Za-z0-9]|whsec_/);
});
