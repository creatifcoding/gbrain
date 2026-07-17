/**
 * v0.41.13.0 T16 retrofit note: brainstorm has its own pre-run cost estimate
 * + TTY grace window and explicit per-call budget accounting. Routing the
 * existing per-cross-call loop through the `src/core/progressive-batch/`
 * primitive would duplicate that machinery without observable value.
 *
 * Revisit only when the primitive grows a fan-out audit mode that captures
 * per-call telemetry from the injected AI service. Filed in TODOS.md.
 *
 * v0.37.0 — brainstorm + LSD orchestrator.
 *
 * Shared 4-phase pipeline driven by a `BrainstormProfile` config object
 * (D1 fold — output formatter + cost preview + types live in this file).
 *
 *   Phase 1: retrieve close-set via hybridSearch (K=4 brainstorm, K=2 LSD).
 *   Phase 2: fetch far-set via domain-bank (M=6 brainstorm, M=12 LSD).
 *   Phase 3: cross-generate ideas via gateway.chat (one call per close x far).
 *   Phase 4: judge via runJudge (D6 single-file, two configs).
 *
 * Trust boundary:
 *   - Far-page content goes through INJECTION_PATTERNS in domain-bank.ts.
 *   - Calibration anti-bias context (D4 + codex #8) consulted with cold-start
 *     fallback when active_bias_tags is empty.
 *   - Judge mid-run failure (D12) saves ideas with judge_failed:true.
 *
 * Cost guard (D8 + codex r2 #10):
 *   - Pre-run estimate to stderr + 10s TTY grace window (skipped non-TTY).
 *   - End-of-run actuals: "actual cost: $X (estimated $Y)" — operators can
 *     grep for `actual cost:` to track real spend.
 */

import { Effect } from 'effect';
import type { BrainEngine } from '../engine.ts';
import { BrainSql, BrainStore } from '../effect/services.ts';
import { AiGateway, type AiGatewayService, type ChatResult, type ChatOpts } from '../ai/gateway.ts';
import { hybridSearch, hybridSearchCached } from '../search/hybrid.ts';
import { fetchFar, type CloseRef, type FarPage } from './domain-bank.ts';
import {
  runJudge,
  BRAINSTORM_JUDGE_CONFIG,
  LSD_JUDGE_CONFIG,
  type JudgeIdea,
  type JudgeIdeaResult,
  type JudgeConfig,
} from './judges.ts';
import { classifyBrainstormError } from './error-classify.ts';
import { canonicalLookup } from '../model-pricing.ts';
import { ensureWellFormed } from '../text-safe.ts';

// ---------------------------------------------------------------------------
// BudgetExhausted is the canonical typed error (Q2) used by every cost
// guardrail in the orchestrator. The class lives in
// `src/core/budget/budget-tracker.ts` (Phase 2 of the budget cathedral); we
// re-export here for back-compat with any caller that imports it from this
// module (the only known caller is the test suite).
// ---------------------------------------------------------------------------

import { BudgetExhausted, BudgetTrackerService } from '../budget/budget-tracker.ts';
import {
  computeRunId,
  loadCheckpoint,
  saveCheckpoint,
  isCheckpointFresh,
  clearCheckpoint,
  type BrainstormCheckpoint,
  type CheckpointCross,
} from './checkpoint.ts';

export { BudgetExhausted };

// ---------------------------------------------------------------------------
// Profile (BrainstormProfile is the brainstorm vs LSD config object)
// ---------------------------------------------------------------------------

export interface BrainstormProfile {
  /** Stable label — used in stderr lines, frontmatter, audit. */
  label: 'brainstorm' | 'lsd';
  /** Close-set size from hybridSearch. brainstorm=4, lsd=2. */
  k_close: number;
  /** Far-set size from domain-bank. brainstorm=6, lsd=12. */
  m_far: number;
  /** Ideas to generate per (close × far) cross. */
  ideas_per_cross: number;
  /** Generation temperature. brainstorm=0.7 (steady), lsd=0.95 (loose). */
  temperature: number;
  /** Domain-bank stale-bias toggle. LSD only. */
  stale_bias: boolean;
  /** Judge config (rubric + threshold + LSD inversion rule). */
  judge_config: JudgeConfig;
  /** Whether to save by default. brainstorm=true (defensible output), lsd=false (ephemeral). */
  default_save: boolean;
  /** Frontmatter `mode:` value the dream-cycle hook reads (D4). */
  frontmatter_mode: 'brainstorm' | 'lsd';
  /** Generator system-prompt suffix — what's the vibe? */
  generator_voice: string;
  /** Optional generator-side constraint (LSD: axiomatic inversions required). */
  generator_constraint?: string;
}

export const BRAINSTORM_PROFILE: BrainstormProfile = Object.freeze({
  label: 'brainstorm',
  k_close: 4,
  m_far: 6,
  ideas_per_cross: 3,
  temperature: 0.7,
  stale_bias: false,
  judge_config: BRAINSTORM_JUDGE_CONFIG,
  default_save: true,
  frontmatter_mode: 'brainstorm',
  generator_voice: 'Defensible, cite-heavy. An analyst riffing with their own notes.',
});

