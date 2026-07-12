// 범용 키밸류 (설정·쿠키메타).
import { getDb, now } from '../db.js';

export function kvSet(key, value) {
  getDb().prepare(`
    INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
  `).run(key, JSON.stringify(value ?? null), now());
}

export function kvGet(key) {
  const row = getDb().prepare('SELECT value, updated_at FROM kv WHERE key = ?').get(key);
  if (!row) return null;
  try { return { value: JSON.parse(row.value), updatedAt: row.updated_at }; }
  catch { return { value: null, updatedAt: row.updated_at }; }
}
