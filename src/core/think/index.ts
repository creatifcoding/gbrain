/**
 * v0.28: `gbrain think` — INTENT → GATHER → SYNTHESIZE → (optional) COMMIT.
 *
 * v0.28.0 ships the full pipeline. The Anthropic call is dependency-injected
 * (MessagesClient interface) so tests can stub it without an API key. Live
 * runs require ANTHROPIC_API_KEY in the environment.
 *
 * --rounds scaffolding: round 1 is the only round actually exercised in
 * v0.28. Round N+1 fed by gaps from round N is the v0.29 follow-up; the
 * loop structure is in place so rounds > 1 don't fail — they just re-run
 * gather + synthesize without specialized gap-filling logic. Use rounds=1
 * (the default) for production until the gap-fill heuristic ships.
 *
 * --save persists a synthesis page + synthesis_evidence rows. --take
 * appends a take row to the anchor page (requires --anchor). Both are
 * local-CLI-only; remote (MCP) callers get a `not_implemented` envelope
 * for those flags per Codex P1 #7.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { Effect } from 'effect';
import type { BrainEngine, SynthesisEvidenceInput } from '../engine.ts';
import { BrainSql, BrainStore, type BrainStoreService } from '../effect/services.ts';
import type { SearchResult } from '../types.ts';
import { runGather, renderPagesBlock, takesHitToTakeForPrompt, type ThinkGatherResult } from './gather.ts';
import { renderTakesBlock } from './sanitize.ts';
import { buildThinkSystemPrompt, buildThinkUserMessage } from './prompt.ts';
import { resolveCitations, type ParsedCitation } from './cite-render.ts';
import { resolveModel } from '../model-config.ts';
import { AiGateway, type AiGatewayService, type ChatResult } from '../ai/gateway.ts';
import { normalizeModelId } from '../model-id.ts';
import { getLatestProfile } from '../../commands/calibration.ts';
import { classifyIntent } from './intent.ts';
import { extractCandidateEntities } from './entity-extract.ts';
import { resolveEntitySlugWithSource } from '../entities/resolve.ts';
import { formatTrajectoryBlock } from '../trajectory-format.ts';

/** Effect-native LLM boundary. Production calls are supplied by AiGateway; tests provide a layer-safe client. */
export interface ThinkLLMClient {
  create: (
    params: Anthropic.MessageCreateParamsNonStreaming,
  ) => Effect.Effect<Anthropic.Message, unknown>;
}
export interface RunThinkOpts {
  question: string;
  /** Anchor entity slug. Activates the graph stream + entity-focused prompt. */
  anchor?: string;
  /** v0.28: rounds=1 is the only path exercised. Round-loop scaffolding is in place. */
  rounds?: number;
  /** When true, persist a synthesis page (caller resolves brainDir externally if writing to disk). */
  save?: boolean;
  /** When true, append a take row to the anchor page (requires anchor). */
  take?: boolean;
  /** Model override (CLI flag). Falls through resolveModel's 6-tier chain. */
  model?: string;
  /**
   * v0.41.x (#1698) — true when the CALLER explicitly supplied a model
   * (CLI `--model`, or the MCP `think` op's `model` param). When true, an
   * unresolvable model is a HARD ERROR (throws before gather) instead of
   * silently degrading to the no-LLM stub. Default false: the configured /
   * default model path keeps its graceful-degrade behavior.
   */
  modelExplicit?: boolean;
  /** Optional time window for temporal questions. */
  since?: string;
  until?: string;
  /** When set, MCP-bound calls forward this to the gather phase (server-side filter). */
  takesHoldersAllowList?: string[];
  /** Inject an LLM client (for tests). Defaults to a fresh Anthropic SDK client. */
  client?: ThinkLLMClient;
  /** Inject a question embedding Effect. When omitted, vector takes search is skipped. */
  embedQuestion?: (q: string) => Effect.Effect<Float32Array | null, unknown>;
  stubResponse?: ThinkResponse;
  /**
   * v0.36.1.0 (E1, D22) — when true, retrieve the active calibration profile
   * for the configured holder and inject it into the prompt per D22 placement
   * (after retrieval, before question). The system prompt also gains
   * anti-bias rewrite rules.
   *
   * Off by default (regression posture). When on but no profile exists,
   * think falls back to baseline behavior + a NO_CALIBRATION_PROFILE warning.
   */
  withCalibration?: boolean;
  /**
   * Holder to retrieve the calibration profile for. Default 'garry'. Only
   * consulted when withCalibration=true.
   */
  calibrationHolder?: string;
  /**
   * v0.40.2.0 — when true (default), inject a `<trajectory>` block for
   * temporal / knowledge_update intents. Bypass via
   * `think.trajectory_enabled=false` config OR explicit `withTrajectory:false`
   * caller opt. Kill switch for the rare regression. When set, runThink
   * runs `classifyIntent` + `extractCandidateEntities` + per-candidate
   * `findTrajectory` (5s timeout, concurrency cap 3) before prompt assembly.
   * `other` intent short-circuits the path entirely — no per-candidate
   * SQL fires.
   */
  withTrajectory?: boolean;
  /**
   * v0.40.2.0 — scalar projection of `OperationContext.sourceId`. MCP
   * `think` op handler populates this via `sourceScopeOpts(ctx)` so
   * trajectory queries inherit the same source scope as page/take
   * retrieval. CLI callers omit it and get the engine's default source.
   */
  sourceId?: string;
  /**
   * v0.40.2.0 — scalar projection of `OperationContext.auth.allowedSources`.
   * Federated-read OAuth clients scoped to multiple sources see their
   * full federation. Mutually exclusive with `sourceId` (the array wins
   * when both set, per `sourceScopeOpts` contract).
   */
  allowedSources?: string[];
  /**
   * v0.40.2.0 — scalar projection of `OperationContext.remote`. When
   * true, trajectory queries apply `visibility='world'` filter (mirrors
   * the recall posture for untrusted callers). CLI defaults to false.
   */
  remote?: boolean;
}

