import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { Effect as EffectType, Layer as LayerType } from 'effect';

import {
  OperationError,
  operationsByName,
  type Operation,
  type OperationContext,
  type OperationServices,
} from '../src/core/operations.ts';
import { BudgetExhausted, BudgetTrackerService } from '../src/core/budget/budget-tracker.ts';

const OPERATION_RUNTIME_MODULE_PATH = '../src/core/effect/operation-runtime.ts';
const EFFECT_ERRORS_MODULE_PATH = '../src/core/effect/errors.ts';
const EFFECT_SERVICES_MODULE_PATH = '../src/core/effect/services.ts';

interface RuntimeModules {
  readonly runtime: {
    readonly makeOperationServicesLayer: (engine: object) => LayerType.Layer<OperationServices>;
    readonly operationServicesLayerFor: (engine: object) => LayerType.Layer<OperationServices>;
    readonly runHandler: (
      operation: unknown,
      context: unknown,
      params: Record<string, unknown>,
    ) => EffectType.Effect<unknown, unknown, OperationServices>;
  };
  readonly errors: {
    readonly BrainEngineError: new (input: {
      readonly reason: 'domain_method_failed';
      readonly operation: string;
      readonly retryable: boolean;
    }) => Error;
  };
  readonly services: {
    readonly BrainStore: EffectType.Effect<{
      readonly getPage: (slug: string) => EffectType.Effect<unknown, unknown, never>;
    }, never, never>;
  };
}

async function loadRuntimeModules(): Promise<RuntimeModules> {
  const [runtime, errors, services] = await Promise.all([
    import(OPERATION_RUNTIME_MODULE_PATH),
    import(EFFECT_ERRORS_MODULE_PATH),
    import(EFFECT_SERVICES_MODULE_PATH),
  ]);

  return { runtime, errors, services } as unknown as RuntimeModules;
}

function contextFor(engine: object): OperationContext {
  return {
    engine,
    config: {},
    logger: {
      info() {},
      warn() {},
      error() {},
    },
    dryRun: false,
    remote: false,
    sourceId: 'default',
  } as unknown as OperationContext;
}

function operation(
  handler: (context: OperationContext, params: Record<string, unknown>) => unknown,
): unknown {
  return {
    name: 'g4_2_runtime_test',
    description: 'G4.2 runtime test operation',
    params: {},
    handler,
  };
}

async function rejectedBy(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected runHandler to reject');
}

