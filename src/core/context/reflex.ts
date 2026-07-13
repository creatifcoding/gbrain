import { Effect, Semaphore } from 'effect';
/**
 * Retrieval Reflex — per-turn orchestrator (issue #1981, Layer 1).
 *
 * Glues the pure extractor to the engine-aware resolver ladder and returns the
 * pointer markdown to append to `systemPromptAddition`. Called from the context
 * engine's `assemble()` on every turn, so it is:
 *   - zero-candidate fast path: no brain touched when nothing is salient
 *   - fully fail-open: any error returns null (the turn never breaks)
 *   - time-bounded: a hard timeout caps the per-turn cost
 *
 * Resolver ladder (engine-aware — see plan D1/D9):
 *   1. host-injected resolveEntities (ctx.brainQuery)   — any engine
 *   2. PGLite → serve resolve IPC socket                 — through the lock holder
 *   3. Postgres → cached direct connection              — multi-connection, safe
 *   4. else → disabled (policy skill carries; doctor reports it)
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, appendFileSync } from 'node:fs';
import { loadConfig, type GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import {
  extractCandidates,
  extractCandidatesFromWindow,
  type EntityCandidate,
  type WindowTurn,
} from './entity-salience.ts';
import {
  resolveEntitiesToPointers,
  DEFAULT_MAX_POINTERS,
  type PointerBlock,
} from './retrieval-reflex.ts';
import { resolveViaIpc, resolveSocketPath, IPC_UNAVAILABLE } from './resolve-ipc.ts';
import { createEngineEffect } from '../engine-factory.ts';

/** Per-turn resolver options shared by every rung of the ladder. */
export interface ResolveEntitiesOpts {
  priorContextText?: string;
  maxPointers?: number;
  /** v0.43 (#2095): 'slug-only' under windowing — see ResolvePointersOpts. */
  suppression?: 'slug-and-title' | 'slug-only';
}

/**
 * Host capability shape (D1=A): candidates in, pointers out. Narrow by design.
 *
 * CONTRACT (red-team): a host resolver MUST honor `opts.suppression`. Under
 * windowing the orchestrator passes 'slug-only' — a resolver that keeps
 * applying the legacy title-whole-word rule will suppress every entity merely
 * mentioned in a prior window turn and silently disable the feature. Hosts
 * built against the pre-window contract should be upgraded or pinned to
 * `retrieval_reflex_window_turns: 1`. (A capability/version gate so the
 * orchestrator can detect a stale host is a filed TODO.)
 */
export type ResolveEntitiesFn = (
  candidates: EntityCandidate[],
  opts: ResolveEntitiesOpts,
) => Effect.Effect<PointerBlock | null, unknown>;

export interface ReflexParams {
  workspaceDir: string;
  /** The current turn's user text (drives extraction when no window is given). */
  currentUserText: string;
  /** Joined PRIOR turns + loaded page bodies — EXCLUDES the current turn (suppression). */
  priorContextText: string;
  /**
   * v0.43 (#2095): recent turns (oldest → newest, current turn last). When
   * present and the configured window is > 1, extraction widens to the last
   * N turns (assistant-introduced entities + named-antecedent follow-ups now
   * resolve) and suppression switches to slug-only (codex D7 — the title rule
   * would suppress every entity merely mentioned in a prior window turn).
   */
  windowTurns?: WindowTurn[];
  /** Host-provided resolver, if the OpenClaw plugin contract supplied one. */
  resolveEntities?: ResolveEntitiesFn;
}

/** Default extraction window (turns). 1 = legacy current-turn-only. */
export const DEFAULT_WINDOW_TURNS = 4;

