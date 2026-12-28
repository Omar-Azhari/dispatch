import * as SQLite from 'expo-sqlite';

import type { ItemPatch, NewQueueItem, QueueItem, QueueStorage } from '../core/queue';

// SQLite schema for the offline queue and small key-value settings (device id, realtime cursor,
// last /driver/today snapshot). PRAGMA user_version tracks migrations.
const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS queue_items (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     id TEXT NOT NULL UNIQUE,
     owner_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     order_id TEXT NOT NULL,
     occurred_at TEXT NOT NULL,
     payload TEXT NOT NULL,
     state TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER NOT NULL DEFAULT 0,
     last_error TEXT,
     conflict TEXT,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS queue_items_owner ON queue_items (owner_id, seq);
   CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);`,
];

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

export function openDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync('dispatch-driver.db');
      await db.execAsync('PRAGMA journal_mode = WAL;');
      const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
      let version = row?.user_version ?? 0;
      while (version < MIGRATIONS.length) {
        const sql = MIGRATIONS[version];
        await db.withTransactionAsync(async () => {
          await db.execAsync(sql);
        });
        version++;
        await db.execAsync(`PRAGMA user_version = ${version}`);
      }
      return db;
    })();
  }
  return dbPromise;
}

interface Row {
  seq: number;
  id: string;
  owner_id: string;
  kind: string;
  order_id: string;
  occurred_at: string;
  payload: string;
  state: string;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  conflict: string | null;
  created_at: number;
}

function fromRow(r: Row): QueueItem {
  return {
    seq: r.seq,
    id: r.id,
    ownerId: r.owner_id,
    kind: r.kind,
    orderId: r.order_id,
    occurredAt: r.occurred_at,
    payload: JSON.parse(r.payload),
    state: r.state,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
    lastError: r.last_error ? JSON.parse(r.last_error) : null,
    conflict: r.conflict ? JSON.parse(r.conflict) : null,
    createdAt: r.created_at,
  } as QueueItem;
}

export class SqliteQueueStorage implements QueueStorage {
  constructor(private readonly db: SQLite.SQLiteDatabase) {}

  async insert(item: NewQueueItem): Promise<QueueItem> {
    const res = await this.db.runAsync(
      `INSERT INTO queue_items (id, owner_id, kind, order_id, occurred_at, payload, state, attempts, next_attempt_at, last_error, conflict, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.id,
      item.ownerId,
      item.kind,
      item.orderId,
      item.occurredAt,
      JSON.stringify(item.payload),
      item.state,
      item.attempts,
      item.nextAttemptAt,
      item.lastError ? JSON.stringify(item.lastError) : null,
      item.conflict ? JSON.stringify(item.conflict) : null,
      item.createdAt,
    );
    return { ...item, seq: res.lastInsertRowId } as QueueItem;
  }

  async list(ownerId: string): Promise<QueueItem[]> {
    const rows = await this.db.getAllAsync<Row>('SELECT * FROM queue_items WHERE owner_id = ? ORDER BY seq ASC', ownerId);
    return rows.map(fromRow);
  }

  async get(id: string): Promise<QueueItem | null> {
    const row = await this.db.getFirstAsync<Row>('SELECT * FROM queue_items WHERE id = ?', id);
    return row ? fromRow(row) : null;
  }

  async update(id: string, patch: ItemPatch): Promise<void> {
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    if (patch.state !== undefined) {
      sets.push('state = ?');
      args.push(patch.state);
    }
    if (patch.attempts !== undefined) {
      sets.push('attempts = ?');
      args.push(patch.attempts);
    }
    if (patch.nextAttemptAt !== undefined) {
      sets.push('next_attempt_at = ?');
      args.push(patch.nextAttemptAt);
    }
    if (patch.lastError !== undefined) {
      sets.push('last_error = ?');
      args.push(patch.lastError ? JSON.stringify(patch.lastError) : null);
    }
    if (patch.conflict !== undefined) {
      sets.push('conflict = ?');
      args.push(patch.conflict ? JSON.stringify(patch.conflict) : null);
    }
    if (sets.length === 0) return;
    args.push(id);
    await this.db.runAsync(`UPDATE queue_items SET ${sets.join(', ')} WHERE id = ?`, args);
  }

  async remove(id: string): Promise<void> {
    await this.db.runAsync('DELETE FROM queue_items WHERE id = ?', id);
  }
}

export class KeyValue {
  constructor(private readonly db: SQLite.SQLiteDatabase) {}

  async get(key: string): Promise<string | null> {
    const row = await this.db.getFirstAsync<{ value: string }>('SELECT value FROM kv WHERE key = ?', key);
    return row?.value ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    await this.db.runAsync('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }

  async remove(key: string): Promise<void> {
    await this.db.runAsync('DELETE FROM kv WHERE key = ?', key);
  }
}
