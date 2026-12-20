import { resolveSubagentLabel } from "../../../auto-reply/reply/subagents-utils.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import {
  execRequestMatches,
  type ExecRequestIdentity,
  type ExecRequestOwner,
} from "../../../infra/exec-request-context.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { isSystemEventStoreCurrent } from "../../../infra/system-event-ownership.js";
import {
  isSubagentSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../../routing/session-key.js";
import { resolveSessionAgentId } from "../../agent-scope.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import {
  resolveInternalSessionKey,
  resolveMainSessionAlias,
} from "../../tools/sessions-helpers.js";
import { resolveStoredSubagentCapabilities } from "../spawn/subagent-capabilities.js";
import type { SessionCapabilityLookup } from "../spawn/subagent-session-store.js";
import {
  matchesSubagentChildSessionOwner,
  resolveSubagentChildAgentId,
} from "./subagent-child-owner-match.js";
import type { ResolvedSubagentController } from "./subagent-control.types.js";
import {
  readSubagentExecRequestController,
  type SubagentExecRequestController,
  type SubagentRequestSessionOrigin,
} from "./subagent-exec-request-ownership.js";
import { observeSubagentExecution } from "./subagent-execution-observation.js";
import { captureSubagentListReadContext, type SubagentListReadContext } from "./subagent-list.js";
import { captureSubagentRetainedWork } from "./subagent-registry-execution-cleanup.js";
import {
  getCurrentSubagentRunOwner,
  getSubagentRunsForRequesterSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
import {
  buildSubagentRunReadIndexFromRuns,
  buildLatestSubagentRunReadIndexFromRuns,
  type LatestSubagentRunReadIndex,
  listRunsForControllerFromRuns,
} from "./subagent-registry-queries.js";
import { withSubagentSessionListRead } from "./subagent-registry-read-index.js";
import {
  getLatestLiveSubagentRunByChildSessionKey,
  listSubagentRunsForRequester,
} from "./subagent-registry-read.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import { getSubagentControlRunsSnapshotForRead } from "./subagent-registry-state.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isRequesterSettleWakeForRun } from "./subagent-requester-settle-identity.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  isSameSubagentRun,
  isSameSubagentRunOwner,
  getSubagentRunRuntimeKey,
  latestSubagentRun,
} from "./subagent-run-generation.js";

export const DEFAULT_RECENT_MINUTES = 30;
export const MAX_RECENT_MINUTES = 24 * 60;

export async function prepareSessionSubagentKillSelection(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  assertCurrent?: () => void;
}) {
  const controller = { controllerSessionKey: params.sessionKey, controllerAgentId: params.agentId };
  const ownsRoot = (entry: SubagentRunRecord) =>
    !ensureSubagentControllerOwnsRun({ cfg: params.cfg, controller, entry }) ||
    (entry.requesterSessionKey === params.sessionKey &&
      resolveSubagentRequesterAgentId(params.cfg, entry) === params.agentId);
  const runs = new Map(
    [
      ...listSubagentRunsForRequester(params.sessionKey, { requesterAgentId: params.agentId }),
      ...listRunsForControllerFromRuns(subagentRuns, params.sessionKey, params.agentId),
    ].map((entry) => [entry.runId, entry]),
  );
  const preparationErrors: string[] = [];
  const hasRetainedWork = captureSubagentRetainedWork();
  for (const entry of runs.values()) {
    if (
      entry.execution.suppressSessionEffects !== true &&
      ownsRoot(entry) &&
      !hasRetainedWork(entry)
    ) {
      runs.delete(entry.runId);
    }
  }
  for (const entry of runs.values()) {
    if (
      entry.execution.status !== "terminal" ||
      entry.execution.suppressSessionEffects !== true ||
      isSubagentPausedByYield(entry) ||
      !ownsRoot(entry)
    ) {
      continue;
    }
    const assertCurrent = () => {
      params.assertCurrent?.();
      const current = getCurrentSubagentRunOwner(subagentRuns, entry);
      if (
        !current ||
        !ownsRoot(current) ||
        current.execution.status !== "terminal" ||
        current.execution.suppressSessionEffects !== true ||
        isSubagentPausedByYield(current)
      ) {
        throw new Error("Subagent completion changed during session cleanup; retry.");
      }
    };
    try {
      const { retireSubagentObligations } = await import("./subagent-registry.js");
      assertCurrent();
      await retireSubagentObligations(entry, assertCurrent, { requesterNotified: true });
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        throw error;
      }
      preparationErrors.push(`${resolveSubagentLabel(entry)}: ${formatErrorMessage(error)}`);
    }
    runs.delete(entry.runId);
  }
  return {
    cfg: params.cfg,
    assertCurrent: params.assertCurrent,
    runs: runs.values(),
    ownsRoot,
    suppressTaskDelivery: true,
    preparationErrors,
  };
}

