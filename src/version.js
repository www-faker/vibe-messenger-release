// The app's version and its update log come from changelog.json (newest first).
// The top entry is the current version; on stage it may still be a draft (date: null) until `npm run release`.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

const FILE = path.join(ROOT, 'changelog.json');
let entries = [];
try {
  entries = JSON.parse(fs.readFileSync(FILE, 'utf8')).filter((e) => typeof e.version === 'string' && Array.isArray(e.changes));
} catch (err) {
  console.error(`[version] Couldn't read changelog.json (${err.message})`);
}
export const CHANGELOG = entries;
export const APP_VERSION = entries[0]?.version || '0.0.0';