export const LSD_PROFILE: BrainstormProfile = Object.freeze({
  label: 'lsd',
  k_close: 2,
  m_far: 12,
  ideas_per_cross: 4,
  temperature: 0.95,
  stale_bias: true,
  judge_config: LSD_JUDGE_CONFIG,
  default_save: false,
  frontmatter_mode: 'lsd',
  generator_voice: 'Your brain at 3am noticing a connection between things it has no business connecting.',
  generator_constraint: 'Every idea MUST invert at least one implicit axiom (X is good → X is the problem; everyone does Y → opposite; dominant narrative → hidden cause).',
});

// ---------------------------------------------------------------------------
// Caller-facing options + result shape
// ---------------------------------------------------------------------------

export interface BrainstormOptions {
  question: string;
  /** Profile selects brainstorm vs LSD; defaults to BRAINSTORM_PROFILE. */
  profile?: BrainstormProfile;
  /** Override the default chat model (subject to provider auth). */
  modelOverride?: string;
  /** Skip the cost-preview TTY grace window. Required for non-interactive callers. */
  skipCostPreview?: boolean;
  /** When set, force the user holder for calibration profile lookup. Falls back to config (`emotional_weight.user_holder`) then `'garry'`. */
  holderOverride?: string;
  /** Source scope. */
  sourceId?: string;
  sourceIds?: string[];
  /** AbortSignal for Ctrl-C / shutdown. */
  abortSignal?: AbortSignal;
  /** Override the gateway chat effect (tests only). */
  chatFn?: AiGatewayService['chat'];
  /** Override the gateway embedQuery effect (tests only). */
  embedQueryFn?: AiGatewayService['embedQuery'];
  /** Stderr sink — defaults to process.stderr.write. Tests pipe into a buffer. */
  stderrWrite?: (s: string) => void;
  /**
   * Maximum projected cost in USD before the run aborts. Default $5.
   * The pre-run estimate is compared against this ceiling; if higher, we
   * abort with a paste-ready error (unless `skipCostPreview` is set AND
   * the caller is non-interactive — then we still abort, the ceiling is
   * a hard limit).
   */
  maxCostUsd?: number;
  /**
   * Hard cap on the domain-bank far set. Default 50. Threaded into
   * `fetchFar` to prevent the "2K prefix" explosion on large brains.
   */
  maxFarSet?: number;
  /**
   * When true, abort mid-run if running token usage exceeds 5× the original
   * estimate. Default false (warn-only). Pair with `maxCostUsd` for a hard
   * ceiling.
   */
  strictBudget?: boolean;
  /**
   * Override the model used for the judge phase. Larger-context models
   * (e.g. Gemini 2M / Claude 200K) help when judging large idea sets.
   * Falls back to `modelOverride` then the gateway default.
   */
  judgeModel?: string;
  /**
   * Max ideas per judge LLM call. Default 100. Larger batches save calls
   * but risk context overflow; smaller batches are slower but safer.
   */
  maxIdeasPerJudgeCall?: number;
  /**
   * TX4: resume from a previously-persisted checkpoint at
   * `~/.gbrain/brainstorm/<run_id>.json`. Set by `--resume <run_id>`.
   * When the checkpoint's identity (run_id) doesn't match the active
   * inputs, the orchestrator refuses with a paste-ready hint rather
   * than silently starting fresh.
   *
   * If undefined and a fresh checkpoint exists for the auto-derived
   * run_id, the orchestrator does NOT auto-resume — caller must opt in
   * via the explicit flag.
   */
  resumeRunId?: string;
  /**
   * A5: bypass the 7-day staleness gate when --resume is set.
   */
  forceResume?: boolean;
}

/** One idea emitted to the user, with citation transparency (D6). */
export interface BrainstormIdea {
  /** "01" .. "NN", stable within this run. */
  id: string;
  /** Free-form idea body (2-4 sentences). */
  text: string;
  /** Citation: close-set page slug. */
  close_slug: string;
  /** Citation: far-set page slug. */
  far_slug: string;
  /** D6 transparency badge — how far this collision actually traveled. */
  distance_score: number;
  /** Scoring from the judge. Absent when `judge_failed === true`. */
  judge?: JudgeIdeaResult;
  /** True iff this idea passed the judge threshold. */
  passes: boolean;
  /** True iff the judge call failed mid-run (D12). When true `judge` is absent and `passes=false`. */
  judge_failed?: boolean;
}

export interface BrainstormResult {
  profile_label: 'brainstorm' | 'lsd';
  question: string;
  /** Question embedding model used for distance calc. */
  embedding_model: string | null;
  /** All generated ideas (passed + filtered). Callers can render only `.filter(i => i.passes)`. */
  ideas: BrainstormIdea[];
  /** Close-set citations for the run header. */
  close_set: Array<{ slug: string; title: string | null }>;
  /** Far-set citations for the run header. */
  far_set: Array<{ slug: string; title: string | null; distance_score: number; source: 'prefix-stratified' | 'corpus-sample' }>;
  /** Calibration context applied during judging; `null` on cold-start. */
  active_bias_tags: string[] | null;
  /** D11 sparse signal — true when domain-bank couldn't fill m_far. */
  short_of_target: boolean;
  /** True iff judge phase failed and ideas were saved unscored (D12). */
  judge_failed: boolean;
  /** Cost actuals (codex r2 #10). */
  cost: {
    estimated_usd: number;
    actual_usd: number;
    input_tokens: number;
    output_tokens: number;
  };
}

