import { captureSessionEntryView } from "../../config/sessions/session-entry-view.js";
import { sameSessionTranscriptStorePath } from "../../config/sessions/transcript-store-identity.js";
import type {
  OperatorStartedWorkSelector,
  SessionWriteStartFacts,
} from "../../infra/exec-request-context.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import type { ScheduleLineage } from "../openclaw-id/schedule-lineage.js";
import { prepareChatAbortSessionSnapshot } from "../server-methods/chat-aborted-partial.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { matchesWorkerPlacementTarget } from "./placement-target.js";

export type AccessLossSelector =
  | OperatorStartedWorkSelector
  | { openclawIdLineage: ScheduleLineage };

export type RunningWorkerProcess = { workerId: string; processId: string };

export async function stopWorkerProcessesStartedBy(
  context: GatewayRequestContext,
  selected: AccessLossSelector & {
    session?: ChatRef & { sessionId: string };
    lostWorkerWriteAccess?: (facts: SessionWriteStartFacts) => boolean;
  },
): Promise<{
  unconfirmed: boolean;
  workerIds: string[];
  runningProcesses?: RunningWorkerProcess[];
}> {
  if ("openclawIdLineage" in selected && "v" in selected.openclawIdLineage) {
    // Workers don't record it, so nothing here is known to belong to it.
    return { unconfirmed: false, workerIds: [] };
  }
  const placements = context.workerSessionPlacementService;
  const environments = context.workerEnvironmentService;
  if (
    !placements?.listAsync ||
    !placements.prepareRuntimeRefresh ||
    !environments?.observeProcesses
  ) {
    return { unconfirmed: Boolean(placements?.listAsync), workerIds: [] };
  }
  const workerIds = new Set<string>();
  const runningProcesses: RunningWorkerProcess[] = [];
  let unconfirmed = false;
  for (const candidate of await placements.listAsync()) {
    const processIds: string[] = [];
    try {
      const target = selected.session;
      if (
        candidate.state !== "active" ||
        candidate.executionMode !== "worker-turn" ||
        (target &&
          (candidate.agentId !== target.agentId ||
            candidate.sessionKey !== target.sessionKey ||
            !captureSessionEntryView(target, ["sessionId"]).matches(candidate)))
      ) {
        continue;
      }
      if (target) {
        const snapshot = await prepareChatAbortSessionSnapshot({
          cfg: context.getRuntimeConfig(),
          key: candidate.sessionKey,
          agentId: candidate.agentId,
        });
        if (
          !snapshot.ok ||
          !captureSessionEntryView(target, ["sessionId"]).matches(snapshot.value.entry) ||
          !sameSessionTranscriptStorePath(snapshot.value.readSource?.path, target.storePath)
        ) {
          continue;
        }
      }
      const refresh = await placements.prepareRuntimeRefresh(candidate.sessionId);
      try {
        refresh.assertCurrent();
        const owner = refresh.placement;
        if (
          !owner ||
          owner.state !== "active" ||
          owner.executionMode !== "worker-turn" ||
          !matchesWorkerPlacementTarget(owner, candidate)
        ) {
          continue;
        }
        const binding = {
          environmentId: owner.environmentId,
          ownerEpoch: owner.activeOwnerEpoch,
          sessionId: owner.sessionId,
          placementGeneration: owner.generation,
        };
        if ("openclawIdLineage" in selected) {
          const retained = await environments.observeProcesses(
            { ...binding, operation: { action: "list" } },
            refresh.assertCurrent,
          );
          if ("processes" in retained) {
            for (const process of retained.processes) {
              if (process.status === "running") {
                processIds.push(process.processId);
              }
            }
          }
          if (!("processes" in retained) || retained.truncated || processIds.length) {
            throw new Error(
              "Legacy worker processes lack OpenClaw ID lineage; stop them before upgrading.",
            );
          }
          continue;
        }
        const requester = selected.gatewayAccessGrant
          ? { gatewayAccessGrant: selected.gatewayAccessGrant }
          : { profileId: selected.profileId };
        if (selected.lostWorkerWriteAccess) {
          const retained = await environments.observeProcesses(
            { ...binding, operation: { action: "list-requesters", requester } },
            refresh.assertCurrent,
          );
          if (!("requesters" in retained)) {
            throw new Error("Worker did not return retained requesters");
          }
          for (const source of retained.requesters) {
            if (!source.requester.sessionWrite) {
              throw new Error("Worker requester lacks its original admission facts");
            }
            if (selected.lostWorkerWriteAccess(source.requester.sessionWrite)) {
              await environments.observeProcesses(
                {
                  ...binding,
                  operation: { action: "stop-requester", requester, runId: source.runId },
                },
                refresh.assertCurrent,
              );
            }
          }
        } else {
          await environments.observeProcesses(
            { ...binding, operation: { action: "stop-requester", requester } },
            refresh.assertCurrent,
          );
        }
      } finally {
        refresh.release();
      }
    } catch (error) {
      unconfirmed = true;
      const environmentId = candidate.environmentId;
      const workerId = environmentId
        ? (environments.get?.(environmentId)?.nodeDeviceId ?? environmentId)
        : undefined;
      if (workerId) {
        workerIds.add(workerId);
        for (const processId of processIds) {
          runningProcesses.push({ workerId, processId });
        }
      }
      context.logGateway.warn(
        `Background-command termination${workerId ? ` on worker ${workerId}` : ""} is unconfirmed: ${String(error)}`,
      );
    }
  }
  return {
    unconfirmed,
    workerIds: [...workerIds],
    ...(runningProcesses.length ? { runningProcesses } : {}),
  };
}

/** Leaves out workers that can't be reached. */
export async function countWorkerProcesses(
  context: GatewayRequestContext,
  startedBefore: number,
): Promise<number> {
  const placements = context.workerSessionPlacementService;
  const environments = context.workerEnvironmentService;
  const prepare = placements?.prepareRuntimeRefresh?.bind(placements);
  const observe = environments?.observeProcesses?.bind(environments);
  if (!placements?.listAsync || !prepare || !observe) {
    return 0;
  }
  const count = async (sessionId: string) => {
    const refresh = await prepare(sessionId);
    try {
      const owner = refresh.placement;
      if (owner?.state !== "active" || owner.executionMode !== "worker-turn") {
        return 0;
      }
      const retained = await observe(
        {
          environmentId: owner.environmentId,
          ownerEpoch: owner.activeOwnerEpoch,
          sessionId: owner.sessionId,
          placementGeneration: owner.generation,
          operation: { action: "list" },
        },
        refresh.assertCurrent,
      );
      return "processes" in retained
        ? retained.processes.filter(
            (process) => process.status === "running" && process.startedAt < startedBefore,
          ).length
        : 0;
    } finally {
      refresh.release();
    }
  };
  const counts = await Promise.all(
    (await placements.listAsync())
      .filter(({ state, executionMode }) => state === "active" && executionMode === "worker-turn")
      .map(({ sessionId }) => count(sessionId).catch(() => 0)),
  );
  return counts.reduce((total, running) => total + running, 0);
}
