// v0.42.x — Life Chronicle (#2390) advisor collector (Phase A.7).
// Brain-state (not workspace-dependent), so it runs over MCP too. Two signals:
//   - unresolved ontology conflicts (genuine disagreement, not supersession)
//   - recent meetings not yet swept into the timeline (coverage gap)
// Advisory display only (no dispatch_id) — the user runs the shown command.
import { Effect } from 'effect';
import { BrainSql, BrainStore } from '../effect/services.ts';
import type { AdvisorCollector, AdvisorFinding } from './types.ts';

export const collectChronicle: AdvisorCollector = {
  id: 'chronicle',
  collect: (_ctx) => Effect.gen(function* () {
    const store = yield* BrainStore;
    const sql = yield* BrainSql;
    const findings: AdvisorFinding[] = [];

    const conflicts = yield* store.findOntologyConflicts({
      minConfidence: 0.5,
    }).pipe(Effect.catch(() => Effect.succeed([])));
    if (conflicts.length > 0) {
      findings.push({
        id: 'ontology_conflicts',
        severity: 'warn',
        title: `${conflicts.length} entity dimension(s) have conflicting current values`,
        detail: conflicts
          .slice(0, 5)
          .map((conflict) => `${conflict.entity_slug}.${conflict.dimension}`)
          .join(', '),
        fix: { command_argv: ['gbrain', 'ontology-contradictions'] },
        collector: 'chronicle',
        ask_user: false,
      });
    }

    const rows = yield* sql.query(
      `SELECT count(*)::int AS n FROM pages p
       WHERE p.type IN ('meeting','conversation','calendar-event') AND p.deleted_at IS NULL
         AND p.updated_at > now() - interval '30 days'
         AND NOT EXISTS (
           SELECT 1 FROM timeline_entries te
           WHERE te.page_id = p.id AND te.event_page_id IS NOT NULL
         )`,
    ).pipe(Effect.catch(() => Effect.succeed([])));
    const gap = Number(rows[0]?.n ?? 0);
    if (gap > 0) {
      findings.push({
        id: 'chronicle_coverage_gap',
        severity: 'info',
        title: `${gap} recent meeting(s) aren't in the timeline yet`,
        detail: 'Sweep them into events with `gbrain chronicle-backfill`, or enable auto_chronicle.',
        fix: { command_argv: ['gbrain', 'chronicle-backfill'] },
        collector: 'chronicle',
        ask_user: true,
      });
    }

    return findings;
  }),
};
