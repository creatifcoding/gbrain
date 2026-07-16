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
import { operationServicesFor, runHandler } from './effect/operation-runtime.ts';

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
  const services = operationServicesFor(engine);
  return {
    async putPage(request: HostedWriteRequest): Promise<HostedWriteResult> {
      const operation = operations.find(
        candidate => candidate.name === 'put_page',
      );
      if (!operation) throw new Error('put_page operation is unavailable');

      const ingestedAt = validateHostedTimestamp(request.ingestedAt);
      const sourceKind = requireHostedProvenance(
        request.sourceKind,
        'sourceKind',
      );
      const ingestedVia = request.ingestedVia === undefined
        ? sourceKind
        : requireHostedProvenance(request.ingestedVia, 'ingestedVia');
      const sourceUri = normalizeOptionalHostedProvenance(request.sourceUri);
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
        sourceKind,
        sourceUri,
        ingestedVia,
      }, ingestedAt);

      const result = await Effect.runPromise(runHandler(services, operation, context, {
        slug: request.slug,
        content: request.content,
        source_kind: sourceKind,
        ...(sourceUri ? { source_uri: sourceUri } : {}),
        ingested_via: ingestedVia,
      }));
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
        throw new OperationError(
          'storage_error',
          'Hosted write returned an invalid result',
        );
      }
      return {
        canonicalRelativePath: result.write_through.canonicalRelativePath,
        contentDigest: result.write_through.contentDigest,
      };
    },
  };
}
