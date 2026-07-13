import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { z } from 'zod';

import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainError } from '../src/core/types.ts';
import {
  OperationError,
  operationsByName,
  type OperationContext,
} from '../src/core/operations.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { runOp } from './helpers/operations.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

type A2Operation =
  | 'get_chunks'
  | 'log_ingest'
  | 'get_ingest_log'
  | 'get_versions'
  | 'revert_version'
  | 'takes_list'
  | 'takes_search'
  | 'takes_scorecard'
  | 'takes_calibration'
  | 'get_recent_salience'
  | 'find_anomalies'
  | 'find_contradictions'
  | 'find_trajectory'
  | 'chronicle_day'
  | 'chronicle_on_this_day'
  | 'chronicle_since'
  | 'chronicle_last_seen'
  | 'ontology_get'
  | 'ontology_propose'
  | 'ontology_dimensions'
  | 'ontology_conflicts'
  | 'code_callers'
  | 'code_callees'
  | 'schema_review_orphans'
  | 'file_list'
  | 'file_upload'
  | 'file_url'
  | 'whoami';

const A2_OPERATIONS: readonly A2Operation[] = [
  'get_chunks',
  'log_ingest',
  'get_ingest_log',
  'get_versions',
  'revert_version',
  'takes_list',
  'takes_search',
  'takes_scorecard',
  'takes_calibration',
  'get_recent_salience',
  'find_anomalies',
  'find_contradictions',
  'find_trajectory',
  'chronicle_day',
  'chronicle_on_this_day',
  'chronicle_since',
  'chronicle_last_seen',
  'ontology_get',
  'ontology_propose',
  'ontology_dimensions',
  'ontology_conflicts',
  'code_callers',
  'code_callees',
  'schema_review_orphans',
  'file_list',
  'file_upload',
  'file_url',
  'whoami',
];

const EFFECT_PROBES: Record<A2Operation, Record<string, unknown>> = {
  get_chunks: { slug: 'a2/chunks' },
  log_ingest: { source_type: 'a2', source_ref: 'effect-probe', pages_updated: [], summary: 'probe' },
  get_ingest_log: { limit: 1 },
  get_versions: { slug: 'a2/version' },
  revert_version: { slug: 'a2/version', version_id: 1 },
  takes_list: { limit: 1 },
  takes_search: { query: 'a2' },
  takes_scorecard: { holder: 'world' },
  takes_calibration: { holder: 'world', bucket_size: 0.5 },
  get_recent_salience: { days: 1, limit: 1, recency_bias: 'on' },
  find_anomalies: { since: '2026-01-15', lookback_days: 30, sigma: 1.5 },
  find_contradictions: { limit: 1 },
  find_trajectory: { entity_slug: 'a2/trajectory' },
  chronicle_day: { date: '2026-01-15' },
  chronicle_on_this_day: { date: '2026-01-15' },
  chronicle_since: { date: '2026-01-15' },
  chronicle_last_seen: { entity: 'a2/person' },
  ontology_get: { entity: 'a2/person' },
  ontology_propose: { entity: 'a2/person', dimension: 'role', value: 'tester' },
  ontology_dimensions: {},
  ontology_conflicts: {},
  code_callers: { symbol: 'a2Symbol' },
  code_callees: { symbol: 'a2Symbol' },
  schema_review_orphans: { limit: 1 },
  file_list: { slug: 'a2/file' },
  file_upload: { path: '/a2-effect-probe.txt' },
  file_url: { storage_path: 'a2/file.txt' },
  whoami: {},
};

