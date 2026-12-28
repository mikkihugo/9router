import { getAdapter } from "../driver.js";

export async function getMeta(key, fallback = null) {
  const db = await getAdapter();
  const row = db.get(`SELECT value FROM _meta WHERE key = ?`, [key]);
  return row ? row.value : fallback;
}

export async function setMeta(key, value) {
  const db = await getAdapter();
  db.run(`INSERT INTO _meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, String(value)]);
}

// Insert only when the key is absent; returns true when this call inserted.
// Unlike setMeta's upsert, a concurrent first-boot writer is never overwritten.
export async function setMetaIfAbsent(key, value) {
  const db = await getAdapter();
  const result = db.run(`INSERT OR IGNORE INTO _meta(key, value) VALUES(?, ?)`, [key, String(value)]);
  return (result?.changes ?? 0) > 0;
}

// Replace an existing value only while it still equals expectedValue; returns
// true when this call performed the update.
export async function compareAndSetMeta(key, expectedValue, value) {
  const db = await getAdapter();
  const result = db.run(
    `UPDATE _meta SET value = ? WHERE key = ? AND value = ?`,
    [String(value), key, String(expectedValue)],
  );
  return (result?.changes ?? 0) > 0;
}

// Sync versions for use during migration (adapter passed directly)
export function getMetaSync(adapter, key, fallback = null) {
  const row = adapter.get(`SELECT value FROM _meta WHERE key = ?`, [key]);
  return row ? row.value : fallback;
}

export function setMetaSync(adapter, key, value) {
  adapter.run(`INSERT INTO _meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [key, String(value)]);
}
