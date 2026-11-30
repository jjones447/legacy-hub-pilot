// Only the private dev build bundles this entry point. pages.mjs and its route
// table are compiled from the pinned commit in the disposable source snapshot.
import pages from './pages.mjs';
import publicPaths from './public-paths.json';
import { publicDatabase } from './dev-review-data.mjs';
import { onRequest as middleware } from '../functions/_middleware.js';

const staticPaths = new Set(publicPaths);
const healthPath = '/api/health';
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