export function resolveSubagentControllerIdentity(params: {
  cfg: OpenClawConfig;
  agentSessionKey?: string;
  agentId?: string;
}): Omit<ResolvedSubagentController, "controlScope"> & { controllerAgentId: string } {
  const { alias } = resolveMainSessionAlias(params.cfg);
  const callerRaw = params.agentSessionKey?.trim() || alias;
  const callerSessionKey = resolveInternalSessionKey({ key: callerRaw, alias });
  const controllerAgentId = resolveSessionAgentId({
    config: params.cfg,
    sessionKey: callerSessionKey,
    agentId: params.agentId,
  });
  return {
    controllerSessionKey: callerSessionKey,
    controllerAgentId,
    callerSessionKey,
    callerIsSubagent: isSubagentSessionKey(callerSessionKey),
  };
}

export function resolveSubagentController(params: {
  cfg: OpenClawConfig;
  agentSessionKey?: string;
  agentId?: string;
  capabilityStore?: SessionCapabilityLookup;
}): ResolvedSubagentController & { controllerAgentId: string } {
  const identity = resolveSubagentControllerIdentity(params);
  if (!identity.callerIsSubagent) {
    return { ...identity, controlScope: "children" };
  }
  const capabilities = resolveStoredSubagentCapabilities(identity.callerSessionKey, {
    cfg: params.cfg,
    agentId: identity.controllerAgentId,
    store: params.capabilityStore,
  });
  return {
    ...identity,
    controlScope: capabilities.controlScope,
  };
}

export type ExecRequestSubagentSelection = {
  runs: SubagentRunRecord[];
  exactRunSelection?: boolean;
  ownsRoot: (entry: SubagentRunRecord) => boolean;
  selectPublishedRoot?: (entry: SubagentRunRecord) => boolean;
  sessionGeneration?: SubagentRequestSessionOrigin["target"];
  prepare?: () => Promise<void>;
};

