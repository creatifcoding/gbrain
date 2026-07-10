/**
 * Compatibility entry point for eval capture and fixture redaction.
 *
 * The reusable scanner lives under core/privacy so hosted admission can use
 * structured findings without changing this observe-only scrubber contract.
 */
export { scrubPii } from './privacy/pii.ts';
