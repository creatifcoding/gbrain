import { Redacted } from 'effect';

/**
 * Converts a redacted credential into a wire header at the final provider
 * boundary. No domain service receives the unredacted token.
 */
export function providerHeaders(
  provider: string,
  credentials: Redacted.Redacted<Readonly<Record<string, string>>>,
): Readonly<Record<string, string>> {
  const values = Redacted.value(credentials);
  const keyName = provider === 'anthropic'
    ? 'ANTHROPIC_API_KEY'
    : provider === 'zeroentropyai'
      ? 'ZEROENTROPY_API_KEY'
      : 'OPENAI_API_KEY';
  const token = values[keyName];
  if (!token) return {};
  return provider === 'azure-openai'
    ? { 'api-key': token }
    : { Authorization: `Bearer ${token}` };
}
