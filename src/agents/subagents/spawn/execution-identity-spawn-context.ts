import type { ExecutionIdentityAdmissionToken } from "../../../audit/execution-identity-admission.js";
import { createPrivateContextCarrier } from "../../../shared/private-context-carrier.js";

export const { carry: withParentExecutionIdentity, read: readParentExecutionIdentity } =
  createPrivateContextCarrier<ExecutionIdentityAdmissionToken>();
