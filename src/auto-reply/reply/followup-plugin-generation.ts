import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentId,
} from "../../agents/agent-scope-config.js";
import {
  getPreparedModelRuntimePluginGeneration,
  scopePreparedModelRuntimeLease,
} from "../../agents/prepared-model-runtime-generation-scope.js";
import {
  getRuntimeConfigSnapshot,
  selectLiveRuntimeConfig,
} from "../../config/runtime-snapshot.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { resolveFollowupAbortSignal, type FollowupRun } from "./queue.js";

/**
 * Queued input drains outside the reply scope that admitted it, so it inherits no plugin
 * generation: a Claude CLI turn then loses its model aliases and rewrites the prompt cache.
 * Admit the current generation before the turn's own admission, as reply dispatch does
 * (get-reply-run.ts), so admission reads its live config, send policy and tool authority
 * inside the same publication its plugins come from. Scoped configs (a reply configOverride, or
 * no Gateway runtime) run unbound, as their visible turns do. A failed admission never runs
 * unbound and never retries in place: it fails before any model work, as a visible turn does.
 */
export async function runFollowupInPluginGeneration(
  queued: FollowupRun,
  run: () => Promise<void>,
): Promise<void> {
  const live = getRuntimeConfigSnapshot();
  const admissionConfig =
    queued.readAdmissionConfig?.() ?? selectLiveRuntimeConfig(queued.run.config);
  if (!live || admissionConfig !== live || getPreparedModelRuntimePluginGeneration()) {
    return await run();
  }
  const agentId = resolveSessionAgentId({
    sessionKey: queued.run.sessionKey,
    config: live,
    agentId: queued.run.agentId,
  });
  const claim = queued.controllerClaim ?? queued.controllerInput?.claim;
  const sourceSignal = resolveFollowupAbortSignal(queued);
  const claimSignal = claim?.abortController.signal;
  const signal =
    sourceSignal && claimSignal
      ? AbortSignal.any([sourceSignal, claimSignal])
      : (sourceSignal ?? claimSignal);
  let lease;
  try {
    if (signal?.aborted) {
      throw signal.reason;
    }
    const { acquireAgentRunPreparedModelRuntime } =
      await import("../../agents/prepared-model-runtime.js");
    // With no generation in scope, acquisition re-admits once itself after a reload supersedes it.
    lease = scopePreparedModelRuntimeLease(
      await acquireAgentRunPreparedModelRuntime(
        {
          config: live,
          agentId,
          agentDir: resolveAgentDir(live, agentId),
          allowGatewaySubagentBinding: true,
          // Inventory is agent-owned; the turn keeps its own execution workspace.
          workspaceDir: resolveAgentWorkspaceDir(live, agentId),
          preserveWorkspaceDirOnRefresh: false,
        },
        { catalogMode: "static", abortSignal: signal },
      ),
    );
  } catch (error) {
    if (signal?.aborted) {
      // Cancelled input settles through the runner's own abort path, never a model call.
      return await run();
    }
    // Nothing ran: fail like a visible turn whose runtime cannot be admitted. The drain then
    // hands lifecycle-backed input back to ingress replay instead of retrying it in place.
    throw error;
  }
  await using scoped = lease;
  await scoped.run(() => withPluginRuntimeGenerationScope(scoped.snapshot, run));
}
