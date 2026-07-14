/**
 * Subagent LLM-loop handler (v0.15).
 *
 * Runs one Anthropic Messages API conversation with tool use. The loop is
 * crash-resumable: subagent_messages + subagent_tool_executions together
 * are the single source of truth about where the conversation is. On
 * resume after a worker kill, we load all committed rows, trust any tool
 * execution marked 'complete' or 'failed', and re-run 'pending' ones only
 * for idempotent tools.
 *
 * Safety rails:
 *   - rate leases around every LLM call (acquire → call → release). Mid-
 *     call renewal with backoff. Persistent renewal failure aborts as a
 *     renewable error so the worker re-claims.
 *   - dual-signal abort wiring (ctx.signal + ctx.shutdownSignal) drains
 *     the in-flight call and commits whatever turns are already persisted.
 *   - Anthropic prompt cache markers on system + tools blocks.
 *   - token rollup via ctx.updateTokens per turn.
 *
 * NOT in v0.15: refusal detection, stop_reason=max_tokens partial
 * recovery, parallel tool-use dispatch (runs tools sequentially; the
 * Messages API allows parallel tool_use blocks and the replay tolerates
 * them, but v1 dispatches serially for simplicity). All three are tracked
 * as P2 items in the plan file.
 */

import { Effect } from 'effect';
import type { EffectMinionHandler, EffectMinionJobContext } from '../types.ts';
import type {
  ContentBlock,
  SubagentHandlerData,
  SubagentResult,
  SubagentStopReason,
  ToolDef,
} from '../types.ts';
import type { BrainEngine } from '../../engine.ts';
import type { GBrainConfig } from '../../config.ts';
import { loadConfig } from '../../config.ts';
import { buildBrainTools, filterAllowedTools } from '../tools/brain-allowlist.ts';
import { logSubagentSubmission, logSubagentHeartbeat } from './subagent-audit.ts';
import { resolveModel, TIER_DEFAULTS } from '../../model-config.ts';
import { buildSystemPrompt } from '../system-prompt.ts';
import { AiGateway, type AiGatewayService } from '../../ai/gateway.ts';
import type { ChatToolDef, ChatMessage, ChatBlock, ToolHandler } from '../../ai/gateway-contract.ts';
import { classifyCapabilities } from '../../ai/capabilities.ts';
import { MinionError } from '../../effect/errors.ts';
import { randomUUIDv7 } from 'bun';

// ── Defaults ────────────────────────────────────────────────

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const DEFAULT_MAX_TURNS = 20;
const DEFAULT_RATE_KEY = 'anthropic:messages';

/**
 * Resolve the rate-lease cap from the env var.
 *
 *   undefined       → 32 (default; was 8 pre-v0.41, starved 10-concurrency batches)
 *   "unlimited"     → POSITIVE_INFINITY (Azure / Bedrock / self-hosted with no upstream cap)
 *   "none"          → POSITIVE_INFINITY (alias)
 *   positive number → that number
 *   anything else   → throws (NaN / "0" / negative / typo — fail loud, NOT silent uncap)
 *
 * Codex pass-1 #7 caught the original `=0` and `NaN` silently uncapping;
 * "0 means disabled" is the universal convention, so we use an explicit
 * `unlimited` sentinel instead. Misconfig fails at startup with a hint.
 */
export function resolveLeaseCap(raw: string | undefined): number {
  if (raw === undefined) return 32;
  if (raw === 'unlimited' || raw === 'none') return Number.POSITIVE_INFINITY;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n;
  throw new Error(
    `GBRAIN_ANTHROPIC_MAX_INFLIGHT="${raw}" is invalid. ` +
    `Use a positive integer, "unlimited" (or "none"), or omit for default 32.`,
  );
}
const DEFAULT_MAX_CONCURRENT = resolveLeaseCap(process.env.GBRAIN_ANTHROPIC_MAX_INFLIGHT);
const DEFAULT_LEASE_TTL_MS = 120_000;
// v0.41 Approach C: DEFAULT_SUBAGENT_SYSTEM lives in ./system-prompt.ts
// so the renderer and the handler share one source of truth. Kept as
// a re-export alias here for back-compat with any external importer.
const DEFAULT_SYSTEM = DEFAULT_SUBAGENT_SYSTEM;