/** Structured response from the LLM (matches the schema declared in prompt.ts). */
export interface ThinkResponse {
  answer: string;
  citations: Array<{ page_slug: string; row_num: number | null; citation_index?: number }>;
  gaps: string[];
}

export interface ThinkResult {
  question: string;
  answer: string;
  citations: ParsedCitation[];
  gaps: string[];
  pagesGathered: number;
  takesGathered: number;
  graphHits: number;
  modelUsed: string;
  rounds: number;
  warnings: string[];
  /**
   * v0.41.x (#1698) — true only when an actual synthesis produced a NON-EMPTY
   * answer. False for the no-LLM graceful stub, malformed (not-JSON) output, and
   * valid-but-empty JSON (`{"answer":""}`). `persistSynthesis` refuses to write
   * when this is `=== false`, so an empty page can never be saved. Undefined on
   * pre-existing/test `ThinkResult` literals → treated as persistable (back-compat).
   */
  synthesisOk?: boolean;
  /** Only set when --save was true and the caller persisted a synthesis page. */
  savedSlug?: string;
  /** Diagnostics for `--explain` callers (CLI surface for v0.29). */
  diagnostics: {
    pagesFromHybrid: number;
    takesFromKeyword: number;
    takesFromVector: number;
    graphHits: number;
  };
}

const DEFAULT_MAX_OUTPUT_TOKENS = 4000;

function inferIntent(question: string, anchor?: string): string {
  if (anchor) return 'entity';
  const q = question.toLowerCase();
  if (/\b(when|history|over time|evolved|since|before|after)\b/.test(q)) return 'temporal';
  if (/\b(meeting|event|happened)\b/.test(q)) return 'event';
  return 'general';
}

function tryParseJSON(text: string): unknown {
  // The model may wrap JSON in code fences. Strip if present.
  const stripped = text.trim().replace(/^```(?:json)?\s*\n?/, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(stripped);
  } catch {
    // Fallback: extract the first {...} block. Useful when the model emits prose alongside JSON.
    const m = stripped.match(/\{[\s\S]*\}/);
    if (m) {
      try { return JSON.parse(m[0]); } catch { /* ignore */ }
    }
    return null;
  }
}

/**
 * Persist citations into synthesis_evidence. Resolves slugs to page_ids
 * through BrainSql. Pages that don't exist in the brain are skipped + warn'd.
 * Pages without a row_num are page-level citations and are NOT persisted
 * (synthesis_evidence is a take→synthesis FK; page-level citations live in
 * the answer body's [slug] markers only).
 */
const persistCitations = Effect.fn('Think.persistCitations')(function*(
  synthesisPageId: number,
  citations: ParsedCitation[],
) {
  const sql = yield* BrainSql;
  const store = yield* BrainStore;
  const warnings: string[] = [];
  const slugToPageId = new Map<string, number>();
  for (const citation of citations) {
    if (citation.row_num === null || slugToPageId.has(citation.page_slug)) continue;
    const rows = yield* sql.query(
      'SELECT id FROM pages WHERE slug = $1 LIMIT 1',
      [citation.page_slug],
    );
    const pageId = rows[0]?.id;
    if (typeof pageId === 'number') slugToPageId.set(citation.page_slug, pageId);
  }
  const evidenceInputs: SynthesisEvidenceInput[] = [];
  for (const citation of citations) {
    if (citation.row_num === null) continue;
    const pageId = slugToPageId.get(citation.page_slug);
    if (!pageId) {
      warnings.push(`CITATION_PAGE_NOT_IN_BRAIN: ${citation.page_slug}#${citation.row_num}`);
      continue;
    }
    evidenceInputs.push({
      synthesis_page_id: synthesisPageId,
      take_page_id: pageId,
      take_row_num: citation.row_num,
      citation_index: citation.citation_index,
    });
  }
  if (evidenceInputs.length === 0) return { inserted: 0, warnings };
  const inserted = yield* store.addSynthesisEvidence(evidenceInputs);
  return { inserted, warnings };
});