const LocalIdentity = z.object({
  transport: z.literal('local'),
  scopes: z.array(z.string()),
});
const ChunkRows = z.array(z.object({
  chunk_index: z.number(),
  chunk_text: z.string(),
}));
const IngestRows = z.array(z.object({
  source_ref: z.string(),
  source_type: z.string(),
  pages_updated: z.array(z.string()),
}));
const VersionRows = z.array(z.object({
  compiled_truth: z.string(),
}));
const TakesRows = z.array(z.object({
  holder: z.string(),
  claim: z.string(),
}));
const SalienceRows = z.array(z.object({
  slug: z.string(),
}));
const AnomalyRows = z.array(z.object({
  cohort_kind: z.enum(['tag', 'type']),
  cohort_value: z.string(),
  count: z.number(),
  page_slugs: z.array(z.string()),
}));
const ChronicleRows = z.array(z.object({
  date: z.string(),
  summary: z.string(),
}));
const LastSeen = z.object({
  entity_slug: z.string(),
  last_date: z.string().nullable(),
  last_event_slug: z.string().nullable(),
  days_ago: z.number().nullable(),
});

let engine: PGLiteEngine;

const A2_CONFIG = { engine: 'pglite' } as const;

function makeContext(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    engine,
    config: A2_CONFIG,
    logger: console,
    dryRun: false,
    remote: false,
    sourceId: 'default',
    ...overrides,
  };
}

async function callOperation(
  name: A2Operation,
  params: Record<string, unknown>,
  context = makeContext(),
): Promise<unknown> {
  return runOp(engine, name, context, params);
}

async function failureFrom(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected operation execution to reject');
}

// Effect construction must not touch the legacy engine directly. It forces
// domain operations to request BrainStore/BrainSql inside the Effect instead.
const effectProbeEngine = new Proxy(
  { kind: 'pglite' } as unknown as BrainEngine,
  {
    get(_target, property) {
      if (property === 'kind') return 'pglite';
      throw new Error(`unexpected direct ctx.engine access while constructing an Effect: ${String(property)}`);
    },
  },
);

function effectFromHandler(
  name: A2Operation,
  context: OperationContext,
  params: Record<string, unknown>,
): void {
  const result = operationsByName[name].handler(context, params);
  if (!Effect.isEffect(result)) {
    // The temporary Promise implementations may reject while the red contract
    // runs; observe that rejection so it cannot leak to a later test file.
    void Promise.resolve(result).catch(() => undefined);
    expect(
      Effect.isEffect(result),
      `${name}.handler must synchronously construct an Effect before execution`,
    ).toBe(true);
  }
}

