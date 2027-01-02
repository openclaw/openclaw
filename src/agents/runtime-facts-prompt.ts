import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getUpdateSchedule } from "../infra/update-status-state.js";
import { isSecretEgressProxyActive } from "../secrets/egress-proxy/registry.js";
import type { PersistedUserTurnMessage } from "../sessions/user-turn-input.types.js";
import type { ExecElevatedDefaults } from "./bash-tools.exec-types.js";
import { buildTemporalContextText, TEMPORAL_CONTEXT_HEADING } from "./date-time.js";
import type { ResolveExecDefaultsParams } from "./exec-defaults.js";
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
  PENDING_RESULTS_HEADING,
  SUBAGENT_SNAPSHOT_HEADINGS,
} from "./subagents/registry/subagent-active-context.js";
import { TURN_ENVIRONMENT_HEADING } from "./system-prompt-runtime.js";
import { NO_RUN_GRANTED_TOOLS, RUN_GRANTED_TOOLS_HEADING } from "./tool-search-directory.js";
import { WATCHED_SESSIONS_HEADING } from "./watched-sessions-prompt.js";

export type TurnFactsParams = Omit<ExecutionHostRuntimeFactsParams, "includeEmptySnapshots"> &
  ResolveExecDefaultsParams & { bashElevated?: ExecElevatedDefaults };

export async function pendingUpdateExecHint(params: TurnFactsParams): Promise<string | undefined> {
  const campaign = getUpdateSchedule()?.campaign;
  if (!params.sessionKey || !campaign || (campaign.holdUntilMs ?? 0) > Date.now()) {
    return undefined;
  }
  const { capabilityToolNames: tools, bashElevated: elevated } = params;
  const prefix = ["", "gateway_", "sandbox_"].find(
    (p) => tools.has(`${p}exec`) && tools.has(`${p}process`),
  );
  if (prefix === undefined || isSecretEgressProxyActive()) {
    return undefined;
  }
  const { resolveExecElevatedMode } = await import("./bash-tools.exec-target.js");
  const { resolveExecDefaultsAsync } = await import("./exec-defaults.js");
  const exec = await resolveExecDefaultsAsync({
    ...params,
    elevatedRequested: resolveExecElevatedMode({ elevated }, undefined) !== "off",
  });
  if (exec.effectiveHost !== "gateway") {
    return undefined;
  }
  const { canStartDurableExecProcess } = await import("./bash-process-durable.js");
  return (await canStartDurableExecProcess(params))
    ? `A Gateway update restart is pending. For this turn only: for unattended non-PTY \`${prefix}exec\` work over 2 minutes that needs no input and may keep running if this request is stopped, use \`background: true\` with \`timeoutSeconds\` so it survives the restart.`
    : undefined;
}

const REMINDER_OFFERS_HEADING = "## Reminder offers";
export const REMINDER_OFFERS_OFF = `${REMINDER_OFFERS_HEADING}\nOff: don't make the one-time reminder offer now. Reminders the user asks for and offers to automate repeated requests are unaffected.`;
export const REMINDER_OFFERS_ON = `${REMINDER_OFFERS_HEADING}\nOn: when the user's own trip, deadline or price goal comes up, offer reminders once in one multiSelect \`ask_user\`, unless the user doesn't want them; save only those chosen.`;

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
  data(PENDING_RESULTS_HEADING),
  data(MEDIA_TASKS_HEADING),
  data(TEMPORAL_CONTEXT_HEADING),
  data(WATCHED_SESSIONS_HEADING),
  {
    kind: "runtime-instruction",
    headings: [RUN_GRANTED_TOOLS_HEADING],
    absent: NO_RUN_GRANTED_TOOLS,
  },
  { kind: "runtime-instruction", headings: [TURN_ENVIRONMENT_HEADING] },
  { kind: "runtime-instruction", headings: [REMINDER_OFFERS_HEADING], absent: REMINDER_OFFERS_OFF },
];

const EMBEDDED_RESULTS = new RegExp(`\\n\\n(?=${PENDING_RESULTS_HEADING}\\n)`);

function snapshotSlot({ kind, text }: RuntimeContextFragment): number {
  const heading = text.split("\n", 1)[0]!;
  return SNAPSHOTS.findIndex(
    (snapshot) => snapshot.kind === kind && snapshot.headings.includes(heading),
  );
}

export function omitCarriedSnapshots(
  sentHistory: readonly unknown[],
): (fragments: readonly RuntimeContextFragment[]) => RuntimeContextFragment[] {
  const sent = new Map<number, string>();
  for (const message of sentHistory.toReversed()) {
    if (
      getOpenClawSystemUpdateKind(message) === "runtime-context" &&
      asOptionalRecord(asOptionalRecord(message)?.details)?.turnScoped === true
    ) {
      continue;
    }
    for (const fragment of readRuntimeContextFragments(message)) {
      if (snapshotSlot(fragment) < 0) {
        continue;
      }
      for (const text of fragment.text.split(EMBEDDED_RESULTS)) {
        const slot = snapshotSlot({ kind: fragment.kind, text });
        if (slot >= 0 && !sent.has(slot)) {
          sent.set(slot, text);
        }
      }
    }
  }
  return (fragments) =>
    fragments.filter((fragment) => {
      const slot = snapshotSlot(fragment);
      return slot < 0 || (sent.get(slot) ?? SNAPSHOTS[slot]!.absent) !== fragment.text;
    });
}

export async function buildRuntimeFactsContext(
  params: TurnFactsParams & {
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
  const hint = params.executionHost === false ? undefined : await pendingUpdateExecHint(params);
  if (hint) {
    facts.push({ kind: "runtime-instruction", text: hint });
  }
  const canSpawn = params.capabilityToolNames.has("sessions_spawn");
  const subagentContext = await buildActiveSubagentRuntimeContext({
    cfg: params.cfg,
    controllerSessionKey: params.sessionKey,
    controllerAgentId: params.agentId,
    runId: params.runId,
    includeSpawnContext: canSpawn,
  });
  for (const [text, heading] of [
    [subagentContext?.lists, SUBAGENT_SNAPSHOT_HEADINGS[0]],
    [subagentContext?.results, PENDING_RESULTS_HEADING],
  ]) {
    if (text || canSpawn) {
      facts.push({ kind: "conversation-data", text: text ?? `${heading}\nnone` });
    }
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
