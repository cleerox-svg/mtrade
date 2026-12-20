import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedDiscordWebhookUrl } from '../src/discord-webhook';
import { postDiscord } from '../src/notifications';
import { handleApiRoutes } from '../src/api';
import type { Env, JwtPayload } from '../src/types';
import { createTestD1, type TestD1 } from './helpers/d1';

const ALLOWED = [
  'https://discord.com/api/webhooks/123/abc-DEF_9',
  'https://discordapp.com/api/webhooks/123/tok',
  'https://ptb.discord.com/api/webhooks/123/tok',
  'https://canary.discord.com/api/webhooks/123/tok',
  'https://ptb.discordapp.com/api/webhooks/123/tok',
  'https://canary.discordapp.com/api/webhooks/123/tok',
  'https://DISCORD.com/api/webhooks/123/tok',
  'https://discord.com:443/api/webhooks/123/tok',
  'https://discord.com/api/webhooks/123/tok?wait=true',
];

const REJECTED = [
  'http://discord.com/api/webhooks/123/tok',
  'https://discord.com.evil.example/api/webhooks/123/tok',
  'https://evil.example/api/webhooks/123/tok',
  'https://evildiscord.com/api/webhooks/123/tok',
  'https://x.discord.com/api/webhooks/123/tok',
  'https://discord.com/api/webhook/123/tok',
  'https://discord.com/api/webhooks/',
  'https://discord.com/api/v10/users/@me',
  'https://discord.com/api/webhooks/../users/@me',
  'https://discord.com/api/webhooks/%2e%2e/%2e%2e/users',
  'https://user:pass@discord.com/api/webhooks/123/tok',
  'https://discord.com:8443/api/webhooks/123/tok',
  'https://169.254.169.254/api/webhooks/1/2',
  'https://localhost/api/webhooks/1/2',
  'file:///etc/passwd',
  'javascript:alert(1)',
  'not a url',
  '',
];

test('allowlist accepts Discord webhook URLs', () => {
  for (const u of ALLOWED) assert.equal(isAllowedDiscordWebhookUrl(u), true, u);
});

test('allowlist rejects everything else', () => {
  for (const u of REJECTED) assert.equal(isAllowedDiscordWebhookUrl(u), false, u);
  assert.equal(isAllowedDiscordWebhookUrl(null), false);
  assert.equal(isAllowedDiscordWebhookUrl(42), false);
  assert.equal(isAllowedDiscordWebhookUrl(`https://discord.com/api/webhooks/${'a'.repeat(3000)}`), false);
});

const realFetch = globalThis.fetch;
let fetched: string[];
let d1: TestD1;
let env: Env;
const user: JwtPayload = { sub: 'u1', email: 'u1@example.com', name: 'U', role: 'user', iat: 0, exp: 0 };

beforeEach(() => {
  fetched = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetched.push(String(input instanceof Request ? input.url : input));
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  d1 = createTestD1();
  env = { DB: d1.binding } as Env;
  d1.db.prepare('INSERT INTO users (id, google_id, email) VALUES (?, ?, ?)').run(user.sub, 'g', user.email);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test('send path never fetches a non-Discord URL (e.g. a legacy stored row)', async () => {
  assert.equal(await postDiscord('https://169.254.169.254/latest/meta-data', { content: 'x' }), false);
  assert.equal(await postDiscord('https://discord.com.evil.example/api/webhooks/1/2', { content: 'x' }), false);
  assert.deepEqual(fetched, []);
  assert.equal(await postDiscord('https://discord.com/api/webhooks/1/2', { content: 'x' }), true);
  assert.deepEqual(fetched, ['https://discord.com/api/webhooks/1/2']);
});

function putSettings(body: unknown) {
  const url = new URL('https://mtrade.test/api/settings');
  const req = new Request(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return handleApiRoutes(req, env, url.pathname, url, user);
}

function storedUrl(): string | null | undefined {
  const r = d1.db.prepare('SELECT discord_webhook_url FROM user_settings WHERE user_id = ?').get(user.sub) as { discord_webhook_url: string | null } | undefined;
  return r?.discord_webhook_url;
}

test('save path rejects a non-Discord URL with 400 and stores nothing', async () => {
  const res = await putSettings({ discord_webhook_url: 'https://evil.example/api/webhooks/1/2' });
  assert.equal(res.status, 400);
  assert.equal(storedUrl(), undefined);
});

test('save path stores a valid URL (trimmed) and clears on empty string', async () => {
  let res = await putSettings({ discord_webhook_url: '  https://discord.com/api/webhooks/1/2  ' });
  assert.equal(res.status, 200);
  assert.equal(storedUrl(), 'https://discord.com/api/webhooks/1/2');
  res = await putSettings({ discord_webhook_url: 'http://discord.com/api/webhooks/1/2' });
  assert.equal(res.status, 400);
  assert.equal(storedUrl(), 'https://discord.com/api/webhooks/1/2');
  res = await putSettings({ discord_webhook_url: '' });
  assert.equal(res.status, 200);
  assert.equal(storedUrl(), null);
});

test('test-discord refuses a legacy non-Discord stored URL without fetching', async () => {
  d1.db.prepare('INSERT INTO user_settings (user_id, discord_webhook_url, discord_enabled) VALUES (?, ?, 1)').run(user.sub, 'https://evil.example/hook');
  const url = new URL('https://mtrade.test/api/settings/test-discord');
  const res = await handleApiRoutes(new Request(url, { method: 'POST' }), env, url.pathname, url, user);
  assert.equal(res.status, 400);
  assert.deepEqual(fetched, []);
});
