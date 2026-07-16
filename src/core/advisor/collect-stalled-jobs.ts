/**
 * advisor/collect-stalled-jobs.ts — stuck background work + stale sync.
 *
 * #14: `minion_jobs` may be ABSENT on older/partial brains — the query is
 * wrapped so a missing table yields no finding (never an error). Engine-agnostic
 * SQL via executeRaw (works on Postgres + PGLite); timestamps compared with
 * `now()` which both engines provide. No PG-only constructs.
 */

import { Effect } from 'effect';
import { BrainSql } from '../effect/services.ts';
import type { AdvisorCollector, AdvisorFinding } from './types.ts';

export const collectStalledJobs: AdvisorCollector = {
  id: 'stalled-jobs',
  collect: (_ctx) => Effect.gen(function* () {
    const sql = yield* BrainSql;
    const findings: AdvisorFinding[] = [];

    // Stuck active jobs: lock lapsed or stalled-counter climbing.
    const stalledRows = yield* sql.query(
      `SELECT name, count(*)::int AS n
         FROM minion_jobs
        WHERE status = 'active'
          AND (lock_until < now() OR stalled_counter >= 2)
        GROUP BY name
        ORDER BY n DESC`,
    ).pipe(Effect.catch(() => Effect.succeed([])));
    for (const row of stalledRows) {
      const name = String(row.name);
      const count = Number(row.n);
      findings.push({
        id: `stalled_job:${name}`,
        severity: 'warn',
        title: `${count} "${name}" job${count === 1 ? '' : 's'} look stalled (lock lapsed / retrying).`,
        detail: 'A wedged worker stops backfill/sync from progressing.',
        fix: { command_argv: ['gbrain', 'jobs', 'status'] },
        collector: 'stalled-jobs',
        ask_user: true,
      });
    }

    // Stale federated sources: synced sources that haven't advanced in a week.
    const staleRows = yield* sql.query(
      `SELECT id
         FROM sources
        WHERE last_sync_at IS NOT NULL
          AND last_sync_at < now() - interval '7 days'
        ORDER BY id`,
    ).pipe(Effect.catch(() => Effect.succeed([])));
    for (const row of staleRows) {
      const sourceId = String(row.id);
      findings.push({
        id: `stale_sync:${sourceId}`,
        severity: 'info',
        title: `Source "${sourceId}" hasn't synced in over a week.`,
        detail: 'Re-sync to pull in new content the brain has not indexed yet.',
        fix: { command_argv: ['gbrain', 'sync', '--source', sourceId] },
        collector: 'stalled-jobs',
        ask_user: true,
      });
    }

    return findings;
  }),
};
