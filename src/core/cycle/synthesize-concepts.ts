// v0.41 T6 — synthesize_concepts cycle phase (minimal-viable implementation).
//
// v0.41 ships a working concept synthesis path: group atoms by simple
// frontmatter tag/concept references, tier by count (T1 ≥10, T2 ≥5,
// T3 ≥2, T4 ≥1), Sonnet-synthesize T1/T2 narratives. Voice gate
// integration + dedup-by-embedding-similarity ship in v0.42+.
//
// Sequencing:
//   1. Query all atom-typed pages from DB (excluding imported_from
//      marker → atoms already extracted by your OpenClaw don't get
//      re-synthesized as concepts here; their original concept pages
//      come through greenfield import already).
//   2. Group by `concepts:` frontmatter field on each atom (when the
//      Haiku 3-check from extract_atoms decides "this atom is about
//      concept X", it stamps the field).
//   3. For each group with count ≥2: assign tier (T1/T2/T3/T4 by count).
//   4. For T1/T2 groups: Sonnet call to produce a 1-paragraph narrative.
//      For T3/T4: deterministic stub narrative.
//   5. Write concept-typed pages.

import { Effect } from 'effect';
import { AiGateway } from '../ai/gateway.ts';
import type { ChatOpts, ChatResult } from '../ai/gateway-contract.ts';
import type { BrainEngine } from '../engine.ts';
import type { PhaseResult } from '../cycle.ts';
import type { ProgressReporter } from '../progress.ts';
import { writeReceipt } from '../extract/receipt-writer.ts';
import { upsertExtractRollup } from '../extract/rollup-writer.ts';

const DEFAULT_BUDGET_USD = 1.5;
const TIER_T1_MIN = 10;
const TIER_T2_MIN = 5;
const TIER_T3_MIN = 2;

export interface SynthesizeConceptsOpts {
  brainDir?: string;
  dryRun?: boolean;
  yieldDuringPhase?: () => Effect.Effect<void, unknown>;
  progress?: ProgressReporter;
  /**
   * Test seam: alternate Effect-native chat operation.
   */
  chat?: (options: Omit<ChatOpts, 'abortSignal'>) => Effect.Effect<ChatResult, unknown>;
  progress?: ProgressReporter;
  _atoms?: Array<{ slug: string; concept_refs: string[]; body: string; title: string }>;
}

interface AtomGroup {
  conceptSlug: string;
  atomTitles: string[];
  atomBodies: string[];
  tier: 'T1' | 'T2' | 'T3' | 'T4';
}

const SYNTH_PROMPT = `You write a 1-paragraph executive summary of a concept
based on multiple atom-shaped insights that reference it.

Output ONLY the summary paragraph (3-5 sentences). No headers, no JSON,
no preamble. Write in plain English, present-tense voice. Synthesize what
the atoms collectively SAY about the concept; don't enumerate the atoms.`;

