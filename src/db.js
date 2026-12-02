// SQLite database file on this computer (data/messenger.db), using Node's built-in driver.
// The schema is the same as before (schema.sql) and is never changed here.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, ROOT } from './config.js';

export const DB_FILE = path.join(DATA_DIR, 'messenger.db');
export const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
db.exec(fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8')); // CREATE TABLE IF NOT EXISTS ...
fs.chmodSync(DB_FILE, 0o600);

// Cached prepared statements: q(sql).get(...) / .all(...) / .run(...)
const statements = new Map();
export function q(sql) {
  let stmt = statements.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    statements.set(sql, stmt);
  }
  return stmt;
}

// Run fn inside a transaction: all of it happens, or none of it.
export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
