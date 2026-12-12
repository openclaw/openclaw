import type { InboundEventKind } from "../channels/inbound-event/kind.js";
import { CommandLane, SUBAGENT_LANE_PREFIX } from "../process/lanes.js";
import {
  type InputProvenance,
  isHostGeneratedInputProvenance,
  readSessionForkSource,
} from "../sessions/input-provenance.js";
import { isInternalNonDeliveryChannel } from "../utils/message-channel-constants.js";
import type { BootstrapContextRunKind } from "./bootstrap-mode.js";
import type { AgentRunExecutionContext } from "./command/execution-context.types.js";
import type { TrustedSubagentCompletionHandoff } from "./subagents/announce/subagent-announce-handoff.js";

export type EmbeddedRunTrigger = "cron" | "event" | "manual" | "memory" | "overflow" | "user";

export type ModelCallUrgency = "foreground" | "normal" | "background";

export function resolveModelCallUrgency(provenance: {
  trigger?: EmbeddedRunTrigger;
  bootstrapContextRunKind?: BootstrapContextRunKind;
  currentInboundEventKind?: InboundEventKind;
  inputProvenance?: InputProvenance;
  spawnedBy?: string | null;
  trustedInternalHandoff?: boolean | TrustedSubagentCompletionHandoff;
}): ModelCallUrgency {
  const backgroundRunKind = provenance.bootstrapContextRunKind === "cron";
  const backgroundTrigger = provenance.trigger === "cron" || provenance.trigger === "memory";
  const sessionFork = readSessionForkSource(provenance.inputProvenance) !== undefined;
  if (backgroundRunKind || backgroundTrigger || sessionFork) {
    return "background";
  }
  // Delegated runs may retain user provenance; they are not the interactive source turn.
  if (
    provenance.spawnedBy ||
    Boolean(provenance.trustedInternalHandoff) ||
    provenance.inputProvenance?.kind === "inter_session" ||
    provenance.inputProvenance?.kind === "internal_system"
  ) {
    return "normal";
  }
  if (
    provenance.currentInboundEventKind === "user_request" ||
    provenance.inputProvenance?.kind === "external_user" ||
    provenance.trigger === "user"
  ) {
    return "foreground";
  }
  return "normal";
}

export function isInteractiveReplyRun(
  run: AgentRunExecutionContext & { trigger?: EmbeddedRunTrigger; isolatedCompletion?: true },
): boolean {
  return (
    !run.jobId &&
    !run.privateCompletion &&
    !run.isolatedCompletion &&
    run.lane !== CommandLane.Subagent &&
    !run.lane?.startsWith(SUBAGENT_LANE_PREFIX) &&
    run.currentInboundEventKind !== "room_event" &&
    !isInternalNonDeliveryChannel(run.messageChannel ?? run.messageProvider ?? "") &&
    !isHostGeneratedInputProvenance(run.inputProvenance) &&
    (!run.spawnedBy || run.inputProvenance?.kind === "external_user") &&
    (run.trigger
      ? run.trigger === "user" || run.trigger === "manual"
      : run.currentInboundEventKind === "user_request" ||
        run.inputProvenance?.kind === "external_user")
  );
}
