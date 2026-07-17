import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import type { BrainEngine } from '../src/core/engine.ts';
import { BrainLiveQuery, BrainSql, BrainStore } from '../src/core/effect/services.ts';
import { makeBrainStorageLayerFromEngine } from '../src/core/effect/storage-layer.ts';


describe('canonical Effect storage layer', () => {
  test('exposes domain and SQL capabilities without exposing the Promise driver', async () => {
    const calls: string[] = [];
    const engine = {
      kind: 'pglite' as const,
      async getPage(slug: string) {
        calls.push(`getPage:${slug}`);
        return null;
      },
      async executeRaw<Row extends Record<string, unknown>>(query: string) {
        calls.push(`query:${query}`);
        return [{ count: 1 }] as unknown as Row[];
      },
      async executeRawDirect<Row extends Record<string, unknown>>(query: string) {
        calls.push(`direct:${query}`);
        return [{ count: 2 }] as unknown as Row[];
      },
    } as unknown as BrainEngine;

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* BrainStore;
        const sql = yield* BrainSql;
        const liveQuery = yield* BrainLiveQuery;
        const liveQuerySupported = yield* liveQuery.supported;
        const stored = yield* store.getPage('notes/effect-storage', { sourceId: 'default' });
        const rows = yield* sql.query('SELECT 1 AS count');
        return { stored, rows, liveQuerySupported };
      }).pipe(Effect.provide(makeBrainStorageLayerFromEngine(engine))),
    );

    expect(result.stored).toBeNull();
    expect(result.rows).toEqual([{ count: 1 }]);
    expect(result.liveQuerySupported).toBe(false);
    expect(calls).toEqual([
      'getPage:notes/effect-storage',
      'query:SELECT 1 AS count',
    ]);
    expect(result).not.toHaveProperty('engine');
  });
});
