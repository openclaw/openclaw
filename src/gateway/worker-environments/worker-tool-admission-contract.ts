import type {
  WorkerToolAdmissionParams,
  WorkerToolAdmissionResult,
} from "../../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import type { OperationalRunInstanceRef } from "../../agents/admitted-run-context.js";

export type WorkerToolAdmissionOwner = Readonly<{
  matchAll: boolean;
  toolNames: readonly string[];
  admit(
    request: WorkerToolAdmissionParams,
    authority: {
      operationalRunInstance: OperationalRunInstanceRef;
      assertCurrent(): void;
      signal?: AbortSignal;
    },
  ): Promise<WorkerToolAdmissionResult>;
}>;
