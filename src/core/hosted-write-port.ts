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

const hostedLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Construct the in-process admitted-write capability. This module is private
 * to gbrain's HTTP host and intentionally has no package export.
 */
export function createHostedWritePort(
  engine: BrainEngine,
  logger: Logger = hostedLogger,
): HostedWritePort {
  return {
    async putPage(request: HostedWriteRequest): Promise<HostedWriteResult> {
      const operation = operations.find(
        candidate => candidate.name === 'put_page',
      );
      if (!operation) throw new Error('put_page operation is unavailable');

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
        sourceKind: request.sourceKind,
        sourceUri: request.sourceUri ?? null,
        ingestedVia: request.ingestedVia ?? request.sourceKind,
        noEmbed: true,
        suppressPostHooks: true,
        requireWriteThrough: true,
      });

      const result = await operation.handler(context, {
        slug: request.slug,
        content: request.content,
        source_kind: request.sourceKind,
        source_uri: request.sourceUri,
        ingested_via: request.ingestedVia ?? request.sourceKind,
      });
      if (
        !result ||
        typeof result !== 'object' ||
        !('slug' in result) ||
        !('status' in result) ||
        !('chunks' in result)
      ) {
        throw new OperationError('storage_error', 'Hosted write returned no result');
      }
      const { slug, status, chunks } = result;
      if (
        typeof slug !== 'string' ||
        typeof status !== 'string' ||
        (status !== 'created_or_updated' && status !== 'skipped') ||
        typeof chunks !== 'number' ||
        !Number.isFinite(chunks)
      ) {
        throw new OperationError('storage_error', 'Hosted write returned an invalid result');
      }
      return { slug, status, chunks };
    },
  };
}
