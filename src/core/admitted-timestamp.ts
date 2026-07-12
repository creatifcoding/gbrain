const admittedTimestamp = Symbol('gbrain.admitted-timestamp');

type TimestampCarrier = Record<PropertyKey, unknown>;

/**
 * Package-private admission capability. The symbol is intentionally not
 * exported: only code that imports this internal module can attach or read an
 * admitted timestamp, and the property never crosses ordinary object spreads
 * or JSON serialization.
 */
export function attachAdmittedTimestamp<T extends object>(
  target: T,
  timestamp: Date,
): T {
  const value = timestamp.valueOf();
  if (!Number.isFinite(value)) {
    throw new TypeError('admitted timestamp must be a valid Date');
  }
  Object.defineProperty(target, admittedTimestamp, {
    configurable: false,
    enumerable: false,
    value,
    writable: false,
  });
  return target;
}

/** Return a fresh Date so capability consumers cannot mutate its stored value. */
export function readAdmittedTimestamp(target: unknown): Date | undefined {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
    return undefined;
  }
  const value = (target as TimestampCarrier)[admittedTimestamp];
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value)
    : undefined;
}
