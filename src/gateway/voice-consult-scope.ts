import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { AsyncContext } from "../shared/async-context.js";

export const voiceConsultScope = new AsyncContext<{
  policyKey: string;
  tools: readonly string[];
  agentId: string;
  sessionKey: string;
  sessionId: string;
  authority: AdmittedRunOperatorAuthority;
}>(Symbol.for("openclaw.voice-consult.operator"));
