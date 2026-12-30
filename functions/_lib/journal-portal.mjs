// Only trusted offline composition can install a sealing adapter. No secrets,
// service binding, browser option or flag alone may enable persistent storage.
import { TEST_INBOX_ORIGIN } from './portal-test-inbox.mjs';
import { isPreviewMailOptIn } from './email.js';
import { portalSessionValue, supportSessionProof } from './support-session-proof.mjs';
import { journalScope, journalSessionTransition, privateJournal } from './private-journal.mjs';

const adapters = new WeakMap();
export function attachJournalAdapter(db, vault) {
  if (typeof vault?.seal !== 'function' || typeof vault?.open !== 'function' || adapters.has(db))
    throw new TypeError('Journal adapter unavailable');
  adapters.set(db, vault);
  return () => { if (adapters.get(db) === vault) adapters.delete(db); };
}
export const isJournalPath = url => /^\/api\/portal\/journal(?:\/|$)/.test(url.pathname);
const preview = (req, env) => env.ENVIRONMENT === 'preview' && new URL(req.url).origin === TEST_INBOX_ORIGIN;
function enabled(req, env) {
  return preview(req, env) && env.PORTAL_PRIVATE_JOURNAL_ENABLED === '1' &&
    isPreviewMailOptIn(env) && env.ALLOW_DEV_CONSOLE !== '1' && env.PORTAL_RESPITE_QA_ENABLED !== '1' &&
    adapters.has(env.LEGACY_DB);
}
async function fictional(db, id) {
  return db.prepare(`SELECT 1 FROM caregiver WHERE id=? AND status='active'
    AND source='customer_test_synthetic_fixture'`).bind(id).first();
}
export async function enrollJournal(request, env, cookie, session) {
  if (!enabled(request, env) || !(await fictional(env.LEGACY_DB,session.caregiverId))) return;
  if (!await journalSessionTransition(env.LEGACY_DB,cookie,session,'issue'))
    throw Error('Journal enrollment unavailable');
}
export async function closeJournal(request, env, verify) {
  // Feature disablement or withdrawing the vault must not resurrect old sessions.
  if (!preview(request,env)) return;
  const cookie = portalSessionValue(request.headers.get('Cookie'));
  if (!cookie || cookie.split(':').length !== 3) return;
  const db = env.LEGACY_DB;
  if (!enabled(request,env) &&
      !await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='private_journal_session'").first()) return;
  if (!env.PORTAL_TOKEN_SECRET) throw Error('Journal verification unavailable');
  const session = await verify();
  if (session && !await journalSessionTransition(db,cookie,session,'revoke'))
    throw Error('Journal sign-out unavailable');
}
export async function journalProof(request,env,owner) {
  if (!enabled(request,env)) return null;
  const cookie = portalSessionValue(request.headers.get('Cookie'));
  if (cookie.split(':').length !== 3 || !await fictional(env.LEGACY_DB, owner)) return null;
  return supportSessionProof(request,'owner',owner,journalScope);
}
export function journalRoute(request,env,verify) {
  if (!enabled(request,env)) return new Response(null,{status:404,headers:{'Cache-Control':'private, no-store'}});
  return privateJournal(request,{
    origin:TEST_INBOX_ORIGIN,db:env.LEGACY_DB,vault:adapters.get(env.LEGACY_DB),
    readOwnerSession:async () => {
      if (portalSessionValue(request.headers.get('Cookie')).split(':').length !== 3) return null;
      const session = await verify();
      return session && await fictional(env.LEGACY_DB,session.caregiverId) ? session : null;
    },
  });
}
