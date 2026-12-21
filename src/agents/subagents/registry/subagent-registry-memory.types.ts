import type { captureOperatorToolGatewayContinuationContext } from "../../../gateway/server-plugin-in-process-dispatch.js";
import type { ModelRef } from "../../model-ref-shared.js";
import type { OperationalRunInstanceRef } from "../../operational-run-instance.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type SubagentCompletionCustody = {
  authority: NonNullable<Awaited<ReturnType<typeof captureOperatorToolGatewayContinuationContext>>>;
  entry: SubagentRunRecord;
  requesterRunInstance?: OperationalRunInstanceRef;
  requesterCompletion?: Readonly<{ runId: string; ended?: true }>;
  producingRunModel?: ModelRef;
  stop: () => void;
};
