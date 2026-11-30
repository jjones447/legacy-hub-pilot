// Only the private dev build bundles this entry point. pages.mjs and its route
// table are compiled from the pinned commit in the disposable source snapshot.
import pages from './pages.mjs';
import publicPaths from './public-paths.json';
import { onRequest as middleware } from '../functions/_middleware.js';

const staticPaths = new Set(publicPaths);
const healthPath = '/api/health';
const readQueries = new Set([
  "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'",
  "SELECT id, data FROM content_item WHERE id LIKE 'ps_%' AND status = 'published'",
  "SELECT id, photo_key FROM event WHERE photo_key = ? AND publish_state = 'published' LIMIT 1",
]);

function publicDatabase(db) {
  return {
    prepare(sql) {
      if (!readQueries.has(sql)) throw new Error('Query outside the public dev review');
      // Every permitted statement is a fixed, parameterized read.
      return db.prepare(sql);
    },
  };
}

function unavailable() {
  return new Response('Read-only development preview', {
    status: 403, headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
  });
}

export default {
  async fetch(request, installed, ctx) {
    const url = new URL(request.url);
    const publicRead = (request.method === 'GET' || request.method === 'HEAD') &&
      (staticPaths.has(url.pathname) || url.pathname === healthPath || url.pathname.startsWith('/media/r2/')) &&
      !url.searchParams.has('preview_draft') && !url.searchParams.has('preview_version');
    const access = {
      ENVIRONMENT: 'preview',
      CF_ACCESS_TEAM_DOMAIN: installed.CF_ACCESS_TEAM_DOMAIN,
      CF_ACCESS_AUD: installed.CF_ACCESS_AUD,
    };
    if (!publicRead) {
      // Keep the real Staff JWT check, even when the review rejects the route.
      // Neither staff sign-in bookkeeping nor the downstream handler receives a database.
      return middleware({ request, env: access, data: {}, next: unavailable });
    }
    const env = {
      ...access, ASSETS: installed.ASSETS,
      LEGACY_DB: installed.LEGACY_DB && publicDatabase(installed.LEGACY_DB),
      MEDIA: installed.MEDIA && { get: (key) => installed.MEDIA.get(key) },
    };
    return pages.fetch(request, env, ctx);
  },
};
