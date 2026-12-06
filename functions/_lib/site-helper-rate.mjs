export const PUBLIC_GUIDE_LIMITS = Object.freeze({ perIp: 10, daily: 300 });

export function rateConfigured(env) {
  return typeof env.PUBLIC_ASSISTANT_RATE_KEY === 'string'
    && env.PUBLIC_ASSISTANT_RATE_KEY.length >= 32
    && Boolean(env.LEGACY_DB);
}

export async function reserveGuideRequest(env, request, now = new Date(), limits = PUBLIC_GUIDE_LIMITS) {
  // Cloudflare overwrites this header at the public edge. Do not use forwarded-for.
  const ip = request.headers.get('CF-Connecting-IP')?.trim();
  if (!rateConfigured(env) || !ip || !/^[0-9a-f:.]{3,45}$/i.test(ip)) return 503;
  const day = now.toISOString().slice(0, 10);
  try {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode(env.PUBLIC_ASSISTANT_RATE_KEY),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const bytes = await crypto.subtle.sign('HMAC', key, encoder.encode(`${day}:${ip}`));
    const client = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    // One SQLite write atomically checks and increments both counters under concurrent requests.
    const result = await env.LEGACY_DB.prepare(`
      INSERT INTO public_guide_usage (day, bucket, hits)
      SELECT ?, bucket, 1 FROM (SELECT 'global' AS bucket UNION ALL SELECT ?)
      WHERE COALESCE((SELECT hits FROM public_guide_usage WHERE day = ? AND bucket = 'global'), 0) < ?
        AND COALESCE((SELECT hits FROM public_guide_usage WHERE day = ? AND bucket = ?), 0) < ?
      ON CONFLICT(day, bucket) DO UPDATE SET hits = hits + 1
      RETURNING bucket
    `).bind(day, client, day, limits.daily, day, client, limits.perIp).all();
    const admitted = result?.results;
    if (result?.success !== true || !Array.isArray(admitted)) return 503;
    if (admitted.length === 0) return 429;
    return admitted.length === 2 && new Set(admitted.map(row => row.bucket)).size === 2
      && admitted.some(row => row.bucket === 'global') && admitted.some(row => row.bucket === client) ? 200 : 503;
  } catch {
    return 503;
  }
}
