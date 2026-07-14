import { Effect, Layer } from 'effect';

import { makeAiGatewayLiveLayer } from '../core/ai/provider-adapter-live.ts';
import type { AIGatewayConfig } from '../core/ai/types.ts';
import { AiGateway } from '../core/ai/gateway.ts';
import { makeBudgetTrackerLayer } from '../core/budget/budget-tracker.ts';

/**
 * Runs one CLI command program against an isolated, config-bound AI gateway.
 * Command adapters are the process boundary: reusable programs retain their
 * `AiGateway` requirement and never mutate global gateway configuration.
 */
export function runWithAiGateway<A, E>(
  config: AIGatewayConfig,
  program: Effect.Effect<A, E, AiGateway>,
): Promise<A> {
  const budget = makeBudgetTrackerLayer({ label: 'command-ai-gateway' });
  const gateway = makeAiGatewayLiveLayer(config).pipe(Layer.provide(budget));
  return Effect.runPromise(program.pipe(Effect.provide(gateway)));
}
