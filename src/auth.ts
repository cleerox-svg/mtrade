import { Env, User } from './types';
import { signJwt } from './jwt';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';

function getRedirectUri(request: Request): string {
  const url = new URL(request.url);
  return `${url.origin}/auth/callback`;
}

export const OAUTH_STATE_COOKIE = 'mtrade_oauth_state';
const OAUTH_STATE_MAX_AGE_S = 600;

// Scoped to the callback path so the state cookie is only ever sent there.
function stateCookie(value: string, maxAge: number): string {
  return `${OAUTH_STATE_COOKIE}=${value}; Path=/auth/callback; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
const CLEAR_STATE_COOKIE = stateCookie('', 0);

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 256-bit random OAuth state, base64url. */
export function generateOAuthState(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Constant-time string compare (time depends only on the lengths). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** Canonical form for matching and storing emails. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const c = part.trim();
    if (c.startsWith(`${name}=`)) return c.substring(name.length + 1);
  }
  return null;
}

function failure(body: string, status: number, contentType = 'text/plain; charset=utf-8'): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': contentType, 'Set-Cookie': CLEAR_STATE_COOKIE },
  });
}

export function handleGoogleRedirect(request: Request, env: Env): Response {
  const state = generateOAuthState();
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: getRedirectUri(request),
    response_type: 'code',
    scope: 'email profile',
    access_type: 'offline',
    prompt: 'consent',
    state,
  });

  return new Response(null, {
    status: 302,
    headers: {
      Location: `${GOOGLE_AUTH_URL}?${params.toString()}`,
      'Set-Cookie': stateCookie(state, OAUTH_STATE_MAX_AGE_S),
    },
  });
}

export async function handleCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');
  const returnedState = url.searchParams.get('state');
  const expectedState = readCookie(request, OAUTH_STATE_COOKIE);

  // CSRF / login-CSRF guard: the state Google echoes back must match the
  // one we set in this browser. Missing on either side is a rejection.
  if (!returnedState || !expectedState || !timingSafeEqualStr(returnedState, expectedState)) {
    return failure('Authentication failed', 400);
  }

  if (error || !code) {
    return failure('Authentication failed', 400);
  }

  // Exchange code for tokens
  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: getRedirectUri(request),
      grant_type: 'authorization_code',
    }),
  });

  if (!tokenRes.ok) {
    return failure('Failed to exchange authorization code', 500);
  }

  const tokens: { access_token: string } = await tokenRes.json();

  // Fetch user profile
  const profileRes = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });

  if (!profileRes.ok) {
    return failure('Failed to fetch user profile', 500);
  }

  const profile: {
    id: string;
    email?: string;
    name: string;
    picture: string;
    verified_email?: boolean;
    email_verified?: boolean;
  } = await profileRes.json();

  // Only a Google-verified address may match the invite list.
  const verified = profile.verified_email === true || profile.email_verified === true;
  const email = typeof profile.email === 'string' ? normalizeEmail(profile.email) : '';
  if (!verified || !email || !profile.id) {
    return failure(forbiddenPage(), 403, 'text/html; charset=utf-8');
  }

  // Case-insensitive match (served by idx_allowed_emails_email_nocase) so
  // invites stored before emails were normalized still work; an exact
  // lowercase row wins if both spellings exist.
  const allowed = await env.DB.prepare(
    `SELECT email, role FROM allowed_emails WHERE email = ? COLLATE NOCASE
     ORDER BY (email = ?) DESC LIMIT 1`
  ).bind(email, email).first<{ email: string; role: string }>();

  if (!allowed) {
    return failure(forbiddenPage(), 403, 'text/html; charset=utf-8');
  }

  // Upsert user
  const userId = crypto.randomUUID();
  await env.DB.prepare(`
    INSERT INTO users (id, google_id, email, name, avatar_url, role)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(google_id) DO UPDATE SET
      email = excluded.email,
      name = excluded.name,
      avatar_url = excluded.avatar_url,
      role = excluded.role
  `).bind(userId, profile.id, email, profile.name ?? null, profile.picture ?? null, allowed.role).run();

  // Fetch the upserted user to get the actual id
  const user = await env.DB.prepare(
    'SELECT * FROM users WHERE google_id = ?'
  ).bind(profile.id).first<User>();

  if (!user) {
    return failure('Failed to create user', 500);
  }

  // Issue JWT
  const token = await signJwt(
    { sub: user.id, email: user.email, name: user.name, role: user.role },
    env.JWT_SECRET
  );

  const headers = new Headers({ Location: '/app' });
  headers.append('Set-Cookie', `mtrade_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}`);
  headers.append('Set-Cookie', CLEAR_STATE_COOKIE);
  return new Response(null, { status: 302, headers });
}

export function handleLogout(): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: '/',
      'Set-Cookie': 'mtrade_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
    },
  });
}

function forbiddenPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Access Denied — MTRADE</title>
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;900&family=JetBrains+Mono:wght@400&display=swap" rel="stylesheet">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      background: #08080c;
      color: #e0e0e0;
      font-family: 'JetBrains Mono', monospace;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
    }
    .container {
      text-align: center;
      max-width: 480px;
      padding: 2rem;
    }
    h1 {
      font-family: 'Outfit', sans-serif;
      font-weight: 900;
      font-size: 3rem;
      letter-spacing: 5px;
      color: #fb2c5a;
      margin-bottom: 1.5rem;
    }
    .code { font-size: 5rem; color: #fb2c5a; margin-bottom: 1rem; }
    p { font-size: 1rem; line-height: 1.6; color: #888; margin-bottom: 2rem; }
    a {
      color: #fb2c5a;
      text-decoration: none;
      border: 1px solid #fb2c5a;
      padding: 0.75rem 2rem;
      border-radius: 6px;
      transition: all 0.2s;
    }
    a:hover { background: #fb2c5a; color: #08080c; }
  </style>
</head>
<body>
  <div class="container">
    <h1>MTRADE</h1>
    <div class="code">403</div>
    <p>Access restricted — this platform is invite only.</p>
    <a href="/">Back to home</a>
  </div>
</body>
</html>`;
}