export function captureExecRequestSubagentSelection(params: {
  cfg: OpenClawConfig;
  controller: ResolvedSubagentController;
  requesterTurnRunId?: string;
  owners: readonly ExecRequestOwner[];
  acceptsRequest?: (identity: Readonly<ExecRequestIdentity>) => boolean;
  sessionOrigin?: SubagentRequestSessionOrigin;
  candidateOrigin?: {
    target: Pick<SubagentRequestSessionOrigin["target"], "sessionKey" | "agentId">;
    acceptsRequest: SubagentRequestSessionOrigin["acceptsRequest"];
  };
}): ExecRequestSubagentSelection {
  const { cfg, controller: admittedController, owners, requesterTurnRunId } = params;
  const origin =
    requesterTurnRunId === undefined ? (params.sessionOrigin ?? params.candidateOrigin) : undefined;
  if (
    origin &&
    (origin.target.sessionKey !== admittedController.controllerSessionKey ||
      origin.target.agentId !== admittedController.controllerAgentId)
  ) {
    throw new Error("Native Stop origin does not match its admitted controller.");
  }
  const lookup = subagentRuns.readLookup;
  const controlled = lookup
    .selectControllers(new Set([admittedController.controllerSessionKey.trim()]))
    .map((id) => subagentRuns.get(id)!)
    .filter(
      (entry) => !ensureSubagentControllerOwnsRun({ cfg, controller: admittedController, entry }),
    );
  const native = lookup.selectExecRequests(owners, origin?.target.sessionKey);
  if (!controlled.length && !native.length && !owners.length) {
    return { runs: [], ownsRoot: () => false };
  }
  const acceptsCapturedOwner = (owner: ExecRequestOwner) => owners.includes(owner);
  const selected = new Map<
    object,
    {
      entry: SubagentRunRecord;
      controller: SubagentExecRequestController;
      acceptsOwner?: (owner: ExecRequestOwner) => boolean;
      matchesRequester?: (entry: SubagentRunRecord) => boolean;
    }
  >();
  const capture = (
    entry: SubagentRunRecord,
    controller: SubagentExecRequestController,
    acceptsOwner?: (owner: ExecRequestOwner) => boolean,
    matchesRequester?: (entry: SubagentRunRecord) => boolean,
  ) => {
    const key = getSubagentRunRuntimeKey(entry);
    const existing = selected.get(key);
    if (existing) {
      if (acceptsOwner && (existing.matchesRequester || params.acceptsRequest)) {
        existing.acceptsOwner = acceptsOwner;
      }
      if (matchesRequester) {
        existing.matchesRequester = matchesRequester;
      }
      return false;
    }
    selected.set(key, { entry, controller, acceptsOwner, matchesRequester });
    return true;
  };
  const selectPublishedRoot = (entry: SubagentRunRecord) => {
    const controller = readSubagentExecRequestController(
      entry,
      (owner) => acceptsCapturedOwner(owner) && (params.acceptsRequest?.(owner.identity) ?? true),
    );
    return controller !== undefined && capture(entry, controller, acceptsCapturedOwner);
  };
  if (requesterTurnRunId && controlled.length) {
    const turnIds = new Set([requesterTurnRunId]);
    for (const owner of owners) {
      for (const turnRunId of owner.turnRunIds) {
        turnIds.add(turnRunId);
      }
    }
    let runsById: Map<string, SubagentRunRecord> | undefined;
    const matchesRequester = (entry: SubagentRunRecord) => {
      const requesterRunId = subagentRuns.resolveRequesterRunId(entry);
      if (requesterRunId !== undefined && turnIds.has(requesterRunId)) {
        return true;
      }
      if (!entry.requesterSettleWake) {
        return false;
      }
      // Retiring a sibling must not change this request's captured wake identity.
      const capturedRunsById = (runsById ??= new Map(
        listSubagentRunsForRequester(admittedController.controllerSessionKey, {
          requesterAgentId: admittedController.controllerAgentId,
        })
          .filter((candidate) =>
            isSameSubagentRun(
              getLatestLiveSubagentRunByChildSessionKey(
                candidate.childSessionKey,
                undefined,
                candidate.childAgentId,
              ),
              candidate,
            ),
          )
          .map((candidate) => [candidate.runId, candidate]),
      ));
      return [...turnIds].some((runId) =>
        isRequesterSettleWakeForRun({
          entry,
          runId,
          requesterSessionKey: admittedController.controllerSessionKey,
          requesterAgentId: admittedController.controllerAgentId,
          runsById: capturedRunsById,
        }),
      );
    };
    for (const entry of controlled) {
      if (matchesRequester(entry)) {
        const requesterRunId = subagentRuns.resolveRequesterRunId(entry);
        capture(entry, admittedController, undefined, (current) => {
          const currentRequester = subagentRuns.resolveRequesterRunId(current);
          return (
            (currentRequester === requesterRunId ||
              (currentRequester !== undefined && turnIds.has(currentRequester))) &&
            matchesRequester(current)
          );
        });
      }
    }
  } else {
    for (const entry of controlled) {
      capture(entry, admittedController);
    }
  }
  let selectedByOrigin = false;
  for (const id of native) {
    const entry = subagentRuns.get(id)!;
    const controller = readSubagentExecRequestController(entry, acceptsCapturedOwner);
    if (controller) {
      capture(entry, controller, acceptsCapturedOwner);
    } else if (origin) {
      let originOwner: ExecRequestOwner | undefined;
      const originController = readSubagentExecRequestController(entry, (owner) => {
        if (execRequestMatches(owner, origin.target) && origin.acceptsRequest(owner.identity)) {
          originOwner = owner;
          return true;
        }
        return false;
      });
      if (originController) {
        selectedByOrigin =
          capture(entry, originController, (owner) => owner === originOwner) || selectedByOrigin;
      }
    }
  }
  return {
    runs: [...selected.values()].map(({ entry }) => entry),
    exactRunSelection: Boolean(requesterTurnRunId),
    selectPublishedRoot: owners.length > 0 ? selectPublishedRoot : undefined,
    sessionGeneration: selectedByOrigin ? params.sessionOrigin?.target : undefined,
    ownsRoot(entry) {
      const captured = selected.get(getSubagentRunRuntimeKey(entry));
      const ownsCommand =
        captured?.acceptsOwner !== undefined &&
        readSubagentExecRequestController(
          entry,
          (owner) =>
            captured.acceptsOwner?.(owner) === true &&
            (params.acceptsRequest?.(owner.identity) ?? true),
        ) !== undefined;
      return Boolean(
        captured &&
        isSameSubagentRunOwner(entry, captured.entry) &&
        (ownsCommand ||
          (captured.matchesRequester
            ? captured.matchesRequester(entry)
            : captured.acceptsOwner === undefined)) &&
        !ensureSubagentControllerOwnsRun({
          cfg: params.cfg,
          controller: captured.controller,
          entry,
        }),
      );
    },
  };
}

