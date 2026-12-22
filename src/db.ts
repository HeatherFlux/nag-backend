import { DatabaseSync } from 'node:sqlite';

export type DB = DatabaseSync;
export type Row = Record<string, any>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used_at INTEGER);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'generic', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL, item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  token_hash TEXT NOT NULL UNIQUE, last_seen_at INTEGER, last_state TEXT, last_weight_g REAL,
  offline_notified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, name TEXT NOT NULL,
  times TEXT NOT NULL, days TEXT NOT NULL, timezone TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  lead_minutes INTEGER NOT NULL, require_return INTEGER NOT NULL, min_weight_decrease_g REAL,
  accept_external_proof INTEGER NOT NULL, escalation TEXT NOT NULL,
  cursor_ms INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS proof_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE, device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  type TEXT NOT NULL, weight_g REAL, source TEXT NOT NULL, note TEXT,
  occurred_at INTEGER NOT NULL, received_at INTEGER NOT NULL, metadata TEXT);
CREATE INDEX IF NOT EXISTS proof_item_time ON proof_events(item_id, occurred_at);
CREATE TABLE IF NOT EXISTS nag_sessions (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL, status TEXT NOT NULL, resolution TEXT,
  started_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  notify_count INTEGER NOT NULL DEFAULT 0, next_notify_at INTEGER, last_reason TEXT,
  resolved_at INTEGER, resolved_by_event TEXT, UNIQUE(schedule_id, due_at));
CREATE INDEX IF NOT EXISTS sessions_status ON nag_sessions(status, next_notify_at);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  type TEXT NOT NULL, name TEXT NOT NULL, config TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY, session_id TEXT, channel_id TEXT, status TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  url TEXT NOT NULL, secret TEXT, events TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
`;

export function openDb(path: string): DB {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA);
  return db;
}

export const all = (db: DB, sql: string, ...p: any[]): Row[] => db.prepare(sql).all(...p) as Row[];
export const get = (db: DB, sql: string, ...p: any[]): Row | undefined => db.prepare(sql).get(...p) as Row | undefined;
export const run = (db: DB, sql: string, ...p: any[]) => db.prepare(sql).run(...p);
