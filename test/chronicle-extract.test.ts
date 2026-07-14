import { Effect, Layer } from 'effect';
import { beforeEach, describe, expect, test } from 'bun:test';

import {
  ChronicleStore,
  isValidProposal,
  isoDay,
  runChronicleExtract,
  type ChronicleEventPageInput,
  type ChronicleJudge,
  type ChroniclePage,
  type ChronicleStoreService,
} from '../src/core/chronicle/extract-events.ts';
import { isChronicleEligible } from '../src/core/chronicle/eligibility.ts';

const SOURCE_SLUG = 'meetings/2026-06-18-sync';
const SOURCE_PAGE: ChroniclePage = {
  type: 'meeting',
  title: 'Weekly sync',
  compiled_truth: 'A'.repeat(120),
  frontmatter: { attendees: ['people/sarah-chen'] },
  effective_date: new Date('2026-06-18T15:00:00Z'),
};

const pages = new Map<string, ChroniclePage>();
const projections = new Map<string, { eventSlug: string; summary: string; date: string }>();

const store: ChronicleStoreService = {
  getPage: (slug) => Effect.succeed(pages.get(slug) ?? null),
  putEventPage: (slug, page: ChronicleEventPageInput) => Effect.sync(() => {
    pages.set(slug, page);
  }),
  projectEvent: (input) => Effect.sync(() => {
    projections.set(`${input.eventSlug}:${input.date}`, {
      eventSlug: input.eventSlug,
      summary: input.summary,
      date: input.date,
    });
  }),
};

const storeLayer = Layer.succeed(ChronicleStore)(store);
const oneEvent: ChronicleJudge = () => Effect.succeed({
  events: [{
    when: '2026-06-18T15:30:00Z',
    who: ['people/sarah-chen'],
    what: 'Sarah committed to Q3',
    kind: 'commitment',
  }],
});

beforeEach(() => {
  pages.clear();
  projections.clear();
  pages.set(SOURCE_SLUG, SOURCE_PAGE);
});

describe('Chronicle eligibility and pure validation', () => {
  test('accepts eligible meetings and excludes private/self pages', () => {
    expect(isChronicleEligible({ type: 'meeting', slug: 'meetings/x', body: 'A'.repeat(120) }).ok).toBe(true);
    expect(isChronicleEligible({ type: 'diary', slug: 'life/diary/x', body: 'A'.repeat(120) })).toEqual({ ok: false, reason: 'diary_excluded' });
    expect(isChronicleEligible({ type: 'event', slug: 'life/events/x', body: 'A'.repeat(120) })).toEqual({ ok: false, reason: 'event_self' });
  });

  test('rejects malformed event proposals before persistence', () => {
    expect(isValidProposal({ when: '2026-06-18', who: [], what: 'valid', kind: 'meeting' })).toBe(true);
    expect(isValidProposal({ when: 'not-a-date', who: [], what: 'invalid', kind: 'meeting' })).toBe(false);
    expect(isValidProposal({ when: '2026-06-18', who: [], kind: 'meeting' })).toBe(false);
  });

  test('projects a datetime in the pinned timezone', () => {
    expect(isoDay('2026-06-18T00:30:00Z', 'UTC')).toBe('2026-06-18');
    expect(isoDay('2026-06-18', 'America/Los_Angeles')).toBe('2026-06-18');
  });
});

describe('runChronicleExtract', () => {
  test('writes an event page and its projection through the Effect store', () => {
    const result = Effect.runSync(runChronicleExtract({ slug: SOURCE_SLUG, judge: oneEvent }).pipe(
      Effect.provide(storeLayer),
    ));

    expect(result).toEqual({ slug: SOURCE_SLUG, status: 'extracted', events_written: 1 });
    const eventSlugs = [...pages.keys()].filter((slug) => slug.startsWith('life/events/2026-06-18-'));
    expect(eventSlugs).toHaveLength(1);
    expect([...projections.values()]).toEqual([{
      eventSlug: eventSlugs[0],
      summary: 'Sarah committed to Q3',
      date: '2026-06-18',
    }]);
  });

  test('is idempotent for a repeated source event', () => {
    const extraction = runChronicleExtract({ slug: SOURCE_SLUG, judge: oneEvent }).pipe(
      Effect.provide(storeLayer),
    );

    Effect.runSync(extraction);
    Effect.runSync(extraction);
    expect([...pages.keys()].filter((slug) => slug.startsWith('life/events/'))).toHaveLength(1);
    expect(projections.size).toBe(1);
  });

  test('honors the parse barrier before any event write', () => {
    const malformed: ChronicleJudge = () => Effect.succeed({
      events: [{ when: 'not-a-date', who: [], what: 'bad', kind: 'meeting' }],
    });
    const result = Effect.runSync(runChronicleExtract({ slug: SOURCE_SLUG, judge: malformed }).pipe(
      Effect.provide(storeLayer),
    ));

    expect(result).toEqual({
      slug: SOURCE_SLUG,
      status: 'skipped',
      events_written: 0,
      reason: 'malformed_proposal',
    });
    expect(projections.size).toBe(0);
  });

  test('returns no_events for an empty judge result', () => {
    const noEvents: ChronicleJudge = () => Effect.succeed({ events: [] });
    const result = Effect.runSync(runChronicleExtract({ slug: SOURCE_SLUG, judge: noEvents }).pipe(
      Effect.provide(storeLayer),
    ));

    expect(result).toEqual({ slug: SOURCE_SLUG, status: 'no_events', events_written: 0 });
  });
});