export function runPhaseSynthesizeConcepts(
  engine: BrainEngine,
  opts: SynthesizeConceptsOpts = {},
): Effect.Effect<PhaseResult, unknown, AiGateway> {
  return Effect.fn('runPhaseSynthesizeConcepts')(function* () {
    let atoms = opts._atoms ?? [];
    if (atoms.length === 0 && opts._atoms === undefined) {
      atoms = yield* Effect.tryPromise({
        try: () => engine.executeRaw<{
          slug: string;
          title: string;
          compiled_truth: string;
          frontmatter: { concepts?: string[]; imported_from?: string };
        }>(
          `SELECT slug, title, compiled_truth, frontmatter
             FROM pages
            WHERE type = 'atom'
              AND deleted_at IS NULL
              AND (frontmatter->>'imported_from') IS NULL`,
        ),
        catch: () => undefined,
      }).pipe(
        Effect.map((rows) => rows
          .filter((row) => Array.isArray(row.frontmatter?.concepts) && row.frontmatter.concepts.length > 0)
          .map((row) => ({
            slug: row.slug,
            title: row.title,
            body: row.compiled_truth,
            concept_refs: row.frontmatter!.concepts!,
          }))),
        Effect.catch(() => Effect.succeed([])),
      );
    }

    if (atoms.length === 0) {
      return {
        phase: 'synthesize_concepts' as const,
        status: 'skipped' as const,
        duration_ms: 0,
        summary: 'synthesize_concepts: no atoms with concept refs',
        details: { reason: 'no_atoms' },
      };
    }

    const groups = new Map<string, { titles: string[]; bodies: string[] }>();
    for (const atom of atoms) {
      for (const conceptSlug of atom.concept_refs) {
        const existing = groups.get(conceptSlug) ?? { titles: [], bodies: [] };
        existing.titles.push(atom.title);
        existing.bodies.push(atom.body);
        groups.set(conceptSlug, existing);
      }
    }

    const atomGroups: AtomGroup[] = [];
    for (const [conceptSlug, data] of groups) {
      const count = data.titles.length;
      if (count < TIER_T3_MIN) continue;
      atomGroups.push({
        conceptSlug,
        atomTitles: data.titles,
        atomBodies: data.bodies,
        tier: count >= TIER_T1_MIN ? 'T1' : count >= TIER_T2_MIN ? 'T2' : 'T3',
      });
    }
    if (atomGroups.length === 0) {
      return {
        phase: 'synthesize_concepts' as const,
        status: 'skipped' as const,
        duration_ms: 0,
        summary: `synthesize_concepts: no concept groups with ≥${TIER_T3_MIN} atoms`,
        details: { reason: 'no_groups_above_threshold', atoms_seen: atoms.length },
      };
    }

    let conceptsWritten = 0;
    let estimatedSpendUsd = 0;
    const failures: Array<{ concept: string; error: string }> = [];
    const tierCounts = { T1: 0, T2: 0, T3: 0, T4: 0 };
    let lastYieldMs = Date.now();

    for (const group of atomGroups) {
      tierCounts[group.tier]++;
      let narrative = deterministicNarrative(group);
      if ((group.tier === 'T1' || group.tier === 'T2') && estimatedSpendUsd < DEFAULT_BUDGET_USD) {
        const result = yield* Effect.gen(function* () {
          if (opts.chat) {
            return yield* opts.chat({
              system: SYNTH_PROMPT,
              messages: [{
                role: 'user',
                content:
                  `Concept slug: ${group.conceptSlug}\n` +
                  `${group.atomTitles.length} atoms reference this concept.\n\n` +
                  `Sample atom titles:\n${group.atomTitles.slice(0, 10).map((title) => `  - ${title}`).join('\n')}\n\n` +
                  `Sample atom bodies:\n${group.atomBodies.slice(0, 5).map((body, index) => `${index + 1}. ${body.slice(0, 500)}`).join('\n\n')}`,
              }],
              maxTokens: 500,
            });
          }
          const gateway = yield* AiGateway;
          return yield* gateway.chat({
            system: SYNTH_PROMPT,
            messages: [{
              role: 'user',
              content:
                `Concept slug: ${group.conceptSlug}\n` +
                `${group.atomTitles.length} atoms reference this concept.\n\n` +
                `Sample atom titles:\n${group.atomTitles.slice(0, 10).map((title) => `  - ${title}`).join('\n')}\n\n` +
                `Sample atom bodies:\n${group.atomBodies.slice(0, 5).map((body, index) => `${index + 1}. ${body.slice(0, 500)}`).join('\n\n')}`,
            }],
            maxTokens: 500,
          });
        }).pipe(Effect.match({ onFailure: (left) => ({ _tag: 'Left' as const, left }), onSuccess: (right) => ({ _tag: 'Right' as const, right }) }));
        if (result._tag === 'Right') {
          estimatedSpendUsd +=
            (result.right.usage.input_tokens * 3.0 + result.right.usage.output_tokens * 15.0) / 1_000_000;
          narrative = result.right.text.trim() || narrative;
        } else {
          failures.push({
            concept: group.conceptSlug,
            error: result.left instanceof Error ? result.left.message : String(result.left),
          });
        }
      }

      if (!opts.dryRun) {
        const title = group.conceptSlug.split('/').pop() ?? group.conceptSlug;
        yield* Effect.tryPromise({
          try: () => engine.putPage(`concepts/${title}`, {
            title: title.replace(/-/g, ' '),
            type: 'concept',
            compiled_truth: narrative,
            frontmatter: {
              type: 'concept',
              tier: group.tier,
              mention_count: group.atomTitles.length,
              composite_score: group.atomTitles.length,
              synthesized_at: new Date().toISOString(),
              synthesized_by: 'synthesize_concepts-v0.41',
            },
            timeline: '',
          }),
          catch: (cause) => cause,
        });
      }
      conceptsWritten++;
      opts.progress?.tick(1, `${conceptsWritten} concepts`);
      if (opts.yieldDuringPhase && Date.now() - lastYieldMs >= 30_000) {
        lastYieldMs = Date.now();
        yield* opts.yieldDuringPhase().pipe(
          Effect.catch((cause) => Effect.sync(() => {
            console.error(`[synthesize_concepts] yieldDuringPhase failed (non-fatal): ${cause instanceof Error ? cause.message : String(cause)}`);
          })),
        );
      }
    }

    if (!opts.dryRun && conceptsWritten > 0) {
      const runId = `concepts-${Date.now().toString(36)}`;
      yield* Effect.tryPromise({
        try: () => writeReceipt(engine, {
          kind: 'concepts',
          source_id: 'default',
          run_id: runId,
          round: 'single',
          extracted_at: new Date().toISOString(),
          total_rows: conceptsWritten,
          cost_usd: estimatedSpendUsd,
          summary:
            `Synthesized ${conceptsWritten} concepts ` +
            `(T1=${tierCounts.T1} T2=${tierCounts.T2} T3=${tierCounts.T3}) ` +
            `from ${atomGroups.length} groups across ${atoms.length} atoms.`,
        }),
        catch: (cause) => cause,
      }).pipe(Effect.catch((cause) => Effect.sync(() => {
        console.error(`[synthesize_concepts] receipt write failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      })));
    }
    if (!opts.dryRun) {
      yield* Effect.tryPromise({
        try: () => upsertExtractRollup(engine, {
          kind: 'concepts',
          source_id: 'default',
          cost_delta: estimatedSpendUsd,
          round_completed_delta: failures.length === 0 ? 1 : 0,
          halt_delta: failures.length > 0 ? 1 : 0,
        }),
        catch: (cause) => cause,
      });
    }

    return {
      phase: 'synthesize_concepts' as const,
      status: failures.length > 0 ? 'warn' as const : 'ok' as const,
      duration_ms: 0,
      summary:
        `synthesize_concepts: ${conceptsWritten} concepts ` +
        `(T1=${tierCounts.T1} T2=${tierCounts.T2} T3=${tierCounts.T3})` +
        (failures.length > 0 ? ` (${failures.length} LLM-failed → template fallback)` : ''),
      details: {
        concepts_written: conceptsWritten,
        tier_counts: tierCounts,
        groups_found: atomGroups.length,
        atoms_seen: atoms.length,
        failures,
        estimated_spend_usd: estimatedSpendUsd,
        budget_usd: DEFAULT_BUDGET_USD,
        dry_run: opts.dryRun ?? false,
      },
    };
  })();
}

/**
 * Deterministic fallback narrative for T3/T4 concepts and budget-exhausted
 * T1/T2 groups. No LLM call. v0.41 minimal shape — v0.42 enriches with
 * dominant themes, time spread, breadth.
 */
function deterministicNarrative(group: AtomGroup): string {
  const tier = group.tier;
  const count = group.atomTitles.length;
  return (
    `${tier} concept. ${count} atom${count === 1 ? '' : 's'} reference this. ` +
    `Top mentions:\n${group.atomTitles
      .slice(0, 5)
      .map((t) => `  - ${t}`)
      .join('\n')}`
  );
}
