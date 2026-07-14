/**
 * `embed-backfill` minion handler (v0.40 Federated Sync v2).
 *
 * Decouples embedding from the sync pipeline so:
 *   - `gbrain sync --all` finishes fast (pages searchable via keyword
 *     immediately), embed-backfill catches up async (D18).
 *   - Webhook-driven syncs don't block on Voyage rate limits (D5 + D18).
 *   - Fresh-source onboarding (federate a 50K-page repo) doesn't make
 *     the user wait for ~$3-$10 of embedding before the sync "completes."
 *
 * The handler is the run-side companion to `submitEmbedBackfill` in
 * `src/core/embed-backfill-submit.ts`. The submit-side gate (D19) handles
 * cross-call rate-limiting (10min cooldown + 24h $25 rolling cap); this
 * handler handles within-run safety:
 *
 *   - D2: per-source DB lock (`gbrain-embed-backfill:<source>`) prevents
 *     two embed-backfill jobs for the same source from running concurrently.
 *     If a second job claims while the first is mid-loop, it returns
 *     `already_in_progress` cleanly and the lock is the source of truth.
 *
 *   - D6: BudgetTracker enforces per-job spend cap (default $10/job). Goes
 *     through `withBudgetTracker` so `gateway.embed()` auto-composes via
 *     AsyncLocalStorage. On `BudgetExhausted` throw, partial progress is
 *     preserved (chunks already embedded stay embedded; remaining stays NULL).
 *
 *   - D15.1: parent-job linkage is INTENTIONALLY OMITTED. The submit-side
 *     helper does not pass `parent_job_id` — the queue's parent-child
 *     semantics flip the parent into `waiting-children` and fail completion.
 *     Sync handlers are short-lived; embed-backfill outlives them by design.
 *
 *   - try/finally ALWAYS releases the per-source lock. Aborted runs leave
 *     the next call free to claim.
 */
import { Effect } from 'effect';
import { tryAcquireDbLock } from '../../db-lock.ts';
import { BudgetExhausted, BudgetTrackerService } from '../../budget/budget-tracker.ts';
import { embedStaleForSource } from '../../embed-stale.ts';
import { currentEmbeddingSignature } from '../../embedding.ts';
import { type DbPacer, createDbPacer, createNoopPacer } from '../../db-pacer.ts';
import { resolvePaceMode, loadPaceModeConfig, readPaceEnv } from '../../pace-mode.ts';
import type { BrainEngine } from '../../engine.ts';
import type { EffectMinionHandler } from '../types.ts';
import { embedBackfillLockId, EMBED_BACKFILL_LOCK_TTL_MIN } from '../../embed-backfill-lock.ts';

const DEFAULT_MAX_USD_PER_JOB = 10;

export interface EmbedBackfillJobData {
  sourceId: string;
  batchSize?: number;
  /** Audit string from the submitter (e.g. 'webhook', 'federation_flip'). */
  reason?: string;
}

export interface EmbedBackfillResult {
  status: 'success' | 'already_in_progress' | 'budget_exhausted' | 'aborted';
  sourceId: string;
  embedded: number;
  chunksProcessed: number;
  pagesProcessed: number;
  /** $USD spent inside this job (from BudgetTracker.totalSpent). */
  spentUsd: number;
  /** Set when status === 'budget_exhausted'. */
  budgetCapUsd?: number;
}

/**
 * Resolve a DB-contention pacer from env > config > bundle for the prod
 * backfill path. Fail-open: any error → no-op pacer (pacing never breaks a
 * backfill). Returns the pacer + the resolved concurrency cap (E-1: the
 * worker count for embedStaleForSource's single pool, no separate permit).
 */
