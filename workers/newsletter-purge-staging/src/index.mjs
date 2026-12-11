// Daily purge of stale email list sign-ups, STAGING ONLY (legacy-caregiver-hub #158; SEC2
// condition 3 on legacy-hub-pilot #417: no pending row outlives expires_at + 7 days, even with no
// sign-up or confirm traffic at all).
//
// It reuses purgeStalePending, the same bounded DELETE the request path runs, and repeats it until
// a batch comes back short or MAX_BATCHES batches have run (at most MAX_BATCHES x PURGE_BATCH rows
// a day). Rows between expiry and expiry + 7 days are kept, exactly as on the request path.
//
// Guard: it refuses to touch the database unless ENVIRONMENT is an allowed staging value AND
// PURGE_DATABASE_NAME names the staging database. A production ENVIRONMENT, the production database
// name, or anything unset or unexpected refuses (fail closed). wrangler.toml binds LEGACY_DB to
// legacy-hub-db-staging and a test keeps PURGE_DATABASE_NAME equal to that database_name.
//
// Logs are counts only: never an address, id, token or hash.

import { purgeStalePending, PURGE_BATCH } from '../../../functions/_lib/newsletter-optin.mjs';

export const MAX_BATCHES = 10;
export const ALLOWED_ENVIRONMENTS = Object.freeze(['staging', 'preview']);
export const STAGING_DATABASE_NAME = 'legacy-hub-db-staging';
export const PRODUCTION_DATABASE_NAME = 'legacy-hub-db';

// Returns null when the run may proceed, otherwise a short refusal reason (no values echoed).
export function refusalReason(env) {
  const environment = String(env?.ENVIRONMENT ?? '').trim().toLowerCase();
  const database = String(env?.PURGE_DATABASE_NAME ?? '').trim().toLowerCase();
  if (environment === 'production') return 'production_environment';
  if (database === PRODUCTION_DATABASE_NAME) return 'production_database';
  if (!ALLOWED_ENVIRONMENTS.includes(environment)) return 'environment_not_staging';
  if (database !== STAGING_DATABASE_NAME) return 'database_not_staging';
  if (!env?.LEGACY_DB || typeof env.LEGACY_DB.prepare !== 'function') return 'no_database_binding';
  return null;
}

// One scheduled run. Never throws; the result holds counts and a reason only.
export async function runPendingPurge(env, { now = Date.now(), maxBatches = MAX_BATCHES } = {}) {
  const refused = refusalReason(env);
  if (refused) return { ran: false, reason: refused, deleted: 0, batches: 0 };
  let deleted = 0;
  let batches = 0;
  try {
    while (batches < maxBatches) {
      const removed = await purgeStalePending(env.LEGACY_DB, now);
      batches++;
      deleted += removed;
      if (removed < PURGE_BATCH) return { ran: true, deleted, batches, capped: false };
    }
    // Hit the cap with full batches: more may remain; the next daily run continues.
    return { ran: true, deleted, batches, capped: true };
  } catch (error) {
    return { ran: true, reason: 'purge_failed', error: error instanceof Error ? error.name : typeof error, deleted, batches };
  }
}

export function logLine(result) {
  return 'newsletter-purge ' + JSON.stringify(result);
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runPendingPurge(env).then((result) => {
      if (result.ran && !result.reason) console.log(logLine(result));
      else console.error(logLine(result));
    }));
  },
  async fetch() {
    return new Response('Not found', { status: 404 });
  },
};