// ── Injectable surfaces (for tests) ─────────────────────────

/**
 * Anthropic Messages client. The real Anthropic SDK implements this
 * structurally; tests can substitute a mock without the SDK import.
 */


export interface SubagentDeps {
  readonly engine: BrainEngine;
  readonly config?: GBrainConfig;
  readonly toolRegistry?: ToolDef[];
}

// ── Types for internal state ────────────────────────────────

interface PersistedMessage {
  message_idx: number;
  role: 'user' | 'assistant';
  content_blocks: ContentBlock[];
  tokens_in: number | null;
  tokens_out: number | null;
  tokens_cache_read: number | null;
  tokens_cache_create: number | null;
  model: string | null;
}

interface PersistedToolExec {
  message_idx: number;
  tool_use_id: string;
  tool_name: string;
  input: unknown;
  status: 'pending' | 'complete' | 'failed';
  output: unknown;
  error: string | null;
}

// ── Public handler factory ──────────────────────────────────

/**
 * Build a subagent handler bound to a specific engine. `registerBuiltin
 * Handlers` wires this up as `worker.register('subagent', handler)` at
 * worker startup. Always registered — `ANTHROPIC_API_KEY` is the natural
 * cost gate and `PROTECTED_JOB_NAMES` gates submission.
 */
export const makeSubagentHandler = (deps: SubagentDeps): EffectMinionHandler<SubagentResult> => (ctx) => Effect.gen(function*() {
  const data = ctx.data as SubagentHandlerData;
  if (!data.prompt || typeof data.prompt !== 'string') {
    return yield* Effect.fail(new MinionError({ reason: 'sql_failure', operation: 'subagent.validate', retryable: false }));
  }
  if (data.model && classifyCapabilities(data.model) === 'unusable:no_tools') {
    return yield* Effect.fail(new MinionError({ reason: 'sql_failure', operation: 'subagent.capabilities', retryable: false }));
  }
  const model = data.model ?? (yield* Effect.tryPromise({ try: () => resolveModel(deps.engine, { tier: 'subagent', configKey: 'models.subagent', fallback: TIER_DEFAULTS.subagent }), catch: () => new MinionError({ reason: 'sql_failure', operation: 'subagent.resolve_model', retryable: true }) }));
  const toolDefs = data.allowed_tools?.length
    ? filterAllowedTools(deps.toolRegistry ?? buildBrainTools({
      subagentId: ctx.id, engine: deps.engine,
      config: deps.config ?? loadConfig() ?? ({ engine: 'postgres' } as GBrainConfig),
      brainId: data.brain_id, allowedSlugPrefixes: data.allowed_slug_prefixes,
    }), data.allowed_tools)
    : deps.toolRegistry ?? buildBrainTools({
      subagentId: ctx.id, engine: deps.engine,
      config: deps.config ?? loadConfig() ?? ({ engine: 'postgres' } as GBrainConfig),
      brainId: data.brain_id, allowedSlugPrefixes: data.allowed_slug_prefixes,
    });
  const systemPrompt = buildSystemPrompt(toolDefs, data.system, { no_tool_preamble: data.system_no_tool_preamble });
  logSubagentSubmission({ caller: 'worker', remote: true, job_id: ctx.id, model, tools_count: toolDefs.length, allowed_tools: toolDefs.map((tool) => tool.name) });
  const gateway = yield* AiGateway;
  return yield* runSubagentViaGateway({ engine: deps.engine, ctx, data, model, systemPrompt, toolDefs, maxTurns: data.max_turns ?? DEFAULT_MAX_TURNS, gateway });
}).pipe(Effect.mapError((error) => error instanceof MinionError ? error : new MinionError({ reason: 'sql_failure', operation: 'subagent.gateway', retryable: true })));

// ── v0.38 Gateway-native subagent path ──────────────────────