// ---------------------------------------------------------------------------
// Cost preview (D8 + codex r2 #10) — TTY grace + actuals
// ---------------------------------------------------------------------------

/**
 * Per-profile cost estimate. brainstorm: ~$0.05-0.15. lsd: ~$0.20-0.40.
 * Real numbers depend on configured model; we anchor on Sonnet pricing.
 * The estimate is informational — operators see actuals printed at run-end.
 */
export function estimateCost(profile: BrainstormProfile, model: string): number {
  const crosses = profile.k_close * profile.m_far;
  const ideas = crosses * profile.ideas_per_cross;
  // Rough per-cross budget: ~3K in, ~1.5K out (prompt + ideas).
  const inTokens = crosses * 3000;
  const outTokens = ideas * 250;
  // Judge: one batch ~ all ideas in, ~200 tokens per scored idea out.
  const judgeIn = ideas * 350;
  const judgeOut = ideas * 200;

  const pricing = canonicalLookup(model) ?? { input: 3, output: 15 };
  const inCost = ((inTokens + judgeIn) / 1_000_000) * pricing.input;
  const outCost = ((outTokens + judgeOut) / 1_000_000) * pricing.output;
  return inCost + outCost;
}

/** Pretty-print a USD cost with 2 decimals + leading dollar. */
function fmtUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/**
 * Print the cost estimate + 10s TTY grace window. Non-TTY (cron, scripted)
 * auto-proceeds. `--yes` short-circuits via `skipCostPreview: true`.
 *
 * Returns true iff the user pressed Ctrl-C during the grace window.
 */
export const previewCostAndWait = Effect.fn('Brainstorm.previewCostAndWait')(function*(opts: {
  profile: BrainstormProfile;
  model: string;
  skip: boolean;
  stderrWrite: (s: string) => void;
  /** Test seam — override the wait so suites don't hang. */
  graceMs?: number;
}) {
  const estimate = estimateCost(opts.profile, opts.model);
  const isTTY = typeof process !== 'undefined' && process.stderr?.isTTY === true;
  opts.stderrWrite(
    `[${opts.profile.label}] estimated cost: ${fmtUsd(estimate)} (${opts.profile.k_close}×${opts.profile.m_far} = ${opts.profile.k_close * opts.profile.m_far} crosses × ${opts.profile.ideas_per_cross} ideas + judge)\n`,
  );
  if (opts.skip || !isTTY) return { aborted: false, estimate };
  opts.stderrWrite(`[${opts.profile.label}] Press Ctrl-C within 10s to abort, or wait to proceed...\n`);
  const ms = opts.graceMs ?? 10_000;
  return yield* Effect.sleep(ms).pipe(Effect.as({ aborted: false, estimate }));
});

// ---------------------------------------------------------------------------
// Calibration profile load (D4 + codex #8 cold-start fallback)
// ---------------------------------------------------------------------------

/**
 * Load the latest published calibration profile for the user holder.
 * Cold-start gate: returns null when no row exists OR active_bias_tags is empty.
 * The orchestrator stderr-warns when null so users know the judge ran unbiased.
 */
export const loadCalibrationContext = Effect.fn('Brainstorm.loadCalibrationContext')(function*(
  opts: { holder: string; sourceId?: string },
) {
  const sql = yield* BrainSql;
  const sourceClause = opts.sourceId
    ? `AND source_id = '${opts.sourceId.replace(/'/g, "''")}'`
    : '';
  const rows = (yield* sql.query(
    `SELECT active_bias_tags, pattern_statements
       FROM calibration_profiles
       WHERE holder = $1 ${sourceClause}
       ORDER BY generated_at DESC
       LIMIT 1`,
    [opts.holder],
  ).pipe(Effect.catch(() => Effect.succeed([])))) as ReadonlyArray<{
    active_bias_tags: string[];
    pattern_statements: string[];
  }>;
  const row = rows[0];
  if (!row) return null;
  const tags = Array.isArray(row.active_bias_tags) ? row.active_bias_tags : [];
  const patterns = Array.isArray(row.pattern_statements) ? row.pattern_statements : [];
  return tags.length === 0 ? null : { active_bias_tags: tags, pattern_statements: patterns };
});

// ---------------------------------------------------------------------------
// Idea generation prompts + response parsing
// ---------------------------------------------------------------------------

