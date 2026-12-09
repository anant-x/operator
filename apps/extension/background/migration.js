// @ts-check
import { migrateV6ToV7, needsMigration } from '../shared/vendor/v6ToV7.js';

/** Runs once per upgrade: full local backup first, then additive v7 records + a ledger. Never uploads secrets. */
export async function runMigrationIfNeeded() {
  const raw = await chrome.storage.local.get(null);
  if (!needsMigration(raw)) return { migrated: false };
  const hasAnything = Object.keys(raw).some((k) => k.startsWith('operator_'));
  if (hasAnything && !raw.operator_backup_v6) {
    // Backup keeps everything (including pending queue/agent state). It stays local and is never synced.
    await chrome.storage.local.set({ operator_backup_v6: { takenAt: Date.now(), data: raw } });
  }
  const { data, ledger } = migrateV6ToV7(raw);
  const patch = {};
  for (const k of ['operator_schema_version', 'operator_v7_settings', 'operator_v7_memories', 'operator_v7_dots']) patch[k] = data[k];
  patch.operator_migration_ledger = [...(raw.operator_migration_ledger || []), ledger].slice(-10);
  await chrome.storage.local.set(patch);
  return { migrated: true, ledger };
}