/**
 * Run the think pipeline. All provider work is a scoped Effect: callers supply
 * `AiGateway` (and test clients are Effects too), so interruption reaches the
 * gateway request rather than leaving a detached SDK promise behind.
 */
export const runThink = Effect.fn('Think.runThink')(function*(engine: BrainEngine, opts: RunThinkOpts) {
  const gateway = yield* AiGateway;
  const rounds = Math.max(1, opts.rounds ?? 1);
  const warnings: string[] = [];
  const modelUsed = yield* Effect.tryPromise(() => resolveModel(engine, {
    cliFlag: opts.model,
    configKey: 'models.think',
    tier: 'deep',
    fallback: 'opus',
  }));
  const model = normalizeModelId(modelUsed);

  if (opts.modelExplicit && !opts.client && !opts.stubResponse) {
    const available = yield* gateway.isAvailable('chat', model);
    if (!available) {
      return yield* Effect.fail(new Error(
        `think: --model "${opts.model}" is not usable. Refusing to run synthesis with no model — fix the model id or omit --model.`,
      ));
    }
  }

  let questionEmbedding: Float32Array | undefined;
  if (opts.embedQuestion) {
    const embedded = yield* opts.embedQuestion(opts.question).pipe(Effect.result);
    if (embedded._tag === 'Success' && embedded.success) {
      questionEmbedding = embedded.success;
    } else if (embedded._tag === 'Failure') {
      warnings.push(`QUESTION_EMBED_FAILED: ${errorMessage(embedded.failure)}`);
    }
  }

  const gather = yield* runGather(engine, {
    question: opts.question,
    anchor: opts.anchor,
    questionEmbedding,
    takesHoldersAllowList: opts.takesHoldersAllowList,
  });
  const pagesBlock = renderPagesBlock(gather.pages);
  const { rendered: takesBlock, sanitizedCount } = renderTakesBlock(gather.takes.map(takesHitToTakeForPrompt));
  if (sanitizedCount > 0) warnings.push(`SANITIZED_${sanitizedCount}_TAKE_CLAIMS`);
  const graphBlock = gather.graphSlugs.length > 0
    ? `<anchor>${opts.anchor}</anchor>\nReachable: ${gather.graphSlugs.slice(0, 30).join(', ')}`
    : undefined;

  const optional = yield* loadThinkOptionalContext(engine, opts, gather.pages.map((page: SearchResult) => page.slug));
  warnings.push(...optional.warnings);
  if (optional.trajectoryPointsCount > 0) {
    warnings.push(`TRAJECTORY_INJECTED_${optional.trajectoryPointsCount}_POINTS`);
  }

  const systemPrompt = buildThinkSystemPrompt({
    intent: inferIntent(opts.question, opts.anchor),
    ...(opts.anchor !== undefined ? { anchor: opts.anchor } : {}),
    ...(opts.since !== undefined ? { since: opts.since } : {}),
    ...(opts.until !== undefined ? { until: opts.until } : {}),
    willSave: opts.save,
    withCalibration: optional.calibration !== undefined,
  });
  const userMessage = buildThinkUserMessage({
    question: opts.question,
    pagesBlock,
    takesBlock,
    ...(graphBlock !== undefined ? { graphBlock } : {}),
    ...(optional.calibration !== undefined ? { calibration: optional.calibration } : {}),
    ...(optional.trajectoryBlock.length > 0 ? { trajectoryBlock: optional.trajectoryBlock } : {}),
  });

  let synthesisOk = true;
  let response: ThinkResponse;
  if (opts.stubResponse) {
    response = opts.stubResponse;
  } else {
    const client = opts.client ?? makeGatewayThinkClient(gateway, model);
    const result = yield* client.create({
      model: modelUsed,
      max_tokens: DEFAULT_MAX_OUTPUT_TOKENS,
      system: systemPrompt,
      messages: [{ role: 'user', content: userMessage }],
    }).pipe(Effect.result);

    if (result._tag === 'Failure') {
      if (opts.modelExplicit) return yield* Effect.fail(result.failure);
      warnings.push('NO_ANTHROPIC_API_KEY');
      return thinkUnavailable(opts.question, gather, modelUsed, warnings);
    }

    const block = result.success.content.find((entry) => entry.type === 'text');
    const text = block && 'text' in block ? block.text : '';
    const parsed = tryParseJSON(text);
    if (!parsed || typeof parsed !== 'object') {
      warnings.push('LLM_OUTPUT_NOT_JSON');
      synthesisOk = false;
      response = { answer: text, citations: [], gaps: [] };
    } else {
      const parsedResponse = parsed as Partial<ThinkResponse>;
      response = {
        answer: typeof parsedResponse.answer === 'string' ? parsedResponse.answer : '',
        citations: Array.isArray(parsedResponse.citations) ? parsedResponse.citations as ThinkResponse['citations'] : [],
        gaps: Array.isArray(parsedResponse.gaps) ? parsedResponse.gaps.filter((gap): gap is string => typeof gap === 'string') : [],
      };
    }
  }

  const resolved = resolveCitations(response.citations, response.answer);
  warnings.push(...resolved.warnings);
  if (rounds > 1) warnings.push('ROUNDS_GT_1_NOT_GAP_DRIVEN_IN_V028');
  return {
    question: opts.question,
    answer: response.answer,
    citations: resolved.citations,
    gaps: response.gaps,
    pagesGathered: gather.pages.length,
    takesGathered: gather.takes.length,
    graphHits: gather.graphSlugs.length,
    modelUsed,
    rounds: 1,
    warnings,
    synthesisOk: synthesisOk && response.answer.trim().length > 0,
    diagnostics: {
      pagesFromHybrid: gather.diagnostics.pagesFromHybrid,
      takesFromKeyword: gather.diagnostics.takesFromKeyword,
      takesFromVector: gather.diagnostics.takesFromVector,
      graphHits: gather.diagnostics.graphHits,
    },
  } satisfies ThinkResult;
});

