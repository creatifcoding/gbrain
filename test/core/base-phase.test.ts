/**
 * v0.36.1.0 — BaseCyclePhase unit tests.
 *
 * Pure structural tests against a TestPhase subclass. No PGLite, no
 * mock.module, no real engine — just exercise the abstract base's
 * contract: source-scope threading, error envelope, budget meter
 * construction, dry-run propagation.
 */

import { describe, test, expect } from 'bun:test';
import { Effect, Layer } from 'effect';
import { AiGateway, type AiGatewayService } from '../../src/core/ai/gateway.ts';
import {
  BudgetTrackerService,
  makeBudgetTrackerLayer,
  type BudgetTrackerOpts,
  type BudgetTrackerServiceShape,
} from '../../src/core/budget/budget-tracker.ts';
import { BaseCyclePhase, type ScopedReadOpts, type BasePhaseOpts } from '../../src/core/cycle/base-phase.ts';
import type { OperationContext } from '../../src/core/operations.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { CyclePhase } from '../../src/core/cycle.ts';

type CapturedCall = {
  scope: ScopedReadOpts;
  ctxSourceId: string | undefined;
  ctxAllowedSources: string[] | undefined;
  dryRun: boolean | undefined;
  engineKind: string;
};

type ProcessArgs = {
  engine: BrainEngine;
  scope: ScopedReadOpts;
  ctx: OperationContext;
  opts: BasePhaseOpts;
  budget: BudgetTrackerServiceShape;
};

class TestPhase extends BaseCyclePhase {
  readonly name = 'lint' as CyclePhase;
  protected readonly budgetUsdKey = 'cycle.test_phase.budget_usd';
  protected readonly budgetUsdDefault = 1.0;

  public onProcess: (args: ProcessArgs) => Effect.Effect<{
    summary: string;
    details: Record<string, unknown>;
  }, unknown, AiGateway> = ({ scope, ctx, opts }) => Effect.sync(() => {
    captured.push({
      scope,
      ctxSourceId: ctx.sourceId,
      ctxAllowedSources: ctx.auth?.allowedSources,
      dryRun: opts.dryRun,
      engineKind: 'mock',
    });
    return { summary: 'ok', details: { ran: true } };
  });

  protected process(
    engine: BrainEngine,
    scope: ScopedReadOpts,
    ctx: OperationContext,
    opts: BasePhaseOpts,
    budget: BudgetTrackerServiceShape,
  ): Effect.Effect<{ summary: string; details: Record<string, unknown> }, unknown, AiGateway> {
    return this.onProcess({ engine, scope, ctx, opts, budget });
  }

  protected override mapErrorCode(err: unknown): string {
    if (err instanceof Error && err.message.startsWith('TEST_CODE:')) {
      return err.message.slice('TEST_CODE:'.length);
    }
    return super.mapErrorCode(err);
  }
}

const captured: CapturedCall[] = [];
const testAiGatewayLayer = Layer.succeed(AiGateway, {} as AiGatewayService);

function runPhase<A>(
  program: Effect.Effect<A, never, AiGateway | BudgetTrackerService>,
  budget: Omit<BudgetTrackerOpts, 'label'> = {},
): Promise<A> {
  return Effect.runPromise(program.pipe(
    Effect.provide(Layer.merge(
      testAiGatewayLayer,
      makeBudgetTrackerLayer({ label: 'base-phase-test', ...budget }),
    )),
  ));
}

function mockEngine(): BrainEngine {
  return { kind: 'pglite' } as unknown as BrainEngine;
}

function buildCtx(opts: {
  sourceId?: string;
  allowedSources?: string[];
} = {}): OperationContext {
  const ctx: OperationContext = {
    engine: mockEngine(),
    config: {} as never,
    logger: { info() {}, warn() {}, error() {} } as never,
    dryRun: false,
    remote: false,
    sourceId: opts.sourceId ?? 'default',
  };
  if (opts.allowedSources) {
    ctx.auth = { allowedSources: opts.allowedSources } as never;
  }
  return ctx;
}

