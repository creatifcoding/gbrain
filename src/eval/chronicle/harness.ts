import { Effect, Schema } from 'effect';

import type { BrainEngine } from '../../core/engine.ts';
import { makeChronicleStore, runChronicleExtract, type ChronicleJudge } from '../../core/chronicle/extract-events.ts';

export interface ChronicleEvalTask {
  readonly id: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface ChronicleEvalResult {
  readonly tasks: ReadonlyArray<ChronicleEvalTask>;
  readonly passed: number;
  readonly total: number;
  readonly score: number;
}

export class ChronicleHarnessError extends Schema.TaggedErrorClass<ChronicleHarnessError>()('ChronicleHarnessError', {
  message: Schema.String,
}) {}

const ALICE = 'people/alice-example';
const BOB = 'people/bob-example';

const enginePromise = <A>(operation: string, invoke: () => Promise<A>) =>
  Effect.tryPromise({
    try: invoke,
    catch: () => new ChronicleHarnessError({ message: `Chronicle harness engine operation failed: ${operation}` }),
  });

/** Seeds the deterministic corpus through an Effect boundary. */
export const seedChronicleEvalCorpus = Effect.fn('ChronicleHarness.seed')(
  function*(engine: BrainEngine) {
    yield* enginePromise('put morning page', () => engine.putPage('meetings/2026-03-02-am', {
      type: 'meeting', title: 'Morning standup', compiled_truth: 'x'.repeat(120),
      frontmatter: { attendees: [ALICE] }, effective_date: new Date('2026-03-02T09:00:00Z'),
    }));
    yield* enginePromise('put afternoon page', () => engine.putPage('meetings/2026-03-02-pm', {
      type: 'meeting', title: 'Afternoon review', compiled_truth: 'y'.repeat(120),
      frontmatter: { attendees: [ALICE] }, effective_date: new Date('2026-03-02T15:00:00Z'),
    }));

    const judge = (when: string, what: string): ChronicleJudge => () => Effect.succeed({
      events: [{ when, who: [ALICE], what, kind: 'meeting' }],
    });
    yield* runChronicleExtract({
      slug: 'meetings/2026-03-02-am',
      judge: judge('2026-03-02T09:00:00Z', 'Morning standup'),
    }).pipe(Effect.provide(makeChronicleStore(engine)));
    yield* runChronicleExtract({
      slug: 'meetings/2026-03-02-pm',
      judge: judge('2026-03-02T15:00:00Z', 'Afternoon review'),
    }).pipe(Effect.provide(makeChronicleStore(engine)));

    yield* enginePromise('merge founder fact', () => engine.mergeOntologyFact({
      entitySlug: ALICE, dimension: 'role', value: 'founder', source: 'meetings/2024-01-10', validFrom: '2024-01-01',
    }));
    yield* enginePromise('merge advisor fact', () => engine.mergeOntologyFact({
      entitySlug: ALICE, dimension: 'role', value: 'advisor', source: 'meetings/2026-03-02-pm', validFrom: '2026-03-01',
    }));
    yield* enginePromise('merge first conflict fact', () => engine.mergeOntologyFact({
      entitySlug: BOB, dimension: 'role', value: 'advisor', source: 'meetings/a', validFrom: '2026-05-01',
    }));
    yield* enginePromise('merge second conflict fact', () => engine.mergeOntologyFact({
      entitySlug: BOB, dimension: 'role', value: 'founder', source: 'meetings/b', validFrom: '2026-01-01',
    }));
  },
);

/** Runs all deterministic temporal assertions inside one structured Effect. */
export const runChronicleEval = Effect.fn('ChronicleHarness.run')(
  function*(engine: BrainEngine) {
    yield* seedChronicleEvalCorpus(engine);
    const tasks: ChronicleEvalTask[] = [];
    const check = (id: string, passed: boolean, detail: string) => tasks.push({ id, passed, detail });

    const day = yield* enginePromise('read timeline', () => engine.getTimelineForDate('2026-03-02', { sourceId: 'default' }));
    const order = day.map((row) => row.summary);
    check('day_order', JSON.stringify(order) === JSON.stringify(['Morning standup', 'Afternoon review']), `order=${JSON.stringify(order)}`);

    const lastSeen = yield* enginePromise('read last seen', () => engine.getLastSeen(ALICE, { sourceId: 'default' }));
    check('last_seen', lastSeen.last_date === '2026-03-02', `last_date=${lastSeen.last_date}`);

    const current = yield* enginePromise('read current ontology', () => engine.getOntology(ALICE, { sourceId: 'default' }));
    const currentRole = current.find((value) => value.dimension === 'role')?.value;
    check('supersession_now', currentRole === 'advisor', `role_now=${currentRole}`);

    const historical = yield* enginePromise('read historical ontology', () => engine.getOntology(ALICE, { sourceId: 'default', asof: '2025-01-01' }));
    const historicalRole = historical.find((value) => value.dimension === 'role')?.value;
    check('supersession_asof', historicalRole === 'founder', `role_asof=${historicalRole}`);

    const conflicts = yield* enginePromise('read ontology conflicts', () => engine.findOntologyConflicts({ sourceId: 'default' }));
    check('conflict_surfaced', conflicts.some((conflict) => conflict.entity_slug === BOB && conflict.dimension === 'role'), `conflicts=${conflicts.length}`);

    const otherSource = yield* enginePromise('read isolated ontology', () => engine.getOntology(ALICE, { sourceId: 'nonexistent-source' }));
    check('source_isolation', otherSource.length === 0, `leaked=${otherSource.length}`);

    const passed = tasks.filter((task) => task.passed).length;
    return { tasks, passed, total: tasks.length, score: tasks.length === 0 ? 0 : passed / tasks.length } satisfies ChronicleEvalResult;
  },
);