export function windowTurnCount(cfg: GBrainConfig | null): number {
  // Env plane is read DIRECTLY here (mirroring reflexEnabled's direct
  // process.env read), not just via loadConfig's env→config mapping. When
  // there's no config file AND no DATABASE_URL, loadConfig() returns null and
  // drops that mapping entirely — so without this, the documented
  // GBRAIN_RETRIEVAL_REFLEX_WINDOW_TURNS escape hatch would be silently
  // ignored and the window would fall back to the default of 4 (a real
  // config-less-environment bug, e.g. a clean CI shard with no brain).
  const env = process.env.GBRAIN_RETRIEVAL_REFLEX_WINDOW_TURNS;
  if (env != null && env !== '') {
    const e = Number(env);
    if (Number.isFinite(e) && e >= 1) return Math.floor(e);
  }
  const n = cfg?.retrieval_reflex_window_turns;
  if (typeof n === 'number' && Number.isFinite(n) && n >= 1) return Math.floor(n);
  return DEFAULT_WINDOW_TURNS;
}

const TIMEOUT_MS = 1500; // generous per-turn ceiling; the work is usually <100ms
const HEARTBEAT_PATH = join(homedir(), '.gbrain', 'integrations', 'retrieval-reflex', 'heartbeat.jsonl');

/** File-plane + env gate. Default ON. DB-plane does NOT gate (assemble() is sync). */
export function reflexEnabled(cfg: GBrainConfig | null): boolean {
  const env = process.env.GBRAIN_RETRIEVAL_REFLEX;
  if (env != null && env !== '') return !(env === 'false' || env === '0');
  return cfg?.retrieval_reflex !== false;
}

function maxPointers(cfg: GBrainConfig | null): number {
  const n = cfg?.retrieval_reflex_max_pointers;
  return typeof n === 'number' && n > 0 ? n : DEFAULT_MAX_POINTERS;
}

/**
 * Build the pointer-block markdown for this turn, or null to inject nothing.
 * Failures and interruption deliberately degrade to no addition.
 */
const buildReflexAdditionImpl = Effect.fn('RetrievalReflex.buildAddition')(
  function*(params: ReflexParams) {
    const cfg = yield* Effect.sync(loadConfig);
    if (!reflexEnabled(cfg)) return null;

    const windowN = windowTurnCount(cfg);
    const windowed = windowN > 1 && (params.windowTurns?.length ?? 0) > 0;
    const candidates: EntityCandidate[] = windowed
      ? extractCandidatesFromWindow(params.windowTurns!.slice(-windowN))
      : extractCandidates(params.currentUserText);
    if (!candidates.length) return null;

    const opts: ResolveEntitiesOpts = {
      priorContextText: params.priorContextText,
      maxPointers: maxPointers(cfg),
      suppression: windowed ? 'slug-only' : 'slug-and-title',
    };
    const block = yield* resolve(params, cfg, candidates, opts).pipe(
      Effect.timeoutOrElse({
        duration: `${TIMEOUT_MS} millis`,
        orElse: () => Effect.succeed(null),
      }),
    );
    if (!block || !block.pointers.length) return null;

    if (!params.resolveEntities && isPostgres(cfg)) {
      const engine = yield* getPostgresEngine(cfg);
      if (engine) {
        yield* Effect.tryPromise({
          try: () => import('./retrieval-reflex.ts'),
          catch: () => undefined,
        }).pipe(
          Effect.tap((module) =>
            module
              ? Effect.sync(() => module.logDeliveredReflexPointers(engine, block.pointers))
              : Effect.void,
          ),
        );
      }
    }

    yield* Effect.sync(() => writeHeartbeat(cfg, block.pointers.length));
    return block.text;
  },
);
export const buildReflexAddition = (params: ReflexParams) =>
  buildReflexAdditionImpl(params).pipe(Effect.catch(() => Effect.succeed(null)));

