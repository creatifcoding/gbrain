import { Effect } from 'effect';
import type { BrainEngine } from './engine.ts';
import type {
  HostedWritePort,
  HostedWriteRequest,
  HostedWriteResult,
} from './types.ts';
import { operations, OperationError } from './operations.ts';
import type { Logger, OperationContext } from './operations.ts';
import { loadConfig } from './config.ts';
import { grantHostedWritePolicy } from './hosted-capability.ts';
import { operationServicesLayerFor, runHandler } from './effect/operation-runtime.ts'

const hostedLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function validateHostedTimestamp(input: string): Date {
  const parsed = new Date(input);
  if (
    Number.isNaN(parsed.valueOf()) ||
    parsed.toISOString() !== input
  ) {
    throw new OperationError(
      'invalid_params',
      'Hosted write timestamp is invalid',
    );
  }
  return parsed;
}

function requireHostedProvenance(value: string, field: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new OperationError(
      'invalid_params',
      `Hosted write ${field} is required`,
    );
  }
  return normalized;
}

function normalizeOptionalHostedProvenance(value: string | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

/**
 * Construct the in-process admitted-write capability. This module is private
 * to gbrain's HTTP host and intentionally has no package export.
 */
export function createHostedWritePort(
  engine: BrainEngine,
  logger: Logger = hostedLogger,
): HostedWritePort {
  const operationLayer = operationServicesLayerFor(engine);
  const putPage = Effect.fn('HostedWritePort.putPage')(
    function*(request: HostedWriteRequest) {
      const operation = operations.find(
        candidate => candidate.name === 'put_page',
      );
      if (!operation) {
        return yield* Effect.fail(new OperationError(
          'storage_error',
          'put_page operation is unavailable',
        ));
      }

      const provenance = yield* Effect.try({
        try: () => {
          const ingestedAt = validateHostedTimestamp(request.ingestedAt);
          const sourceKind = requireHostedProvenance(
            request.sourceKind,
            'sourceKind',
          );
          const ingestedVia = request.ingestedVia === undefined
            ? sourceKind
            : requireHostedProvenance(request.ingestedVia, 'ingestedVia');
          const sourceUri = normalizeOptionalHostedProvenance(request.sourceUri);
          return { ingestedAt, sourceKind, ingestedVia, sourceUri };
        },
        catch: cause => cause instanceof OperationError
          ? cause
          : new OperationError(
            'storage_error',
            cause instanceof Error ? cause.message : String(cause),
          ),
      });
      const context: OperationContext = {
        engine,
        config: loadConfig() || { engine: 'pglite' },
        logger,
        dryRun: false,
        remote: true,
        hostedAdmissionOnly: true,
        sourceId: request.sourceId,
      };
      grantHostedWritePolicy(context, {
        sourceKind: provenance.sourceKind,
        sourceUri: provenance.sourceUri,
        ingestedVia: provenance.ingestedVia,
      }, provenance.ingestedAt);

      const result = yield* runHandler(operation, context, {
        slug: request.slug,
        content: request.content,
        source_kind: provenance.sourceKind,
        ...(provenance.sourceUri ? { source_uri: provenance.sourceUri } : {}),
        ingested_via: provenance.ingestedVia,
      }).pipe(Effect.provide(operationLayer));
      if (
        !result ||
        typeof result !== 'object' ||
        !('write_through' in result) ||
        !result.write_through ||
        typeof result.write_through !== 'object' ||
        !('written' in result.write_through) ||
        result.write_through.written !== true ||
        !('canonicalRelativePath' in result.write_through) ||
        typeof result.write_through.canonicalRelativePath !== 'string' ||
        result.write_through.canonicalRelativePath.length === 0 ||
        !('contentDigest' in result.write_through) ||
        typeof result.write_through.contentDigest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(result.write_through.contentDigest)
      ) {
        return yield* Effect.fail(new OperationError(
          'storage_error',
          'Hosted write returned an invalid result',
        ));
      }
      return {
        canonicalRelativePath: result.write_through.canonicalRelativePath,
        contentDigest: result.write_through.contentDigest,
      };
    },
  );
  return { putPage };
}
