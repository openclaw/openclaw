import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PersistedUserTurnMessage } from "../sessions/user-turn-input.types.js";
import { buildTemporalContextText, TEMPORAL_CONTEXT_HEADING } from "./date-time.js";
import {
  getOpenClawSystemUpdateKind,
  readRuntimeContextFragments,
  type RuntimeContextFragment,
} from "./internal-runtime-context.js";
import {
  buildMediaTaskRuntimeContext,
  MEDIA_TASKS_HEADING,
} from "./media-generation-task-status.js";
import type { AgentRunSessionTarget } from "./run-session-target.types.js";
import {
  APPROVED_EXECUTABLES_HEADING,
  buildExecutionHostRuntimeFacts,
  EXEC_SESSIONS_HEADING,
  type ExecutionHostRuntimeFactsParams,
} from "./runtime-execution-facts.js";
import {
  buildActiveSubagentRuntimeContext,
  SUBAGENT_SNAPSHOT_HEADINGS,
} from "./subagents/registry/subagent-active-context.js";
import { NO_RUN_GRANTED_TOOLS, RUN_GRANTED_TOOLS_HEADING } from "./tool-search-directory.js";
import { WATCHED_SESSIONS_HEADING } from "./watched-sessions-prompt.js";

type Snapshot = {
  kind: RuntimeContextFragment["kind"];
  headings: readonly string[];
  absent?: string;
};
const data = (...headings: string[]): Snapshot => ({ kind: "conversation-data", headings });
const SNAPSHOTS: readonly Snapshot[] = [
  data(APPROVED_EXECUTABLES_HEADING),
  data(EXEC_SESSIONS_HEADING),
  data(...SUBAGENT_SNAPSHOT_HEADINGS),
  data(MEDIA_TASKS_HEADING),
  data(TEMPORAL_CONTEXT_HEADING),
  data(WATCHED_SESSIONS_HEADING),
  {
    kind: "runtime-instruction",
    headings: [RUN_GRANTED_TOOLS_HEADING],
    absent: NO_RUN_GRANTED_TOOLS,
  },
];

function snapshotSlot({ kind, text }: RuntimeContextFragment): number {
  const heading = text.split("\n", 1)[0]!;
  return SNAPSHOTS.findIndex(
    (snapshot) => snapshot.kind === kind && snapshot.headings.includes(heading),
  );
}

export function omitCarriedSnapshots(sentHistory: readonly unknown[]) {
  const sent = new Map<number, string>();
  for (const message of sentHistory.toReversed()) {
    if (
      getOpenClawSystemUpdateKind(message) === "runtime-context" &&
      asOptionalRecord(asOptionalRecord(message)?.details)?.turnScoped === true
    ) {
      continue;
    }
    for (const fragment of readRuntimeContextFragments(message)) {
      const slot = snapshotSlot(fragment);
      if (slot >= 0 && !sent.has(slot)) {
        sent.set(slot, fragment.text);
      }
    }
  }
  return (fragments: readonly RuntimeContextFragment[], options?: { retireMissing?: boolean }) => {
    const changes = fragments.filter((fragment) => {
      const slot = snapshotSlot(fragment);
      return slot < 0 || (sent.get(slot) ?? SNAPSHOTS[slot]!.absent) !== fragment.text;
    });
    if (options?.retireMissing) {
      for (const [slot, previous] of sent) {
        const snapshot = SNAPSHOTS[slot];
        if (
          snapshot?.absent &&
          previous !== snapshot.absent &&
          !fragments.some((fragment) => snapshotSlot(fragment) === slot)
        ) {
          changes.push({ kind: snapshot.kind, text: snapshot.absent });
        }
      }
    }
    return changes;
  };
}

export async function buildRuntimeFactsContext(
  params: Omit<ExecutionHostRuntimeFactsParams, "includeEmptySnapshots"> & {
    cfg: OpenClawConfig;
    executionHost?: boolean;
    userMessage?: PersistedUserTurnMessage;
    sessionTarget?: AgentRunSessionTarget;
    runId?: string;
  },
): Promise<RuntimeContextFragment[]> {
  const facts =
    params.executionHost === false
      ? []
      : await buildExecutionHostRuntimeFacts({ ...params, includeEmptySnapshots: true });
  const canSpawn = params.capabilityToolNames.has("sessions_spawn");
  const subagentContext = await buildActiveSubagentRuntimeContext({
    cfg: params.cfg,
    controllerSessionKey: params.sessionKey,
    controllerAgentId: params.agentId,
    runId: params.runId,
    includeSpawnContext: canSpawn,
  });
  if (subagentContext || canSpawn) {
    facts.push({
      kind: "conversation-data",
      text: subagentContext ?? `${SUBAGENT_SNAPSHOT_HEADINGS[0]}\nnone`,
    });
  }
  const media = await buildMediaTaskRuntimeContext({ ...params, includeEmptySnapshots: true });
  if (media) {
    facts.push({ kind: "conversation-data", text: media });
  }
  facts.push({
    kind: "conversation-data",
    text: buildTemporalContextText({
      userMessage: params.userMessage,
      configuredTimezone: params.cfg.agents?.defaults?.userTimezone,
      sessionStatusAvailable: params.capabilityToolNames.has("session_status"),
    }),
  });
  return facts;
}