interface GatewayRunArgs {
  readonly engine: BrainEngine;
  readonly ctx: EffectMinionJobContext;
  readonly data: SubagentHandlerData;
  readonly model: string;
  readonly systemPrompt: string;
  readonly toolDefs: ToolDef[];
  readonly maxTurns: number;
  readonly gateway: AiGatewayService;
}

/**
 * v0.38 S1.5 — provider-agnostic subagent loop via `gateway.toolLoop()`.
 *
 * Adapts the existing brain-tool registry (anthropic-shaped ToolDef) to the
 * gateway's provider-neutral `ChatToolDef` + `ToolHandler` shapes, wires
 * persistence callbacks that use the v0.38 stable-ID columns (ordinal +
 * gbrain_tool_use_id from migration v81), and invokes the gateway loop.
 *
 * Replay semantics: loads prior `subagent_messages` + `subagent_tool_executions`,
 * builds a `ToolLoopReplayState` keyed by `gbrain_tool_use_id`. For pre-v81
 * legacy rows (ordinal NULL), the D5 read-time shim synthesizes a stable key
 * from `(job_id, message_idx, content_blocks index, tool_name)` so the
 * reconciler sees both shapes uniformly.
 */
function runSubagentViaGateway(args: GatewayRunArgs): Effect.Effect<SubagentResult, MinionError> {
  const { engine, ctx, data, model, systemPrompt, toolDefs, maxTurns, gateway } = args;
  const fromPromise = <A>(operation: string, task: () => Promise<A>) => Effect.tryPromise({
    try: task,
    catch: () => new MinionError({ reason: 'sql_failure', operation, retryable: true }),
  });
  return Effect.gen(function*() {
    const chatTools: ChatToolDef[] = toolDefs.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.input_schema as Record<string, unknown> }));
    const toolHandlers = new Map<string, ToolHandler<MinionError>>();
    for (const tool of toolDefs) {
      toolHandlers.set(tool.name, {
        idempotent: tool.idempotent === true,
        execute: (input) => fromPromise('subagent.tool_execute', () => tool.execute(input, { engine, jobId: ctx.id, remote: true })),
      });
    }
    const priorMessages = yield* fromPromise('subagent.load_messages', () => loadPriorMessages(engine, ctx.id));
    const priorTools = yield* fromPromise('subagent.load_tools', () => loadPriorToolsV2(engine, ctx.id));
    const priorToolsByStableKey = new Map(priorTools.map((row) => [row.stableKey, { status: row.status, output: row.output, error: row.error ?? undefined }] as const));
    const priorChatMessages: ChatMessage[] = priorMessages.map((message) => ({ role: message.role, content: adaptContentBlocksToChatBlocks(message.content_blocks) }));
    const initialMessages: ChatMessage[] = priorChatMessages.length === 0 ? [{ role: 'user', content: data.prompt }] : [];
    let nextMessageIdx = priorChatMessages.length;
    if (nextMessageIdx === 0) {
      yield* fromPromise('subagent.persist_seed', () => persistMessage(engine, ctx.id, {
        message_idx: 0, role: 'user', content_blocks: [{ type: 'text', text: data.prompt }] as ContentBlock[],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      }));
      nextMessageIdx = 1;
    }
    const result = yield* gateway.toolLoop({
      model, system: systemPrompt, initialMessages, tools: chatTools, toolHandlers, maxTurns,
      cacheSystem: classifyCapabilities(model) !== 'unknown',
      replayState: { priorMessages: priorChatMessages, priorTools: priorToolsByStableKey, nextTurnIdx: priorChatMessages.filter((message) => message.role === 'assistant').length, nextMessageIdx },
      onAssistantTurn: (turnIdx, messageIdx, blocks, usage, modelStr) => Effect.gen(function*() {
        yield* fromPromise('subagent.persist_assistant', () => persistMessage(engine, ctx.id, {
          message_idx: messageIdx, role: 'assistant', content_blocks: blocks as unknown as ContentBlock[],
          tokens_in: usage.input_tokens, tokens_out: usage.output_tokens, tokens_cache_read: usage.cache_read_tokens, tokens_cache_create: usage.cache_creation_tokens, model: modelStr,
        }));
        yield* ctx.updateTokens({ input: usage.input_tokens, output: usage.output_tokens, cache_read: usage.cache_read_tokens });
        logSubagentHeartbeat({ job_id: ctx.id, event: 'llm_call_completed', turn_idx: turnIdx, tokens: usage } as never);
      }),
      onToolCallStart: (turnIdx, messageIdx, ordinal, toolName, input, providerToolCallId) => fromPromise('subagent.persist_tool_start', async () => {
        const candidateId = randomUUIDv7();
        const rows = await engine.executeRaw<{ gbrain_tool_use_id: string }>(
          `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, schema_version, ordinal, gbrain_tool_use_id, provider_id) VALUES (${ '$' }1, ${ '$' }2, ${ '$' }3, ${ '$' }4, ${ '$' }5::text::jsonb, 'pending', 2, ${ '$' }6, ${ '$' }7, ${ '$' }8) ON CONFLICT (job_id, message_idx, ordinal) DO UPDATE SET status = subagent_tool_executions.status RETURNING gbrain_tool_use_id::text AS gbrain_tool_use_id`,
          [ctx.id, messageIdx, providerToolCallId, toolName, JSON.stringify(input ?? null), ordinal, candidateId, recipeIdFromModel(model)],
        );
        logSubagentHeartbeat({ job_id: ctx.id, event: 'tool_called', turn_idx: turnIdx, tool_name: toolName } as never);
        return { gbrainToolUseId: rows[0]?.gbrain_tool_use_id ?? candidateId };
      }),
      onToolCallComplete: (gbrainToolUseId, output) => fromPromise('subagent.persist_tool_complete', () => engine.executeRaw(`UPDATE subagent_tool_executions SET status = 'complete', output = ${ '$' }1::text::jsonb, ended_at = now() WHERE gbrain_tool_use_id::text = ${ '$' }2`, [JSON.stringify(output ?? null), gbrainToolUseId])).pipe(Effect.asVoid),
      onToolCallFailed: (gbrainToolUseId, error) => fromPromise('subagent.persist_tool_failure', () => engine.executeRaw(`UPDATE subagent_tool_executions SET status = 'failed', error = ${ '$' }1, ended_at = now() WHERE gbrain_tool_use_id::text = ${ '$' }2`, [error, gbrainToolUseId])).pipe(Effect.asVoid),
      onHeartbeat: (event, payload) => Effect.sync(() => logSubagentHeartbeat({ job_id: ctx.id, event: event as never, ...payload } as never)),
    }).pipe(Effect.mapError(() => new MinionError({ reason: 'sql_failure', operation: 'subagent.tool_loop', retryable: true })));
    const stopReason: SubagentStopReason = result.stopReason === 'end' ? 'end_turn' : result.stopReason === 'max_turns' ? 'max_turns' : result.stopReason === 'refusal' || result.stopReason === 'content_filter' ? 'refusal' : 'error';
    return { result: result.finalText, turns_count: result.totalTurns, stop_reason: stopReason, tokens: { in: result.totalUsage.input_tokens, out: result.totalUsage.output_tokens, cache_read: result.totalUsage.cache_read_tokens, cache_create: result.totalUsage.cache_creation_tokens } };
  });
}

