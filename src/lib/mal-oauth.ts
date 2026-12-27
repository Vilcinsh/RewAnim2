import type { NextRequest } from 'next/server';

export const MAL_COOKIE = 'mal_oauth';

/**
 * The callback URL registered with the MAL app — must match it exactly.
 * MAL_REDIRECT_URI if set, else the site's public URL (NEXTAUTH_URL), else
 * whatever host this request came in on.
 */
export function malRedirectUri(req: NextRequest): string {
  if (process.env.MAL_REDIRECT_URI) return process.env.MAL_REDIRECT_URI;
  const base = (process.env.NEXTAUTH_URL || process.env.AUTH_URL || req.nextUrl.origin).replace(/\/+$/, '');
  return `${base}/api/mal/callback`;
}