export const persistSynthesis = Effect.fn('Think.persistSynthesis')(function*(
  result: ThinkResult,
) {
  const store = yield* BrainStore;
  if (result.synthesisOk === false) {
    return { slug: '', evidenceInserted: 0, warnings: ['SYNTHESIS_EMPTY_NOT_PERSISTED'] };
  }
  const today = new Date().toISOString().slice(0, 10);
  const slugSafe = result.question
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60) || 'untitled';
  const slug = `synthesis/${slugSafe}-${today}`;
  const body = [
    `# ${result.question}`,
    '',
    result.answer,
    '',
    result.gaps.length > 0 ? `## Gaps\n\n${result.gaps.map((gap) => `- ${gap}`).join('\n')}` : '',
  ].filter(Boolean).join('\n');
  const page = yield* store.putPage(slug, {
    title: result.question.slice(0, 200),
    type: 'synthesis',
    compiled_truth: body,
    frontmatter: {
      type: 'synthesis',
      question: result.question,
      model: result.modelUsed,
      date: today,
      pages_gathered: result.pagesGathered,
      takes_gathered: result.takesGathered,
    },
  });
  const persisted = yield* persistCitations(page.id, result.citations);
  return { slug, evidenceInserted: persisted.inserted, warnings: persisted.warnings };
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function thinkUnavailable(
  question: string,
  gather: ThinkGatherResult,
  modelUsed: string,
  warnings: string[],
): ThinkResult {
  return {
    question,
    answer: '(no LLM available — configure a chat provider or pass `client`)',
    citations: [],
    gaps: ['no LLM available; gather succeeded but synthesis skipped'],
    pagesGathered: gather.pages.length,
    takesGathered: gather.takes.length,
    graphHits: gather.graphSlugs.length,
    modelUsed,
    rounds: 0,
    warnings,
    synthesisOk: false,
    diagnostics: {
      pagesFromHybrid: gather.diagnostics.pagesFromHybrid,
      takesFromKeyword: gather.diagnostics.takesFromKeyword,
      takesFromVector: gather.diagnostics.takesFromVector,
      graphHits: gather.diagnostics.graphHits,
    },
  };
}

function makeGatewayThinkClient(
  gateway: AiGatewayService,
  model: string,
): ThinkLLMClient {
  return {
    create: (params) => {
      const messages = params.messages.map((message) => ({
        role: message.role,
        content: typeof message.content === 'string'
          ? message.content
          : message.content.map((block) => 'text' in block ? block.text : '').join(''),
      }));
      const system = typeof params.system === 'string'
        ? params.system
        : params.system?.map((block) => 'text' in block ? block.text : '').join('');
      return gateway.chat({
        model,
        system,
        messages,
        maxTokens: params.max_tokens,
      }).pipe(Effect.map((result) => chatResultToMessage(result, model) as Anthropic.Message));
    },
  };
}

const loadThinkOptionalContext = Effect.fn('Think.loadOptionalContext')(function*(
  engine: BrainEngine,
  opts: RunThinkOpts,
  retrievedSlugs: string[],
) {
  const store = yield* BrainStore;
  const warnings: string[] = [];
  let calibration: { holder: string; patternStatements: string[]; activeBiasTags: string[]; brier?: number | null } | undefined;
  if (opts.withCalibration) {
    const profileResult = yield* Effect.tryPromise(() =>
      getLatestProfile(engine, { holder: opts.calibrationHolder ?? 'garry' }),
    ).pipe(Effect.result);
    if (profileResult._tag === 'Failure') {
      warnings.push(`CALIBRATION_FETCH_FAILED: ${errorMessage(profileResult.failure)}`);
    } else if (profileResult.success) {
      calibration = {
        holder: profileResult.success.holder,
        patternStatements: profileResult.success.pattern_statements,
        activeBiasTags: profileResult.success.active_bias_tags,
        brier: profileResult.success.brier,
      };
    } else {
      warnings.push('NO_CALIBRATION_PROFILE');
    }
  }
  const trajectoryEnabled = yield* readThinkTrajectoryEnabled(store);
  if (opts.withTrajectory === false || !trajectoryEnabled) {
    return { calibration, trajectoryBlock: '', trajectoryPointsCount: 0, warnings };
  }
  const intent = classifyIntent(opts.question);
  if (intent !== 'temporal' && intent !== 'knowledge_update') {
    return { calibration, trajectoryBlock: '', trajectoryPointsCount: 0, warnings };
  }
  const seen = new Set<string>();
  const blocks: string[] = [];
  let trajectoryPointsCount = 0;
  for (const candidate of extractCandidateEntities(opts.question, retrievedSlugs)) {
    const resolvedResult = yield* Effect.tryPromise(() =>
      resolveEntitySlugWithSource(engine, opts.sourceId ?? 'default', candidate.raw),
    ).pipe(Effect.result);
    if (resolvedResult._tag === 'Failure') {
      warnings.push(`TRAJECTORY_INJECTION_FAILED: ${errorMessage(resolvedResult.failure)}`);
      continue;
    }
    const resolved = resolvedResult.success;
    if (!resolved || resolved.source === 'fallback_slugify' || seen.has(resolved.slug)) continue;
    const pointsResult = yield* store.findTrajectory({
      entitySlug: resolved.slug,
      ...(opts.sourceId !== undefined ? { sourceId: opts.sourceId } : {}),
      ...(opts.allowedSources !== undefined ? { sourceIds: opts.allowedSources } : {}),
      ...(opts.remote !== undefined ? { remote: opts.remote } : {}),
      kind: 'all',
      limit: 100,
    }).pipe(Effect.result);
    if (pointsResult._tag === 'Failure') {
      warnings.push(`TRAJECTORY_INJECTION_FAILED: ${errorMessage(pointsResult.failure)}`);
      continue;
    }
    const formatted = formatTrajectoryBlock(pointsResult.success, resolved.slug, { intent });
    if (formatted.rendered.length === 0) continue;
    blocks.push(formatted.rendered);
    trajectoryPointsCount += formatted.emittedPoints;
  }
  return { calibration, trajectoryBlock: blocks.join('\n\n'), trajectoryPointsCount, warnings };
});

const readThinkTrajectoryEnabled = Effect.fn('Think.readTrajectoryEnabled')(function*(
  store: BrainStoreService,
) {
  const valueResult = yield* store.getConfig('think.trajectory_enabled').pipe(Effect.result);
  if (valueResult._tag === 'Failure') return true;
  const value = valueResult.success;
  return value === null || value === undefined || !['false', '0', 'no', 'off'].includes(value.trim().toLowerCase());
});

function chatResultToMessage(result: ChatResult, model: string): Anthropic.Message {
  return {
    id: '',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: result.text }],
    usage: { input_tokens: result.usage.input_tokens, output_tokens: result.usage.output_tokens },
    stop_reason: result.stopReason === 'length' ? 'max_tokens' : result.stopReason === 'tool_calls' ? 'tool_use' : 'end_turn',
  } as Anthropic.Message;
}
