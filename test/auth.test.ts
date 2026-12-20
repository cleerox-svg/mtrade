import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  handleGoogleRedirect,
  handleCallback,
  timingSafeEqualStr,
  normalizeEmail,
  OAUTH_STATE_COOKIE,
} from '../src/auth';
import type { Env } from '../src/types';
import { createTestD1, type TestD1 } from './helpers/d1';

let d1: TestD1;
let env: Env;
const realFetch = globalThis.fetch;
let profile: Record<string, unknown>;

beforeEach(() => {
  d1 = createTestD1();
  d1.db.exec('DELETE FROM allowed_emails');
  d1.db.prepare("INSERT INTO allowed_emails (email, role) VALUES (?, 'user')").run('invited@example.com');
  env = {
    DB: d1.binding,
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csecret',
    JWT_SECRET: 'test-jwt-secret',
  } as Env;
  profile = { id: 'g-1', email: 'invited@example.com', name: 'Inv', picture: '', verified_email: true };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'at' }), { status: 200 });
    }
    if (u.startsWith('https://www.googleapis.com/oauth2/v2/userinfo')) {
      return new Response(JSON.stringify(profile), { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function setCookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

function callback(query: Record<string, string>, cookieState?: string) {
  const url = new URL('https://mtrade.test/auth/callback');
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers: Record<string, string> = {};
  if (cookieState !== undefined) headers.Cookie = `other=1; ${OAUTH_STATE_COOKIE}=${cookieState}`;
  return handleCallback(new Request(url, { headers }), env);
}

test('redirect sets a random state param and a matching HttpOnly Secure Lax cookie', () => {
  const res = handleGoogleRedirect(new Request('https://mtrade.test/auth/google'), env);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('Location')!);
  const state = loc.searchParams.get('state')!;
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);
  const [cookie] = setCookies(res);
  assert.ok(cookie.startsWith(`${OAUTH_STATE_COOKIE}=${state};`));
  for (const attr of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Max-Age=600', 'Path=/auth/callback']) {
    assert.ok(cookie.includes(attr), `missing ${attr}`);
  }
  const again = new URL(handleGoogleRedirect(new Request('https://mtrade.test/auth/google'), env).headers.get('Location')!);
  assert.notEqual(again.searchParams.get('state'), state);
});

test('callback rejects a missing state cookie', async () => {
  const res = await callback({ code: 'c', state: 'abc' });
  assert.equal(res.status, 400);
  assert.ok(setCookies(res).some((c) => c.startsWith(`${OAUTH_STATE_COOKIE}=;`) && c.includes('Max-Age=0')));
});

test('callback rejects a missing state param', async () => {
  const res = await callback({ code: 'c' }, 'abc');
  assert.equal(res.status, 400);
});

test('callback rejects a mismatched state', async () => {
  const res = await callback({ code: 'c', state: 'abd' }, 'abc');
  assert.equal(res.status, 400);
  const n = d1.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
  assert.equal(n.n, 0);
});

test('callback signs in a verified invited user and clears the state cookie', async () => {
  const res = await callback({ code: 'c', state: 's1' }, 's1');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('Location'), '/app');
  const cookies = setCookies(res);
  assert.ok(cookies.some((c) => c.startsWith('mtrade_session=') && c.includes('HttpOnly')));
  assert.ok(cookies.some((c) => c.startsWith(`${OAUTH_STATE_COOKIE}=;`) && c.includes('Max-Age=0')));
});

test('callback refuses an unverified Google email', async () => {
  profile.verified_email = false;
  const res = await callback({ code: 'c', state: 's1' }, 's1');
  assert.equal(res.status, 403);
  delete profile.verified_email;
  assert.equal((await callback({ code: 'c', state: 's1' }, 's1')).status, 403);
});

test('callback accepts email_verified as the verification flag', async () => {
  delete profile.verified_email;
  profile.email_verified = true;
  assert.equal((await callback({ code: 'c', state: 's1' }, 's1')).status, 302);
});

test('callback matches and stores the email case-insensitively and trimmed', async () => {
  profile.email = '  Invited@Example.COM ';
  const res = await callback({ code: 'c', state: 's1' }, 's1');
  assert.equal(res.status, 302);
  const u = d1.db.prepare('SELECT email FROM users WHERE google_id = ?').get('g-1') as { email: string };
  assert.equal(u.email, 'invited@example.com');
});

test('a mixed-case invite stored before normalization still signs in', async () => {
  d1.db.exec('DELETE FROM allowed_emails');
  d1.db.prepare("INSERT INTO allowed_emails (email, role) VALUES ('Legacy.User@Example.com', 'super_admin')").run();
  profile.email = 'legacy.user@example.com';
  const res = await callback({ code: 'c', state: 's1' }, 's1');
  assert.equal(res.status, 302);
  const u = d1.db.prepare('SELECT role FROM users WHERE google_id = ?').get('g-1') as { role: string };
  assert.equal(u.role, 'super_admin');
});

test('a non-invited verified email is refused', async () => {
  profile.email = 'stranger@example.com';
  assert.equal((await callback({ code: 'c', state: 's1' }, 's1')).status, 403);
});

