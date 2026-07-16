import { Effect, Layer } from 'effect';

import type { BrainEngine } from '../engine.ts';
import { BrainEngineError } from './errors.ts';
import {
  BrainEngineResource,
  BrainStore,
  type BrainStoreService,
} from './services.ts';

export type BrainStoreMethodKey =
  | 'getPage'
  | 'putPage'
  | 'resolveSlugs'
  | 'softDeletePage'
  | 'restorePage'
  | 'purgeDeletedPages'
  | 'listPages'
  | 'getTags'
  | 'addTag'
  | 'removeTag'
  | 'getConfig'
  | 'searchKeyword'
  | 'searchVector'
  | 'listTakes'
  | 'searchTakes'
  | 'getScorecard'
  | 'getCalibrationCurve'
  | 'findOntologyConflicts'
  | 'getStats'
  | 'getHealth'
  | 'addLink'
  | 'removeLink'
  | 'getLinks'
  | 'getBacklinks'
  | 'listLinkSources'
  | 'traverseGraph'
  | 'traversePaths'
  | 'addTimelineEntry'
  | 'getTimeline'
  | 'getVersions'
  | 'createVersion'
  | 'revertToVersion'
  | 'putRawData'
  | 'getRawData'
  | 'getChunks'
  | 'logIngest'
  | 'getIngestLog'
  | 'getRecentSalience'
  | 'findAnomalies'
  | 'loadContradictionsTrend'
  | 'findTrajectory'
  | 'listSupersessions'
  | 'listFactsByEntity'
  | 'listFactsBySession'
  | 'listFactsSince'
  | 'countUnconsolidatedFacts'
  | 'getCallersOf'
  | 'getCalleesOf'
  | 'getTimelineForDate'
  | 'getOnThisDay'
  | 'getSince'
  | 'getLastSeen'
  | 'getOntology'
  | 'mergeOntologyFact'
  | 'discoverOntologyDimensions';

const domainEffect = <A>(
  operation: BrainStoreMethodKey,
  execute: () => Promise<A>,
): Effect.Effect<A, BrainEngineError> =>
  Effect.tryPromise({
    try: execute,
    catch: () =>
      new BrainEngineError({
        reason: 'domain_method_failed',
        operation,
        retryable: false,
      }),
  });

/**
 * Makes the explicit Effect-native domain service. SQL, lifecycle,
 * migration, transaction, reserved-session, and live-query capabilities are
 * deliberately absent: each has a separate authority service.
 */
