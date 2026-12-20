// Minimal D1Database stand-in backed by node:sqlite, with every migration in
// migrations/ applied in order, so tests run real SQL against the real schema.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MIGRATIONS_DIR = join(process.cwd(), 'migrations');

function toSqlValue(v: unknown): SQLInputValue {
  if (v === undefined) throw new Error('D1_TYPE_ERROR: undefined bind value');
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v as SQLInputValue;
}

const READ_RE = /^\s*(SELECT|WITH|PRAGMA)\b/i;

class Stmt {
  private params: SQLInputValue[] = [];
  constructor(private db: DatabaseSync, readonly sql: string) {}
  bind(...values: unknown[]): Stmt {
    const s = new Stmt(this.db, this.sql);
    s.params = values.map(toSqlValue);
    return s;
  }
  async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (col ? row[col] : row) as T;
  }
  async all<T = Record<string, unknown>>() {
    return this.allSync<T>();
  }
  allSync<T>() {
    const results = this.db.prepare(this.sql).all(...this.params) as T[];
    return { results, success: true, meta: { changes: 0, last_row_id: 0 } };
  }
  async run() {
    return this.runSync();
  }
  runSync() {
    const r = this.db.prepare(this.sql).run(...this.params);
    return {
      results: [],
      success: true,
      meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) },
    };
  }
}

export interface TestD1 {
  db: DatabaseSync;
  binding: D1Database;
}

export function createTestD1(): TestD1 {
  const db = new DatabaseSync(':memory:');
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) db.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
  const binding = {
    prepare: (sql: string) => new Stmt(db, sql),
    batch: async (stmts: Stmt[]) => {
      db.exec('BEGIN');
      try {
        const out = stmts.map((s) => (READ_RE.test(s.sql) ? s.allSync() : s.runSync()));
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    exec: async (sql: string) => {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;
  return { db, binding };
}
