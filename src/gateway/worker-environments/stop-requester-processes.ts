import { captureSessionEntryView } from "../../config/sessions/session-entry-view.js";
import { sameSessionTranscriptStorePath } from "../../config/sessions/transcript-store-identity.js";
import type {
  ExecRequestWorkerTarget,
  OperatorStartedWorkSelector,
  SessionWriteStartFacts,
} from "../../infra/exec-request-context.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { prepareChatAbortSessionSnapshot } from "../server-methods/chat-aborted-partial.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { matchesWorkerPlacementTarget } from "./placement-target.js";

/** The existing placement and node process owners retain source facts after a turn ends. */
export async function stopWorkerProcessesStartedBy(
  context: GatewayRequestContext,
  selected: (OperatorStartedWorkSelector | { targets: readonly ExecRequestWorkerTarget[] }) & {
    session?: ChatRef & { sessionId: string };
    lostWorkerWriteAccess?: (facts: SessionWriteStartFacts) => boolean;
  },
): Promise<{ unconfirmed: boolean; workerIds: string[] }> {
  const placements = context.workerSessionPlacementService;
  const environments = context.workerEnvironmentService;
  if (
    !placements?.listAsync ||
    !placements.prepareRuntimeRefresh ||
    !environments?.observeProcesses
  ) {
    return {
      unconfirmed:
        "targets" in selected ? selected.targets.length > 0 : Boolean(placements?.listAsync),
      workerIds: [],
    };
  }
  if ("targets" in selected) {
    const targets = selected.targets;
    const workerIds = new Set<string>();
    let unconfirmed = false;
    for (const target of targets) {
      try {
        if (!target.requester || !target.runId) {
          throw new Error("Exact worker requester is unavailable");
        }
        const refresh = await placements.prepareRuntimeRefresh(target.placement.sessionId);
        try {
          refresh.assertCurrent();
          const owner = refresh.placement;
          if (
            !owner ||
            owner.state !== "active" ||
            owner.executionMode !== "worker-turn" ||
            !matchesWorkerPlacementTarget(owner, target.placement)
          ) {
            throw new Error("Exact worker placement changed");
          }
          await environments.observeProcesses(
            {
              environmentId: owner.environmentId,
              ownerEpoch: owner.activeOwnerEpoch,
              sessionId: owner.sessionId,
              placementGeneration: owner.generation,
              operation: {
                action: "stop-requester",
                requester: target.requester.gatewayAccessGrant
                  ? { gatewayAccessGrant: target.requester.gatewayAccessGrant }
                  : { profileId: target.requester.profileId },
                runId: target.runId,
              },
            },
            refresh.assertCurrent,
          );
        } finally {
          refresh.release();
        }
      } catch (error) {
        unconfirmed = true;
        const environmentId = target.placement.environmentId;
        if (environmentId) {
          workerIds.add(environments.get?.(environmentId)?.nodeDeviceId ?? environmentId);
        }
        context.logGateway.warn(`Exact worker termination is unconfirmed: ${String(error)}`);
      }
    }
    return { unconfirmed, workerIds: [...workerIds] };
  }
  const requester = selected.gatewayAccessGrant
    ? { gatewayAccessGrant: selected.gatewayAccessGrant }
    : { profileId: selected.profileId };
  const workerIds = new Set<string>();
  let unconfirmed = false;
  for (const candidate of await placements.listAsync()) {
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
      }
      context.logGateway.warn(
        `Background-command termination${workerId ? ` on worker ${workerId}` : ""} is unconfirmed: ${String(error)}`,
      );
    }
  }
  return { unconfirmed, workerIds: [...workerIds] };
}