const resolve = Effect.fn('RetrievalReflex.resolve')(
  function*(params: ReflexParams, cfg: GBrainConfig | null, candidates: EntityCandidate[], opts: ResolveEntitiesOpts) {
    if (params.resolveEntities) return yield* params.resolveEntities(candidates, opts);
    if (cfg?.engine === 'pglite' && cfg.database_path) {
      const socket = resolveSocketPath(cfg.database_path);
      const resolved = yield* Effect.tryPromise({
        try: () => resolveViaIpc(socket, { candidates, ...opts }),
        catch: () => null,
      });
      return resolved === IPC_UNAVAILABLE ? null : resolved;
    }
    if (!isPostgres(cfg)) return null;
    const engine = yield* getPostgresEngine(cfg);
    if (!engine) return null;

    const sourceId = yield* Effect.tryPromise({
      try: async () => {
        const { resolveSourceId } = await import('../source-resolver.ts');
        return resolveSourceId(engine, null, params.workspaceDir);
      },
      catch: () => null,
    });
    if (!sourceId) return null;
    return yield* Effect.tryPromise({
      try: () => resolveEntitiesToPointers(engine, sourceId, candidates, opts),
      catch: () => null,
    });
  },
);

function isPostgres(cfg: GBrainConfig | null): boolean {
  if (cfg?.engine === 'postgres') return true;
  return !cfg?.engine && !!cfg?.database_url;
}

// The process singleton is protected by an Effect semaphore. It has no
// Promise-in-flight cache or wall-clock retry timer: interruption releases the
// permit and the next scoped run can make a fresh, observable attempt.
let postgresEngine: BrainEngine | null = null;
const postgresGate = Semaphore.makeUnsafe(1);

const getPostgresEngine = Effect.fn('RetrievalReflex.postgresEngine')(
  function*(cfg: GBrainConfig | null) {
    return yield* postgresGate.withPermit(
      Effect.suspend(() => {
        if (postgresEngine) return Effect.succeed(postgresEngine);
        const engineConfig = {
          engine: 'postgres' as const,
          database_url: cfg?.database_url,
          database_path: cfg?.database_path,
        };
        return createEngineEffect(engineConfig).pipe(
          Effect.flatMap((engine) =>
            Effect.tryPromise({
              try: () => engine.connect(engineConfig),
              catch: () => null,
            }).pipe(
              Effect.flatMap((connected) => {
                if (connected === null) {
                  return Effect.tryPromise({
                    try: () => engine.disconnect(),
                    catch: () => undefined,
                  }).pipe(Effect.as(null));
                }
                return Effect.sync(() => {
                  postgresEngine = engine;
                  return engine;
                });
              }),
            ),
          ),
          Effect.catch(() => Effect.succeed(null)),
        );
      }),
    );
  },
);

/** Warm the direct Postgres resolver inside the caller's Effect runtime. */
export const warmReflex = Effect.fn('RetrievalReflex.warm')(
  function*() {
    const cfg = yield* Effect.sync(loadConfig);
    if (reflexEnabled(cfg) && isPostgres(cfg)) {
      yield* getPostgresEngine(cfg);
    }
  },
);

/** Dispose the direct Postgres resolver inside the owning Effect runtime. */
export const disposeReflex = Effect.fn('RetrievalReflex.dispose')(
  function*() {
    yield* postgresGate.withPermit(
      Effect.suspend(() => {
        const engine = postgresEngine;
        postgresEngine = null;
        return engine
          ? Effect.tryPromise({
              try: () => engine.disconnect(),
              catch: () => undefined,
            }).pipe(Effect.catch(() => Effect.void))
          : Effect.void;
      }),
    );
  },
);

function writeHeartbeat(cfg: GBrainConfig | null, count: number): void {
  try {
    mkdirSync(join(homedir(), '.gbrain', 'integrations', 'retrieval-reflex'), { recursive: true });
    const engine = cfg?.engine ?? 'unknown';
    appendFileSync(
      HEARTBEAT_PATH,
      JSON.stringify({ ts: new Date().toISOString(), event: 'inject', pointers: count, engine }) + '\n',
    );
  } catch {
    /* heartbeat is advisory; never block the turn */
  }
}