function resolveRunRequesterAgentId(
  entry: Pick<SubagentRunReadRecord, "requesterSessionKey" | "requesterAgentId">,
  cfg?: OpenClawConfig,
): string | undefined {
  if (entry.requesterAgentId) {
    return entry.requesterAgentId;
  }
  const parsed = parseAgentSessionKey(entry.requesterSessionKey)?.agentId;
  if (parsed || !cfg) {
    return parsed;
  }
  return resolveSubagentRequesterAgentId(cfg, entry);
}

export function isSubagentRunVisibleToSession(
  entry: SubagentRunReadRecord,
  sessionKey: string,
  agentId: string,
  cfg?: OpenClawConfig,
): boolean {
  const controllerKey = entry.controllerSessionKey?.trim();
  const requesterKey = entry.requesterSessionKey.trim();
  const requesterAgentId = resolveRunRequesterAgentId(entry, cfg);
  const controllerAgentId =
    (controllerKey ? parseAgentSessionKey(controllerKey)?.agentId : undefined) ?? requesterAgentId;
  const normalizedAgentId = normalizeAgentId(agentId);
  return (
    (controllerKey === sessionKey && controllerAgentId === normalizedAgentId) ||
    (requesterKey === sessionKey && requesterAgentId === normalizedAgentId)
  );
}

export type ControlledSubagentRunsReadContext = {
  runs: SubagentRunRecord[];
  list: SubagentListReadContext;
  getExecutionObservation(entry: SubagentRunRecord): ReturnType<typeof observeSubagentExecution>;
};

function selectControlledSubagentRunFacts(
  latest: LatestSubagentRunReadIndex<SubagentRunReadRecord>,
  sessionKey: string,
  agentId: string,
  cfg?: OpenClawConfig,
  selectedRunId?: string,
): SubagentRunReadRecord[] {
  return [...latest.runsByChildSessionKey.values()].flatMap((runs) =>
    runs.filter(
      (entry) =>
        isSubagentRunVisibleToSession(entry, sessionKey, agentId, cfg) &&
        (entry.runId === selectedRunId ||
          resolveSubagentChildAgentId(entry) === undefined ||
          latestSubagentRun(runs, (candidate) =>
            matchesSubagentChildSessionOwner(candidate, entry.childSessionKey, entry.childAgentId),
          ) === entry),
    ),
  );
}

