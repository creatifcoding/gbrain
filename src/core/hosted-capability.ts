import type { OperationContext } from './operations.ts';

export interface HostedWritePolicy {
  readonly sourceKind: string;
  readonly sourceUri: string | null;
  readonly ingestedVia: string;
  readonly noEmbed: true;
  readonly suppressPostHooks: true;
  readonly requireWriteThrough: true;
}

const hostedWritePolicies = new WeakMap<OperationContext, HostedWritePolicy>();

export function grantHostedWritePolicy(
  context: OperationContext,
  policy: HostedWritePolicy,
): void {
  hostedWritePolicies.set(context, Object.freeze({ ...policy }));
}

export function readHostedWritePolicy(
  context: OperationContext,
): HostedWritePolicy | undefined {
  return hostedWritePolicies.get(context);
}
