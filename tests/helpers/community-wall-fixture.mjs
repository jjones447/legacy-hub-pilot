// Node 22. Offline SQLite only. Never load Staff seeds or call a provider.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {onRequest as portal} from '../../functions/api/portal/community-wall.js';
import {onRequest as staff} from '../../functions/api/staff/community-wall.js';
import {setVerifiedAccessStaffActor} from '../../functions/_lib/agent-confirmation.mjs';
import {cookie} from './caregiver-profile-fixture.mjs';
import {registerWallLogin} from '../../functions/_lib/community-wall-session.mjs';

const origin = 'https://customer-test.legacy-hub-5qo.pages.dev';
const memberPath = '/api/portal/community-wall';
const staffPath = '/api/staff/community-wall';
const mod = 'moderator@example.invalid';
const post = (n = 1) => ({action: 'post', body: 'Fictional message ' + n,
  request_id: 'fictional_request_' + n, guidelines_accepted: true});
const schema = name => readFileSync(new URL('../../schema/' + name, import.meta.url), 'utf8');

function fixture(t) {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  raw.exec('PRAGMA foreign_keys=ON');
  raw.exec(schema('0001_init.sql'));
  raw.exec(schema('0003_grant_award.sql').split('-- Seed')[0]);
  raw.exec(schema('0005_portal_login.sql'));
  raw.exec(schema('0011_staff_member.sql').split('INSERT OR IGNORE')[0]);
  raw.exec(schema('candidates/community_wall.sql'));
  raw.exec(`INSERT INTO caregiver (id,first_name,last_name,status,sanctuary_member) VALUES
    ('cg_a','Robin','Example','active',1), ('cg_b','Finch','Example','active',1),
    ('cg_c','Dove','Example','active',1), ('inactive','Ash','Example','inactive',1),
    ('archived','Oak','Example','archived',1), ('nonmember','Elm','Example','active',0);
    UPDATE caregiver SET source='customer_test_synthetic_fixture';
    INSERT INTO staff_member(email,role) VALUES ('${mod}','staff'), ('other@example.invalid','admin');
    INSERT INTO community_wall_moderator(email,enabled) VALUES ('${mod}',1)`);
  const state = {batches: 0};
  const db = {
    prepare(sql) {
      const bind = (...args) => ({
        sql, args,
        async all() { return {success:true, results:raw.prepare(sql).all(...args)}; },
        async first() { return raw.prepare(sql).get(...args) ?? null; },
        async run() { return {success:true, meta:raw.prepare(sql).run(...args)}; },
      });
      return {...bind(), bind};
    },
    async batch(statements) {
      state.batches++;
      state.beforeBatch?.();
      raw.exec('BEGIN');
      let results;
      try {
        results = statements.map(({sql,args}) => ({
          success: true, results: raw.prepare(sql).all(...args),
        }));
        raw.exec('COMMIT');
      } catch (err) {
        raw.exec('ROLLBACK');
        if (!state.expectFailure) throw new assert.AssertionError({message: err.message});
        throw err;
      }
      if (state.loseAck) throw Error('synthetic lost receipt');
      return results;
    },
  };
  const env = {LEGACY_DB: db, ENVIRONMENT: 'preview', PORTAL_PREVIEW_MAIL_ENABLED: '1',
    PORTAL_COMMUNITY_WALL_ENABLED: '1', PORTAL_TOKEN_SECRET: 'synthetic-profile-signing-key'};
  let nextExpiry = Date.now() + 60000;
  async function session(id = 'cg_a', options = {}) {
    const isStaff = !!options.staff;
    const data = {};
    const headers = new Headers({'Sec-Fetch-Site': 'same-origin', Origin: origin, 'Content-Type': 'application/json'});
    if (isStaff) {
      headers.set('Cf-Access-Jwt-Assertion', 'synthetic-' + id);
      if (!options.unverified) setVerifiedAccessStaffActor(data, id, options.expiry ?? Date.now() + 60000);
    } else {
      const expiry = options.expiry ?? ++nextExpiry;
      const value = options.cookie ?? await cookie(id, expiry);
      headers.set('Cookie', value);
      if (!options.cookie) {
        await registerWallLogin(new Request(origin), env, id, expiry, decodeURIComponent(value.split('=')[1]));
      }
    }
    async function call(input, opts = {}) {
      const method = opts.method ?? (input === undefined ? 'GET' : 'POST');
      const h = new Headers(headers);
      for (const [k, v] of Object.entries(opts.headers || {})) v === null ? h.delete(k) : h.set(k, v);
      const request = new Request((opts.origin ?? origin) + (opts.path ?? (isStaff ? staffPath : memberPath)),
        {method, headers: h, body: opts.raw ?? JSON.stringify(input)});
      const response = await (isStaff ? staff : portal)({request, env, data});
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.match(response.headers.get('X-Robots-Tag'), /noindex/);
      const result = await response.json();
      assert.equal(result.ok, response.ok);
      if (result.proof) headers.set('X-Wall-Session', result.proof);
      return {status: response.status, ...result};
    }
    // Simulate only the browser's origin and verified login. Do not inject
    // the request type or session proof learned by the separate call helper.
    async function fetch(path, options) {
      const h = new Headers(options.headers);
      for (const [key, value] of headers) {
        if (key !== 'content-type' && key !== 'x-wall-session') h.set(key, value);
      }
      const request = new Request(origin + path, {...options, headers:h});
      return (isStaff ? staff : portal)({request, env, data});
    }
    return {call, headers, fetch};
  }
  async function login(id, options) {
    const user = await session(id, options);
    const initial = await user.call();
    assert.equal(initial.status, 200);
    assert.ok(initial.proof);
    return user.call;
  }
  return {raw, env, state, session, login};
}

export {fixture, memberPath, staffPath, mod, post, origin};