export function makeBrainStore(engine: BrainEngine): BrainStoreService {
  return {
    kind: engine.kind,
    getPage: (slug, options) => domainEffect('getPage', () => engine.getPage(slug, options)),
    putPage: (slug, page, options) => domainEffect('putPage', () => engine.putPage(slug, page, options)),
    resolveSlugs: (partial, options) =>
      domainEffect('resolveSlugs', () => engine.resolveSlugs(partial, options)),
    softDeletePage: (slug, options) =>
      domainEffect('softDeletePage', () => engine.softDeletePage(slug, options)),
    restorePage: (slug, options) =>
      domainEffect('restorePage', () => engine.restorePage(slug, options)),
    purgeDeletedPages: (olderThanHours) =>
      domainEffect('purgeDeletedPages', () => engine.purgeDeletedPages(olderThanHours)),
    listPages: (filters) => domainEffect('listPages', () => engine.listPages(filters)),
    getTags: (slug, options) => domainEffect('getTags', () => engine.getTags(slug, options)),
    addTag: (slug, tag, options) => domainEffect('addTag', () => engine.addTag(slug, tag, options)),
    removeTag: (slug, tag, options) =>
      domainEffect('removeTag', () => engine.removeTag(slug, tag, options)),
    getConfig: (key) => domainEffect('getConfig', () => engine.getConfig(key)),
    searchKeyword: (query, options) =>
      domainEffect('searchKeyword', () => engine.searchKeyword(query, options)),
    searchVector: (embedding, options) =>
      domainEffect('searchVector', () => engine.searchVector(embedding, options)),
    listTakes: (options) => domainEffect('listTakes', () => engine.listTakes(options)),
    searchTakes: (query, options) =>
      domainEffect('searchTakes', () => engine.searchTakes(query, options)),
    getScorecard: (options, allowList) =>
      domainEffect('getScorecard', () => engine.getScorecard(options, allowList)),
    getCalibrationCurve: (options, allowList) =>
      domainEffect('getCalibrationCurve', () => engine.getCalibrationCurve(options, allowList)),
    findOntologyConflicts: (options) =>
      domainEffect('findOntologyConflicts', () => engine.findOntologyConflicts(options)),
    getStats: () => domainEffect('getStats', () => engine.getStats()),
    getHealth: () => domainEffect('getHealth', () => engine.getHealth()),
    addLink: (...arguments_) => domainEffect('addLink', () => engine.addLink(...arguments_)),
    removeLink: (...arguments_) => domainEffect('removeLink', () => engine.removeLink(...arguments_)),
    getLinks: (...arguments_) => domainEffect('getLinks', () => engine.getLinks(...arguments_)),
    getBacklinks: (...arguments_) => domainEffect('getBacklinks', () => engine.getBacklinks(...arguments_)),
    listLinkSources: (...arguments_) =>
      domainEffect('listLinkSources', () => engine.listLinkSources(...arguments_)),
    traverseGraph: (...arguments_) =>
      domainEffect('traverseGraph', () => engine.traverseGraph(...arguments_)),
    traversePaths: (...arguments_) =>
      domainEffect('traversePaths', () => engine.traversePaths(...arguments_)),
    addTimelineEntry: (...arguments_) =>
      domainEffect('addTimelineEntry', () => engine.addTimelineEntry(...arguments_)),
    getTimeline: (...arguments_) => domainEffect('getTimeline', () => engine.getTimeline(...arguments_)),
    getVersions: (...arguments_) => domainEffect('getVersions', () => engine.getVersions(...arguments_)),
    createVersion: (...arguments_) =>
      domainEffect('createVersion', () => engine.createVersion(...arguments_)),
    revertToVersion: (...arguments_) =>
      domainEffect('revertToVersion', () => engine.revertToVersion(...arguments_)),
    putRawData: (...arguments_) => domainEffect('putRawData', () => engine.putRawData(...arguments_)),
    getRawData: (...arguments_) => domainEffect('getRawData', () => engine.getRawData(...arguments_)),
    getChunks: (...arguments_) => domainEffect('getChunks', () => engine.getChunks(...arguments_)),
    logIngest: (...arguments_) => domainEffect('logIngest', () => engine.logIngest(...arguments_)),
    getIngestLog: (...arguments_) =>
      domainEffect('getIngestLog', () => engine.getIngestLog(...arguments_)),
    getRecentSalience: (...arguments_) =>
      domainEffect('getRecentSalience', () => engine.getRecentSalience(...arguments_)),
    findAnomalies: (...arguments_) =>
      domainEffect('findAnomalies', () => engine.findAnomalies(...arguments_)),
    loadContradictionsTrend: (...arguments_) =>
      domainEffect('loadContradictionsTrend', () => engine.loadContradictionsTrend(...arguments_)),
    findTrajectory: (...arguments_) =>
      domainEffect('findTrajectory', () => engine.findTrajectory(...arguments_)),
    listSupersessions: (...arguments_) =>
      domainEffect('listSupersessions', () => engine.listSupersessions(...arguments_)),
    listFactsByEntity: (...arguments_) =>
      domainEffect('listFactsByEntity', () => engine.listFactsByEntity(...arguments_)),
    listFactsBySession: (...arguments_) =>
      domainEffect('listFactsBySession', () => engine.listFactsBySession(...arguments_)),
    listFactsSince: (...arguments_) =>
      domainEffect('listFactsSince', () => engine.listFactsSince(...arguments_)),
    countUnconsolidatedFacts: (...arguments_) =>
      domainEffect('countUnconsolidatedFacts', () => engine.countUnconsolidatedFacts(...arguments_)),
    getCallersOf: (...arguments_) =>
      domainEffect('getCallersOf', () => engine.getCallersOf(...arguments_)),
    getCalleesOf: (...arguments_) =>
      domainEffect('getCalleesOf', () => engine.getCalleesOf(...arguments_)),
    getTimelineForDate: (...arguments_) =>
      domainEffect('getTimelineForDate', () => engine.getTimelineForDate(...arguments_)),
    getOnThisDay: (...arguments_) =>
      domainEffect('getOnThisDay', () => engine.getOnThisDay(...arguments_)),
    getSince: (...arguments_) => domainEffect('getSince', () => engine.getSince(...arguments_)),
    getLastSeen: (...arguments_) => domainEffect('getLastSeen', () => engine.getLastSeen(...arguments_)),
    getOntology: (...arguments_) =>
      domainEffect('getOntology', () => engine.getOntology(...arguments_)),
    mergeOntologyFact: (...arguments_) =>
      domainEffect('mergeOntologyFact', () => engine.mergeOntologyFact(...arguments_)),
    discoverOntologyDimensions: (...arguments_) =>
      domainEffect('discoverOntologyDimensions', () => engine.discoverOntologyDimensions(...arguments_)),
  };
}

export function makeBrainStoreLayer() {
  return Layer.effect(
    BrainStore,
    Effect.map(BrainEngineResource, ({ engine }) => makeBrainStore(engine)),
  );
}
