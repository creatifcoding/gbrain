import { createHash } from 'crypto';
import { realpathSync, statSync } from 'fs';
import { resolve } from 'path';
import { Context, Effect, Schema } from 'effect';
import type { SyncResult } from '../commands/sync.ts';
import { serializePageToMarkdown } from './markdown.ts';
import {
  getStorageTier,
  loadStorageConfig,
  normalizeAndValidateStorageConfig,
} from './storage-config.ts';
import { assertValidSourceId } from './source-id.ts';
import { validateSlug } from './utils.ts';
import { BrainStore } from './effect/services.ts';
import type { AiGateway } from './ai/gateway.ts';

const textEncoder = new TextEncoder();

/**
 * Canonical gbrain storage-tier translation. This describes gbrain's own
 * storage rules only; consumers must not reinterpret it as another schema.
 */
export interface GBrainMigrationStorageConfig {
  db_tracked: string[];
  db_only: string[];
}

export type GBrainMigrationTier = 'db_tracked' | 'db_only' | 'unspecified';

/**
 * A single deterministic migration projection entry.
 *
 * `sourceId` and `slug` are validated gbrain identities for local projection
 * use; they are not authorization grants or externally safe identifiers.
 */
export interface GBrainMigrationInventoryEntry {
  sourceId: string;
  slug: string;
  tier: GBrainMigrationTier;
  canonicalMarkdown: Uint8Array;
  contentDigest: string;
}

export interface GBrainMigrationInventory {
  entries: GBrainMigrationInventoryEntry[];
  inventoryDigest: string;
}

/** The sync result is retained so callers cannot mistake a partial rebuild for success. */
export interface GBrainMigrationRebuildResult {
  succeeded: boolean;
  sync: SyncResult;
  inventory: GBrainMigrationInventory;
}

/** A safe typed error surface for invalid migration configuration. */
export class GBrainMigrationStorageConfigError extends Schema.TaggedErrorClass<GBrainMigrationStorageConfigError>(
  '@gbrain/core/migration/GBrainMigrationStorageConfigError',
)('GBrainMigrationStorageConfigError', {
  message: Schema.String,
}) {}

/** A safe typed error surface for inventory rows and read failures. */
export class GBrainMigrationInventoryError extends Schema.TaggedErrorClass<GBrainMigrationInventoryError>(
  '@gbrain/core/migration/GBrainMigrationInventoryError',
)('GBrainMigrationInventoryError', {
  message: Schema.String,
}) {}

/** A safe typed error surface for a failed disposable projection rebuild. */
export class GBrainMigrationRebuildError extends Schema.TaggedErrorClass<GBrainMigrationRebuildError>(
  '@gbrain/core/migration/GBrainMigrationRebuildError',
)('GBrainMigrationRebuildError', {
  message: Schema.String,
}) {}

export interface GBrainMigrationRebuilderService {
  readonly rebuild: (
    repoPath: string,
  ) => Effect.Effect<SyncResult, GBrainMigrationRebuildError, AiGateway>;
}

/**
 * Explicit projection-rebuild capability. The database-driver adapter supplies
 * this service; reusable migration code never receives a Promise-shaped engine.
 */
export class GBrainMigrationRebuilder extends Context.Service<
  GBrainMigrationRebuilder,
  GBrainMigrationRebuilderService
>()('@gbrain/core/migration/GBrainMigrationRebuilder') {}

const storageConfigError = (message = 'Migration storage configuration is invalid.') =>
  new GBrainMigrationStorageConfigError({ message });

const inventoryError = (message = 'Migration inventory could not be read.') =>
  new GBrainMigrationInventoryError({ message });

const rebuildError = () =>
  new GBrainMigrationRebuildError({ message: 'Migration projection rebuild failed.' });

function canonicalMigrationRepoPath(repoPath: string): string {
  if (typeof repoPath !== 'string' || repoPath.trim().length === 0) {
    throw storageConfigError('An explicit repository path is required.');
  }

  try {
    const canonicalPath = realpathSync(resolve(repoPath));
    if (!statSync(canonicalPath).isDirectory()) {
      throw new Error('not a directory');
    }
    return canonicalPath;
  } catch {
    throw storageConfigError('Repository path must name an existing directory.');
  }
}


function assertMigrationPageRef(sourceId: string, slug: string): void {
  try {
    assertValidSourceId(sourceId);
    validateSlug(slug);
  } catch {
    throw inventoryError('Migration inventory contains an invalid page reference.');
  }
}


function inventoryDigest(entries: readonly GBrainMigrationInventoryEntry[]): string {
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(entry.sourceId);
    hash.update('\0');
    hash.update(entry.slug);
    hash.update('\0');
    hash.update(entry.tier);
    hash.update('\0');
    hash.update(entry.contentDigest);
    hash.update('\n');
  }
  return hash.digest('hex');
}

