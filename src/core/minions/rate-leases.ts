/**
 * Lease-based rate limiter for outbound providers (e.g. anthropic:messages).
 *
 * Counter-based limiters leak capacity when a worker crashes mid-call
 * (counter never decrements). Leases are owner-tagged rows with an expires_at
 * timestamp — crash recovery is free: any row past expires_at is considered
 * dead on the next acquire and pruned before the active-count check.
 *
 * Two-phase acquire:
 *   1. Pre-prune: DELETE expired leases for this key (same txn).
 *   2. Check-then-insert under a txn-scoped advisory lock so two concurrent
 *      acquires can't both see "one slot left".
 *
 * The owner is always a Minion job id; the lease is CASCADE-tied to
 * minion_jobs so an out-of-band row DELETE (prune, cancel) doesn't leave
 * stale leases. Mid-call renewal bumps expires_at in-place.
 */

import { Effect } from 'effect';
import type { BrainEngine } from '../engine.ts';
import { MinionError } from '../effect/errors.ts';
import { isRetryableConnError } from '../retry-matcher.ts';

export interface LeaseAcquireResult {
  acquired: boolean;
  leaseId?: number;
  activeCount: number;
  maxConcurrent: number;
}

const DEFAULT_TTL_MS = 120_000;

export interface AcquireOpts {
  ttlMs?: number;
}

const sqlEffect = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new MinionError({
        reason: isRetryableConnError(cause)
          ? 'retryable_connection_failure'
          : 'sql_failure',
        operation,
        retryable: isRetryableConnError(cause),
      }),
  });

function hashKey(key: string): bigint {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash & (0x8000000000000000n - 1n);
}

/**
 * Acquires a rate lease in one engine transaction. The advisory lock, stale
 * row pruning, capacity check, and insert never cross an Effect boundary.
 */
export const acquireLease = (
  engine: BrainEngine,
  key: string,
  ownerJobId: number,
  maximum: number,
  options: AcquireOpts = {},
): Effect.Effect<LeaseAcquireResult, MinionError> => {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const lockKey = hashKey(key).toString();
  return sqlEffect('rate_lease.acquire', () => engine.transaction(async (transaction) => {
    await transaction.executeRaw('SELECT pg_advisory_xact_lock($1::bigint)', [lockKey]);
    await transaction.executeRaw(
      'DELETE FROM subagent_rate_leases WHERE key = $1 AND expires_at <= now()',
      [key],
    );
    const countRows = await transaction.executeRaw<{ count: string | number }>(
      'SELECT count(*)::text AS count FROM subagent_rate_leases WHERE key = $1',
      [key],
    );
    const activeCount = Number.parseInt(String(countRows[0]?.count ?? '0'), 10);
    if (activeCount >= maximum) return { acquired: false, activeCount, maxConcurrent: maximum };
    const inserted = await transaction.executeRaw<{ id: number }>(
      `INSERT INTO subagent_rate_leases (key, owner_job_id, expires_at)
       VALUES ($1, $2, now() + ($3::double precision * interval '1 millisecond'))
       RETURNING id`,
      [key, ownerJobId, ttlMs],
    );
    return {
      acquired: true,
      leaseId: inserted[0]!.id,
      activeCount: activeCount + 1,
      maxConcurrent: maximum,
    };
  }));
};

export const renewLease = (
  engine: BrainEngine,
  leaseId: number,
  ttlMs = DEFAULT_TTL_MS,
): Effect.Effect<boolean, MinionError> =>
  sqlEffect('rate_lease.renew', () => engine.executeRaw<{ id: number }>(
    `UPDATE subagent_rate_leases
     SET expires_at = now() + ($2::double precision * interval '1 millisecond')
     WHERE id = $1
     RETURNING id`,
    [leaseId, ttlMs],
  )).pipe(Effect.map((rows) => rows.length > 0));

export const releaseLease = (
  engine: BrainEngine,
  leaseId: number,
): Effect.Effect<void, MinionError> =>
  sqlEffect('rate_lease.release', () =>
    engine.executeRaw('DELETE FROM subagent_rate_leases WHERE id = $1', [leaseId]),
  ).pipe(Effect.asVoid);

export const renewLeaseWithBackoff = (
  engine: BrainEngine,
  leaseId: number,
  ttlMs = DEFAULT_TTL_MS,
): Effect.Effect<boolean, never> => {
  const delays = [0, 250, 500, 1000] as const;
  const attempt = (index: number): Effect.Effect<boolean, never> =>
    Effect.sleep(delays[index]).pipe(
      Effect.andThen(renewLease(engine, leaseId, ttlMs)),
      Effect.catch((error) =>
        error.reason === 'retryable_connection_failure' && index + 1 < delays.length
          ? attempt(index + 1)
          : Effect.succeed(false)),
    );
  return attempt(0);
};