describe('Effect operation runtime', () => {
  test('adds OperationError _tag while preserving constructor identity and the MCP toJSON envelope', () => {
    const error = new OperationError(
      'page_not_found',
      'The page is absent.',
      'Create the page first.',
      '/docs/pages',
    );

    expect(error).toBeInstanceOf(OperationError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('OperationError');
    expect(error._tag).toBe('OperationError');
    expect(error.code).toBe('page_not_found');
    expect(error.toJSON()).toEqual({
      error: 'page_not_found',
      message: 'The page is absent.',
      suggestion: 'Create the page first.',
      docs: '/docs/pages',
    });
  });

  test('memoizes operation service Layers per engine while preserving the original context object through an Effect handler', async () => {
    const modules = await loadRuntimeModules();
    const engine = {
      kind: 'pglite' as const,
      async getPage() {
        return null;
      },
    };
    const otherEngine = {
      kind: 'pglite' as const,
      async getPage() {
        return null;
      },
    };
    const context = contextFor(engine);
    const hostedCapability = new WeakMap<object, true>();
    hostedCapability.set(context, true);

    const memoized = modules.runtime.operationServicesLayerFor(engine);
    expect(modules.runtime.operationServicesLayerFor(engine)).toBe(memoized);
    expect(modules.runtime.operationServicesLayerFor(otherEngine)).not.toBe(memoized);
    expect(modules.runtime.makeOperationServicesLayer(engine)).not.toBeUndefined();

    const result = await Effect.runPromise(
      modules.runtime.runHandler(
        operation((receivedContext) =>
          Effect.sync(() => hostedCapability.get(receivedContext) === true)
        ),
        context,
        {},
      ).pipe(Effect.provide(memoized)),
    );

    expect(result).toBe(true);
  });

  test('provides one budget tracker with the scoped gateway layer and preserves BudgetExhausted', async () => {
    const modules = await loadRuntimeModules();
    const engine = {
      kind: 'pglite' as const,
      async getPage() {
        return null;
      },
    };
    const operationLayer = modules.runtime.operationServicesLayerFor(engine);
    const failure = await rejectedBy(
      Effect.runPromise(
        modules.runtime.runHandler(
          {
            name: 'budgeted_gateway_operation',
            description: 'Verifies the operation runtime owns the invocation budget.',
            params: {},
            requiresAiGateway: true,
            handler: () =>
              Effect.gen(function*() {
                const budget = yield* BudgetTrackerService;
                return yield* budget.reserve({
                  modelId: 'unpriced-model',
                  estimatedInputTokens: 1,
                  maxOutputTokens: 1,
                  kind: 'chat',
                });
              }),
          } as unknown as Operation,
          contextFor(engine),
          { max_usd: 0.5 },
        ).pipe(Effect.provide(operationLayer)),
      ),
    );

    expect(failure).toBeInstanceOf(BudgetExhausted);
    expect(failure).toMatchObject({
      reason: 'no_pricing',
      cap: 0.5,
      modelId: 'unpriced-model',
    });
  });

  test('executes an Effect handler against the operation service Layer', async () => {
    const modules = await loadRuntimeModules();
    const engine = {
      kind: 'postgres' as const,
      async getPage() {
        return null;
      },
    };
    const context = contextFor(engine);
    const operationLayer = modules.runtime.operationServicesLayerFor(engine);
    const effectResult = await Effect.runPromise(
      modules.runtime.runHandler(
        operation(() =>
          Effect.gen(function*() {
            const store = yield* modules.services.BrainStore;
            return store.getPage === undefined ? 'missing-store' : 'effect';
          })
        ),
        context,
        {},
      ).pipe(Effect.provide(operationLayer)),
    );

    expect(effectResult).toBe('effect');
  });

  test('squashes Effect failures and defects back to the exact original OperationError, GbrainError, and defect instances', async () => {
    const modules = await loadRuntimeModules();

    const engine = {
      kind: 'pglite' as const,
      async getPage() {
        return null;
      },
    };
    const context = contextFor(engine);
    const operationLayer = modules.runtime.operationServicesLayerFor(engine);
    const operationError = new OperationError('permission_denied', 'Denied.');
    const gbrainError = new modules.errors.BrainEngineError({
      reason: 'domain_method_failed',
      operation: 'getPage',
      retryable: false,
    });
    const defect = new Error('unexpected defect');

    for (const fixture of [
      { name: 'OperationError', effect: Effect.fail(operationError), expected: operationError },
      { name: 'GbrainError', effect: Effect.fail(gbrainError), expected: gbrainError },
      { name: 'defect', effect: Effect.die(defect), expected: defect },
    ]) {
      const received = await rejectedBy(
        Effect.runPromise(
          modules.runtime.runHandler(
            operation(() => fixture.effect),
            context,
            {},
          ).pipe(Effect.provide(operationLayer)),
        ),
      );
      expect(received).toBe(fixture.expected);
    }
  });

  test('runs get_page through BrainStore and returns the persisted page with its tags', async () => {
    const modules = await loadRuntimeModules();
    const page = {
      id: 42,
      slug: 'notes/effect',
      source_id: 'default',
      compiled_truth: 'Effect-native operation.',
      frontmatter: {},
    };
    const engine = {
      kind: 'pglite' as const,
      async getPage(slug: string) {
        return slug === page.slug ? page : null;
      },
      async getTags(slug: string) {
        return slug === page.slug ? ['effect'] : [];
      },
      async getConfig() {
        return 'false';
      },
    };
    const operationLayer = modules.runtime.operationServicesLayerFor(engine);

    const result = await Effect.runPromise(
      modules.runtime.runHandler(
        operationsByName.get_page,
        contextFor(engine),
        { slug: page.slug },
      ).pipe(Effect.provide(operationLayer)),
    );

    expect(result).toEqual({ ...page, tags: ['effect'] });
  });

  test('surfaces a BrainStore failure as a content-free domain_method_failed error through runHandler', async () => {
    const modules = await loadRuntimeModules();
    const rawMessage = 'store failure exposed database credentials';
    const engine = {
      kind: 'pglite' as const,
      async getPage() {
        throw new Error(rawMessage);
      },
    };
    const operationLayer = modules.runtime.operationServicesLayerFor(engine);
    const failure = await rejectedBy(
      Effect.runPromise(
        modules.runtime.runHandler(
          operation(() =>
            Effect.gen(function*() {
              const store = yield* modules.services.BrainStore;
              return yield* store.getPage('private/page');
            })
          ),
          contextFor(engine),
          {},
        ).pipe(Effect.provide(operationLayer)),
      ),
    );

    expect(failure).toMatchObject({
      _tag: 'BrainEngineError',
      reason: 'domain_method_failed',
      operation: 'getPage',
    });
    expect(JSON.stringify(failure)).not.toContain(rawMessage);
    expect(String(failure)).not.toContain(rawMessage);
    expect(failure).not.toHaveProperty('cause');
  });
});

