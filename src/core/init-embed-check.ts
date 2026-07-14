/**
 * Embedding-key validation at `gbrain init` (issue #1780 Gap 2).
 *
 * Before this, `gbrain init` persisted `--embedding-model` to config.json but
 * never checked the provider key was present/working. The failure surfaced only
 * at first sync (`embedBatch` throws, pages import but `embedded=0`), and
 * combined with Gap 1 the call graph silently never built.
 *
 * This runs two checks at init time, both non-fatal (loud warning, init still
 * exits 0 — `--no-embedding` is the deferred-setup escape hatch):
 *   1. `diagnoseEmbedding()` — config-only, zero-network. Catches a missing key
 *      for ANY provider.
 *   2. `liveTestEmbed()` — a best-effort 1-token embed (5s timeout) when a key
 *      IS present. Catches invalid/expired keys. Network/timeout/offline →
 *      warn only, never blocks.
 *
 * Both run against the EFFECTIVE gateway config — process.env overlaid with
 * file-plane keys (openai/anthropic/zeroentropy from config.json) and
 * `opts.apiKey`, plus provider base URLs — built via the same
 * `buildGatewayConfig` runtime uses. Without that, the config-only check would
 * false-warn on config.json-keyed users, and the live probe could hit the
 * wrong endpoint (custom OpenAI base URL, llama-server, etc.).
 *
 * Skips entirely on `--no-embedding`, `--skip-embed-check`, or
 * `GBRAIN_INIT_SKIP_EMBED_CHECK=1`. Warnings go to stderr; the caller folds the
 * returned `InitEmbedCheckResult` into init's `--json` envelope as
 * `embedding_check`.
 */

import { Effect } from 'effect';
import type { GBrainConfig } from './config.ts';
import { loadConfigFileOnly } from './config.ts';
import { buildGatewayConfig } from './ai/build-gateway-config.ts';
import { AiGateway, diagnoseEmbedding, type EmbeddingDiagnosis } from './ai/gateway.ts';

export interface InitEmbedCheckResult {
  /** config-level ok: provider key present + recipe valid. */
  ok: boolean;
  /** when the whole check was skipped, why. */
  skipped?: 'no_embedding' | 'flag' | 'env' | 'no_model';
  /** diagnosis reason when `ok === false`. */
  reason?: string;
  /** live test-embed result, undefined when not run. */
  live_ok?: boolean;
  /** live test-embed failure reason. */
  live_reason?: string;
}

export interface RunInitEmbedCheckOpts {
  resolvedModel?: string;
  resolvedDim?: number;
  expansionModel?: string;
  chatModel?: string;
  /** opts.apiKey from init (maps to openai_api_key). */
  apiKey?: string;
  noEmbedding?: boolean;
  /** --skip-embed-check flag. */
  skipFlag?: boolean;
  // ── test seams ──
  loadFileConfig?: () => GBrainConfig | null;
  /** default: console.error (stderr). */
  warn?: (msg: string) => void;
  /** skip the network probe (config-only); tests for the diagnose path. */
  skipLiveProbe?: boolean;
  liveTimeoutMs?: number;
}

/** Classify a gateway probe failure into a coarse, stable reason. */
function classifyLiveReason(err: unknown): string {
  if (typeof err === 'object' && err !== null && '_tag' in err && typeof err._tag === 'string' && /timeout/i.test(err._tag)) {
    return 'timeout';
  }
  if (typeof err === 'object' && err !== null && 'reason' in err && typeof err.reason === 'string') {
    switch (err.reason) {
      case 'timeout':
      case 'authentication_failed':
      case 'rate_limited':
      case 'network_failure':
        return {
          timeout: 'timeout',
          authentication_failed: 'auth',
          rate_limited: 'rate_limit',
          network_failure: 'network',
        }[err.reason];
    }
  }
  return 'unknown';
}

/**
 * Best-effort live test-embed through the scoped gateway.
 *
 * The timeout is an Effect interruption boundary, so provider cancellation is
 * owned by the gateway adapter rather than an init-specific AbortController.
 */
export const liveTestEmbed = Effect.fn('InitEmbedCheck.liveTestEmbed')(
  function*(opts?: { timeoutMs?: number }) {
    const gateway = yield* AiGateway;
    return yield* gateway.embed(['probe'], { inputType: 'query' }).pipe(
      Effect.timeout(opts?.timeoutMs ?? 5000),
      Effect.as({ ok: true } as const),
      Effect.catch((err) => {
        const reason = classifyLiveReason(err);
        return Effect.succeed({
          ok: false as const,
          reason,
          message: `Embedding provider probe failed (${reason}).`,
        });
      }),
    );
  },
);

/** Init-specific warning for a non-ok diagnosis. Names `--no-embedding` +
 *  `--skip-embed-check` (NOT `--no-embed`, which is the sync/embed flag). */
