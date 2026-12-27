import { auth } from '@/lib/auth';
import { completeMalLink } from '@/lib/mal';
import { malRedirectUri, MAL_COOKIE, publicUrl } from '@/lib/mal-oauth';
import { NextRequest, NextResponse } from 'next/server';

// MAL sends the user back here with ?code&state after they approve.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.redirect(publicUrl(req, '/login'));

  let saved: { state?: string; verifier?: string; ret?: string; uid?: string } = {};
  try { saved = JSON.parse(req.cookies.get(MAL_COOKIE)?.value ?? '{}'); } catch { /* treated as missing */ }
  const ret = saved.ret && saved.ret.startsWith('/') && !saved.ret.startsWith('//') ? saved.ret : '/profile';
  const done = (result: string) => {
    const res = NextResponse.redirect(publicUrl(req, `${ret}${ret.includes('?') ? '&' : '?'}mal=${result}`));
    res.cookies.delete({ name: MAL_COOKIE, path: '/api/mal' });
    return res;
  };

  const { searchParams } = req.nextUrl;
  const code = searchParams.get('code');
  if (searchParams.get('error')) return done('denied');
  if (!code || !saved.verifier || !saved.state || saved.state !== searchParams.get('state') || saved.uid !== session.user.id) {
    return done('failed');
  }
  try {
    await completeMalLink(Number(session.user.id), code, saved.verifier, malRedirectUri(req));
    return done('connected');
  } catch (e) {
    console.warn('[mal] link failed', e);
    return done('failed');
  }
}