test('the allowed_emails lookup is served by the NOCASE index', () => {
  const plan = d1.db
    .prepare(`EXPLAIN QUERY PLAN SELECT email, role FROM allowed_emails WHERE email = ? COLLATE NOCASE ORDER BY (email = ?) DESC LIMIT 1`)
    .all('a@b.c', 'a@b.c') as Array<{ detail: string }>;
  assert.ok(plan.some((r) => r.detail.includes('idx_allowed_emails_email_nocase')), JSON.stringify(plan));
});

test('migration 0015 lowercases stored emails idempotently', () => {
  d1.db.exec('DELETE FROM allowed_emails');
  d1.db.prepare("INSERT INTO allowed_emails (email) VALUES ('Mixed@Case.com')").run();
  const sql = readFileSync(join(process.cwd(), 'migrations/0015_email_case_insensitive.sql'), 'utf8');
  d1.db.exec(sql);
  d1.db.exec(sql);
  const rows = d1.db.prepare('SELECT email FROM allowed_emails').all() as Array<{ email: string }>;
  assert.deepEqual(rows.map((r) => r.email), ['mixed@case.com']);
});

test('timingSafeEqualStr and normalizeEmail', () => {
  assert.equal(timingSafeEqualStr('abc', 'abc'), true);
  assert.equal(timingSafeEqualStr('abc', 'abd'), false);
  assert.equal(timingSafeEqualStr('abc', 'abcd'), false);
  assert.equal(timingSafeEqualStr('', ''), true);
  assert.equal(normalizeEmail('  A@B.Com '), 'a@b.com');
});

function seedUser(id: string, googleId: string | null, email: string, role = 'user') {
  d1.db.prepare('INSERT INTO users (id, google_id, email, name, avatar_url, role) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, googleId, email, 'Old', '', role);
}

function sessionSub(res: Response): string {
  const cookie = setCookies(res).find((c) => c.startsWith('mtrade_session='))!;
  const jwt = cookie.slice('mtrade_session='.length).split(';')[0];
  const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')) as { sub: string; email: string };
  return payload.sub;
}

test('two users rows differing only by email case can both sign in (no UNIQUE 500)', async () => {
  // State migration 0015 can leave behind: its OR IGNORE skipped the mixed-case row.
  seedUser('u-lower', 'g-lower', 'invited@example.com');
  seedUser('u-mixed', 'g-mixed', 'Invited@Example.com');

  profile = { id: 'g-mixed', email: 'Invited@Example.com', name: 'Mixed', picture: '', verified_email: true };
  const r1 = await callback({ code: 'c', state: 's1' }, 's1');
  assert.equal(r1.status, 302);
  assert.equal(sessionSub(r1), 'u-mixed');
  const mixed = d1.db.prepare('SELECT email, name FROM users WHERE id = ?').get('u-mixed') as { email: string; name: string };
  assert.equal(mixed.email, 'Invited@Example.com', 'keeps its stored email when the normalized one is taken');
  assert.equal(mixed.name, 'Mixed', 'other fields still update');

  profile = { id: 'g-lower', email: 'invited@example.com', name: 'Lower', picture: '', verified_email: true };
  const r2 = await callback({ code: 'c', state: 's1' }, 's1');
  assert.equal(r2.status, 302);
  assert.equal(sessionSub(r2), 'u-lower');

  // Signing in again (nothing changed) still works.
  assert.equal((await callback({ code: 'c', state: 's1' }, 's1')).status, 302);
  profile = { id: 'g-mixed', email: 'Invited@Example.com', name: 'Mixed', picture: '', verified_email: true };
  assert.equal(sessionSub(await callback({ code: 'c', state: 's1' }, 's1')), 'u-mixed');
  const n = d1.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
  assert.equal(n.n, 2);
});

test('a mixed-case row normalizes its email once the lowercase form is free', async () => {
  seedUser('u-mixed', 'g-1', 'Invited@Example.com');
  const res = await callback({ code: 'c', state: 's1' }, 's1');
  assert.equal(res.status, 302);
  assert.equal(sessionSub(res), 'u-mixed');
  const u = d1.db.prepare('SELECT email FROM users WHERE id = ?').get('u-mixed') as { email: string };
  assert.equal(u.email, 'invited@example.com');
});

test('a new Google id links to the existing row matched case-insensitively by email', async () => {
  seedUser('u-old', 'g-old', 'Invited@Example.com');
  const res = await callback({ code: 'c', state: 's1' }, 's1'); // profile id g-1
  assert.equal(res.status, 302);
  assert.equal(sessionSub(res), 'u-old');
  const rows = d1.db.prepare('SELECT id, google_id, email FROM users').all() as Array<{ id: string; google_id: string; email: string }>;
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ id: 'u-old', google_id: 'g-1', email: 'invited@example.com' }]);
});

test('the users email fallback lookup is served by the NOCASE index', () => {
  const plan = d1.db
    .prepare(`EXPLAIN QUERY PLAN SELECT id, google_id, email, name, avatar_url, role FROM users WHERE email = ?1 COLLATE NOCASE ORDER BY (email = ?1) DESC, created_at, id LIMIT 1`)
    .all('a@b.c') as Array<{ detail: string }>;
  assert.ok(plan.some((r) => r.detail.includes('idx_users_email_nocase')), JSON.stringify(plan));
});
