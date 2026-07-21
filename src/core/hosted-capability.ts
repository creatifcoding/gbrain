import type { OperationContext } from './operations.ts';
import { attachAdmittedTimestamp } from './admitted-timestamp.ts';

export interface HostedWritePolicy {
  readonly sourceKind: string;
  readonly sourceUri: string | null;
  readonly ingestedVia: string;
}

const hostedWritePolicies = new WeakMap<OperationContext, HostedWritePolicy>();

export function grantHostedWritePolicy(
  context: OperationContext,
  policy: HostedWritePolicy,
  ingestedAt: Date,
): void {
  const admittedPolicy = attachAdmittedTimestamp({ ...policy }, ingestedAt);
  hostedWritePolicies.set(context, Object.freeze(admittedPolicy));
}

export function readHostedWritePolicy(
  context: OperationContext,
): HostedWritePolicy | undefined {
  return hostedWritePolicies.get(context);
}
