import { Effect, Layer, Redacted } from 'effect';

import {
  AiGateway,
  AiProviderAdapter,
  makeAiGatewayLayer,
  type AiProviderAdapterService,
} from '../../src/core/ai/gateway.ts';
import { makeAiProviderAdapterLive } from '../../src/core/ai/provider-adapter-live.ts';
import {
  BudgetTrackerService,
  makeBudgetTrackerLayer,
  type BudgetTrackerOpts,
} from '../../src/core/budget/budget-tracker.ts';
import type { AIGatewayConfig } from '../../src/core/ai/types.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { makeBrainStorageLayerFromEngine } from '../../src/core/effect/storage-layer.ts';
import { BrainSql, BrainStore } from '../../src/core/effect/services.ts';

/**
 * Plain-text test inputs become an immutable redacted credential snapshot at
 * the production boundary. No gateway state or transport survives a layer.
 */
export interface GatewayTestConfig extends Omit<Partial<AIGatewayConfig>, 'credentials'> {
  readonly credentials?: Readonly<Record<string, string>>;
}

export interface GatewayTestLayerOptions {
  readonly config?: GatewayTestConfig;
  readonly provider?: Partial<AiProviderAdapterService>;
  readonly budget?: Omit<BudgetTrackerOpts, 'label'> & { readonly label?: string };
}

const defaultCredentials: Readonly<Record<string, string>> = {
  OPENAI_API_KEY: 'test-openai-key',
  ANTHROPIC_API_KEY: 'test-anthropic-key',
  GOOGLE_GENERATIVE_AI_API_KEY: 'test-google-key',
  VOYAGE_API_KEY: 'test-voyage-key',
  ZEROENTROPY_API_KEY: 'test-zeroentropy-key',
};

/** Builds a fresh, explicit gateway config for one test layer. */
export function makeGatewayTestConfig(config: GatewayTestConfig = {}): AIGatewayConfig {
  const { credentials = defaultCredentials, ...models } = config;
  return {
    ...models,
    credentials: Redacted.make(credentials),
  };
}

function missingTransport(name: keyof AiProviderAdapterService): never {
  throw new Error(`Gateway test transport "${name}" was called without an explicit override`);
}

/**
 * Provider adapter with fail-closed Promise transports. Supply only the
 * transport(s) a test observes; accidental network-capable fallbacks are not
 * available in test code.
 */
export function makeGatewayTestAdapter(
  overrides: Partial<AiProviderAdapterService> = {},
): AiProviderAdapterService {
  return {
    embed: async () => missingTransport('embed'),
    embedMultimodal: async () => missingTransport('embedMultimodal'),
    chat: async () => missingTransport('chat'),
    expand: async () => missingTransport('expand'),
    toolLoop: async () => missingTransport('toolLoop'),
    rerank: async () => missingTransport('rerank'),
    ...overrides,
  };
}

/** Supplies the deterministic provider and its matching per-test budget state. */
export function makeGatewayTestDependencies(
  options: GatewayTestLayerOptions = {},
): Layer.Layer<AiProviderAdapter | BudgetTrackerService> {
  return Layer.merge(
    Layer.succeed(AiProviderAdapter)(makeGatewayTestAdapter(options.provider)),
    makeBudgetTrackerLayer({ label: 'gateway-test', ...options.budget }),
  );
}

/**
 * The canonical isolated test layer. It supplies the Promise provider boundary
 * and its per-layer budget state, leaving an `AiGateway` service that tests run
 * only at their Effect edge.
 */
export function makeGatewayTestLayer(
  options: GatewayTestLayerOptions = {},
): Layer.Layer<AiGateway> {
  return makeAiGatewayLayer(makeGatewayTestConfig(options.config)).pipe(
    Layer.provide(makeGatewayTestDependencies(options)),
  );
}

/**

 * Builds the production provider adapter inside an isolated layer. Use only
 * for explicit wire-boundary tests that install their own deterministic fetch
 * boundary; ordinary tests should use `makeGatewayTestLayer`.
 */
export function makeGatewaySdkTestLayer(
  config: GatewayTestConfig,
): Layer.Layer<AiGateway> {
  const resolved = makeGatewayTestConfig(config);
  return makeAiGatewayLayer(resolved).pipe(
    Layer.provide(
      Layer.merge(
        makeAiProviderAdapterLive(resolved),
        makeBudgetTrackerLayer({ label: 'gateway-sdk-test' }),
      ),
    ),
  );
}

/**
 * The canonical isolated runtime for programs that consume both gateway and
 * budget services. `provideMerge` retains the exact tracker used to construct
 * the gateway, so capped tests observe one deterministic ledger.
 */
export function makeGatewayTestRuntimeLayer(
  options: GatewayTestLayerOptions = {},
): Layer.Layer<AiGateway | AiProviderAdapter | BudgetTrackerService> {
  const adapter = makeGatewayTestAdapter(options.provider);
  const dependencies = Layer.merge(
    Layer.succeed(AiProviderAdapter)(adapter),
    makeBudgetTrackerLayer({ label: 'gateway-test', ...options.budget }),
  );
  return makeAiGatewayLayer(makeGatewayTestConfig(options.config)).pipe(
    Layer.provideMerge(dependencies),
  );
}

/** Runs a gateway-and-budget Effect with a single fresh deterministic runtime. */
export function runGatewayRuntimeTest<A, E>(
  program: Effect.Effect<A, E, AiGateway | BudgetTrackerService>,
  options: GatewayTestLayerOptions = {},
): Promise<A> {
  return Effect.runPromise(program.pipe(Effect.provide(makeGatewayTestRuntimeLayer(options))));
}

/** Runs a gateway Effect with a freshly-built deterministic layer. */
export function runGatewayTest<A, E>(
  program: Effect.Effect<A, E, AiGateway>,
  options: GatewayTestLayerOptions = {},
): Promise<A> {
  return Effect.runPromise(program.pipe(Effect.provide(makeGatewayTestLayer(options))));
}

/** Runs an AI program against one owned engine through explicit storage layers. */
export function runGatewayStorageTest<A, E>(
  engine: BrainEngine,
  program: Effect.Effect<A, E, AiGateway | BrainSql | BrainStore>,
  options: GatewayTestLayerOptions = {},
): Promise<A> {
  return Effect.runPromise(
    program.pipe(
      Effect.provide(makeBrainStorageLayerFromEngine(engine)),
      Effect.provide(makeGatewayTestLayer(options)),
    ),
  );
}
