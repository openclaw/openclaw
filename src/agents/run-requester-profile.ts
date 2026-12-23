import type { InputProvenance } from "../sessions/input-provenance.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

type RequesterRunFacts = {
  spawnedBy?: string | null;
  trigger?: string;
  controlOperation?: unknown;
  scheduledToolPolicy?: unknown;
  inputProvenance?: InputProvenance;
};

export function isPersonStartedRun(run: RequesterRunFacts): boolean {
  return !(
    run.spawnedBy ||
    run.trigger === "memory" ||
    run.controlOperation ||
    run.scheduledToolPolicy ||
    (run.inputProvenance && run.inputProvenance.kind !== "external_user")
  );
}

export function resolveRunRequesterProfileId(
  run: RequesterRunFacts & { requesterProfileId?: string },
): string | undefined {
  return isPersonStartedRun(run) ? run.requesterProfileId : undefined;
}

export function readRunRequesterProfileId(run: { sessionKey?: string }): string | undefined {
  const caller = getGatewayToolCallerIdentity();
  return caller?.sessionKey === run.sessionKey ? caller?.requesterProfileId : undefined;
}