export async function buildControlledSubagentRunsReadContext(
  controllerSessionKey: string,
  controllerAgentId?: string,
  cfg?: OpenClawConfig,
  recentMinutes = DEFAULT_RECENT_MINUTES,
): Promise<ControlledSubagentRunsReadContext> {
  const key = controllerSessionKey.trim();
  const agentId = controllerAgentId ?? parseAgentSessionKey(key)?.agentId;
  if (!key || !agentId) {
    return {
      runs: [],
      list: captureSubagentListReadContext(
        [],
        buildSubagentRunReadIndexFromRuns({ runs: new Map() }),
        new Map(),
        recentMinutes,
      ),
      getExecutionObservation: () => ({ state: "unknown" }),
    };
  }

  const select = (latest: LatestSubagentRunReadIndex<SubagentRunReadRecord>) => {
    const visible = selectControlledSubagentRunFacts(latest, key, agentId, cfg);
    return {
      runIds: visible.map((entry) => entry.runId),
      sessionKeys: visible
        .filter((entry) => isSubagentPausedByYield(entry))
        .map((entry) => entry.childSessionKey),
    };
  };
  return withSubagentSessionListRead([key], select, (selection, snapshot, readIndex) => {
    const visibleIds = new Set(selection.runIds);
    const runs = [...snapshot.values()].filter((entry) => visibleIds.has(entry.runId));
    const list = captureSubagentListReadContext(runs, readIndex(), snapshot, recentMinutes);
    return {
      runs: list.view.latest,
      list,
      getExecutionObservation: (entry: SubagentRunRecord) =>
        observeSubagentExecution(entry, getSubagentRunsForRequesterSession(entry.childSessionKey)),
    };
  });
}

export function listControlledSubagentRunFacts(
  controllerSessionKey: string,
  controllerAgentId: string | undefined,
  cfg: OpenClawConfig,
  selectedRunId?: string,
): SubagentRunReadRecord[] {
  if (!controllerAgentId) {
    return [];
  }
  return selectControlledSubagentRunFacts(
    buildLatestSubagentRunReadIndexFromRuns(
      getSubagentControlRunsSnapshotForRead(controllerSessionKey),
    ),
    controllerSessionKey,
    controllerAgentId,
    cfg,
    selectedRunId,
  );
}

export function ensureSubagentControllerOwnsRun(params: {
  cfg: OpenClawConfig;
  controller: Pick<ResolvedSubagentController, "controllerSessionKey" | "controllerAgentId">;
  entry: SubagentRunReadRecord;
}) {
  const controllerKey = params.entry.controllerSessionKey?.trim();
  const owner = controllerKey || params.entry.requesterSessionKey;
  const ownerStorePath = controllerKey
    ? params.entry.controllerStorePath
    : params.entry.requesterStorePath;
  const ownerAgentId =
    parseAgentSessionKey(owner)?.agentId ?? resolveRunRequesterAgentId(params.entry, params.cfg);
  const controllerAgentId =
    params.controller.controllerAgentId ??
    parseAgentSessionKey(params.controller.controllerSessionKey)?.agentId;
  if (
    owner === params.controller.controllerSessionKey &&
    ownerAgentId === controllerAgentId &&
    (ownerStorePath === undefined || isSystemEventStoreCurrent(owner, ownerStorePath, ownerAgentId))
  ) {
    return undefined;
  }
  return "Subagents can only control runs spawned from their own session.";
}

export function getLatestOwnedSubagentRun(
  childSessionKey: string,
  agentId: string | undefined,
  _cfg: OpenClawConfig,
): SubagentRunRecord | undefined {
  const key = childSessionKey.trim();
  return getLatestLiveSubagentRunByChildSessionKey(key, undefined, agentId) ?? undefined;
}

export function isCurrentSubagentRun(entry: SubagentRunRecord, cfg: OpenClawConfig): boolean {
  return isSameSubagentRunOwner(
    getLatestOwnedSubagentRun(entry.childSessionKey, resolveSubagentChildAgentId(entry), cfg),
    entry,
  );
}
