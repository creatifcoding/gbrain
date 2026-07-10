export const PII_SCANNER_VERSION = 'gbrain-structured-pii/1' as const;
export const DEFAULT_PII_PLACEHOLDER = '[REDACTED]' as const;

export const PII_CATEGORIES = [
  'email',
  'phone',
  'ssn',
  'payment-card',
  'jwt',
  'bearer-token',
] as const;

export type PiiCategory = (typeof PII_CATEGORIES)[number];

/**
 * Ephemeral match metadata. Offsets are UTF-16 code-unit indexes into the
 * scanned string. Callers must discard them before persisting a receipt,
 * event, log, or workflow payload.
 */
export interface PiiFinding {
  readonly category: PiiCategory;
  readonly start: number;
  readonly end: number;
}

export interface PiiRedaction {
  readonly text: string;
  readonly findings: readonly PiiFinding[];
  readonly scannerVersion: typeof PII_SCANNER_VERSION;
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE =
  /(?<!\d)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]?\d{4}(?!\d)/g;
const SSN_RE = /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\b(?:bearer|Bearer)\s+[A-Za-z0-9._~+/-]{10,}=*/g;
const PAYMENT_CARD_RE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;

const overlaps = (left: PiiFinding, right: PiiFinding): boolean =>
  left.start < right.end && right.start < left.end;

/** Luhn mod-10 validation for payment-card candidates. */
export function luhnOk(digits: string): boolean {
  let sum = 0;
  const parity = digits.length % 2;
  for (let index = 0; index < digits.length; index += 1) {
    let digit = digits.charCodeAt(index) - 48;
    if (digit < 0 || digit > 9) return false;
    if (index % 2 === parity) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

function collectMatches(
  input: string,
  category: PiiCategory,
  pattern: RegExp,
  accepted: PiiFinding[],
  predicate: (match: string) => boolean = () => true,
): void {
  pattern.lastIndex = 0;
  for (let match = pattern.exec(input); match !== null; match = pattern.exec(input)) {
    if (!predicate(match[0])) continue;
    const candidate: PiiFinding = {
      category,
      start: match.index,
      end: match.index + match[0].length,
    };
    if (!accepted.some((finding) => overlaps(finding, candidate))) {
      accepted.push(candidate);
    }
  }
}

/**
 * Find structured PII without retaining matched values. Detector order is the
 * compatibility contract used by the legacy eval-capture scrubber: earlier
 * categories win when detector ranges overlap.
 */
export function scanPii(input: string): readonly PiiFinding[] {
  if (input.length === 0) return [];

  const findings: PiiFinding[] = [];
  collectMatches(input, 'email', EMAIL_RE, findings);
  collectMatches(input, 'phone', PHONE_RE, findings);
  collectMatches(input, 'ssn', SSN_RE, findings);
  collectMatches(input, 'jwt', JWT_RE, findings);
  collectMatches(input, 'bearer-token', BEARER_RE, findings);
  collectMatches(input, 'payment-card', PAYMENT_CARD_RE, findings, (match) => {
    const digits = match.replace(/\D/g, '');
    return digits.length >= 13 && digits.length <= 19 && luhnOk(digits);
  });

  findings.sort((left, right) => left.start - right.start || left.end - right.end);
  return findings;
}

const replacementFor = (category: PiiCategory, placeholder: string): string =>
  category === 'bearer-token' ? `Bearer ${placeholder}` : placeholder;

/** Redact findings from right to left so the reported offsets remain stable. */
export function redactPii(
  input: string,
  placeholder: string = DEFAULT_PII_PLACEHOLDER,
): PiiRedaction {
  const findings = scanPii(input);
  let text = input;
  for (let index = findings.length - 1; index >= 0; index -= 1) {
    const finding = findings[index];
    if (finding === undefined) continue;
    text =
      text.slice(0, finding.start) +
      replacementFor(finding.category, placeholder) +
      text.slice(finding.end);
  }
  return { text, findings, scannerVersion: PII_SCANNER_VERSION };
}

/** Compatibility wrapper for observe-only eval capture and fixture redaction. */
export function scrubPii(input: string): string {
  return redactPii(input).text;
}
