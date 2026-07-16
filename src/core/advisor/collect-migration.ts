/**
 * advisor/collect-migration.ts — pending schema migrations.
 *
 * The single critical signal: an un-migrated brain can be missing columns/
 * indexes newer code expects. Fix is idempotent + safe to run via --apply.
 */

import { Effect } from 'effect';
import { BrainMigrations } from '../effect/services.ts';
import type { AdvisorCollector } from './types.ts';

export const collectMigration: AdvisorCollector = {
  id: 'migration',
  collect: (_ctx) => Effect.gen(function* () {
    const migrations = yield* BrainMigrations;
    const pending = yield* migrations.hasPending();
    if (!pending) return [];
    return [
      {
        id: 'pending_migration',
        severity: 'critical' as const,
        title: 'Schema migrations are pending — run them before relying on newer features.',
        detail: 'Newer gbrain code assumes the latest schema; an un-migrated brain can fail or under-perform.',
        fix: { command_argv: ['gbrain', 'apply-migrations', '--yes'], dispatch_id: 'apply_migrations' },
        collector: 'migration',
        ask_user: true,
      },
    ];
  }),
};
