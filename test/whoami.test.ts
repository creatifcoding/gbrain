/**
 * whoami op contract tests — pins the v0.28 transport-detection shape.
 *
 * The test surface is the op's handler called against synthesized
 * OperationContext rather than the full HTTP stack — keeps the test pure
 * and fast. End-to-end coverage (real HTTP MCP) lives in
 * test/e2e/serve-http-oauth.test.ts and test/e2e/sources-remote-mcp.test.ts.
 */

import { test, expect, describe } from 'bun:test';
import { z } from 'zod';

import type { BrainEngine } from '../src/core/engine.ts';
import { operations, OperationError } from '../src/core/operations.ts';
import type { OperationContext, AuthInfo } from '../src/core/operations.ts';
import { runOp } from './helpers/operations.ts';

// whoami only reads transport metadata; its Effect runs without engine methods.
const whoamiEngine = {} as unknown as BrainEngine;

const LocalIdentity = z.object({
  transport: z.literal('local'),
  scopes: z.array(z.string()),
});
const OAuthIdentity = z.object({
  transport: z.literal('oauth'),
  client_id: z.string(),
  client_name: z.string(),
  scopes: z.array(z.string()),
  expires_at: z.number().nullable(),
});
const LegacyIdentity = z.object({
  transport: z.literal('legacy'),
  token_name: z.string(),
  scopes: z.array(z.string()),
  expires_at: z.null(),
});

const whoami = operations.find(o => o.name === 'whoami')!;

function ctxWith(overrides: Partial<OperationContext>): OperationContext {
  // Shape exposes only what whoami reads. Every required field gets a
  // safe stub; the test-relevant overrides come last to win.
  return {
    engine: whoamiEngine,
    config: {} as OperationContext['config'],
    logger: { info() {}, warn() {}, error() {} },
    dryRun: false,
    remote: true, // default for tests; specific cases override
    ...overrides,
  } as OperationContext;
}

async function callWhoami(context: OperationContext): Promise<unknown> {
  return runOp(context.engine, whoami, context, {});
}

describe('whoami op contract', () => {
  test('local transport (ctx.remote === false) returns empty scopes', async () => {
    const result = LocalIdentity.parse(await callWhoami(ctxWith({ remote: false })));
    expect(result.transport).toBe('local');
    expect(result.scopes).toEqual([]);
  });

  test('local transport ignores ctx.auth even if a stale value leaked through', async () => {
    // Defense in depth: even if some buggy transport set both remote=false
    // AND a stale auth blob, the local return shape stays explicit.
    const result = LocalIdentity.parse(await callWhoami(ctxWith({
      remote: false,
      auth: {
        token: 'x',
        clientId: 'gbrain_cl_123',
        scopes: ['admin'],
        expiresAt: 999999,
      } satisfies AuthInfo,
    })));
    expect(result.transport).toBe('local');
    expect(result.scopes).toEqual([]);
  });

  test('oauth transport returns full client identity', async () => {
    const auth: AuthInfo = {
      token: 'gbrain_at_xxx',
      clientId: 'gbrain_cl_abc',
      clientName: 'gstack-test',
      scopes: ['read', 'sources_admin'],
      expiresAt: 1234567890,
    };
    const result = OAuthIdentity.parse(await callWhoami(ctxWith({ remote: true, auth })));
    expect(result.transport).toBe('oauth');
    expect(result.client_id).toBe('gbrain_cl_abc');
    expect(result.client_name).toBe('gstack-test');
    expect(result.scopes).toEqual(['read', 'sources_admin']);
    expect(result.expires_at).toBe(1234567890);
  });

  test('legacy transport (token name as clientId, no gbrain_cl_ prefix)', async () => {
    const auth: AuthInfo = {
      token: 'legacy-token',
      clientId: 'my-personal-token',
      clientName: 'my-personal-token',
      scopes: ['read', 'write', 'admin'],
      // Legacy tokens have a synthetic 1y expiry — whoami exposes null
      // since legacy tokens don't actually expire.
      expiresAt: 999999999,
    };
    const result = LegacyIdentity.parse(await callWhoami(ctxWith({ remote: true, auth })));
    expect(result.transport).toBe('legacy');
    expect(result.token_name).toBe('my-personal-token');
    expect(result.scopes).toEqual(['read', 'write', 'admin']);
    expect(result.expires_at).toBeNull();
  });

  // Q3: ambiguous transport — fail-closed. The footgun this guards against
  // is a future transport that lands without threading auth, where a buggy
  // caller might trust whoami's output to gate sensitive ops.
  test('unknown_transport throws when remote=true AND auth is missing', async () => {
    try {
      await callWhoami(ctxWith({ remote: true, auth: undefined }));
      throw new Error('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(OperationError);
      expect((e as OperationError).message).toMatch(/unknown_transport|did not thread/);
    }
  });

  test('unknown_transport throws when remote is undefined (cast bypass guard)', async () => {
    // F7b contract: ctx.remote is REQUIRED. If a caller widens the type to
    // Partial<> and passes through undefined, whoami should treat it as
    // remote (the fail-closed default) and throw because auth is missing.
    try {
      // Deliberately bypass the required transport type to prove fail-closed handling.
      const malformedTransportContext = {
        ...ctxWith({ auth: undefined }),
        remote: undefined,
      } as unknown as OperationContext;
      await callWhoami(malformedTransportContext);
      throw new Error('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(OperationError);
    }
  });
});

describe('whoami op metadata', () => {
  test('scope is read (any authenticated caller can introspect itself)', () => {
    expect(whoami.scope).toBe('read');
  });

  test('not localOnly (must work over HTTP MCP for gstack /setup-gbrain)', () => {
    expect(whoami.localOnly).toBeFalsy();
  });

  test('mutating is false', () => {
    expect(whoami.mutating).toBeFalsy();
  });
});