/** Build a single (close × far) cross-generation prompt. */
function buildCrossPrompt(opts: {
  profile: BrainstormProfile;
  question: string;
  close: { slug: string; title: string | null; content: string };
  far: FarPage;
}): { system: string; user: string } {
  const system = `You are an idea generator using bisociation (Arthur Koestler, 1964). You surface non-trivial ideas by colliding two pages from a user's own knowledge brain.

Voice: ${opts.profile.generator_voice}

Style rules:
- Short, assertive sentences. Zero hedging.
- Each idea starts from a principle, not anecdote.
- Cite BOTH the close and far slug verbatim — these are the user's own notes.
- Never fabricate facts, figures, or quotes. Stay grounded in the cited pages.${opts.profile.generator_constraint ? `\n- ${opts.profile.generator_constraint}` : ''}`;

  // Sanitize: unpaired UTF-16 surrogates in page content (from OCR or older
  // imports) can crash JSON encoding in the chat transport, which would void
  // the entire cross. `ensureWellFormed` (shared with the #2011 jsonb path) is
  // the canonical surrogate cleaner — it handles consecutive lone surrogates
  // that the prior hand-rolled regex left malformed.
  const closeContent = ensureWellFormed(opts.close.content);
  const farContent = ensureWellFormed(opts.far.content);
  const closeTitle = ensureWellFormed(opts.close.title ?? '(untitled)');
  const farTitle = ensureWellFormed(opts.far.title ?? '(untitled)');
  const question = ensureWellFormed(opts.question);

  const user = `QUESTION:
${question}

CLOSE PAGE (related to the question — context anchor):
[${opts.close.slug}] ${closeTitle}
${closeContent.slice(0, 1500)}

FAR PAGE (from a distant region of the user's brain — the collision partner):
[${opts.far.slug}] ${farTitle}
${farContent}

Generate exactly ${opts.profile.ideas_per_cross} ideas from cross-pollinating these pages.

Output format (one idea per ## block, no JSON):
## Idea 1
[2-4 sentences. Reference [${opts.close.slug}] and [${opts.far.slug}].]

## Idea 2
[2-4 sentences. Reference [${opts.close.slug}] and [${opts.far.slug}].]

(Continue for all ${opts.profile.ideas_per_cross} ideas.)`;

  return { system, user };
}

/**
 * Parse the generator's idea output. Tolerant: matches `## Idea N`, `### Idea N`,
 * or `## N.` headings. Falls back to splitting on double newlines if no headers
 * match (very loose, last resort).
 */
export function parseIdeaResponse(text: string): string[] {
  if (!text || text.trim().length === 0) return [];
  // Primary: split on `## Idea N` or `### Idea N` (case-insensitive).
  const headerRe = /^#{2,4}\s*(?:idea\s+)?\d+[.:\s\-]*/gim;
  const parts = text.split(headerRe).map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length >= 2) return parts; // first chunk might be a preamble or first idea; keep all non-empty.
  // Fallback: split on numbered list `1. ... 2. ... 3. ...`.
  const numberedRe = /^\s*\d+\.\s+/gm;
  const numbered = text.split(numberedRe).map((p) => p.trim()).filter((p) => p.length > 0);
  if (numbered.length >= 2) return numbered;
  // Last resort: split on blank lines.
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter((p) => p.length > 30);
  return paragraphs;
}

// ---------------------------------------------------------------------------
// Bounded parallelism via a simple counting semaphore
// ---------------------------------------------------------------------------

const mapWithConcurrency = <I, O, E, R>(
  items: ReadonlyArray<I>,
  limit: number,
  worker: (item: I, idx: number) => Effect.Effect<O, E, R>,
): Effect.Effect<Array<O>, E, R> =>
  Effect.forEach(items, worker, { concurrency: limit });

const DEFAULT_PARALLELISM = 4;
/**
 * Run the brainstorm or LSD pipeline. The CLI command (`gbrain brainstorm` /
 * `gbrain lsd`) calls this with the question + profile; renders the result
 * via formatBrainstormMarkdown; optionally saves via put_page.
 */
/**
 * v0.39.3.0 WARN-10 + CV11 — Public entry point. Wraps the impl in a
 * single try/catch that classifies Postgres SQLSTATE 57014
 * (query_canceled) into a `StructuredAgentError` with code
 * 'brainstorm_timeout'. Covers EVERY internal SQL site (hybrid search,
 * domain bank fetch, prefix enumeration, embedding fetch, save phase)
 * by virtue of being the single wrap at the function boundary.
 *
 * Non-57014 errors rethrow unchanged so unrelated bug classes (OAuth,
 * AI gateway, network) keep their natural shape — codex F#20: catching
 * only the 57014 class is honest classification, NOT broad swallowing.
 *
 * Per A3 (plan-eng-review): reuses `StructuredAgentError` from
 * src/core/errors.ts (the v0.19.0 envelope every new agent-facing
 * surface uses) rather than introducing a new BrainstormError class.
 */
export const runBrainstorm = Effect.fn('Brainstorm.run')(function*(
  engine: BrainEngine,
  config: { embedding_model?: string; emotional_weight?: { user_holder?: string } },
  opts: BrainstormOptions,
) {
  return yield* runBrainstormImpl(engine, config, opts).pipe(
    Effect.catch((err) => Effect.fail(classifyBrainstormError(err))),
  );
});

