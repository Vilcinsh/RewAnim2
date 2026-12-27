import type { NextRequest } from 'next/server';

export const MAL_COOKIE = 'mal_oauth';

const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(:\d+)?$/i;

/**
 * The address the browser actually used for this request. Behind nginx the
 * app itself listens on localhost, so `req.url` / `req.nextUrl` are internal;
 * the proxy's X-Forwarded-Host (or the Host header it passes through) isn't.
 */
function browserOrigin(req: NextRequest): { origin: string; local: boolean } | null {
  const host = (req.headers.get('x-forwarded-host') ?? req.headers.get('host'))?.split(',')[0]?.trim();
  if (!host) return null;
  const local = LOCAL_HOST.test(host);
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || (local ? 'http' : 'https');
  return { origin: `${proto}://${host}`, local };
}

/** The site's public origin, never a localhost one unless we really are on localhost. */
function siteOrigin(req: NextRequest): string {
  const seen = browserOrigin(req);
  // A real domain in the request beats any configured URL — a NEXTAUTH_URL
  // copied over from a dev .env (http://localhost:8002) sent people there.
  if (seen && !seen.local) return seen.origin;
  const configured = process.env.NEXTAUTH_URL || process.env.AUTH_URL;
  return (configured || seen?.origin || req.nextUrl.origin).replace(/\/+$/, '');
}

/** The callback URL registered with the MAL app — must match it exactly. MAL_REDIRECT_URI wins if set. */
export function malRedirectUri(req: NextRequest): string {
  return process.env.MAL_REDIRECT_URI || `${siteOrigin(req)}/api/mal/callback`;
}

/** Absolute URL on the public site, for redirecting the browser after the MAL round trip. */
export function publicUrl(req: NextRequest, path: string): URL {
  const explicit = process.env.MAL_REDIRECT_URI;
  const base = explicit && !LOCAL_HOST.test(new URL(explicit).host) ? new URL(explicit).origin : siteOrigin(req);
  return new URL(path, base);
}
