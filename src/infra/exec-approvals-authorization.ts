import type { ExecAuthorizationCommitInput } from "./exec-approvals-contracts.js";
import { commitExecAuthorizations } from "./exec-approvals-store.js";

export type { ExecApprovalUsageAuthorization } from "./exec-approvals-contracts.js";

export async function commitExecAuthorizationLocked(
  input: ExecAuthorizationCommitInput,
  assertCurrent?: () => void,
): Promise<() => void> {
  return commitExecAuthorizations(input, assertCurrent);
}