describe('BaseCyclePhase', () => {
  describe('source-scope threading', () => {
    test('passes sourceId scope when ctx has scalar sourceId', async () => {
      captured.length = 0;
      const phase = new TestPhase();
      const result = await runPhase(phase.run(buildCtx({ sourceId: 'tenant-a' })));
      expect(result.status).toBe('ok');
      expect(captured).toHaveLength(1);
      expect(captured[0]!.scope).toEqual({ sourceId: 'tenant-a' });
    });

    test('passes sourceIds federated array when ctx.auth.allowedSources is set', async () => {
      captured.length = 0;
      const phase = new TestPhase();
      await runPhase(phase.run(buildCtx({ allowedSources: ['tenant-a', 'tenant-b'] })));
      expect(captured[0]!.scope).toEqual({ sourceIds: ['tenant-a', 'tenant-b'] });
    });

    test('federated array takes precedence over scalar sourceId', async () => {
      captured.length = 0;
      const phase = new TestPhase();
      await runPhase(phase.run(buildCtx({ sourceId: 'tenant-a', allowedSources: ['tenant-b', 'tenant-c'] })));
      expect(captured[0]!.scope).toEqual({ sourceIds: ['tenant-b', 'tenant-c'] });
    });

    test('empty allowedSources array does NOT widen scope (returns scalar fallback)', async () => {
      captured.length = 0;
      const phase = new TestPhase();
      await runPhase(phase.run(buildCtx({ sourceId: 'tenant-a', allowedSources: [] })));
      expect(captured[0]!.scope).toEqual({ sourceId: 'tenant-a' });
    });

    test('falls back to scalar default when neither explicit sourceId nor allowedSources is set', async () => {
      captured.length = 0;
      const phase = new TestPhase();
      await runPhase(phase.run(buildCtx()));
      expect(captured[0]!.scope).toEqual({ sourceId: 'default' });
    });
  });

  describe('PhaseResult shape', () => {
    test('happy path returns status=ok with summary + details + duration_ms', async () => {
      const phase = new TestPhase();
      const result = await runPhase(phase.run(buildCtx({ sourceId: 'tenant-a' })));
      expect(result.phase).toBe('lint');
      expect(result.status).toBe('ok');
      expect(result.summary).toBe('ok');
      expect(result.details).toEqual({ ran: true });
      expect(typeof result.duration_ms).toBe('number');
      expect(result.duration_ms).toBeGreaterThanOrEqual(0);
      expect(result.error).toBeUndefined();
    });

    test('Effect failure is caught and converted to status=fail with PhaseError envelope', async () => {
      const phase = new TestPhase();
      phase.onProcess = () => Effect.fail(new Error('TEST_CODE:GRADE_BUDGET_EXHAUSTED'));
      const result = await runPhase(phase.run(buildCtx({ sourceId: 'tenant-a' })));
      expect(result.status).toBe('fail');
      expect(result.error).toBeDefined();
      expect(result.error!.code).toBe('GRADE_BUDGET_EXHAUSTED');
      expect(result.error!.message).toBe('TEST_CODE:GRADE_BUDGET_EXHAUSTED');
      expect(result.details).toEqual({ error_code: 'GRADE_BUDGET_EXHAUSTED' });
    });

    test('Effect failure from a non-Error value is converted gracefully', async () => {
      const phase = new TestPhase();
      phase.onProcess = () => Effect.fail('plain string failure');
      const result = await runPhase(phase.run(buildCtx({ sourceId: 'tenant-a' })));
      expect(result.status).toBe('fail');
      expect(result.error!.message).toBe('plain string failure');
    });
  });

  describe('dry-run propagation', () => {
    test('opts.dryRun is forwarded through to process()', async () => {
      captured.length = 0;
      const phase = new TestPhase();
      await runPhase(phase.run(buildCtx({ sourceId: 'tenant-a' }), { dryRun: true }));
      expect(captured[0]!.dryRun).toBe(true);
    });

    test('omitting opts.dryRun leaves it undefined (not coerced)', async () => {
      captured.length = 0;
      const phase = new TestPhase();
      await runPhase(phase.run(buildCtx({ sourceId: 'tenant-a' })));
      expect(captured[0]!.dryRun).toBeUndefined();
    });
  });

  describe('budget service composition', () => {
    test('runs the phase with the explicit BudgetTracker layer cap', async () => {
      const phase = new TestPhase();
      phase.onProcess = ({ budget }) => budget.snapshot().pipe(
        Effect.map((snapshot) => ({ summary: 'ok', details: { budgetUsd: snapshot.maxCostUsd } })),
      );
      const result = await runPhase(phase.run(buildCtx({ sourceId: 'tenant-a' })), { maxCostUsd: 5.0 });
      expect(result.details.budgetUsd).toBe(5.0);
    });

    test('runs the phase with an uncapped deterministic BudgetTracker layer by default', async () => {
      const phase = new TestPhase();
      phase.onProcess = ({ budget }) => budget.snapshot().pipe(
        Effect.map((snapshot) => ({ summary: 'ok', details: { budgetUsd: snapshot.maxCostUsd } })),
      );
      const result = await runPhase(phase.run(buildCtx({ sourceId: 'tenant-a' })));
      expect(result.details.budgetUsd).toBeUndefined();
    });
  });
});
