import { auth } from '@/lib/auth';
import { authorizeUrl, malConfigured, newPkce } from '@/lib/mal';
import { malRedirectUri, MAL_COOKIE } from '@/lib/mal-oauth';
import { NextRequest, NextResponse } from 'next/server';

// Start linking a MyAnimeList account: remember a PKCE verifier + state in a
// short-lived cookie, then send the user to MAL's consent page.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.redirect(new URL('/login', req.url));

  const back = req.nextUrl.searchParams.get('return') ?? '/profile';
  const ret = back.startsWith('/') && !back.startsWith('//') ? back : '/profile';
  if (!malConfigured()) return NextResponse.redirect(new URL(`${ret}${ret.includes('?') ? '&' : '?'}mal=unconfigured`, req.url));

  const { verifier, state } = newPkce();
  const redirectUri = malRedirectUri(req);
  const res = NextResponse.redirect(authorizeUrl(state, verifier, redirectUri));
  res.cookies.set(MAL_COOKIE, JSON.stringify({ state, verifier, ret, uid: session.user.id }), {
    httpOnly: true,
    sameSite: 'lax',
    secure: redirectUri.startsWith('https://'),
    path: '/api/mal',
    maxAge: 10 * 60,
  });
  return res;
}
