// One-time copy of the data saved by the old Cloudflare (wrangler) version into the new data/ folder:
// users, friends, chats, messages, logins, profile photos, photos/videos and private notes.
// It only READS .wrangler/state (left untouched as a backup) and refuses to overwrite existing data.
//
// Usage: npm run migrate:wrangler
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const STATE = path.join(ROOT, '.wrangler', 'state', 'v3');
const DATA = path.join(ROOT, 'data');
const target = path.join(DATA, 'messenger.db');

const findSqlite = (dir) =>
  fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite').map((f) => path.join(dir, f)) : [];

const d1 = findSqlite(path.join(STATE, 'd1', 'miniflare-D1DatabaseObject'))[0];
if (!d1) {
  console.log('Nothing to migrate: no old Cloudflare data found in .wrangler/state.');
  process.exit(0);
}
if (fs.existsSync(target)) {
  console.error(`Stopped: ${path.relative(ROOT, target)} already exists. Nothing was changed.`);
  process.exit(1);
}
for (const dir of ['', 'uploads', 'avatars', 'notes', 'tmp']) fs.mkdirSync(path.join(DATA, dir), { recursive: true, mode: 0o700 });

/* 1. Database rows (same schema, copied table by table) */
const db = new DatabaseSync(target);
db.exec(fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8'));
db.exec(`ATTACH DATABASE '${d1.replaceAll("'", "''")}' AS old`);
db.exec('BEGIN');
for (const table of ['users', 'refresh_tokens', 'rate_events', 'friendships', 'chats', 'chat_members', 'messages']) {
  const cols = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((c) => c.name).join(', ');
  const { changes } = db.prepare(`INSERT INTO main.${table} (${cols}) SELECT ${cols} FROM old.${table}`).run();
  console.log(`  ${table}: ${changes} rows`);
}
db.exec('COMMIT');
db.exec('DETACH DATABASE old');
db.close();
fs.chmodSync(target, 0o600);

/* 2. Files that were in Cloudflare KV (profile photos, photos, videos) */
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm' };
let files = 0;
for (const kvFile of findSqlite(path.join(STATE, 'kv', 'miniflare-KVNamespaceObject'))) {
  const kv = new DatabaseSync(kvFile, { readOnly: true });
  for (const row of kv.prepare('SELECT key, blob_id, metadata FROM _mf_entries').all()) {
    const blob = fs
      .readdirSync(path.join(STATE, 'kv'))
      .map((ns) => path.join(STATE, 'kv', ns, 'blobs', row.blob_id))
      .find((p) => fs.existsSync(p));
    if (!blob) continue;
    let dest = null;
    const avatar = /^avatar:(\d+)$/.exec(row.key);
    const media = /^media:(\d+):([0-9a-f-]{36})$/.exec(row.key);
    if (avatar) dest = path.join(DATA, 'avatars', `${avatar[1]}.jpg`);
    else if (media) {
      const ext = EXT[JSON.parse(row.metadata || '{}').type];
      if (ext) dest = path.join(DATA, 'uploads', media[1], `${media[2]}.${ext}`);
    }
    if (!dest) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(blob, dest);
    files++;
  }
  kv.close();
}
console.log(`  files (photos, videos, profile photos): ${files}`);

/* 3. Private notes that were in the Durable Object */
const notesByUser = new Map();
for (const doFile of findSqlite(path.join(STATE, 'do', 'vibe-messenger-ChatHub'))) {
  const store = new DatabaseSync(doFile, { readOnly: true });
  const hasKv = store.prepare("SELECT 1 FROM sqlite_master WHERE name = '_cf_KV'").get();
  if (hasKv) {
    for (const row of store.prepare("SELECT key, value FROM _cf_KV WHERE key LIKE 'note:%'").all()) {
      const userId = row.key.split(':')[1];
      try {
        const note = v8.deserialize(Buffer.from(row.value));
        if (!notesByUser.has(userId)) notesByUser.set(userId, []);
        notesByUser.get(userId).push(note);
      } catch {
        console.warn(`  skipped unreadable note ${row.key}`);
      }
    }
  }
  store.close();
}
for (const [userId, notes] of notesByUser) {
  fs.writeFileSync(path.join(DATA, 'notes', `${userId}.json`), JSON.stringify(notes), { mode: 0o600 });
}
console.log(`  notes: ${[...notesByUser.values()].reduce((a, n) => a + n.length, 0)} (for ${notesByUser.size} users)`);
console.log('\nDone. Your old data is still in .wrangler/state as a backup.');
