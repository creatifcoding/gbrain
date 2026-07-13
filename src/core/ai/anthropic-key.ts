import { Redacted } from 'effect';

/**
 * Credential readiness is evaluated against the immutable gateway snapshot.
 * It deliberately performs no filesystem or process-environment reads.
 */
export function hasAnthropicKey(credentials: Redacted.Redacted<Readonly<Record<string, string>>>): boolean {
  return Boolean(Redacted.value(credentials).ANTHROPIC_API_KEY);
}