function recipeIdFromModel(modelString: string): string {
  const idx = modelString.indexOf(':');
  return idx > 0 ? modelString.slice(0, idx) : 'anthropic';
}

/**
 * Strip the `provider:` prefix from a model string. Returns the bare
 * model id the Anthropic Messages API expects. Idempotent on already-bare
 * strings.
 *
 *   stripProviderPrefix('anthropic:claude-sonnet-4-6') === 'claude-sonnet-4-6'
 *   stripProviderPrefix('claude-sonnet-4-6') === 'claude-sonnet-4-6'
 *
 * v0.41 Bug 3 — pre-fix, `gbrain agent run --model anthropic:claude-sonnet-4-6`
 * sent the prefixed string straight into `client.messages.create()`, which
 * Anthropic rejects with "model not found." Omitting `--model` worked because
 * `resolveModel()` returns the bare id; explicit-model users hit the bug.
 *
 * Used ONLY at the SDK call site. The wider `model` variable stays
 * qualified everywhere else (persistence, recipe lookup, capability gate)
 * because those readers want the provider info.
 */
export function stripProviderPrefix(modelString: string): string {
  const idx = modelString.indexOf(':');
  return idx > 0 ? modelString.slice(idx + 1) : modelString;
}

/**
 * D5 — adapt v1 Anthropic content blocks to v2 ChatBlock shape on read.
 * Symmetric in the other direction is handled by persisting ChatBlock[] as-is
 * (the JSONB column accepts both shapes; v2 writes carry the new vocabulary).
 */