async function seedTimelineEntry(slug: string, date: string, summary: string, sourceId = 'default'): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO timeline_entries (page_id, date, source, summary)
     SELECT id, $1::date, 'a2-effect', $2 FROM pages WHERE slug = $3 AND source_id = $4`,
    [date, summary, slug, sourceId],
  );
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

describe('G4.4 A2+E Effect handler construction', () => {
  for (const name of A2_OPERATIONS) {
    if (name === 'whoami') continue;

    test(`${name} synchronously constructs an Effect without direct engine access`, () => {
      effectFromHandler(
        name,
        makeContext({ engine: effectProbeEngine, dryRun: operationsByName[name].mutating === true }),
        EFFECT_PROBES[name],
      );
    });
  }

  test('whoami synchronously constructs and resolves the local identity Effect', async () => {
    effectFromHandler(
      'whoami',
      makeContext({ engine: effectProbeEngine }),
      EFFECT_PROBES.whoami,
    );
    const identity = LocalIdentity.parse(await callOperation(
      'whoami',
      EFFECT_PROBES.whoami,
      makeContext({ engine: effectProbeEngine }),
    ));

    expect(identity).toEqual({ transport: 'local', scopes: [] });
  });
});

describe('G4.4 A2+E observable operation contracts through runOp', () => {
  test('preserves chunk order, bounded ingest pagination, and remote version fence stripping', async () => {
    const chunkPage = await engine.putPage('a2/chunks', {
      type: 'note',
      title: 'chunk contract',
      compiled_truth: 'chunk contract',
    });
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
       VALUES ($1, 1, 'second chunk', 'compiled_truth'),
              ($1, 0, 'first chunk', 'compiled_truth')`,
      [chunkPage.id],
    );

    const chunks = ChunkRows.parse(await callOperation('get_chunks', { slug: 'a2/chunks' }));
    expect(chunks.map((chunk) => chunk.chunk_text)).toEqual(['first chunk', 'second chunk']);

    await callOperation('log_ingest', {
      source_type: 'a2-effect',
      source_ref: 'earlier-run',
      pages_updated: ['a2/chunks'],
      summary: 'earlier',
    });
    await engine.executeRaw(
      `UPDATE ingest_log SET created_at = '2026-01-01T00:00:00Z' WHERE source_ref = 'earlier-run'`,
    );
    await callOperation('log_ingest', {
      source_type: 'a2-effect',
      source_ref: 'latest-run',
      pages_updated: ['a2/chunks'],
      summary: 'latest',
    });

    const ingest = IngestRows.parse(await callOperation('get_ingest_log', { limit: 1 }));
    expect(ingest).toEqual([{
      source_ref: 'latest-run',
      source_type: 'a2-effect',
      pages_updated: ['a2/chunks'],
    }]);

    const versionBody = `Public version\n${TAKES_FENCE_BEGIN}\nprivate take\n${TAKES_FENCE_END}\nEnd`;
    await engine.putPage('a2/version', {
      type: 'note',
      title: 'default version',
      compiled_truth: versionBody,
    });
    await engine.createVersion('a2/version', { sourceId: 'default' });
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('a2-other', 'A2 other source')`,
    );
    await engine.putPage('a2/version', {
      type: 'note',
      title: 'other version',
      compiled_truth: 'other source must not leak',
    }, { sourceId: 'a2-other' });
    await engine.createVersion('a2/version', { sourceId: 'a2-other' });

    const versions = VersionRows.parse(await callOperation(
      'get_versions',
      { slug: 'a2/version' },
      makeContext({ remote: true, takesHoldersAllowList: ['world'] }),
    ));
    expect(versions).toHaveLength(1);
    expect(versions[0].compiled_truth).toContain('Public version');
    expect(versions[0].compiled_truth).not.toContain(TAKES_FENCE_BEGIN);
    expect(versions[0].compiled_truth).not.toContain('private take');
    expect(versions[0].compiled_truth).not.toContain('other source');
  });

  test('preserves takes visibility, salience filtering, and deterministic anomaly cohorts', async () => {
    const takesPage = await engine.putPage('a2/takes', {
      type: 'note',
      title: 'takes contract',
      compiled_truth: 'takes contract',
    });
    await engine.addTakesBatch([
      { page_id: takesPage.id, row_num: 1, claim: 'public A2 claim', kind: 'fact', holder: 'world', weight: 1 },
      { page_id: takesPage.id, row_num: 2, claim: 'private A2 claim', kind: 'take', holder: 'brain', weight: 0.8 },
    ]);

    const visibleTakes = TakesRows.parse(await callOperation(
      'takes_list',
      { page_slug: 'a2/takes', limit: 10 },
      makeContext({ remote: true, takesHoldersAllowList: ['world'] }),
    ));
    expect(visibleTakes).toEqual([{ holder: 'world', claim: 'public A2 claim' }]);

    await engine.putPage('a2/salience/only', {
      type: 'note',
      title: 'salient contract',
      compiled_truth: 'salient contract',
    });
    await engine.executeRaw(
      `UPDATE pages SET emotional_weight = 10, updated_at = now() WHERE slug = 'a2/salience/only'`,
    );
    const salience = SalienceRows.parse(await callOperation('get_recent_salience', {
      days: 1,
      limit: 1,
      slugPrefix: 'a2/salience/',
      recency_bias: 'on',
    }));
    expect(salience).toEqual([{ slug: 'a2/salience/only' }]);

    await engine.putPage('a2/anomaly/baseline', {
      type: 'note',
      title: 'baseline',
      compiled_truth: 'baseline',
    });
    await engine.executeRaw(
      `UPDATE pages SET updated_at = '2025-12-16T12:00:00Z' WHERE slug = 'a2/anomaly/baseline'`,
    );
    for (let index = 0; index < 8; index++) {
      const slug = `a2/anomaly/current-${index}`;
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug });
      await engine.executeRaw(
        `UPDATE pages SET updated_at = '2026-01-15T12:00:00Z' WHERE slug = $1`,
        [slug],
      );
    }

    const anomalies = AnomalyRows.parse(await callOperation('find_anomalies', {
      since: '2026-01-15',
      lookback_days: 30,
      sigma: 1.5,
    }));
    expect(anomalies).toContainEqual(expect.objectContaining({
      cohort_kind: 'type',
      cohort_value: 'note',
      count: 8,
      page_slugs: expect.arrayContaining(['a2/anomaly/current-0', 'a2/anomaly/current-7']),
    }));
  });

  test('preserves chronicle source scope, chronological pagination, and last-seen arithmetic', async () => {
    await engine.putPage('a2/person', {
      type: 'person',
      title: 'A2 person',
      compiled_truth: 'person',
    });
    await seedTimelineEntry('a2/person', '2026-01-15', 'first sighting');
    await seedTimelineEntry('a2/person', '2026-01-16', 'last sighting');

    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('a2-other', 'A2 other source')`,
    );
    await engine.putPage('a2/person', {
      type: 'person',
      title: 'other source person',
      compiled_truth: 'other',
    }, { sourceId: 'a2-other' });
    await seedTimelineEntry('a2/person', '2026-01-17', 'other source sighting', 'a2-other');

    const since = ChronicleRows.parse(await callOperation('chronicle_since', {
      date: '2026-01-15',
      limit: 2,
    }));
    expect(since.map((entry) => entry.summary)).toEqual(['first sighting', 'last sighting']);

    const lastSeen = LastSeen.parse(await callOperation('chronicle_last_seen', {
      entity: 'a2/person',
      asof: '2026-01-20',
    }));
    expect(lastSeen).toEqual({
      entity_slug: 'a2/person',
      last_date: '2026-01-16',
      last_event_slug: null,
      days_ago: 4,
    });
  });

  test('preserves plain validation defects and the explicit legacy Postgres file bridge', async () => {
    const trajectoryFailure = await failureFrom(callOperation('find_trajectory', {}));
    expect(trajectoryFailure).toBeInstanceOf(Error);
    expect(trajectoryFailure).not.toBeInstanceOf(OperationError);
    if (!(trajectoryFailure instanceof Error)) {
      throw new Error('find_trajectory failure did not preserve an Error identity');
    }
    expect(trajectoryFailure.message).toBe('find_trajectory requires entity_slug (string)');

    for (const [name, params] of [
      ['file_list', {}],
      ['file_url', { storage_path: 'a2/missing.pdf' }],
    ] as const) {
      const bridgeFailure = await failureFrom(callOperation(name, params));
      expect(bridgeFailure).toBeInstanceOf(GBrainError);
    }

    const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-a2-file-'));
    const target = join(tmpDir, 'target.txt');
    const symlink = join(tmpDir, 'linked.txt');
    writeFileSync(target, 'sensitive');
    symlinkSync(target, symlink);
    try {
      const uploadFailure = await failureFrom(callOperation(
        'file_upload',
        { path: symlink, page_slug: 'a2/file' },
      ));
      expect(uploadFailure).toBeInstanceOf(OperationError);
      if (!(uploadFailure instanceof OperationError)) {
        throw new Error('file_upload path validation did not preserve OperationError identity');
      }
      expect(uploadFailure.toJSON()).toEqual({
        error: 'invalid_params',
        message: `Symlinks are not allowed for upload: ${symlink}`,
        suggestion: undefined,
        docs: undefined,
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
