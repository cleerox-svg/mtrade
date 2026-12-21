import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleApiRoutes } from '../src/api';
import type { Env, JwtPayload } from '../src/types';
import { createTestD1, type TestD1 } from './helpers/d1';

let d1: TestD1;
let env: Env;
let aliceAcct: number;
let bobAcct: number;

const alice: JwtPayload = { sub: 'u-alice', email: 'alice@example.com', name: 'Alice', role: 'user', iat: 0, exp: 0 };
const bob: JwtPayload = { sub: 'u-bob', email: 'bob@example.com', name: 'Bob', role: 'user', iat: 0, exp: 0 };

function call(user: JwtPayload, method: string, path: string, body?: unknown) {
  const url = new URL(`https://mtrade.test${path}`);
  const req = new Request(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return handleApiRoutes(req, env, url.pathname, url, user);
}

beforeEach(() => {
  d1 = createTestD1();
  env = { DB: d1.binding } as Env;
  for (const u of [alice, bob]) {
    d1.db.prepare('INSERT INTO users (id, google_id, email, name) VALUES (?, ?, ?, ?)').run(u.sub, `g-${u.sub}`, u.email, u.name);
  }
  const ins = d1.db.prepare(
    `INSERT INTO alpha_accounts (user_id, label, account_size, account_type, drawdown_type, drawdown_limit)
     VALUES (?, ?, 50000, 'v4', 'eod', 2000)`,
  );
  aliceAcct = Number(ins.run(alice.sub, 'alice-1').lastInsertRowid);
  bobAcct = Number(ins.run(bob.sub, 'bob-1').lastInsertRowid);
  d1.db.prepare('INSERT INTO alpha_daily_pnl (alpha_account_id, date, pnl) VALUES (?, ?, ?)').run(bobAcct, '2026-12-01', 1234.5);
});

test('GET daily-pnl returns the owner\'s rows', async () => {
  const res = await call(bob, 'GET', `/api/alpha/${bobAcct}/daily-pnl`);
  assert.equal(res.status, 200);
  const rows = (await res.json()) as Array<{ pnl: number }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pnl, 1234.5);
});

test('GET daily-pnl on another user\'s account is 404 with no data', async () => {
  const res = await call(alice, 'GET', `/api/alpha/${bobAcct}/daily-pnl`);
  assert.equal(res.status, 404);
  const body = await res.text();
  assert.ok(!body.includes('1234'), 'must not leak P&L values');
});

test('GET daily-pnl on a nonexistent account is the same 404 as not-owned', async () => {
  const missing = await call(alice, 'GET', '/api/alpha/999999/daily-pnl');
  const notOwned = await call(alice, 'GET', `/api/alpha/${bobAcct}/daily-pnl`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), await notOwned.json());
});

test('GET daily-pnl on an owned account with no rows is 200 []', async () => {
  const res = await call(alice, 'GET', `/api/alpha/${aliceAcct}/daily-pnl`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), []);
});

test('GET daily-pnl clamps a bogus days parameter', async () => {
  const res = await call(bob, 'GET', `/api/alpha/${bobAcct}/daily-pnl?days=-5`);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as unknown[]).length, 1);
});

test('POST daily-pnl on another user\'s account is 404 and writes nothing', async () => {
  const res = await call(alice, 'POST', `/api/alpha/${bobAcct}/daily-pnl`, { date: '2026-12-01', pnl: -99999 });
  assert.equal(res.status, 404);
  const row = d1.db.prepare('SELECT pnl FROM alpha_daily_pnl WHERE alpha_account_id = ? AND date = ?').get(bobAcct, '2026-12-01') as { pnl: number };
  assert.equal(row.pnl, 1234.5);
  const count = d1.db.prepare('SELECT COUNT(*) AS n FROM alpha_daily_pnl').get() as { n: number };
  assert.equal(count.n, 1);
});

test('POST daily-pnl upserts for the owner', async () => {
  let res = await call(bob, 'POST', `/api/alpha/${bobAcct}/daily-pnl`, { date: '2026-12-02', pnl: 10 });
  assert.equal(res.status, 200);
  res = await call(bob, 'POST', `/api/alpha/${bobAcct}/daily-pnl`, { date: '2026-12-02', pnl: 20 });
  assert.equal(res.status, 200);
  const row = d1.db.prepare('SELECT pnl FROM alpha_daily_pnl WHERE alpha_account_id = ? AND date = ?').get(bobAcct, '2026-12-02') as { pnl: number };
  assert.equal(row.pnl, 20);
});

test('PUT account on another user\'s account is 404 and changes nothing', async () => {
  const res = await call(alice, 'PUT', `/api/alpha/accounts/${bobAcct}`, {
    label: 'pwned', account_size: 1, account_type: 'v4', drawdown_type: 'eod',
    drawdown_limit: 1, profit_target: 1, max_contracts: 1, scaling_limit: 1,
  });
  assert.equal(res.status, 404);
  const row = d1.db.prepare('SELECT label FROM alpha_accounts WHERE id = ?').get(bobAcct) as { label: string };
  assert.equal(row.label, 'bob-1');
});

test('dashboard, compliance-check and quick-check are 404 for another user\'s account', async () => {
  assert.equal((await call(alice, 'GET', `/api/alpha/${bobAcct}/dashboard`)).status, 404);
  assert.equal((await call(alice, 'POST', `/api/alpha/${bobAcct}/compliance-check`, {})).status, 404);
  assert.equal((await call(alice, 'POST', `/api/alpha/${bobAcct}/quick-check`, {})).status, 404);
});