const runBrainstormImpl = Effect.fn('Brainstorm.runImpl')(function*(
  engine: BrainEngine,
  config: { embedding_model?: string; emotional_weight?: { user_holder?: string } },
  opts: BrainstormOptions,
) {
  const store = yield* BrainStore;
  const sql = yield* BrainSql;
  const tracker = yield* BudgetTrackerService;
  const profile = opts.profile ?? BRAINSTORM_PROFILE;
  const stderr = opts.stderrWrite ?? ((s: string) => { process.stderr.write(s); });
  const chat = opts.chatFn ?? (yield* AiGateway).chat;
  const embedFn = opts.embedQueryFn ?? (yield* AiGateway).embedQuery;
  const { aborted, estimate } = yield* previewCostAndWait({
    profile,
    model: opts.modelOverride ?? 'anthropic:claude-sonnet-4-6',
    skip: opts.skipCostPreview === true,
    stderrWrite: stderr,
  });
  if (aborted) {
    return yield* Effect.fail(new Error('brainstorm: aborted before run (Ctrl-C during cost preview window)'));
  }

  const modelStr = opts.modelOverride ?? 'anthropic:claude-sonnet-4-6';
  const maxCostUsd = opts.maxCostUsd ?? 5;
  if (estimate > maxCostUsd) {
    return yield* Effect.fail(new BudgetExhausted(
      `${profile.label}: estimated cost ${fmtUsd(estimate)} exceeds --max-cost ${fmtUsd(maxCostUsd)}. ` +
        `Lower --limit, raise --max-cost, or pass --max-far-set <n> to cap the domain bank.`,
      { reason: 'cost', spent: estimate, cap: maxCostUsd },
    ));
  }

  const embedModel = config.embedding_model ?? 'openai:text-embedding-3-large';
  let questionEmbedding: Float32Array | null = null;
  try {
    yield* tracker.reserve({
      modelId: embedModel,
      estimatedInputTokens: Math.ceil(opts.question.length / 4),
      maxOutputTokens: 0,
      kind: 'embed',
      label: 'brainstorm.question_embedding',
    });
    questionEmbedding = yield* embedFn(opts.question);
    yield* tracker.record({
      modelId: embedModel,
      inputTokens: Math.ceil(opts.question.length / 4),
      outputTokens: 0,
      kind: 'embed',
      label: 'brainstorm.question_embedding',
    });
  } catch (error) {
    if (error instanceof BudgetExhausted) return yield* Effect.fail(error);
    stderr(`[${profile.label}] WARN: question embedding failed (${error instanceof Error ? error.message : String(error)}); distance scores will be neutral.\n`);
  }

  let closeResults = yield* hybridSearch({ sql, store }, opts.question, {
    limit: profile.k_close,
    sourceId: opts.sourceId,
    sourceIds: opts.sourceIds,
  });
  const seen = new Set<string>();
  closeResults = closeResults.filter((result) => !seen.has(result.slug) && (seen.add(result.slug), true));
  if (closeResults.length === 0) {
    stderr(`[${profile.label}] WARN: no close-set pages matched the question; proceeding with empty anchor.\n`);
  }
  const closeSet: CloseRef[] = closeResults.map((result) => ({ slug: result.slug, prefix: extractPrefix(result.slug) }));
  const farResult = yield* fetchFar(engine, {
    m: profile.m_far,
    closeSet,
    questionEmbedding,
    staleBias: profile.stale_bias,
    sourceId: opts.sourceId,
    sourceIds: opts.sourceIds,
    maxFarSet: opts.maxFarSet,
  });
  if (farResult.short_of_target) {
    stderr(`[${profile.label}] WARN: Only ${farResult.available_prefixes} distinct prefixes available, expected ${profile.m_far} — ideas will be drawn from a narrower domain bank than usual.\n`);
  }
  if (farResult.pages.length === 0) {
    return yield* Effect.fail(new Error(
      `${profile.label}: brain has no usable far pages. Try \`gbrain import <dir>\` to seed cross-domain content, or check the prefix cache via \`gbrain doctor\`.`,
    ));
  }

  const holder = opts.holderOverride ?? config.emotional_weight?.user_holder ?? 'garry';
  const calibContext = yield* loadCalibrationContext({ holder, sourceId: opts.sourceId });
  const activeBiasTags = calibContext?.active_bias_tags ?? null;
  if (!activeBiasTags) stderr(`[${profile.label}] calibration cold-start, judging without bias context.\n`);

  const closeFull = yield* Effect.forEach(
    closeResults,
    (result) => store.getPage(
      result.slug,
      opts.sourceId ? { sourceId: opts.sourceId } : undefined,
    ).pipe(Effect.map((page) => ({
      slug: result.slug,
      title: page?.title ?? null,
      content: page?.compiled_truth ?? '',
    }))),
  );
  const closesForCross = closeFull.length > 0
    ? closeFull
    : [{ slug: '(no anchor)', title: 'question only', content: opts.question }];
  type Cross = { close: { slug: string; title: string | null; content: string }; far: FarPage };
  const crosses: Cross[] = [];
  for (const close of closesForCross) for (const far of farResult.pages) crosses.push({ close, far });

  const closeSlugsAll = closesForCross.map((close) => close.slug);
  const farSlugsAll = farResult.pages.map((page) => page.slug);
  const runId = computeRunId(opts.question, profile.label, closeSlugsAll, farSlugsAll);
  const crossKey = (cross: Cross) => `${cross.close.slug}__${cross.far.slug}`;
  const completedFromDisk = new Map<string, CheckpointCross>();
  let previousCheckpoint: BrainstormCheckpoint | null = null;
  if (opts.resumeRunId) {
    if (opts.resumeRunId !== runId) {
      return yield* Effect.fail(new Error(
        `${profile.label}: --resume run_id=${opts.resumeRunId} does not match inputs (active run_id=${runId}). ` +
          `Inputs (question, close set, far set) changed since the checkpoint. Run without --resume to start fresh.`,
      ));
    }
    if (!opts.forceResume && !isCheckpointFresh(opts.resumeRunId)) {
      return yield* Effect.fail(new Error(
        `${profile.label}: checkpoint ${opts.resumeRunId} is older than 7 days. ` +
          `Pass --force-resume to override, or run without --resume to start fresh.`,
      ));
    }
    previousCheckpoint = loadCheckpoint(opts.resumeRunId);
    if (!previousCheckpoint) {
      return yield* Effect.fail(new Error(
        `${profile.label}: --resume ${opts.resumeRunId}: no checkpoint found or schema mismatch. Run without --resume to start fresh.`,
      ));
    }
    for (const completed of previousCheckpoint.completed_crosses) {
      completedFromDisk.set(`${completed.close_slug}__${completed.far_slug}`, completed);
    }
    stderr(`[${profile.label}] resuming run ${runId}: ${completedFromDisk.size}/${crosses.length} crosses already done\n`);
  }

  const checkpoint: BrainstormCheckpoint = {
    schema_version: 2,
    run_id: runId,
    question: opts.question,
    profile_label: profile.label,
    started_at: previousCheckpoint?.started_at ?? new Date().toISOString(),
    completed_crosses: previousCheckpoint?.completed_crosses.slice() ?? [],
    failed_crosses: previousCheckpoint?.failed_crosses.slice() ?? [],
    judge_done: false,
  };
  let crossesSinceFlush = 0;
  const flush = () => {
    saveCheckpoint(checkpoint);
    crossesSinceFlush = 0;
  };
  let totalUsage = { input_tokens: 0, output_tokens: 0 };
  let crossModel = modelStr;

  const budgetedChat = (chatOpts: Parameters<AiGatewayService['chat']>[0]) => Effect.gen(function*() {
    const inputChars = (chatOpts.system?.length ?? 0) + chatOpts.messages.reduce(
      (sum, message) => sum + (typeof message.content === 'string' ? message.content.length : 0),
      0,
    );
    const requestedModel = chatOpts.model ?? modelStr;
    yield* tracker.reserve({
      modelId: requestedModel,
      estimatedInputTokens: Math.ceil(inputChars / 4),
      maxOutputTokens: chatOpts.maxTokens ?? 0,
      kind: 'chat',
      label: 'brainstorm.chat',
    });
    const result = yield* chat(chatOpts);
    yield* tracker.record({
      modelId: result.model,
      inputTokens: result.usage.input_tokens,
      outputTokens: result.usage.output_tokens,
      kind: 'chat',
      label: 'brainstorm.chat',
    });
    yield* tracker.checkRuntime(result.model);
    return result;
  });

  const rawIdeasByCross = yield* mapWithConcurrency(crosses, DEFAULT_PARALLELISM, (cross) => Effect.gen(function*() {
    if (opts.abortSignal?.aborted) return yield* Effect.fail(new Error('brainstorm: aborted'));
    const key = crossKey(cross);
    const completed = completedFromDisk.get(key);
    if (completed) {
      return completed.ideas.map((idea) => ({
        text: idea.text,
        close_slug: cross.close.slug,
        far_slug: cross.far.slug,
        distance_score: cross.far.distance_score,
      }));
    }
    const { system, user } = buildCrossPrompt({ profile, question: opts.question, close: cross.close, far: cross.far });
    return yield* Effect.gen(function*() {
      const result = yield* budgetedChat({
        model: opts.modelOverride,
        system,
        messages: [{ role: 'user', content: user }],
        maxTokens: 1500,
      });
      totalUsage = {
        input_tokens: totalUsage.input_tokens + result.usage.input_tokens,
        output_tokens: totalUsage.output_tokens + result.usage.output_tokens,
      };
      crossModel = result.model;
      const usage = yield* tracker.snapshot();
      if (usage.maxCostUsd !== undefined && usage.cumulativeCostUsd > usage.maxCostUsd) {
        return yield* Effect.fail(new BudgetExhausted(
          `${profile.label}: running cost ${fmtUsd(usage.cumulativeCostUsd)} exceeded --max-cost ${fmtUsd(usage.maxCostUsd)} mid-run; aborting remaining crosses`,
          { reason: 'cost', spent: usage.cumulativeCostUsd, cap: usage.maxCostUsd, modelId: result.model },
        ));
      }
      if (opts.strictBudget === true && usage.cumulativeCostUsd > estimate * 5) {
        return yield* Effect.fail(new BudgetExhausted(
          `${profile.label}: running cost ${fmtUsd(usage.cumulativeCostUsd)} exceeded 5× estimate (${fmtUsd(estimate)}) under --strict-budget`,
          { reason: 'cost', spent: usage.cumulativeCostUsd, cap: estimate * 5, modelId: result.model },
        ));
      }
      const ideas = parseIdeaResponse(result.text).slice(0, profile.ideas_per_cross);
      const crossId = `${cross.close.slug}__${cross.far.slug}`;
      checkpoint.completed_crosses.push({
        close_slug: cross.close.slug,
        far_slug: cross.far.slug,
        cross_id: crossId,
        ideas: ideas.map((text) => ({ text, cross_id: crossId })),
      });
      if (++crossesSinceFlush >= 5) flush();
      return ideas.map((text) => ({
        text,
        close_slug: cross.close.slug,
        far_slug: cross.far.slug,
        distance_score: cross.far.distance_score,
      }));
    }).pipe(
      Effect.catch((error) => {
        if (error instanceof BudgetExhausted) {
          return Effect.gen(function*() {
            flush();
            return yield* Effect.fail(error);
          });
        }
        return Effect.sync(() => {
          const message = error instanceof Error ? error.message : String(error);
          stderr(`[${profile.label}] WARN: cross [${cross.close.slug}] × [${cross.far.slug}] failed: ${message}\n`);
          checkpoint.failed_crosses.push({ close_slug: cross.close.slug, far_slug: cross.far.slug, error: message });
          if (++crossesSinceFlush >= 5) flush();
          return [];
        });
      }),
    );
  }));
  flush();

  const allRawIdeas: Array<{ id: string; text: string; close_slug: string; far_slug: string; distance_score: number }> = [];
  for (const ideas of rawIdeasByCross) {
    for (const idea of ideas) allRawIdeas.push({ id: String(allRawIdeas.length + 1).padStart(2, '0'), ...idea });
  }
  if (allRawIdeas.length === 0) {
    return yield* Effect.fail(new Error(
      `${profile.label}: no ideas generated across ${crosses.length} crosses. Check API keys via \`gbrain models doctor\`.`,
    ));
  }

  let judgeFailed = false;
  const judgedById = new Map<string, JudgeIdeaResult>();
  let judgeUsage = { input_tokens: 0, output_tokens: 0 };
  try {
    const judgeResult = yield* runJudge(profile.judge_config, allRawIdeas, {
      modelOverride: opts.judgeModel ?? opts.modelOverride,
      chatFn: budgetedChat as AiGatewayService['chat'],
      activeBiasTags: activeBiasTags ?? undefined,
      maxIdeasPerCall: opts.maxIdeasPerJudgeCall,
      stderrWrite: stderr,
    });
    for (const idea of judgeResult.ideas) judgedById.set(idea.id, idea);
    judgeUsage = judgeResult.usage;
  } catch (error) {
    if (error instanceof BudgetExhausted) return yield* Effect.fail(error);
    judgeFailed = true;
    stderr(`[${profile.label}] WARN: judge phase failed (${error instanceof Error ? error.message : String(error)}); saving ideas unscored. Re-run with --retry-judge to score.\n`);
  }

  const ideas: BrainstormIdea[] = allRawIdeas.map((raw) => {
    const judge = judgedById.get(raw.id);
    return { ...raw, judge, passes: judge?.passes ?? false, judge_failed: judgeFailed };
  });
  const totalIn = totalUsage.input_tokens + judgeUsage.input_tokens;
  const totalOut = totalUsage.output_tokens + judgeUsage.output_tokens;
  const pricing = canonicalLookup(crossModel) ?? { input: 3, output: 15 };
  const actual = (totalIn / 1_000_000) * pricing.input + (totalOut / 1_000_000) * pricing.output;
  stderr(`[${profile.label}] actual cost: ${fmtUsd(actual)} (estimated ${fmtUsd(estimate)}) — in=${totalIn} out=${totalOut} tokens\n`);
  if (checkpoint.failed_crosses.length > 0) {
    stderr(`[${profile.label}] ${checkpoint.failed_crosses.length} cross(es) failed. Resume with: gbrain ${profile.label} --resume ${runId}\n`);
  } else {
    checkpoint.judge_done = true;
    saveCheckpoint(checkpoint);
    clearCheckpoint(runId);
  }
  return {
    profile_label: profile.label,
    question: opts.question,
    embedding_model: config.embedding_model ?? null,
    ideas,
    close_set: closeFull.map((close) => ({ slug: close.slug, title: close.title })),
    far_set: farResult.pages.map((far) => ({ slug: far.slug, title: far.title, distance_score: far.distance_score, source: far.source })),
    active_bias_tags: activeBiasTags,
    short_of_target: farResult.short_of_target,
    judge_failed: judgeFailed,
    cost: { estimated_usd: estimate, actual_usd: actual, input_tokens: totalIn, output_tokens: totalOut },
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Extract the 2-segment top-level prefix from a slug. Returns null for slugs
 * that don't match the `^[^/]+/[^/]+` pattern (single-segment, empty).
 * Mirrors the SQL `substring(slug from '^[^/]+/[^/]+')` so the orchestrator
 * and the engine agree on what counts as a "prefix."
 */
export function extractPrefix(slug: string): string | null {
  const m = slug.match(/^([^/]+\/[^/]+)/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Output formatter (D6 citation badges, D1 fold)
// ---------------------------------------------------------------------------

/**
 * Render BrainstormResult as user-facing markdown. Citation badges per D6:
 * each idea cites close + far slugs AND its normalized distance score.
 *
 * @param onlyPassed When true (default), filter to `passes === true` ideas.
 *   Pass false to see the full set including filtered-out + judge-failed rows.
 */
export function formatBrainstormMarkdown(
  result: BrainstormResult,
  opts: { onlyPassed?: boolean; includeMeta?: boolean } = {}
): string {
  const onlyPassed = opts.onlyPassed ?? true;
  const includeMeta = opts.includeMeta ?? true;
  const ideasToShow = onlyPassed
    ? result.ideas.filter((i) => i.passes)
    : result.ideas;

  const lines: string[] = [];

  if (includeMeta) {
    lines.push(`# ${result.profile_label === 'lsd' ? 'LSD' : 'Brainstorm'}: ${result.question}`);
    lines.push('');
    if (result.judge_failed) {
      lines.push('> **Judge phase failed mid-run** — ideas below are unscored. Re-run with `--retry-judge` to score.');
      lines.push('');
    }
    if (result.short_of_target) {
      lines.push(`> _Note: domain bank was narrower than usual — see stderr warning._`);
      lines.push('');
    }
    if (result.active_bias_tags === null) {
      lines.push(`> _Note: calibration cold-start — ideas were judged without anti-bias context._`);
      lines.push('');
    }
    lines.push(`**Close set** (${result.close_set.length}):`);
    for (const c of result.close_set) {
      lines.push(`- \`${c.slug}\`${c.title ? ` — ${c.title}` : ''}`);
    }
    lines.push('');
    lines.push(`**Far set** (${result.far_set.length}, ${result.far_set.filter((f) => f.source === 'corpus-sample').length} via corpus-sample fallback):`);
    for (const f of result.far_set) {
      lines.push(`- \`${f.slug}\` — distance ${f.distance_score.toFixed(2)}${f.title ? ` — ${f.title}` : ''}`);
    }
    lines.push('');
  }

  lines.push(`## Ideas (${ideasToShow.length}${onlyPassed && result.ideas.length !== ideasToShow.length ? ` of ${result.ideas.length}` : ''})`);
  lines.push('');
  for (const idea of ideasToShow) {
    const scoreSuffix = idea.judge
      ? ` _(score ${idea.judge.weighted_score.toFixed(2)})_`
      : (idea.judge_failed ? ` _(unscored — judge failed)_` : '');
    lines.push(`### Idea ${idea.id}${scoreSuffix}`);
    lines.push('');
    lines.push(idea.text);
    lines.push('');
    lines.push(`_Citation: \`${idea.close_slug}\` × \`${idea.far_slug}\` — distance ${idea.distance_score.toFixed(2)}_`);
    if (idea.judge?.note) {
      lines.push(`_Judge note: ${idea.judge.note}_`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/** Frontmatter for a saved brainstorm/lsd page. */
export function buildBrainstormFrontmatter(result: BrainstormResult, opts: { slug: string }): string {
  const date = new Date().toISOString().slice(0, 10);
  const judgeFailed = result.judge_failed ? '\njudge_failed: true' : '';
  const unscored = result.judge_failed ? '\nunscored: true' : '';
  return `---
title: "${result.profile_label === 'lsd' ? 'LSD' : 'Brainstorm'}: ${result.question.replace(/"/g, '\\"').slice(0, 100)}"
mode: ${result.profile_label}
generated_at: ${new Date().toISOString()}
date: ${date}
question: "${result.question.replace(/"/g, '\\"').slice(0, 200)}"
close_slugs: [${result.close_set.map((c) => `"${c.slug}"`).join(', ')}]
far_slugs: [${result.far_set.map((f) => `"${f.slug}"`).join(', ')}]
short_of_target: ${result.short_of_target}
calibration_cold_start: ${result.active_bias_tags === null}${judgeFailed}${unscored}
cost_usd: ${result.cost.actual_usd.toFixed(4)}
---

`;
}

/**
 * Object form of {@link buildBrainstormFrontmatter} for callers that feed the
 * canonical `serializeMarkdown` serializer (which owns YAML escaping). The
 * string builder above is left untouched for back-compat — its output shape is
 * relied on by existing callers, so this is a SEPARATE helper, not a wrapper.
 * `title` is intentionally omitted: serializeMarkdown takes it via its `meta`
 * argument so it isn't duplicated in the frontmatter map.
 */
export function buildBrainstormFrontmatterObject(
  result: BrainstormResult,
): Record<string, unknown> {
  const obj: Record<string, unknown> = {
    mode: result.profile_label,
    generated_at: new Date().toISOString(),
    date: new Date().toISOString().slice(0, 10),
    question: result.question.slice(0, 200),
    close_slugs: result.close_set.map((c) => c.slug),
    far_slugs: result.far_set.map((f) => f.slug),
    short_of_target: result.short_of_target,
    calibration_cold_start: result.active_bias_tags === null,
    cost_usd: Number(result.cost.actual_usd.toFixed(4)),
  };
  if (result.judge_failed) {
    obj.judge_failed = true;
    obj.unscored = true;
  }
  return obj;
}