function formatInitEmbedWarning(d: Exclude<EmbeddingDiagnosis, { ok: true }>): string {
  const lines: string[] = ['', '  Heads up: embedding is configured but not ready.'];
  switch (d.reason) {
    case 'missing_env':
      lines.push(`  Model "${d.model}" needs ${d.missingEnvVars.join(', ')} — not set in your shell or ~/.gbrain/config.json.`);
      lines.push('  Set it before first sync:');
      lines.push(`    export ${d.missingEnvVars[0]}=...`);
      break;
    case 'unknown_provider':
      lines.push(`  Model "${d.model}" uses unknown provider "${d.provider}".`);
      lines.push(`  ${d.message}`);
      break;
    case 'no_touchpoint':
      lines.push(`  Provider "${d.provider}" has no embedding touchpoint.`);
      break;
    case 'user_provided_dims_unset':
      lines.push(`  Provider "${d.provider}" ships no default embedding dimension — set one explicitly.`);
      lines.push(`    re-run: gbrain init --embedding-dimensions <N>   (e.g. 1024 for bge-large)`);
      break;
    case 'no_model_configured':
      lines.push('  No embedding model is configured.');
      break;
    case 'no_gateway_config':
      lines.push('  Embedding gateway is not configured (startup-order bug — please file an issue).');
      break;
  }
  lines.push('  Without it, `gbrain sync` imports pages but embeds 0 (search + code graph stay empty).');
  lines.push('  Fixes:');
  lines.push('    • Set the key above, then run `gbrain sync`.');
  lines.push('    • Or defer embedding entirely: re-run init with --no-embedding.');
  lines.push('    • Or skip this check: --skip-embed-check (or GBRAIN_INIT_SKIP_EMBED_CHECK=1).');
  return lines.join('\n');
}

function formatLiveProbeWarning(p: { reason: string; message: string }, model: string): string {
  return [
    '',
    `  Heads up: an embedding key is set but a test embed failed (${p.reason}).`,
    `  Model: ${model}`,
    `  Error: ${p.message}`,
    '  `gbrain sync` may fail to embed. Verify the key/endpoint, or re-run init',
    '  with --skip-embed-check to bypass this probe.',
  ].join('\n');
}

/**
 * Run the init-time embedding validation. Configures the gateway with the
 * effective env, diagnoses config, then (if config ok and a key is present)
 * runs a best-effort live probe. Warns to stderr; never throws; init proceeds
 * regardless. Returns the result for the `--json` envelope.
 */
export const runInitEmbedCheck = Effect.fn('InitEmbedCheck.run')(
  function*(opts: RunInitEmbedCheckOpts) {
    const warn = opts.warn ?? ((m: string) => console.error(m));

    if (opts.noEmbedding) return { ok: true, skipped: 'no_embedding' } satisfies InitEmbedCheckResult;
    if (opts.skipFlag) return { ok: true, skipped: 'flag' } satisfies InitEmbedCheckResult;
    if (process.env.GBRAIN_INIT_SKIP_EMBED_CHECK === '1') return { ok: true, skipped: 'env' } satisfies InitEmbedCheckResult;
    // No model resolved means resolveAIOptions already fail-loud'd (or deferred);
    // nothing to validate here.
    if (!opts.resolvedModel) return { ok: true, skipped: 'no_model' } satisfies InitEmbedCheckResult;

    // Build the effective gateway config the SAME way runtime does so the check
    // sees the same keys AND provider base URLs (D1A + D7A).
    const loadFile = opts.loadFileConfig ?? loadConfigFileOnly;
    const fileCfg = loadFile() ?? ({} as GBrainConfig);
    const effective: GBrainConfig = {
      ...fileCfg,
      embedding_model: opts.resolvedModel,
      embedding_dimensions: opts.resolvedDim,
      expansion_model: opts.expansionModel ?? fileCfg.expansion_model,
      chat_model: opts.chatModel ?? fileCfg.chat_model,
      ...(opts.apiKey ? { openai_api_key: opts.apiKey } : {}),
    };

    const diag = diagnoseEmbedding(buildGatewayConfig(effective));
    if (!diag.ok) {
      yield* Effect.sync(() => warn(formatInitEmbedWarning(diag)));
      return { ok: false, reason: diag.reason } satisfies InitEmbedCheckResult;
    }

    if (opts.skipLiveProbe) return { ok: true } satisfies InitEmbedCheckResult;

    const probe = yield* liveTestEmbed({ timeoutMs: opts.liveTimeoutMs });
    if (!probe.ok) {
      yield* Effect.sync(() => warn(formatLiveProbeWarning(probe, opts.resolvedModel)));
      return { ok: true, live_ok: false, live_reason: probe.reason } satisfies InitEmbedCheckResult;
    }
    return { ok: true, live_ok: true } satisfies InitEmbedCheckResult;
  },
);
