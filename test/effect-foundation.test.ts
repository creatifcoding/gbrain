import { describe, expect, expectTypeOf, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { expectExitFailure, expectExitSuccess } from './helpers/effect.ts';
import type { AiError as AiErrorType, GbrainError as GbrainErrorType } from '../src/core/effect/errors.ts';

const EXPECTED_EFFECT_VERSION = '4.0.0-beta.93';

const ERROR_FIXTURES = [
  {
    name: 'configuration error',
    tag: 'GbrainConfigError',
    input: {
      _tag: 'GbrainConfigError',
      reason: 'missing_value',
      key: 'GBRAIN_HOME',
      retryable: false,
    },
  },
  {
    name: 'brain engine error',
    tag: 'BrainEngineError',
    input: {
      _tag: 'BrainEngineError',
      reason: 'sql_execution_failed',
      operation: 'query',
      retryable: true,
    },
  },
  {
    name: 'minion error',
    tag: 'MinionError',
    input: {
      _tag: 'MinionError',
      reason: 'lease_lost',
      operation: 'lease-renewal',
      retryable: true,
    },
  },
  {
    name: 'AI provider error',
    tag: 'AiError',
    input: {
      _tag: 'AiError',
      reason: 'rate_limited',
      provider: 'openai',
      operation: 'embed',
      retryable: true,
    },
  },
  {
    name: 'git error',
    tag: 'GitError',
    input: {
      _tag: 'GitError',
      reason: 'remote_rejected',
      operation: 'push',
      retryable: false,
    },
  },
  {
    name: 'hosted write error',
    tag: 'HostedWriteError',
    input: {
      _tag: 'HostedWriteError',
      reason: 'receipt_mismatch',
      operation: 'write-through',
      retryable: true,
    },
  },
  {
    name: 'interruption',
    tag: 'GbrainInterrupted',
    input: {
      _tag: 'GbrainInterrupted',
      reason: 'interrupted',
      operation: 'sync',
      retryable: false,
    },
  },
] as const;

const ERROR_IDENTIFIERS = [
  { tag: 'GbrainConfigError', identifier: '@gbrain/core/effect/errors/GbrainConfigError' },
  { tag: 'BrainEngineError', identifier: '@gbrain/core/effect/errors/BrainEngineError' },
  { tag: 'MinionError', identifier: '@gbrain/core/effect/errors/MinionError' },
  { tag: 'AiError', identifier: '@gbrain/core/effect/errors/AiError' },
  { tag: 'GitError', identifier: '@gbrain/core/effect/errors/GitError' },
  { tag: 'HostedWriteError', identifier: '@gbrain/core/effect/errors/HostedWriteError' },
  { tag: 'GbrainInterrupted', identifier: '@gbrain/core/effect/errors/GbrainInterrupted' },
] as const;

const SERVICE_KEYS = {
  BrainSql: '@gbrain/core/storage/BrainSql',
  BrainTransactor: '@gbrain/core/storage/BrainTransactor',
  GbrainFileSystem: '@gbrain/core/filesystem/GbrainFileSystem',
  GbrainProcess: '@gbrain/core/process/GbrainProcess',
  ProviderCredentialStore: '@gbrain/core/ai/ProviderCredentialStore',
  ProviderHttpClient: '@gbrain/core/ai/ProviderHttpClient',
} as const;

type AiErrorReason =
  | 'invalid_config'
  | 'authentication_failed'
  | 'rate_limited'
  | 'timeout'
  | 'network_failure'
  | 'provider_refusal'
  | 'invalid_response'
  | 'payload_too_large'
  | 'budget_exceeded';

type AiErrorContract = Error & {
  readonly _tag: 'AiError';
  readonly reason: AiErrorReason;
  readonly provider: string;
  readonly operation: string;
  readonly retryable: boolean;
};

function readDependencies(): Record<string, string> {
  const packageJson = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { readonly dependencies?: Record<string, string> };
  return packageJson.dependencies ?? {};
}

describe('Effect v4 foundation', () => {
  test('declares Effect as an exact direct dependency', () => {
    expect(readDependencies().effect).toBe(EXPECTED_EFFECT_VERSION);
  });

  test('decodes only the closed, safe tagged error family', async () => {
    // These imports intentionally stay dynamic until G1 exists: Bun must first
    // report the manifest contract above, then report the missing TDD module
    // instead of failing test-file registration before either contract runs.
    const errors = await import('../src/core/effect/errors.ts');
    const { Effect, Schema } = await import('effect');

    const errorSchemas = {
      GbrainConfigError: errors.GbrainConfigError,
      BrainEngineError: errors.BrainEngineError,
      MinionError: errors.MinionError,
      AiError: errors.AiError,
      GitError: errors.GitError,
      HostedWriteError: errors.HostedWriteError,
      GbrainInterrupted: errors.GbrainInterrupted,
    };

    for (const { tag, identifier } of ERROR_IDENTIFIERS) {
      expect(errorSchemas[tag].identifier).toBe(identifier);
    }

    const decodedAi = Schema.decodeUnknownSync(errors.AiError)({
      _tag: 'AiError',
      reason: 'rate_limited',
      provider: 'openai',
      operation: 'embed',
      retryable: true,
    });
    const madeAi = errors.AiError.make({
      reason: 'rate_limited',
      provider: 'openai',
      operation: 'embed',
      retryable: true,
    });
    const unionAi = Schema.decodeUnknownSync(errors.GbrainError)({
      _tag: 'AiError',
      reason: 'rate_limited',
      provider: 'openai',
      operation: 'embed',
      retryable: true,
    });

    expectTypeOf(decodedAi).toEqualTypeOf<AiErrorType>();
    expectTypeOf(decodedAi).toExtend<AiErrorContract>();
    expectTypeOf(madeAi).toEqualTypeOf<AiErrorType>();
    expectTypeOf(madeAi).toExtend<AiErrorContract>();
    expectTypeOf(unionAi).toEqualTypeOf<GbrainErrorType>();

    if (unionAi._tag === 'AiError') {
      expectTypeOf(unionAi).toEqualTypeOf<AiErrorType>();
      expectTypeOf(unionAi).toExtend<AiErrorContract>();
      expectTypeOf(unionAi.provider).toEqualTypeOf<string>();
      expectTypeOf(unionAi.reason).toEqualTypeOf<AiErrorReason>();
    }

    if (false) {
      errors.AiError.make({
        _tag: 'AiError',
        // @ts-expect-error AiError must not permit the interruption-only reason.
        reason: 'interrupted',
        provider: 'openai',
        operation: 'embed',
        retryable: false,
      });
    }

    for (const fixture of ERROR_FIXTURES) {
      const decoder = Schema.decodeUnknownExit(errorSchemas[fixture.tag], {
        onExcessProperty: 'error',
      });
      const decoded = expectExitSuccess(decoder(fixture.input));

      expect(decoded).toBeInstanceOf(Error);
      expect(decoded._tag).toBe(fixture.tag);
      expect(decoded.reason).toBe(fixture.input.reason);
      expect(decoded.retryable).toBe(fixture.input.retryable);
      expect(decoded).toMatchObject(fixture.input);
      expectExitFailure(Effect.runSyncExit<never, GbrainErrorType>(decoded));

      for (const [field, value] of [
        ['cause', { internal: 'must-not-cross-the-error-boundary' }],
        ['message', 'must-not-cross-the-error-boundary'],
        ['unexpected', true],
      ] as const) {
        expectExitFailure(decoder({ ...fixture.input, [field]: value }));
      }
    }

    const unionDecoder = Schema.decodeUnknownExit(errors.GbrainError, {
      onExcessProperty: 'error',
    });

    expectExitFailure(unionDecoder({
      _tag: 'GbrainConfigError',
      retryable: false,
    }));
    expectExitFailure(unionDecoder({
      _tag: 'AiError',
      reason: 'interrupted',
      provider: 'openai',
      operation: 'embed',
      retryable: false,
    }));
    expectExitFailure(unionDecoder({
      ...ERROR_FIXTURES[0].input,
      cause: 'raw causes do not cross the foundation boundary',
    }));
  });

  test('composes layer-provided services in one synchronous Effect program', async () => {
    // Dynamic imports are deliberate TDD boundaries; see the error-family test
    // above. Static imports would prevent Bun from recording the missing G1
    // modules and dependency as the intended red failures.
    const services = await import('../src/core/effect/services.ts');
    const { Clock, Effect, Layer, Redacted } = await import('effect');
    const { TestClock } = await import('effect/testing');

    const {
      BrainSql,
      BrainTransactor,
      GbrainFileSystem,
      GbrainProcess,
      ProviderCredentialStore,
      ProviderHttpClient,
    } = services;

    expect(BrainSql.key).toBe(SERVICE_KEYS.BrainSql);
    expect(BrainTransactor.key).toBe(SERVICE_KEYS.BrainTransactor);
    expect(GbrainFileSystem.key).toBe(SERVICE_KEYS.GbrainFileSystem);
    expect(GbrainProcess.key).toBe(SERVICE_KEYS.GbrainProcess);
    expect(ProviderCredentialStore.key).toBe(SERVICE_KEYS.ProviderCredentialStore);
    expect(ProviderHttpClient.key).toBe(SERVICE_KEYS.ProviderHttpClient);

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const files = new Map<string, Uint8Array>([
      ['/brain/input.txt', encoder.encode('source document')],
    ]);

    const transactionSql = {
      queryDirect: <Row>(statement: string, parameters: ReadonlyArray<unknown> = []) =>
        Effect.succeed([{ connection: 'transaction', statement, parameters }] as unknown as ReadonlyArray<Row>),
      query: <Row>(statement: string, parameters: ReadonlyArray<unknown> = []) =>
        Effect.succeed([{ connection: 'transaction', statement, parameters }] as unknown as ReadonlyArray<Row>),
    };

    const layer = Layer.mergeAll(
      Layer.succeed(BrainSql)({
        query: <Row>(statement: string, parameters: ReadonlyArray<unknown> = []) =>
          Effect.succeed([{ connection: 'shared', statement, parameters }] as unknown as ReadonlyArray<Row>),
        queryDirect: <Row>(statement: string, parameters: ReadonlyArray<unknown> = []) =>
          Effect.succeed([{ connection: 'shared', statement, parameters }] as unknown as ReadonlyArray<Row>),
      }),
      Layer.succeed(BrainTransactor)({
        withTransaction: (body) => Effect.provideService(body, BrainSql, transactionSql),
      }),
      Layer.succeed(GbrainFileSystem)({
        readFile: (path: string) => Effect.succeed(files.get(path) ?? new Uint8Array()),
        writeFileAtomic: (path: string, contents: Uint8Array) =>
          Effect.sync(() => {
            files.set(path, contents);
          }),
        realpath: (path: string) => Effect.succeed(path.replace('/./', '/')),
      }),
      Layer.succeed(GbrainProcess)({
        run: ({ executable, args }: { readonly executable: string; readonly args: ReadonlyArray<string> }) =>
          Effect.succeed({
            exitCode: 0,
            stdout: `${executable} ${args.join(' ')}`,
            stderr: '',
          }),
      }),
      Layer.succeed(ProviderCredentialStore)({
        get: (provider: string) => Effect.succeed(Redacted.make(`credential-for-${provider}`)),
      }),
      Layer.succeed(ProviderHttpClient)({
        request: ({ method, url }: { readonly method: string; readonly url: string }) =>
          Effect.succeed({
            status: 202,
            headers: { 'content-type': 'text/plain' },
            body: encoder.encode(`${method} ${url}`),
          }),
      }),
    );

    const program = Effect.gen(function*() {
      const startedAt = yield* Clock.currentTimeMillis;
      const sql = yield* BrainSql;
      const transactor = yield* BrainTransactor;
      const fileSystem = yield* GbrainFileSystem;
      const process = yield* GbrainProcess;
      const credentials = yield* ProviderCredentialStore;
      const http = yield* ProviderHttpClient;

      const rows = yield* sql.query('SELECT $1', ['shared']);
      const transactionRows = yield* transactor.withTransaction(
        Effect.gen(function*() {
          const transaction = yield* BrainSql;
          return yield* transaction.queryDirect('SELECT $1', ['transaction']);
        }),
      );
      const input = yield* fileSystem.readFile('/brain/input.txt');
      yield* fileSystem.writeFileAtomic('/brain/output.txt', input);
      const output = yield* fileSystem.readFile('/brain/output.txt');
      const outputPath = yield* fileSystem.realpath('/brain/./output.txt');
      const processResult = yield* process.run({
        executable: 'git',
        args: ['status', '--short'],
        cwd: '/brain',
      });
      const credential = yield* credentials.get('openai');
      const response = yield* http.request({
        url: 'https://provider.example/v1/embed',
        method: 'POST',
        headers: { authorization: 'Bearer test-token' },
        body: encoder.encode('request bytes'),
      });

      return {
        startedAt,
        rows,
        transactionRows,
        copiedText: decoder.decode(output),
        outputPath,
        processResult,
        credential: Redacted.value(credential),
        response: {
          status: response.status,
          contentType: response.headers['content-type'],
          body: decoder.decode(response.body),
        },
      };
    });

    const result = expectExitSuccess(Effect.runSyncExit(
      Effect.scoped(
        Effect.gen(function*() {
          const testClock = yield* TestClock.make();
          return yield* Effect.provideService(
            Effect.provide(program, layer),
            Clock.Clock,
            testClock,
          );
        }),
      ),
    ));

    expect(result).toEqual({
      startedAt: 0,
      rows: [{ connection: 'shared', statement: 'SELECT $1', parameters: ['shared'] }],
      transactionRows: [{
        connection: 'transaction',
        statement: 'SELECT $1',
        parameters: ['transaction'],
      }],
      copiedText: 'source document',
      outputPath: '/brain/output.txt',
      processResult: {
        exitCode: 0,
        stdout: 'git status --short',
        stderr: '',
      },
      credential: 'credential-for-openai',
      response: {
        status: 202,
        contentType: 'text/plain',
        body: 'POST https://provider.example/v1/embed',
      },
    });
  });

  test('re-exports the closed foundation through its entry module', async () => {
    // Dynamic imports retain the intentional red phase until the new modules
    // exist; this is a module-loading contract, not deferred application code.
    const foundation = await import('../src/core/effect/index.ts');
    const errors = await import('../src/core/effect/errors.ts');
    const services = await import('../src/core/effect/services.ts');

    expect(foundation.GbrainError).toBe(errors.GbrainError);
    expect(foundation.BrainSql).toBe(services.BrainSql);
    expect(foundation.BrainTransactor).toBe(services.BrainTransactor);
    expect(foundation.GbrainFileSystem).toBe(services.GbrainFileSystem);
    expect(foundation.GbrainProcess).toBe(services.GbrainProcess);
    expect(foundation.ProviderCredentialStore).toBe(services.ProviderCredentialStore);
    expect(foundation.ProviderHttpClient).toBe(services.ProviderHttpClient);
  });
});
