import { ok } from "@openclaw/normalization-core/result";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { invalidSessionRequest } from "../session-request-error.js";
import {
  resolveGatewaySessionStoreTargetInWorker,
  resolveGatewaySessionStoreTargetsInWorker,
} from "../session-utils-store-worker.js";
import type { ExecuteSessionPatchMutationsParams } from "./sessions-patch-types.js";

export async function discoverSessionPatchTargets(
  cfg: OpenClawConfig,
  {
    targets,
    deferredSelfSnooze,
  }: Pick<ExecuteSessionPatchMutationsParams, "targets" | "deferredSelfSnooze">,
) {
  const candidates = targets.map((input) => {
    const key = input.key.trim();
    const requestedAgent = resolveRequestedSessionAgentId(cfg, key, input.agentId);
    return { input, key, requestedAgent };
  });
  const validIndexes: number[] = [];
  const validRequests: Array<{ key: string; agentId?: string }> = [];
  for (const [index, candidate] of candidates.entries()) {
    if (candidate.requestedAgent.ok) {
      validIndexes.push(index);
      validRequests.push({ key: candidate.key, agentId: candidate.requestedAgent.agentId });
    }
  }
  const resolvedByIndex = new Map<
    number,
    Awaited<ReturnType<typeof resolveGatewaySessionStoreTargetInWorker>>
  >();
  if (validRequests.length === 1) {
    const onlyIndex = validIndexes[0]!;
    const only = validRequests[0]!;
    resolvedByIndex.set(
      onlyIndex,
      await resolveGatewaySessionStoreTargetInWorker({
        cfg,
        key: only.key,
        agentId: only.agentId,
        pointRead: true,
        reuseAdmittedStore: true,
      }),
    );
  } else if (validRequests.length > 1) {
    const batch = await resolveGatewaySessionStoreTargetsInWorker({
      cfg,
      targets: validRequests,
    });
    for (const [offset, index] of validIndexes.entries()) {
      resolvedByIndex.set(index, batch[offset]!);
    }
  }
  const prepared = candidates.map((candidate, index) => ({
    input: candidate.input,
    key: candidate.key,
    requestedAgent: candidate.requestedAgent,
    resolved: resolvedByIndex.get(index),
  }));
  const logicalTargets = new Set<string>();
  for (const { key, resolved } of prepared) {
    if (!resolved) {
      continue;
    }
    if (
      deferredSelfSnooze &&
      (deferredSelfSnooze.agentId !== resolved.agentId ||
        deferredSelfSnooze.sessionKey !== resolved.canonicalKey ||
        deferredSelfSnooze.storePath !== resolved.readSource?.path)
    ) {
      return invalidSessionRequest("The chat selected for self-snooze is unavailable.");
    }
    const logicalId = `${resolved.storePath}\0${resolved.canonicalKey ?? key}`;
    if (logicalTargets.has(logicalId)) {
      return invalidSessionRequest("Duplicate target.");
    }
    logicalTargets.add(logicalId);
  }
  return ok<typeof prepared, never>(prepared);
}
