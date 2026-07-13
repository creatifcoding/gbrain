import { Effect } from 'effect';

export interface ProbeResult {
  readonly reachable: boolean;
  readonly models_endpoint_valid?: boolean;
  readonly error?: string;
}

/**
 * Probe an explicit OpenAI-compatible endpoint. The caller owns configuration;
 * this module never reads process.env so the probe and live gateway share one
 * immutable configuration snapshot.
 */
export const probeOpenAICompat = Effect.fn('AiProbe.openAICompat')(function*(baseUrl: string, timeoutMs = 1_000) {
  return yield* Effect.gen(function*() {
    const response = yield* Effect.tryPromise((signal) => fetch(new URL('/v1/models', baseUrl).toString(), {
      signal,
      headers: { accept: 'application/json' },
    })).pipe(Effect.timeout(timeoutMs));
    if (!response.ok) {
      return { reachable: true, models_endpoint_valid: false, error: `HTTP ${response.status}` } satisfies ProbeResult;
    }
    const body: unknown = yield* Effect.tryPromise(() => response.json());
    if (typeof body !== 'object' || body === null || !('object' in body) || !('data' in body)) {
      return { reachable: true, models_endpoint_valid: false, error: 'non-JSON response' } satisfies ProbeResult;
    }
    return {
      reachable: true,
      models_endpoint_valid: body.object === 'list' && Array.isArray(body.data),
    } satisfies ProbeResult;
  }).pipe(Effect.match({
    onFailure: (error) => ({
      reachable: false,
      error: error instanceof Error ? error.message : 'provider probe failed',
    } satisfies ProbeResult),
    onSuccess: (result) => result,
  }));
});

/** The caller passes the configured endpoint; no implicit environment fallback exists. */
export const probeOllama = probeOpenAICompat;
/** The caller passes the configured endpoint; no implicit environment fallback exists. */
export const probeLMStudio = probeOpenAICompat;
/** The caller passes the configured endpoint; no implicit environment fallback exists. */
export const probeLlamaServer = probeOpenAICompat;
