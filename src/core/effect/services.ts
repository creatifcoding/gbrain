import { Context, type Effect, type Redacted, type Scope } from 'effect';
import type { BrainEngine, TransactionOptions } from '../engine.ts';

import type {
  AiError,
  BrainEngineError,
  GbrainConfigError,
  GitError,
} from './errors.ts';

export interface BrainSqlRow {
  readonly [column: string]: unknown;
}

export type BrainSqlRows = ReadonlyArray<BrainSqlRow>;

export interface BrainSqlOptions {
  readonly signal?: AbortSignal;
}

export interface BrainSqlService {
  readonly query: (
    statement: string,
    parameters?: ReadonlyArray<unknown>,
    options?: BrainSqlOptions,
  ) => Effect.Effect<BrainSqlRows, BrainEngineError>;
  readonly queryDirect: (
    statement: string,
    parameters?: ReadonlyArray<unknown>,
    options?: BrainSqlOptions,
  ) => Effect.Effect<BrainSqlRows, BrainEngineError>;
}

export class BrainSql extends Context.Service<BrainSql, BrainSqlService>()(
  '@gbrain/core/storage/BrainSql',
) {}

type PromiseMethodKeys<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends (...args: never[]) => Promise<unknown>
    ? K
    : never;
}[keyof T];

type ExcludedEngineKeys =
  | 'connect'
  | 'disconnect'
  | 'reconnect'
  | 'initSchema'
  | 'runMigration'
  | 'transaction'
  | 'withReservedConnection'
  | 'executeRaw'
  | 'executeRawDirect'
  | 'getLiveQueryEngine'
  | 'findDuplicatePage';

export type BrainStoreMethodKey = Exclude<PromiseMethodKeys<BrainEngine>, ExcludedEngineKeys>;

export type BrainStoreService = {
  readonly [K in BrainStoreMethodKey]: NonNullable<BrainEngine[K]> extends (
    ...args: infer Args
  ) => Promise<infer Result>
    ? (...args: Args) => Effect.Effect<Result, BrainEngineError>
    : never;
} & {
  readonly kind: BrainEngine['kind'];
};

export class BrainStore extends Context.Service<BrainStore, BrainStoreService>()(
  '@gbrain/core/storage/BrainStore',
) {}

export interface BrainLiveQuerySubscription<Row extends BrainSqlRow = BrainSqlRow> {
  readonly initialRows: ReadonlyArray<Row>;
  readonly refresh: Effect.Effect<ReadonlyArray<Row>, BrainEngineError>;
}

export interface BrainLiveQueryService {
  readonly supported: Effect.Effect<boolean>;
  readonly subscribe: <Row extends BrainSqlRow = BrainSqlRow>(
    statement: string,
    parameters?: ReadonlyArray<unknown>,
    onUpdate?: (rows: ReadonlyArray<Row>) => void,
  ) => Effect.Effect<BrainLiveQuerySubscription<Row>, BrainEngineError, Scope.Scope>;
}

export class BrainLiveQuery extends Context.Service<BrainLiveQuery, BrainLiveQueryService>()(
  '@gbrain/core/storage/BrainLiveQuery',
) {}

export interface BrainReservedSqlService {
  readonly executeRaw: (
    statement: string,
    parameters?: ReadonlyArray<unknown>,
    options?: BrainSqlOptions,
  ) => Effect.Effect<BrainSqlRows, BrainEngineError>;
}

export class BrainReservedSql extends Context.Service<BrainReservedSql, BrainReservedSqlService>()(
  '@gbrain/core/storage/BrainReservedSql',
) {}

export interface BrainReservedSessionService {
  readonly withReserved: <A, E, R>(
    body: Effect.Effect<A, E, BrainReservedSql | R>,
  ) => Effect.Effect<A, E | BrainEngineError, R>;
}

export class BrainReservedSession extends Context.Service<
  BrainReservedSession,
  BrainReservedSessionService
>()('@gbrain/core/storage/BrainReservedSession') {}


export interface BrainTransactorService {
  readonly withTransaction: <A, E, R>(
    body: Effect.Effect<A, E, BrainSql | R>,
    options?: TransactionOptions,
  ) => Effect.Effect<A, E | BrainEngineError, R>;
}

export class BrainTransactor extends Context.Service<BrainTransactor, BrainTransactorService>()(
  '@gbrain/core/storage/BrainTransactor',
) {}


export interface BrainEngineResourceService {
  readonly engine: BrainEngine;
}

export class BrainEngineResource extends Context.Service<
  BrainEngineResource,
  BrainEngineResourceService
>()('@gbrain/core/storage/BrainEngineResource') {}

export interface BrainMigrationRunResult {
  readonly applied: number;
  readonly current: number;
}

export type BrainMigrationTryResult =
  | (BrainMigrationRunResult & { readonly status: 'applied' | 'up_to_date' })
  | { readonly status: 'race_resolved' };

export interface BrainMigrationsService {
  readonly hasPending: () => Effect.Effect<boolean, BrainEngineError>;
  readonly runPending: () => Effect.Effect<BrainMigrationRunResult, BrainEngineError, unknown>;
  readonly tryRunPending: () => Effect.Effect<BrainMigrationTryResult, BrainEngineError, unknown>;
}

export class BrainMigrations extends Context.Service<BrainMigrations, BrainMigrationsService>()(
  '@gbrain/core/storage/BrainMigrations',
) {}

export interface GbrainFileSystemService {
  readonly readFile: (path: string) => Effect.Effect<Uint8Array, GbrainConfigError>;
  readonly writeFileAtomic: (
    path: string,
    contents: Uint8Array,
  ) => Effect.Effect<void, GbrainConfigError>;
  readonly realpath: (path: string) => Effect.Effect<string, GbrainConfigError>;
}

export class GbrainFileSystem extends Context.Service<GbrainFileSystem, GbrainFileSystemService>()(
  '@gbrain/core/filesystem/GbrainFileSystem',
) {}

export interface GbrainProcessRequest {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface GbrainProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface GbrainProcessService {
  readonly run: (
    request: GbrainProcessRequest,
  ) => Effect.Effect<GbrainProcessResult, GitError>;
}

export class GbrainProcess extends Context.Service<GbrainProcess, GbrainProcessService>()(
  '@gbrain/core/process/GbrainProcess',
) {}

export interface ProviderCredentialStoreService {
  readonly get: (provider: string) => Effect.Effect<Redacted.Redacted<string>, AiError>;
}

export class ProviderCredentialStore extends Context.Service<
  ProviderCredentialStore,
  ProviderCredentialStoreService
>()('@gbrain/core/ai/ProviderCredentialStore') {}

export interface ProviderHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly signal?: AbortSignal;
}

export interface ProviderHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface ProviderHttpClientService {
  readonly request: (
    request: ProviderHttpRequest,
  ) => Effect.Effect<ProviderHttpResponse, AiError>;
}

export class ProviderHttpClient extends Context.Service<
  ProviderHttpClient,
  ProviderHttpClientService
>()('@gbrain/core/ai/ProviderHttpClient') {}
