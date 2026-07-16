/**
 * advisor/collect-schema-pack.ts — schema-pack resolvability (a setup smell).
 *
 * Source-aware (#7): resolution goes through loadActivePack, which honors the
 * per-source + brain-wide config tiers. A healthy brain resolves to its pack (or
 * the gbrain-base default) and emits nothing; a brain configured to a pack that
 * isn't on disk surfaces a warn so the owner can fix the config.
 */

import { Effect } from 'effect';
import { BrainStore } from '../effect/services.ts';
import { loadActivePack } from '../schema-pack/load-active.ts';
import type { AdvisorCollector } from './types.ts';

export const collectSchemaPack: AdvisorCollector = {
  id: 'schema-pack',
  collect: (ctx) => Effect.gen(function* () {
    const store = yield* BrainStore;
    const dbConfig = yield* store.getConfig('schema_pack').pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    const name = dbConfig ?? ctx.config?.schema_pack ?? '(configured)';

    return yield* Effect.tryPromise({
      try: () => loadActivePack({
        cfg: ctx.config,
        remote: ctx.remote,
        dbConfig: dbConfig ?? undefined,
      }),
      catch: (cause) => cause,
    }).pipe(
      Effect.as([]),
      Effect.catch((error) => Effect.succeed([
        {
          id: 'schema_pack_unresolved',
          severity: 'warn' as const,
          title: `The configured schema pack "${name}" could not be resolved.`,
          detail: `${error instanceof Error ? error.message : String(error)}. Pick an installed pack or clear the override.`,
          fix: { command_argv: ['gbrain', 'schema', 'packs'] },
          collector: 'schema-pack',
          ask_user: true,
        },
      ])),
    );
  }),
};