function adaptContentBlocksToChatBlocks(blocks: unknown): ChatBlock[] | string {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return [];
  const out: ChatBlock[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    const block = b as Record<string, unknown>;
    const t = block.type;
    if (t === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text });
    } else if (t === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      // v1 Anthropic shape
      out.push({
        type: 'tool-call',
        toolCallId: block.id,
        toolName: block.name,
        input: block.input ?? {},
      });
    } else if (t === 'tool-call' && typeof block.toolCallId === 'string' && typeof block.toolName === 'string') {
      // v2 gateway shape (re-read of own writes)
      out.push({
        type: 'tool-call',
        toolCallId: block.toolCallId,
        toolName: block.toolName,
        input: block.input ?? {},
      });
    } else if (t === 'tool_result' && typeof block.tool_use_id === 'string') {
      // v1 Anthropic shape — tool result block (no toolName in v1; synthesize)
      out.push({
        type: 'tool-result',
        toolCallId: block.tool_use_id,
        toolName: '__legacy__',
        output: block.content ?? null,
        isError: block.is_error === true,
      });
    } else if (t === 'tool-result' && typeof block.toolCallId === 'string') {
      out.push({
        type: 'tool-result',
        toolCallId: block.toolCallId,
        toolName: typeof block.toolName === 'string' ? block.toolName : '__legacy__',
        output: block.output ?? null,
        isError: block.isError === true,
      });
    }
  }
  return out;
}

interface PriorToolV2Row {
  stableKey: string;
  status: 'pending' | 'complete' | 'failed';
  output: unknown;
  error: string | null;
}

/**
 * Load prior tool executions keyed by a stable key.
 *
 *   - v2 rows: gbrain_tool_use_id is the stable key (set at first observation
 *     by onToolCallStart).
 *   - v1 legacy rows: D5 shim synthesizes a stable key from
 *     (job_id, message_idx, ordinal-position-by-array-index, tool_name).
 *
 * Both forms resolve to the same Map<stableKey, outcome> the gateway loop
 * consults during replay.
 */
async function loadPriorToolsV2(engine: BrainEngine, jobId: number): Promise<PriorToolV2Row[]> {
  const rows = await engine.executeRaw<Record<string, unknown>>(
    `SELECT message_idx, tool_use_id, tool_name, ordinal, gbrain_tool_use_id::text AS gbrain_tool_use_id,
            status, output, error
       FROM subagent_tool_executions
      WHERE job_id = $1
      ORDER BY message_idx, COALESCE(ordinal, 0), id`,
    [jobId],
  );
  return rows.map(r => {
    const gbrainId = r.gbrain_tool_use_id as string | null;
    const stableKey = gbrainId
      ? gbrainId
      // D5 legacy shim: derive a stable key from (job, msg_idx, tool_name, tool_use_id).
      // Pre-v81 rows don't have ordinal; the provider tool_use_id is stable
      // within a single Anthropic turn so it's safe as a fallback hash input.
      : `legacy:${jobId}:${r.message_idx}:${r.tool_use_id}:${r.tool_name}`;
    return {
      stableKey,
      status: r.status as 'pending' | 'complete' | 'failed',
      output: r.output,
      error: (r.error as string | null) ?? null,
    };
  });
}

