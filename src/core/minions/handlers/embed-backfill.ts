import { Effect } from 'effect';
import { AiGateway } from '../../ai/gateway.ts';
import { tryAcquireDbLock } from '../../db-lock.ts';
import { BudgetExhausted, BudgetTrackerService } from '../../budget/budget-tracker.ts';
import { embedStaleForSource } from '../../embed-stale.ts';
import { currentEmbeddingSignature } from '../../embedding.ts';
import { type DbPacer, createDbPacer, createNoopPacer } from '../../db-pacer.ts';
import { resolvePaceMode, loadPaceModeConfig, readPaceEnv } from '../../pace-mode.ts';
import type { BrainEngine } from '../../engine.ts';
import type { EffectMinionHandler } from '../types.ts';
import { parseUsdLimit, usdLimitToCap, resolveSpendPosture } from '../../spend-posture.ts';
import { embedBackfillLockId, EMBED_BACKFILL_LOCK_TTL_MIN } from '../../embed-backfill-lock.ts';

const DEFAULT_MAX_USD_PER_JOB = 10;

export interface EmbedBackfillJobData {
  sourceId: string;
  batchSize?: number;
  reason?: string;
}

export interface EmbedBackfillResult {
  status: 'success' | 'already_in_progress' | 'budget_exhausted' | 'aborted';
  sourceId: string;
  embedded: number;
  chunksProcessed: number;
  pagesProcessed: number;
  spentUsd: number;
  budgetCapUsd?: number;
}

type BackfillPacer = { readonly pacer: DbPacer; readonly concurrency?: number };

/**
 * Keep the remaining Promise-native persistence/embedding boundary contained at
 * the handler edge. The minion contract itself remains an Effect and receives
 * cancellation from Effect.tryPromise's runtime-owned AbortSignal.
 */
const promiseBoundary = <A>(operation: string, try_: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: try_,
    catch: (cause) => cause instanceof Error
      ? cause
      : new Error(`${operation}: ${String(cause)}`),
  });

const resolveBackfillPacer = (
  engine: BrainEngine,
  jobData: Record<string, unknown>,
): Effect.Effect<BackfillPacer, Error> =>
  promiseBoundary('embed-backfill.resolve-pacer', async () => {
    try {
      const cfg = await loadPaceModeConfig(engine);
      const { envMode, envOverrides } = readPaceEnv();
      const jobPace = (jobData.pace && typeof jobData.pace === 'object'
        ? jobData.pace
        : {}) as { perCallMode?: string; perCall?: Record<string, number | boolean> };
      const knobs = resolvePaceMode({
        mode: jobPace.perCallMode ?? cfg.mode,
        configOverrides: { ...cfg.configOverrides, ...(jobPace.perCall ?? {}) },
        envMode,
        envOverrides,
      });
      return knobs.enabled
        ? { pacer: createDbPacer({ bundle: knobs }), concurrency: knobs.maxConcurrency }
        : { pacer: createNoopPacer() };
    } catch {
      // Pacing is an operational aid, not an admission gate for a backfill.
      return { pacer: createNoopPacer() };
    }
  });

const readMaxUsd = (engine: BrainEngine): Effect.Effect<number | undefined, Error> =>
  promiseBoundary('embed-backfill.read-budget', async () => {
    const posture = await resolveSpendPosture(engine);
    if (posture === 'tokenmax') return undefined;
    const raw = await engine.getConfig('embed.backfill_max_usd');
    return usdLimitToCap(parseUsdLimit(raw, DEFAULT_MAX_USD_PER_JOB));
  });

function parseParams(data: Record<string, unknown>): EmbedBackfillJobData {
  const sourceId = data.sourceId;
  if (typeof sourceId !== 'string' || sourceId.length === 0) {
    throw new Error('embed-backfill: data.sourceId is required and must be a non-empty string');
  }
  const batchSize = typeof data.batchSize === 'number' && data.batchSize > 0
    ? data.batchSize
    : undefined;
  const reason = typeof data.reason === 'string' ? data.reason : undefined;
  return { sourceId, batchSize, reason };
}

const emptyResult = (sourceId: string): EmbedBackfillResult => ({
  status: 'already_in_progress',
  sourceId,
  embedded: 0,
  chunksProcessed: 0,
  pagesProcessed: 0,
  spentUsd: 0,
});

/**
 * D2 lock ownership, D6 budget observation, and cleanup all belong to the
 * worker Effect scope. No AsyncLocalStorage gateway state or compatibility job
 * context participates in the handler lifecycle.
 */
export function makeEmbedBackfillHandler(engine: BrainEngine): EffectMinionHandler<EmbedBackfillResult, BudgetTrackerService | AiGateway> {
  return (job) => Effect.gen(function*() {
    const { sourceId, batchSize } = yield* Effect.sync(() => parseParams(job.data));
    const lock = yield* promiseBoundary(
      'embed-backfill.acquire-lock',
      () => tryAcquireDbLock(engine, embedBackfillLockId(sourceId), EMBED_BACKFILL_LOCK_TTL_MIN),
    );
    if (!lock) return emptyResult(sourceId);

    const budget = yield* BudgetTrackerService;
    const capUsd = yield* readMaxUsd(engine);
    const { pacer, concurrency } = yield* resolveBackfillPacer(engine, job.data);
    const embeddingSignature = yield* currentEmbeddingSignature();

    const releaseLock = promiseBoundary('embed-backfill.release-lock', () => lock.release()).pipe(
      Effect.catch(() => Effect.void),
    );
    const disposePacer = Effect.sync(() => pacer.dispose());
    const run = promiseBoundary('embed-backfill.embed', (signal) =>
      embedStaleForSource(engine, sourceId, {
        batchSize,
        signal,
        pacer,
        ...(concurrency === undefined ? {} : { concurrency }),
        embeddingSignature,
      }),
    ).pipe(
      Effect.flatMap((result) =>
        budget.snapshot().pipe(Effect.map((snapshot) => ({ result, spentUsd: snapshot.cumulativeCostUsd }))),
      ),
      Effect.map(({ result, spentUsd }): EmbedBackfillResult => result.aborted
        ? {
            status: 'aborted',
            sourceId,
            embedded: result.embedded,
            chunksProcessed: result.chunksProcessed,
            pagesProcessed: result.pagesProcessed,
            spentUsd,
          }
        : {
            status: 'success',
            sourceId,
            embedded: result.embedded,
            chunksProcessed: result.chunksProcessed,
            pagesProcessed: result.pagesProcessed,
            spentUsd,
          }),
      Effect.catch((error) => {
        if (!(error instanceof BudgetExhausted)) return Effect.fail(error);
        return budget.snapshot().pipe(Effect.map((snapshot): EmbedBackfillResult => ({
          status: 'budget_exhausted',
          sourceId,
          embedded: 0,
          chunksProcessed: 0,
          pagesProcessed: 0,
          spentUsd: snapshot.cumulativeCostUsd,
          budgetCapUsd: capUsd,
        })));
      }),
      Effect.ensuring(disposePacer),
      Effect.ensuring(releaseLock),
    );
    return yield* run;
  });
}
