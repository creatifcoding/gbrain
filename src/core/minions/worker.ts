import { readFileSync } from 'node:fs';

export { MinionWorkerService, makeMinionWorkerLayer, makeMinionWorkerService } from './worker-effect.ts';
export type {
  MinionWorkerEffectService,
  MinionWorkerHealth,
  UnhealthyReason,
} from './worker-effect.ts';

/** Infrastructure interruptions relinquish the fence for stalled-job recovery. */
export const INFRASTRUCTURE_ABORT_REASONS = new Set([
  'lock-renewal-failed',
  'lock-lost',
]);

/** Parse Linux anonymous/shared RSS fields, returning bytes when available. */
export function parseRssFromProcStatus(status: string): number | null {
  const anon = status.match(/^RssAnon:\s+(\d+)/m)?.[1];
  const shmem = status.match(/^RssShmem:\s+(\d+)/m)?.[1];
  if (anon === undefined && shmem === undefined) return null;
  return (Number(anon ?? 0) + Number(shmem ?? 0)) * 1024;
}

/** Prefer precise Linux RSS accounting, falling back to the runtime counter. */
export function getAccurateRss(
  readStatus: () => string = () => readFileSync('/proc/self/status', 'utf8'),
): number {
  try {
    const parsed = parseRssFromProcStatus(readStatus());
    if (parsed !== null) return parsed;
  } catch {
    // /proc is unavailable outside Linux containers and on several test hosts.
  }
  return process.memoryUsage().rss;
}