async function resolveBackfillPacer(
  engine: BrainEngine,
  jobData: Record<string, unknown>,
): Promise<{ pacer: DbPacer; concurrency?: number }> {
  try {
    const cfg = await loadPaceModeConfig(engine);
    const { envMode, envOverrides } = readPaceEnv();
    const jobPace = (jobData.pace && typeof jobData.pace === 'object'
      ? jobData.pace
      : {}) as { perCallMode?: string; perCall?: Record<string, number | boolean> };
    // Codex P2: serialized job pace sits at the CONFIG tier (job choice beats
    // standing config, but env beats both) so GBRAIN_PACE_* on the worker is a
    // real incident escape hatch for an already-queued job.
    const knobs = resolvePaceMode({
      mode: jobPace.perCallMode ?? cfg.mode,
      configOverrides: { ...cfg.configOverrides, ...(jobPace.perCall ?? {}) },
      envMode,
      envOverrides,
    });
    if (!knobs.enabled) return { pacer: createNoopPacer() };
    return { pacer: createDbPacer({ bundle: knobs }), concurrency: knobs.maxConcurrency };
  } catch {
    return { pacer: createNoopPacer() };
  }
}


/** Validate + extract typed job params. Throws on malformed input. */
function parseParams(data: Record<string, unknown>): EmbedBackfillJobData {
  const sourceId = data.sourceId;
  if (typeof sourceId !== 'string' || sourceId.length === 0) {
    throw new Error('embed-backfill: data.sourceId is required and must be a non-empty string');
  }
  const batchSize =
    typeof data.batchSize === 'number' && data.batchSize > 0
      ? data.batchSize
      : undefined;
  const reason =
    typeof data.reason === 'string' ? data.reason : undefined;
  return { sourceId, batchSize, reason };
}

export const makeEmbedBackfillHandler = (
  engine: BrainEngine,
): EffectMinionHandler<EmbedBackfillResult> =>
  Effect.fn('MinionHandler.embedBackfill')(function*(job) {
    const { sourceId, batchSize } = parseParams(job.data);
    const fromPromise = <A>(operation: string, task: () => Promise<A>) =>
      Effect.tryPromise({
        try: task,
        catch: () => new Error(`embed-backfill ${operation} failed`),
      });
    const lock = yield* fromPromise(
      'acquire_lock',
      () => tryAcquireDbLock(engine, embedBackfillLockId(sourceId), EMBED_BACKFILL_LOCK_TTL_MIN),
    );
    if (!lock) {
      return {
        status: 'already_in_progress',
        sourceId,
        embedded: 0,
        chunksProcessed: 0,
        pagesProcessed: 0,
        spentUsd: 0,
      };
    }

    const { pacer, concurrency } = yield* fromPromise(
      'resolve_pacer',
      () => resolveBackfillPacer(engine, job.data),
    );
    const budget = yield* BudgetTrackerService;
    const embeddingSignature = yield* currentEmbeddingSignature();
    return yield* fromPromise(
      'run',
      () => embedStaleForSource(engine, sourceId, {
        batchSize,
        pacer,
        ...(concurrency === undefined ? {} : { concurrency }),
        embeddingSignature,
      }),
    ).pipe(
      Effect.tap((result) => job.updateProgress({
        embedded: result.embedded,
        chunksProcessed: result.chunksProcessed,
        cursor: result.lastCursor,
      })),
      Effect.flatMap((result) => budget.snapshot().pipe(Effect.map((snapshot) => ({
        status: result.aborted ? 'aborted' as const : 'success' as const,
        sourceId,
        embedded: result.embedded,
        chunksProcessed: result.chunksProcessed,
        pagesProcessed: result.pagesProcessed,
        spentUsd: snapshot.cumulativeCostUsd,
      })))),
      Effect.catch((error) => error instanceof BudgetExhausted
        ? budget.snapshot().pipe(Effect.map((snapshot) => ({
          status: 'budget_exhausted' as const,
          sourceId,
          embedded: 0,
          chunksProcessed: 0,
          pagesProcessed: 0,
          spentUsd: snapshot.cumulativeCostUsd,
          budgetCapUsd: snapshot.maxCostUsd,
        })))
        : Effect.fail(error),
      ),
      Effect.ensuring(
        Effect.sync(() => pacer.dispose()).pipe(
          Effect.andThen(fromPromise('release_lock', () => lock.release()).pipe(Effect.ignore)),
        ),
      ),
    );
  });
