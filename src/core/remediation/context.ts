// src/core/remediation/context.ts
// v0.41.18.0 (A1, codex finding #2). Extracted verbatim from
// src/commands/doctor.ts:loadRecommendationContext so both the doctor
// CLI shell AND the new gbrain onboard / MCP run_onboard surfaces
// build the same context object.
//
// Pure read; no side effects.

import { Effect } from 'effect';
import { AiGateway } from '../ai/gateway.ts';
import { embeddingProviderConfigured, HOSTED_EMBED_KEY_CONFIG } from '../brain-score-recommendations.ts';
import { loadConfigFileOnly } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import type { RecommendationContext } from '../brain-score-recommendations.ts';

// Re-export so consumers can `import { RecommendationContext } from '../remediation'`
// — the canonical RecommendationContext type still lives in
// brain-score-recommendations.ts (it's also the input to computeRecommendations).
export type { RecommendationContext };

/**
 * Build RecommendationContext from engine + config. Pure read; no
 * side effects. Used by computeRemediationPlan, runRemediation, and
 * the doctor CLI surface.
 */
export const loadRecommendationContext = Effect.fn('Remediation.loadRecommendationContext')(
  function*(engine: BrainEngine) {
    const gateway = yield* AiGateway;
    const repoPath = yield* Effect.tryPromise({
      try: () => engine.getConfig('sync.repo_path'),
      catch: (cause) => cause,
    });
    const embeddingModel = yield* gateway.getEmbeddingModel();
    const embeddingDimensions = yield* gateway.getEmbeddingDimensions();

    // fileCfg loads synchronously, so the resolveKey closure is sync.
    const fileCfg = loadConfigFileOnly();
    const embeddingConfigured = embeddingProviderConfigured(embeddingModel, (envVar) => {
      const cfgField = HOSTED_EMBED_KEY_CONFIG[envVar];
      const fromCfg = cfgField ? (fileCfg as Record<string, unknown> | null)?.[cfgField] : undefined;
      return !!(process.env[envVar] || fromCfg);
    });
    return {
      repoPath: repoPath ?? undefined,
      embeddingModel,
      embeddingDimensions,
      embeddingProviderConfigured: embeddingConfigured,
      hasChatApiKey: !!(process.env.ANTHROPIC_API_KEY || fileCfg?.anthropic_api_key),
    };
  },
);