/**
 * Load the gbrain storage configuration at an explicit repository path.
 * Missing, empty, malformed, and conflicting configuration is rejected.
 */
export function loadMigrationStorageConfig(repoPath: string): GBrainMigrationStorageConfig {
  const canonicalRepoPath = canonicalMigrationRepoPath(repoPath);

  try {
    const loaded = loadStorageConfig(canonicalRepoPath, { emitWarnings: false });
    if (!loaded || (loaded.db_tracked.length === 0 && loaded.db_only.length === 0)) {
      throw storageConfigError('Migration storage configuration is required.');
    }
    return normalizeAndValidateStorageConfig(loaded);
  } catch (error) {
    if (error instanceof GBrainMigrationStorageConfigError) throw error;
    throw storageConfigError();
  }
}

/** Classify one gbrain page slug using explicit gbrain storage-tier inputs. */
export function classifyMigrationStorageTier(
  slug: string,
  config: GBrainMigrationStorageConfig,
): GBrainMigrationTier {
  try {
    return getStorageTier(validateSlug(slug), config);
  } catch {
    throw storageConfigError('Migration storage configuration is invalid.');
  }
}

/**
 * Build a deterministic non-deleted page inventory from gbrain's canonical
 * page/tag projection. The engine ref enumeration excludes soft-deleted pages.
 */
export const inventoryMigrationProjection = Effect.fn('GbrainMigration.inventoryProjection')(
  function*(config: GBrainMigrationStorageConfig) {
    const store = yield* BrainStore;
    const refs = [...(yield* store.listAllPageRefs().pipe(
      Effect.mapError(() => inventoryError()),
    ))];

    refs.sort((left, right) => {
      if (left.source_id !== right.source_id) {
        return left.source_id < right.source_id ? -1 : 1;
      }
      if (left.slug !== right.slug) {
        return left.slug < right.slug ? -1 : 1;
      }
      return 0;
    });

    const entries: GBrainMigrationInventoryEntry[] = [];
    for (const { source_id: sourceId, slug } of refs) {
      yield* Effect.try({
        try: () => assertMigrationPageRef(sourceId, slug),
        catch: () => inventoryError('Migration inventory contains an invalid page reference.'),
      });

      const page = yield* store.getPage(slug, { sourceId }).pipe(
        Effect.mapError(() => inventoryError()),
      );
      if (!page || page.source_id !== sourceId || page.slug !== slug) {
        return yield* Effect.fail(inventoryError('Migration page reference could not be resolved.'));
      }

      const tags = yield* store.getTags(slug, { sourceId }).pipe(
        Effect.mapError(() => inventoryError()),
      );
      let tier: GBrainMigrationTier;
      try {
        tier = classifyMigrationStorageTier(slug, config);
      } catch (cause) {
        return yield* Effect.fail(
          cause instanceof GBrainMigrationStorageConfigError
            ? cause
            : storageConfigError(),
        );
      }
      const canonicalMarkdown = textEncoder.encode(serializePageToMarkdown(page, [...tags].sort()));
      entries.push({
        sourceId,
        slug,
        tier,
        canonicalMarkdown,
        contentDigest: createHash('sha256').update(canonicalMarkdown).digest('hex'),
      });
    }

    return { entries, inventoryDigest: inventoryDigest(entries) };
  },
);

/**
 * Rebuild the disposable markdown projection from the explicit canonical repo.
 * Network, embedding, and extraction work are deliberately disabled.
 */
export const rebuildMigrationProjection = Effect.fn('GbrainMigration.rebuildProjection')(
  function*(repoPath: string) {
    const canonicalRepoPath = yield* Effect.try({
      try: () => canonicalMigrationRepoPath(repoPath),
      catch: (cause) =>
        cause instanceof GBrainMigrationStorageConfigError
          ? cause
          : storageConfigError(),
    });
    const config = yield* Effect.try({
      try: () => loadMigrationStorageConfig(canonicalRepoPath),
      catch: (cause) =>
        cause instanceof GBrainMigrationStorageConfigError
          ? cause
          : storageConfigError(),
    });
    const rebuilder = yield* GBrainMigrationRebuilder;
    const sync = yield* rebuilder.rebuild(canonicalRepoPath).pipe(
      Effect.catch(() => Effect.fail(rebuildError())),
    );
    const inventory = yield* inventoryMigrationProjection(config);
    return {
      succeeded: sync.status === 'synced' || sync.status === 'first_sync' || sync.status === 'up_to_date',
      sync,
      inventory,
    };
  },
);
