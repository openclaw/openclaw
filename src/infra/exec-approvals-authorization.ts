import type { ExecAuthorizationCommitInput } from "./exec-approvals-contracts.js";
import { commitExecAuthorizations } from "./exec-approvals-store.js";

export type { ExecApprovalUsageAuthorization } from "./exec-approvals-contracts.js";

export async function commitExecAuthorizationLocked(
  input: ExecAuthorizationCommitInput,
): Promise<() => void> {
  return commitExecAuthorizations(input);
}
