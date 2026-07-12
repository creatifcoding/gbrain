import { expect } from 'bun:test';
import type { Cause, Exit } from 'effect';

/**
 * Narrows a completed Effect Exit to its successful value. Tests run the
 * boundary once, then use this helper to make the success or failure contract
 * explicit without putting Promise-shaped business logic in a service fake.
 */
export function expectExitSuccess<A, E>(exit: Exit.Exit<A, E>): A {
  expect(exit._tag).toBe('Success');
  if (exit._tag === 'Success') {
    return exit.value;
  }
  throw new Error('Expected a successful Effect Exit');
}

/**
 * Narrows a completed Effect Exit to its typed failure Cause.
 */
export function expectExitFailure<A, E>(exit: Exit.Exit<A, E>): Cause.Cause<E> {
  expect(exit._tag).toBe('Failure');
  if (exit._tag === 'Failure') {
    return exit.cause;
  }
  throw new Error('Expected a failed Effect Exit');
}
