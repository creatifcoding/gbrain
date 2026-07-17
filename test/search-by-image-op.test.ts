// Commit 2 (Phase 2): search_by_image MCP op trust boundary and spend cap.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { operationServicesLayerFor } from '../src/core/effect/operation-runtime.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { getTodaySpendCents, recordSpend } from '../src/core/spend-log.ts';
import { makeGatewayTestRuntimeLayer } from './helpers/ai-gateway.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
let tmpRoot: string;

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
  31, 21, 196, 137, 0, 0, 0, 12, 73, 68, 65, 84, 8, 87, 99, 248, 207, 192, 0, 0, 0, 3, 0, 1,
  90, 12, 105, 240, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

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
  tmpRoot = mkdtempSync(join(tmpdir(), 'gbrain-search-by-image-op-'));
});

const op = () => operationsByName.search_by_image;

function runImageOp(
  context: OperationContext,
  params: Record<string, unknown>,
): Promise<unknown> {
  const gatewayLayer = makeGatewayTestRuntimeLayer({
    config: {
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 1536,
      embedding_multimodal_model: 'voyage:voyage-multimodal-3',
    },
    provider: {
      embedMultimodal: async (_config, inputs) =>
        inputs.map(() => new Float32Array(1024).fill(0.1)),
    },
  });

  return Effect.runPromise(
    op().handler(context, params).pipe(
      Effect.provide(operationServicesLayerFor(engine)),
      Effect.provide(gatewayLayer),
    ),
  );
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
    return new Error('Expected operation to fail');
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

describe('search_by_image op — D18 remote image_path ban', () => {
  test('rejects image_path when ctx.remote=true', async () => {
    const path = join(tmpRoot, 'test.png');
    writeFileSync(path, PNG_BYTES);
    const err = await captureError(runImageOp(
      { engine, remote: true, auth: { token: 't', clientId: 'c1', scopes: ['read'] } } as any,
      { image_path: path },
    ));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('permission_denied');
  });

  test('accepts image_path when ctx.remote=false (local CLI)', async () => {
    const path = join(tmpRoot, 'test.png');
    writeFileSync(path, PNG_BYTES);
    const results = await runImageOp(
      { engine, remote: false } as any,
      { image_path: path },
    );
    expect(Array.isArray(results)).toBe(true);
  });
});

describe('search_by_image op — input validation', () => {
  test('rejects missing all three inputs', async () => {
    const err = await captureError(runImageOp(
      { engine, remote: false } as any,
      {},
    ));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/image_path|image_url|image_data/);
  });

  test('rejects multiple inputs together', async () => {
    const path = join(tmpRoot, 'test.png');
    writeFileSync(path, PNG_BYTES);
    const err = await captureError(runImageOp(
      { engine, remote: false } as any,
      { image_path: path, image_data: PNG_BYTES.toString('base64') },
    ));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/only one of/);
  });
});

describe('search_by_image op — D23-#6 spend cap', () => {
  test('blocks remote call when daily spend already at budget', async () => {
    await engine.setConfig('search.image_query.daily_budget_usd_per_client', '0.05');
    await recordSpend(engine, {
      clientId: 'client_a',
      operation: 'search_by_image',
      spendCents: 5,
    });
    expect(await getTodaySpendCents(engine, 'client_a')).toBeGreaterThanOrEqual(5);

    const err = await captureError(runImageOp(
      { engine, remote: true, auth: { token: 't', clientId: 'client_a', scopes: ['read'] } } as any,
      { image_data: PNG_BYTES.toString('base64') },
    ));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('Daily Voyage spend cap reached');
  });

  test('allows remote call when under budget', async () => {
    await engine.setConfig('search.image_query.daily_budget_usd_per_client', '5');
    const results = await runImageOp(
      { engine, remote: true, auth: { token: 't', clientId: 'client_b', scopes: ['read'] } } as any,
      { image_data: PNG_BYTES.toString('base64') },
    );
    expect(Array.isArray(results)).toBe(true);

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await getTodaySpendCents(engine, 'client_b')).toBeGreaterThan(0);
  });

  test('local CLI calls bypass the budget gate', async () => {
    await engine.setConfig('search.image_query.daily_budget_usd_per_client', '0.01');
    await recordSpend(engine, {
      clientId: 'somebody',
      operation: 'search_by_image',
      spendCents: 100,
    });
    const path = join(tmpRoot, 'local.png');
    writeFileSync(path, PNG_BYTES);
    const results = await runImageOp(
      { engine, remote: false } as any,
      { image_path: path },
    );
    expect(Array.isArray(results)).toBe(true);
  });
});
