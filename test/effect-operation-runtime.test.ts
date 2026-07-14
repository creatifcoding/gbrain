import { describe, expect, test } from 'bun:test';
import { Cause, Effect } from 'effect';
import type { Effect as EffectType, Exit as EffectExit } from 'effect';

import {
  OperationError,
  type Operation,
  type OperationContext,
  type OperationFailure,
  type OperationServices,
} from '../src/core/operations.ts';
import { BudgetExhausted, BudgetTrackerService } from '../src/core/budget/budget-tracker.ts';
import { expectExitFailure } from './helpers/effect.ts';

/** The operation contract is Effect-native; legacy Promise work crosses only through legacyPromise. */
const finalReadyEffect = Effect.succeed('effect-result') as EffectType.Effect<
  unknown,
  OperationFailure,
  OperationServices
>;
const effectHandler: Operation['handler'] = () => finalReadyEffect;
void effectHandler;

const OPERATION_RUNTIME_MODULE_PATH = '../src/core/effect/operation-runtime.ts';
const LEGACY_ASYNC_MODULE_PATH = '../src/core/effect/legacy-async.ts';
const EFFECT_ERRORS_MODULE_PATH = '../src/core/effect/errors.ts';
const EFFECT_SERVICES_MODULE_PATH = '../src/core/effect/services.ts';

interface RuntimeModules {
  readonly runtime: {
    readonly makeOperationServices: (engine: object) => unknown;
    readonly operationServicesFor: (engine: object) => unknown;
    readonly runHandler: (
      services: unknown,
      operation: unknown,
      context: unknown,
      params: Record<string, unknown>,
    ) => Promise<unknown>;
  };
  readonly legacy: {
    readonly legacyPromise: <A>(thunk: () => Promise<A>) => EffectType.Effect<A, unknown, never>;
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
  const [runtime, legacy, errors, services] = await Promise.all([
    import(OPERATION_RUNTIME_MODULE_PATH),
    import(LEGACY_ASYNC_MODULE_PATH),
    import(EFFECT_ERRORS_MODULE_PATH),
    import(EFFECT_SERVICES_MODULE_PATH),
  ]);

  return { runtime, legacy, errors, services } as unknown as RuntimeModules;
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

function expectTypedFailure(exit: EffectExit.Exit<unknown, unknown>, expected: unknown): void {
  const cause = expectExitFailure(exit);
  const failures = cause.reasons.filter(Cause.isFailReason);

  expect(failures).toHaveLength(1);
  expect(failures[0]?.error).toBe(expected);
  expect(cause.reasons.some(Cause.isDieReason)).toBe(false);
}

function expectDefect(exit: EffectExit.Exit<unknown, unknown>, expected: unknown): void {
  const cause = expectExitFailure(exit);
  const die = cause.reasons.find(Cause.isDieReason);

  expect(die).toBeDefined();
  if (!die || !Cause.isDieReason(die)) {
    throw new Error('Expected an original defect');
  }
  expect(die.defect).toBe(expected);
  expect(cause.reasons.some(Cause.isFailReason)).toBe(false);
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

  test('memoizes operation services per engine while preserving the original context object through an Effect handler', async () => {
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

    const memoized = modules.runtime.operationServicesFor(engine);
    expect(modules.runtime.operationServicesFor(engine)).toBe(memoized);
    expect(modules.runtime.operationServicesFor(otherEngine)).not.toBe(memoized);
    expect(modules.runtime.makeOperationServices(engine)).not.toBeUndefined();

    const result = await modules.runtime.runHandler(
      memoized,
      operation((receivedContext) => Effect.sync(() => hostedCapability.get(receivedContext) === true)),
      context,
      {},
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
    const failure = await rejectedBy(modules.runtime.runHandler(
      modules.runtime.operationServicesFor(engine),
      {
        name: 'budgeted_gateway_operation',
        description: 'Verifies the operation runtime owns the invocation budget.',
        params: {},
        requiresAiGateway: true,
        handler: () => Effect.gen(function*() {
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
    ));

    expect(failure).toBeInstanceOf(BudgetExhausted);
    expect(failure).toMatchObject({
      reason: 'no_pricing',
      cap: 0.5,
      modelId: 'unpriced-model',
    });
  });

  test('executes an Effect handler against the operation service context', async () => {
    const modules = await loadRuntimeModules();
    const engine = {
      kind: 'postgres' as const,
      async getPage() {
        return null;
      },
    };
    const context = contextFor(engine);
    const services = modules.runtime.operationServicesFor(engine);
    const effectResult = await modules.runtime.runHandler(
      services,
      operation(() => Effect.gen(function*() {
        const store = yield* modules.services.BrainStore;
        return store.getPage === undefined ? 'missing-store' : 'effect';
      })),
      context,
      {},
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
    const services = modules.runtime.operationServicesFor(engine);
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
      const received = await rejectedBy(modules.runtime.runHandler(
        services,
        operation(() => fixture.effect),
        context,
        {},
      ));
      expect(received).toBe(fixture.expected);
    }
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
    const failure = await rejectedBy(modules.runtime.runHandler(
      modules.runtime.operationServicesFor(engine),
      operation(() => Effect.gen(function*() {
        const store = yield* modules.services.BrainStore;
        return yield* store.getPage('private/page');
      })),
      contextFor(engine),
      {},
    ));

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

describe('legacyPromise — G4.2 temporary bridge', () => {
  test('preserves an OperationError rejection in the typed Effect failure channel', async () => {
    const modules = await loadRuntimeModules();
    const operationError = new OperationError('invalid_params', 'Invalid input.');
    const exit = await Effect.runPromiseExit(
      modules.legacy.legacyPromise(async () => {
        throw operationError;
      }) as EffectType.Effect<unknown, unknown, never>,
    );

    expectTypedFailure(exit, operationError);
  });

  test('defects every non-OperationError rejection without wrapping its identity', async () => {
    const modules = await loadRuntimeModules();
    const ordinaryError = new Error('ordinary legacy rejection');
    const exit = await Effect.runPromiseExit(
      modules.legacy.legacyPromise(async () => {
        throw ordinaryError;
      }) as EffectType.Effect<unknown, unknown, never>,
    );

    expectDefect(exit, ordinaryError);
  });
});
