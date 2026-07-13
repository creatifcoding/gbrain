import { createHash } from 'crypto';
import { realpathSync, statSync } from 'fs';
import { resolve } from 'path';
import { performSync } from '../commands/sync.ts';
import type { SyncResult } from '../commands/sync.ts';
import type { BrainEngine } from './engine.ts';
import { serializePageToMarkdown } from './markdown.ts';
import {
  getStorageTier,
  loadStorageConfig,
  normalizeAndValidateStorageConfig,
} from './storage-config.ts';
import { assertValidSourceId } from './source-id.ts';
import { validateSlug } from './utils.ts';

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

/** A safe error surface for invalid migration configuration. */
export class GBrainMigrationStorageConfigError extends Error {
  constructor(message = 'Migration storage configuration is invalid.') {
    super(message);
    this.name = 'GBrainMigrationStorageConfigError';
  }
}

/** A safe error surface for inventory rows and read failures. */
export class GBrainMigrationInventoryError extends Error {
  constructor(message = 'Migration inventory could not be read.') {
    super(message);
    this.name = 'GBrainMigrationInventoryError';
  }
}

/** A safe error surface for a failed disposable projection rebuild. */
export class GBrainMigrationRebuildError extends Error {
  constructor() {
    super('Migration projection rebuild failed.');
    this.name = 'GBrainMigrationRebuildError';
  }
}

function canonicalMigrationRepoPath(repoPath: string): string {
  if (typeof repoPath !== 'string' || repoPath.trim().length === 0) {
    throw new GBrainMigrationStorageConfigError('An explicit repository path is required.');
  }

  try {
    const canonicalPath = realpathSync(resolve(repoPath));
    if (!statSync(canonicalPath).isDirectory()) {
      throw new Error('not a directory');
    }
    return canonicalPath;
  } catch {
    throw new GBrainMigrationStorageConfigError('Repository path must name an existing directory.');
  }
}


function assertMigrationPageRef(sourceId: string, slug: string): void {
  try {
    assertValidSourceId(sourceId);
    validateSlug(slug);
  } catch {
    throw new GBrainMigrationInventoryError('Migration inventory contains an invalid page reference.');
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
      throw new GBrainMigrationStorageConfigError('Migration storage configuration is required.');
    }
    return normalizeAndValidateStorageConfig(loaded);
  } catch (error) {
    if (error instanceof GBrainMigrationStorageConfigError) throw error;
    throw new GBrainMigrationStorageConfigError();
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
    throw new GBrainMigrationStorageConfigError('Migration storage configuration is invalid.');
  }
}

/**
 * Build a deterministic non-deleted page inventory from gbrain's canonical
 * page/tag projection. The engine ref enumeration excludes soft-deleted pages.
 */
export async function inventoryMigrationProjection(
  engine: BrainEngine,
  config: GBrainMigrationStorageConfig,
): Promise<GBrainMigrationInventory> {
  let refs: Array<{ source_id: string; slug: string }>;
  try {
    refs = await engine.listAllPageRefs();
  } catch {
    throw new GBrainMigrationInventoryError();
  }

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
    assertMigrationPageRef(sourceId, slug);

    try {
      const page = await engine.getPage(slug, { sourceId });
      if (!page || page.source_id !== sourceId || page.slug !== slug) {
        throw new GBrainMigrationInventoryError('Migration page reference could not be resolved.');
      }

      const tags = [...await engine.getTags(slug, { sourceId })].sort();
      const canonicalMarkdown = textEncoder.encode(serializePageToMarkdown(page, tags));
      entries.push({
        sourceId,
        slug,
        tier: classifyMigrationStorageTier(slug, config),
        canonicalMarkdown,
        contentDigest: createHash('sha256').update(canonicalMarkdown).digest('hex'),
      });
    } catch (error) {
      if (error instanceof GBrainMigrationInventoryError || error instanceof GBrainMigrationStorageConfigError) {
        throw error;
      }
      throw new GBrainMigrationInventoryError();
    }
  }

  return { entries, inventoryDigest: inventoryDigest(entries) };
}

/**
 * Rebuild the disposable markdown projection from the explicit canonical repo.
 * Network, embedding, and extraction work are deliberately disabled.
 */
export async function rebuildMigrationProjection(
  engine: BrainEngine,
  repoPath: string,
): Promise<GBrainMigrationRebuildResult> {
  const canonicalRepoPath = canonicalMigrationRepoPath(repoPath);
  const config = loadMigrationStorageConfig(canonicalRepoPath);

  let sync: SyncResult;
  try {
    sync = await performSync(engine, {
      repoPath: canonicalRepoPath,
      full: true,
      noPull: true,
      noEmbed: true,
      noExtract: true,
    });
  } catch {
    throw new GBrainMigrationRebuildError();
  }

  const inventory = await inventoryMigrationProjection(engine, config);
  return {
    succeeded: sync.status === 'synced' || sync.status === 'first_sync' || sync.status === 'up_to_date',
    sync,
    inventory,
  };
}