// ── Internal: persistence ───────────────────────────────────

async function loadPriorMessages(engine: BrainEngine, jobId: number): Promise<PersistedMessage[]> {
  const rows = await engine.executeRaw<Record<string, unknown>>(
    `SELECT message_idx, role, content_blocks, tokens_in, tokens_out,
            tokens_cache_read, tokens_cache_create, model
       FROM subagent_messages
      WHERE job_id = $1
      ORDER BY message_idx ASC`,
    [jobId],
  );
  return rows.map(r => ({
    message_idx: r.message_idx as number,
    role: r.role as 'user' | 'assistant',
    content_blocks: (typeof r.content_blocks === 'string'
      ? JSON.parse(r.content_blocks as string)
      : r.content_blocks) as ContentBlock[],
    tokens_in: (r.tokens_in as number) ?? null,
    tokens_out: (r.tokens_out as number) ?? null,
    tokens_cache_read: (r.tokens_cache_read as number) ?? null,
    tokens_cache_create: (r.tokens_cache_create as number) ?? null,
    model: (r.model as string) ?? null,
  }));
}

async function loadPriorTools(engine: BrainEngine, jobId: number): Promise<PersistedToolExec[]> {
  const rows = await engine.executeRaw<Record<string, unknown>>(
    `SELECT message_idx, tool_use_id, tool_name, input, status, output, error
       FROM subagent_tool_executions
      WHERE job_id = $1`,
    [jobId],
  );
  return rows.map(r => ({
    message_idx: r.message_idx as number,
    tool_use_id: r.tool_use_id as string,
    tool_name: r.tool_name as string,
    input: typeof r.input === 'string' ? JSON.parse(r.input) : r.input,
    status: r.status as 'pending' | 'complete' | 'failed',
    output: r.output == null
      ? null
      : (typeof r.output === 'string' ? JSON.parse(r.output) : r.output),
    error: (r.error as string) ?? null,
  }));
}

