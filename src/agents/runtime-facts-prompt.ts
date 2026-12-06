/** Compact current-turn snapshots; instructions belong in the stable system prompt. */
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
  /** What a conversation that carries no copy already knows; undefined sends the snapshot. */
  absent?: string;
};
const data = (...headings: string[]): Snapshot => ({ kind: "conversation-data", headings });
// One entry per snapshot; a snapshot's first line is one of its entry's headings.
const SNAPSHOTS: readonly Snapshot[] = [
  data(APPROVED_EXECUTABLES_HEADING),
  data(EXEC_SESSIONS_HEADING),
  data(...SUBAGENT_SNAPSHOT_HEADINGS),
  data(MEDIA_TASKS_HEADING),
  data(TEMPORAL_CONTEXT_HEADING),
  data(WATCHED_SESSIONS_HEADING),
  // No copy means no grant, so only a new grant or a revocation is sent.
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

/**
 * Returns a filter that drops each snapshot identical to the latest copy `sentHistory`, the
 * earlier carriers this request sends, already holds. A snapshot the request does not carry (new
 * session or compacted away) is sent in full, its empty form included,
 * unless its entry says what the missing copy means.
 */
export function omitCarriedSnapshots(
  sentHistory: readonly unknown[],
): (fragments: readonly RuntimeContextFragment[]) => RuntimeContextFragment[] {
  const sent = new Map<number, string>();
  for (const message of sentHistory.toReversed()) {
    // Shipped turn-scoped system updates can be cleared by later user-role input.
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
  return (fragments) =>
    fragments.filter((fragment) => {
      const slot = snapshotSlot(fragment);
      return slot < 0 || (sent.get(slot) ?? SNAPSHOTS[slot]!.absent) !== fragment.text;
    });
}

/** Builds this turn's state snapshots; the caller drops copies the request already carries. */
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
