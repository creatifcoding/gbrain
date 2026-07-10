import { describe, expect, test } from 'bun:test';

import {
  DEFAULT_PII_PLACEHOLDER,
  PII_SCANNER_VERSION,
  luhnOk,
  redactPii,
  scanPii,
  scrubPii,
  type PiiFinding,
} from '../../src/core/privacy/pii.ts';
const jwt = 'eyJaaaaaaaa.eyJbbbbbbbb.cccccccc';
const bearer = 'Bearer abcdef123456ghi789';

const categories = (input: string) => scanPii(input).map((finding) => finding.category);
describe('gbrain structured PII scanner', () => {
  test('pins the scanner version and emits only structured finding metadata', () => {
    const input = `4111-1111-1111-1111 prefix café alice@example.com 555-123-4567 123-45-6789 ${jwt} ${bearer}`;
    const findings = scanPii(input);
    const expected: readonly PiiFinding[] = [
      { category: 'payment-card', start: input.indexOf('4111-1111-1111-1111'), end: input.indexOf('4111-1111-1111-1111') + '4111-1111-1111-1111'.length },
      { category: 'email', start: input.indexOf('alice@example.com'), end: input.indexOf('alice@example.com') + 'alice@example.com'.length },
      { category: 'phone', start: input.indexOf('555-123-4567'), end: input.indexOf('555-123-4567') + '555-123-4567'.length },
      { category: 'ssn', start: input.indexOf('123-45-6789'), end: input.indexOf('123-45-6789') + '123-45-6789'.length },
      { category: 'jwt', start: input.indexOf(jwt), end: input.indexOf(jwt) + jwt.length },
      { category: 'bearer-token', start: input.indexOf(bearer), end: input.indexOf(bearer) + bearer.length },
    ];

    expect(PII_SCANNER_VERSION).toBe('gbrain-structured-pii/1');
    expect(findings).toEqual(expected);
    expect(findings.every((finding) => Object.keys(finding).sort().join(',') === 'category,end,start')).toBe(true);
    expect(JSON.stringify(findings)).not.toContain('alice@example.com');
    expect(JSON.stringify(findings)).not.toContain(jwt);
  });

  test('applies deterministic detector precedence when JWT text overlaps a bearer prefix', () => {
    const input = `Authorization: ${bearer.replace('abcdef123456ghi789', jwt)}`;
    const findings = scanPii(input);

    expect(findings).toEqual([
      {
        category: 'jwt',
        start: input.indexOf(jwt),
        end: input.indexOf(jwt) + jwt.length,
      },
    ]);
    expect(categories(input)).toEqual(['jwt']);
  });

  test('accepts valid Luhn cards and leaves false-positive identifiers alone', () => {
    expect(luhnOk('4111111111111111')).toBe(true);
    expect(luhnOk('1234567890123456')).toBe(false);

    const input = 'card 4111-1111-1111-1111 order 1234567890123456 ref #123456';
    expect(scanPii(input)).toEqual([
      {
        category: 'payment-card',
        start: input.indexOf('4111-1111-1111-1111'),
        end: input.indexOf('4111-1111-1111-1111') + '4111-1111-1111-1111'.length,
      },
    ]);
    expect(scrubPii(input)).toContain('1234567890123456');
    expect(scrubPii(input)).toContain('#123456');
  });

  test('keeps placeholders stable and preserves bearer authorization syntax', () => {
    const input = `email alice@example.com and ${bearer}`;
    const redacted = redactPii(input);

    expect(redacted.scannerVersion).toBe(PII_SCANNER_VERSION);
    expect(redacted.text).toBe(`email ${DEFAULT_PII_PLACEHOLDER} and Bearer ${DEFAULT_PII_PLACEHOLDER}`);
    expect(redacted.findings).toHaveLength(2);
    expect(scrubPii(input)).toBe(redacted.text);
  });

  test('scrubPii produces the same result after every UTF-8 byte split is reassembled', () => {
    const input = `café — alice@example.com — card 4111 1111 1111 1111`;
    const expected = scrubPii(input);
    const bytes = new TextEncoder().encode(input);

    for (let split = 0; split <= bytes.byteLength; split += 1) {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const reassembled =
        decoder.decode(bytes.slice(0, split), { stream: true }) +
        decoder.decode(bytes.slice(split));
      expect(scrubPii(reassembled), `split=${split}`).toBe(expected);
    }
  });
});
