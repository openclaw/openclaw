import { createOperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import { bindAgentToolExecutionLocation } from "../agents/agent-tool-metadata.js";
import type { BoundAgentRunSessionTarget } from "../agents/run-session-target.types.js";
import { createToolSurfacePresentationForTest } from "../agents/tool-surface-plan.test-support.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import type { WorkerInferenceExecutor } from "../gateway/worker-environments/connection-identity.js";
import type { WorkerSessionTurnClaim } from "../gateway/worker-environments/placement-record.js";
import type { WorkerSessionPlacementStore } from "../gateway/worker-environments/placement-store.js";
import {
  bindWorkerTurnOwner,
  bindWorkerTurnCapabilities,
} from "../gateway/worker-environments/placement-turn-claim-events.js";
import { createWorkerGatewayToolRuntime } from "../gateway/worker-environments/worker-gateway-tool-runtime.js";
import { createWorkerModelObserver } from "../gateway/worker-environments/worker-model-observer.js";
import { prepareWorkerTurnTranscriptSource } from "../gateway/worker-environments/worker-turn-transcript-target.js";
import {
  claimAgentRunDelegatedAuthority,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import type { WorkerLaunchPlan } from "./launch-descriptor.js";
import { prepareWorkerPlacementForTest } from "./worker-tool-surface.test-support.js";

export async function bindWorkerFixtureTurnSource(
  store: WorkerSessionPlacementStore,
  claim: WorkerSessionTurnClaim,
  target: BoundAgentRunSessionTarget,
  inference: WorkerInferenceExecutor,
  modelRef?: WorkerLaunchPlan["assignment"]["modelRef"],
) {
  const entry = loadSessionEntry(target);
  if (!entry || entry.sessionId !== claim.sessionId) {
    throw new Error("fault worker source is missing");
  }
  const sessionTarget = {
    ...target,
    expectedLifecycleRevision: entry.lifecycleRevision,
    expectedWriterRunId: entry.activeWriterRunId,
  };
  const assertCurrent = await prepareWorkerTurnTranscriptSource(sessionTarget);
  const runInstance = createOperationalRunInstanceRef(claim.runId);
  const authority = claimAgentRunDelegatedAuthority(runInstance, assertCurrent);
  const lifetime = new AbortController();
  const dispose = async () => {
    if (lifetime.signal.aborted) {
      return;
    }
    lifetime.abort();
    // Placement settlement or fixture database close owns the durable claim.
    releaseAgentRunDelegatedAuthority(authority);
    await assertCurrent.release();
  };
  try {
    registerAgentRunContext(claim.runId, target, authority.claimId);
    await bindWorkerTurnOwner(store, claim, undefined, runInstance, sessionTarget, assertCurrent);
  } catch (error) {
    await dispose();
    throw error;
  }
  let assignment: WorkerLaunchPlan["assignment"];
  bindWorkerTurnCapabilities(store, claim, {
    observeModel:
      modelRef &&
      createWorkerModelObserver({ sessionId: claim.sessionId, runId: claim.runId, ...modelRef }),
    inference,
    // Fault scenarios start with admitted input and exercise later transport failures.
    admitTurn: async (_request, assertAdmissionCurrent, recordApproval) => {
      assertAdmissionCurrent();
      recordApproval();
      return { outcome: "allow", baseLeafId: assignment.transcript.baseLeafId };
    },
    toolSurface: createWorkerGatewayToolRuntime({
      assertCurrent,
      signal: lifetime.signal,
      prepare: async () => {
        const { tools: available, policy } = prepareWorkerPlacementForTest({
          assignment,
          sessionId: claim.sessionId,
          runId: claim.runId,
        });
        const allowed = assignment.toolAuthority.allowedToolNames;
        const tools = available.filter((tool) => allowed.includes(tool.name));
        for (const tool of tools) {
          bindAgentToolExecutionLocation(tool, { kind: "placement" });
        }
        return { tools, policy, presentation: createToolSurfacePresentationForTest() };
      },
    }),
  });
  return {
    operationalRunInstance: runInstance,
    setToolAssignment(value: WorkerLaunchPlan["assignment"]) {
      assignment = value;
    },
    dispose,
  };
}
