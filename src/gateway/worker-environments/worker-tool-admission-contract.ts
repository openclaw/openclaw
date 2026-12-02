import type {
  WorkerToolAdmissionParams,
  WorkerToolAdmissionResult,
} from "../../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import type { WorkerTurnExecutionIdentity } from "./placement-turn-claim-events.js";

export type WorkerToolAdmissionOwner = Readonly<{
  matchAll: boolean;
  toolNames: readonly string[];
  admit(
    request: WorkerToolAdmissionParams,
    authority: {
      owner: WorkerTurnExecutionIdentity;
      assertCurrent(): void;
      signal?: AbortSignal;
    },
  ): Promise<WorkerToolAdmissionResult>;
}>;