async function persistMessage(engine: BrainEngine, jobId: number, msg: PersistedMessage): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks,
        tokens_in, tokens_out, tokens_cache_read, tokens_cache_create, model)
     VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, $7, $8, $9)
     ON CONFLICT (job_id, message_idx) DO NOTHING`,
    [
      jobId,
      msg.message_idx,
      msg.role,
      JSON.stringify(msg.content_blocks),
      msg.tokens_in,
      msg.tokens_out,
      msg.tokens_cache_read,
      msg.tokens_cache_create,
      msg.model,
    ],
  );
}

async function persistToolExecPending(
  engine: BrainEngine,
  jobId: number,
  messageIdx: number,
  toolUseId: string,
  toolName: string,
  input: unknown,
): Promise<void> {
  // Serialize to a JSON string, then bind through $5::text::jsonb. The value is
  // ALWAYS a string here (pre-serialized input, or JSON.stringify) — binding a
  // string to a bare $5::jsonb double-encodes it into a jsonb scalar string under
  // postgres.js .unsafe() (#2339 class; PGLite hides it). The ::text cast makes
  // the text→jsonb parse produce a real jsonb object.
  const jsonStr = typeof input === 'string' ? input : JSON.stringify(input);
  await engine.executeRaw(
    `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status)
     VALUES ($1, $2, $3, $4, $5::text::jsonb, 'pending')
     ON CONFLICT (job_id, tool_use_id) DO NOTHING`,
    [jobId, messageIdx, toolUseId, toolName, jsonStr],
  );
}

async function persistToolExecComplete(
  engine: BrainEngine,
  jobId: number,
  toolUseId: string,
  output: unknown,
): Promise<void> {
  await engine.executeRaw(
    `UPDATE subagent_tool_executions
        SET status = 'complete', output = $3::text::jsonb, ended_at = now()
      WHERE job_id = $1 AND tool_use_id = $2`,
    [jobId, toolUseId, typeof output === 'string' ? output : JSON.stringify(output)],
  );
}

async function persistToolExecFailed(
  engine: BrainEngine,
  jobId: number,
  messageIdx: number,
  toolUseId: string,
  toolName: string,
  input: unknown,
  error: string,
): Promise<void> {
  // INSERT-or-UPDATE to failed — covers both "no pending row yet" (tool
  // rejected upfront) and "pending row exists" (tool threw mid-execute).
  await engine.executeRaw(
    `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, error, ended_at)
     VALUES ($1, $2, $3, $4, $5::text::jsonb, 'failed', $6, now())
     ON CONFLICT (job_id, tool_use_id) DO UPDATE
       SET status = 'failed', error = EXCLUDED.error, ended_at = now()`,
    [jobId, messageIdx, toolUseId, toolName, typeof input === 'string' ? input : JSON.stringify(input), error],
  );
}

// ── Internal: helpers ───────────────────────────────────────

function asStringIfNotObject(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Merge two AbortSignals into one. Fires when either source aborts. No-op
 * polyfill when AbortSignal.any isn't available yet (Node ≥ 20 has it).
 */
function mergeSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyFn = (AbortSignal as any).any;
  if (typeof anyFn === 'function') return anyFn([a, b]) as AbortSignal;
  // Manual merge.
  const ac = new AbortController();
  if (a.aborted || b.aborted) ac.abort();
  else {
    a.addEventListener('abort', () => ac.abort(), { once: true });
    b.addEventListener('abort', () => ac.abort(), { once: true });
  }
  return ac.signal;
}

/**
 * Error thrown when acquireLease returns acquired=false. The worker
 * treats this as a renewable error — job goes back to waiting with
 * backoff, no terminal fail.
 */
export class RateLeaseUnavailableError extends Error {
  constructor(public key: string, public active: number, public max: number) {
    super(`rate lease "${key}" full (${active}/${max})`);
    this.name = 'RateLeaseUnavailableError';
  }
}

/**
 * Detect Anthropic SDK errors that indicate the input prompt exceeded the
 * model's context window. Two recognized shapes:
 *   - `Anthropic.APIError` with `.status === 400` and message containing
 *     "prompt is too long" (current SDK wording, observed in production
 *     as `prompt is too long: 1707509 tokens > 1000000 maximum`).
 *   - Any error whose message includes "prompt is too long" (defensive
 *     against SDK-wrap shape changes).
 *
 * Case-insensitive on the phrase. Also matches `request_too_large` and
 * `invalid_request_error` types when accompanied by the same message.
 *
 * Exported for unit testing.
 */
export function isPromptTooLongError(err: unknown): boolean {
  if (!err) return false;
  // Walk both `.message` and `.error?.message` shapes.
  const msg = (err as { message?: unknown })?.message;
  const inner = (err as { error?: { message?: unknown } })?.error?.message;
  const candidates = [msg, inner].filter((s): s is string => typeof s === 'string');
  for (const c of candidates) {
    if (/prompt is too long/i.test(c)) return true;
  }
  // Anthropic SDK wraps with .status; 400 + 'invalid_request_error' /
  // 'request_too_large' types both indicate the same class. Only treat
  // as terminal when the message actually says prompt-too-long; broader
  // 400s could be transient (e.g., malformed JSON from a test stub).
  const status = (err as { status?: unknown })?.status;
  const errType = (err as { error?: { type?: unknown } })?.error?.type;
  if (status === 400 && (errType === 'invalid_request_error' || errType === 'request_too_large')) {
    for (const c of candidates) {
      if (/too long|exceed|maximum/i.test(c)) return true;
    }
  }
  return false;
}

// ── Testing surface ─────────────────────────────────────────

export const __testing = {
  loadPriorMessages,
  loadPriorTools,
  persistMessage,
  persistToolExecPending,
  persistToolExecComplete,
  persistToolExecFailed,
  asStringIfNotObject,
  DEFAULT_MODEL,
  // v0.38 Slice 1 D5 — read-time shim for crash-replay across the v1→v2
  // content_blocks shape boundary. Exposed for test/subagent-v1-v2-shim.test.ts
  // which pins legacy-row adaptation correctness.
  adaptContentBlocksToChatBlocks,
  loadPriorToolsV2,
};
