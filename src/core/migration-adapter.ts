import { Effect, Layer } from 'effect';

import { performSync } from '../commands/sync.ts';
import type { BrainEngine } from './engine.ts';
import {
  GBrainMigrationRebuildError,
  GBrainMigrationRebuilder,
  type GBrainMigrationRebuilderService,
} from './migration.ts';

const rebuildError = () =>
  new GBrainMigrationRebuildError({
    message: 'Migration projection rebuild failed.',
  });

/**
 * Foreign database-driver adapter for the canonical migration rebuild service.
 * The Promise-shaped driver is captured here and never crosses into reusable
 * migration or consuming package contracts.
 */
export function makeGBrainMigrationRebuilderFromEngine(
  engine: BrainEngine,
): GBrainMigrationRebuilderService {
  const rebuild = Effect.fn('GbrainMigrationRebuilder.rebuild')(
    (repoPath: string) =>
      performSync(engine, {
        repoPath,
        full: true,
        noPull: true,
        noEmbed: true,
        noExtract: true,
      }).pipe(Effect.mapError(rebuildError)),
  );

  return GBrainMigrationRebuilder.of({ rebuild });
}

export function makeGBrainMigrationRebuilderLayerFromEngine(
  engine: BrainEngine,
) {
  return Layer.succeed(
    GBrainMigrationRebuilder,
    makeGBrainMigrationRebuilderFromEngine(engine),
  );
}
