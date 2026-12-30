import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import type { SessionPendingInputRow } from "../config/sessions/session-pending-input.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { TrustedAgentToolCaller } from "./server-methods/types.js";

export type TrustedSubagentResume = Readonly<{
  caller: TrustedAgentToolCaller;
  childSessionKey: string;
  childSessionId: string;
  childLifecycleRevision?: string;
  previousRunId: string;
  taskRunId: string;
  generation: number | undefined;
  createdAt: number;
  recovery?: {
    model: string;
    failedInput?: SessionPendingInputRow;
    attempt: NonNullable<SubagentRunRecord["recoveryAttempt"]>;
    onAdopted(entry: SubagentRunRecord): void;
    onAdmissionRejected(): void;
    onPreparationExhausted(): void;
    assertCurrent(): void;
  };
}>;

const resumes = resolveGlobalSingleton<WeakMap<object, TrustedSubagentResume>>(
  Symbol.for("openclaw.inProcessSubagentResumes"),
  () => new WeakMap(),
);

export function bindInProcessSubagentResume<T extends object>(
  carrier: T,
  resume: TrustedSubagentResume | undefined,
): T {
  if (resume) {
    resumes.set(carrier, resume);
  }
  return carrier;
}

export function readInProcessSubagentResume(
  carrier: object | null | undefined,
): TrustedSubagentResume | undefined {
  return carrier ? resumes.get(carrier) : undefined;
}
