import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestD1 } from './helpers/d1';

test('every migration applies cleanly to a fresh database', () => {
  const { db } = createTestD1();
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
  for (const t of ['users', 'allowed_emails', 'alpha_accounts', 'alpha_daily_pnl', 'user_settings']) {
    assert.ok(tables.includes(t), `missing table ${t}`);
  }
});
