import { Context, type Effect, type Redacted, type Scope } from 'effect';
import type {
  BrainEngine,
  CalibrationBucket,
  CalibrationCurveOpts,
  Take,
  TakeHit,
  TakesListOpts,
  TakesScorecard,
  TakesScorecardOpts,
  TransactionOptions,
} from '../engine.ts';
import type {
  BrainHealth,
  BrainStats,
  GetPageOpts,
  OntologyConflict,
  Page,
  PageFilters,
  PageInput,
  SearchOpts,
  SearchResult,
} from '../types.ts';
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

type EffectDomainMethod<Method> =
  Method extends (...arguments_: infer Arguments) => Promise<infer Result>
    ? (...arguments_: Arguments) => Effect.Effect<Result, BrainEngineError>
    : never;

/**
 * Effect-native domain persistence contract.
 *
 * This intentionally names the operations admitted to the domain capability.
 * Lifecycle, migrations, raw SQL, transaction, and reserved-session
 * authorities live behind their own services.
 */
export interface BrainStoreService {
  readonly kind: 'postgres' | 'pglite';
  readonly getPage: (slug: string, options?: GetPageOpts) => Effect.Effect<Page | null, BrainEngineError>;
  readonly putPage: (
    slug: string,
    page: PageInput,
    options?: { readonly sourceId?: string },
  ) => Effect.Effect<Page, BrainEngineError>;
  readonly resolveSlugs: (
    partial: string,
    options?: { readonly sourceId?: string; readonly sourceIds?: string[] },
  ) => Effect.Effect<string[], BrainEngineError>;
  readonly softDeletePage: (
    slug: string,
    options?: { readonly sourceId?: string },
  ) => Effect.Effect<{ readonly slug: string } | null, BrainEngineError>;
  readonly restorePage: (
    slug: string,
    options?: { readonly sourceId?: string },
  ) => Effect.Effect<boolean, BrainEngineError>;
  readonly purgeDeletedPages: (
    olderThanHours: number,
  ) => Effect.Effect<{ readonly slugs: string[]; readonly count: number }, BrainEngineError>;
  readonly listPages: (filters?: PageFilters) => Effect.Effect<Page[], BrainEngineError>;
  readonly getTags: (
    slug: string,
    options?: { readonly sourceId?: string; readonly sourceIds?: string[] },
  ) => Effect.Effect<string[], BrainEngineError>;
  readonly addTag: (
    slug: string,
    tag: string,
    options?: { readonly sourceId?: string },
  ) => Effect.Effect<void, BrainEngineError>;
  readonly removeTag: (
    slug: string,
    tag: string,
    options?: { readonly sourceId?: string },
  ) => Effect.Effect<void, BrainEngineError>;
  readonly getConfig: (key: string) => Effect.Effect<string | null, BrainEngineError>;
  readonly searchKeyword: (query: string, options?: SearchOpts) => Effect.Effect<SearchResult[], BrainEngineError>;
  readonly searchVector: (
    embedding: Float32Array,
    options?: SearchOpts,
  ) => Effect.Effect<SearchResult[], BrainEngineError>;
  readonly listTakes: (options?: TakesListOpts) => Effect.Effect<Take[], BrainEngineError>;
  readonly searchTakes: (
    query: string,
    options?: SearchOpts & { readonly takesHoldersAllowList?: string[] },
  ) => Effect.Effect<TakeHit[], BrainEngineError>;
  readonly getScorecard: (
    options: TakesScorecardOpts,
    allowList: string[] | undefined,
  ) => Effect.Effect<TakesScorecard, BrainEngineError>;
  readonly getCalibrationCurve: (
    options: CalibrationCurveOpts,
    allowList: string[] | undefined,
  ) => Effect.Effect<CalibrationBucket[], BrainEngineError>;
  readonly findOntologyConflicts: (
    options?: {
      readonly sourceId?: string;
      readonly sourceIds?: string[];
      readonly minConfidence?: number;
    },
  ) => Effect.Effect<OntologyConflict[], BrainEngineError>;
  readonly getStats: () => Effect.Effect<BrainStats, BrainEngineError>;
  readonly getHealth: () => Effect.Effect<BrainHealth, BrainEngineError>;
  readonly addLink: EffectDomainMethod<BrainEngine['addLink']>;
  readonly removeLink: EffectDomainMethod<BrainEngine['removeLink']>;
  readonly getLinks: EffectDomainMethod<BrainEngine['getLinks']>;
  readonly getBacklinks: EffectDomainMethod<BrainEngine['getBacklinks']>;
  readonly listLinkSources: EffectDomainMethod<BrainEngine['listLinkSources']>;
  readonly traverseGraph: EffectDomainMethod<BrainEngine['traverseGraph']>;
  readonly traversePaths: EffectDomainMethod<BrainEngine['traversePaths']>;
  readonly addTimelineEntry: EffectDomainMethod<BrainEngine['addTimelineEntry']>;
  readonly getTimeline: EffectDomainMethod<BrainEngine['getTimeline']>;
  readonly getVersions: EffectDomainMethod<BrainEngine['getVersions']>;
  readonly createVersion: EffectDomainMethod<BrainEngine['createVersion']>;
  readonly revertToVersion: EffectDomainMethod<BrainEngine['revertToVersion']>;
  readonly putRawData: EffectDomainMethod<BrainEngine['putRawData']>;
  readonly getRawData: EffectDomainMethod<BrainEngine['getRawData']>;
  readonly getChunks: EffectDomainMethod<BrainEngine['getChunks']>;
  readonly logIngest: EffectDomainMethod<BrainEngine['logIngest']>;
  readonly getIngestLog: EffectDomainMethod<BrainEngine['getIngestLog']>;
  readonly getRecentSalience: EffectDomainMethod<BrainEngine['getRecentSalience']>;
  readonly findAnomalies: EffectDomainMethod<BrainEngine['findAnomalies']>;
  readonly loadContradictionsTrend: EffectDomainMethod<BrainEngine['loadContradictionsTrend']>;
  readonly findTrajectory: EffectDomainMethod<BrainEngine['findTrajectory']>;
  readonly listSupersessions: EffectDomainMethod<BrainEngine['listSupersessions']>;
  readonly listFactsByEntity: EffectDomainMethod<BrainEngine['listFactsByEntity']>;
  readonly listFactsBySession: EffectDomainMethod<BrainEngine['listFactsBySession']>;
  readonly listFactsSince: EffectDomainMethod<BrainEngine['listFactsSince']>;
  readonly countUnconsolidatedFacts: EffectDomainMethod<BrainEngine['countUnconsolidatedFacts']>;
  readonly getCallersOf: EffectDomainMethod<BrainEngine['getCallersOf']>;
  readonly getCalleesOf: EffectDomainMethod<BrainEngine['getCalleesOf']>;
  readonly getTimelineForDate: EffectDomainMethod<BrainEngine['getTimelineForDate']>;
  readonly getOnThisDay: EffectDomainMethod<BrainEngine['getOnThisDay']>;
  readonly getSince: EffectDomainMethod<BrainEngine['getSince']>;
  readonly getLastSeen: EffectDomainMethod<BrainEngine['getLastSeen']>;
  readonly getOntology: EffectDomainMethod<BrainEngine['getOntology']>;
  readonly mergeOntologyFact: EffectDomainMethod<BrainEngine['mergeOntologyFact']>;
  readonly discoverOntologyDimensions: EffectDomainMethod<BrainEngine['discoverOntologyDimensions']>;
}

export type BrainStoreMethodKey = keyof Omit<BrainStoreService, 'kind'>;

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
