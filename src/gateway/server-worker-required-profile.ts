import { isDeepStrictEqual } from "node:util";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../agents/agent-runtime-id.js";
import type { SessionPlacementAdmissionProvider } from "../agents/session-placement-admission.js";
import {
  assertRequiredWorkerSelection,
  RequiredWorkerProfileError,
} from "../config/required-worker-profile.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { bindGatewayDeviceRevocation } from "./device-revocation.js";
import { repositoryChatDispatchCredentialReader } from "./repository-dispatch.js";
import { withGatewayWorkerSessionAdmission } from "./server-worker-placement-dispatch-admission.js";
import { ensureSessionWorkspaceForPlacement } from "./session-lifecycle-preparation.js";
import { workerInferenceProfileError } from "./worker-environments/inference-placement.js";
import { resolveWorkerPlacementCapabilities } from "./worker-environments/placement-capabilities.js";
import {
  isPairedDeviceDestination,
  requiredSandboxDevicePlacementError,
} from "./worker-environments/placement-destination.js";
import type { coordinateWorkerPlacementDispatch } from "./worker-environments/placement-dispatch-coordinator.js";

export function createRequiredWorkerSessionPreparation(options: {
  getConfig: () => OpenClawConfig;
  dispatch: Pick<ReturnType<typeof coordinateWorkerPlacementDispatch>, "ensurePlacement">;
  /** Refuses a target that can't host OpenClaw sessions (native Windows) before provisioning. */
  targetError?: (profileId: string) => string | undefined;
}): NonNullable<SessionPlacementAdmissionProvider["withRequiredSession"]> {
  return async (identity, task, authorize, signal, preparation) => {
    const required = options.getConfig().cloudWorkers?.requiredProfile;
    if (!required) {
      return await task(() => {});
    }
    if (!identity.sessionKey?.trim() || !identity.agentId?.trim()) {
      throw new RequiredWorkerProfileError(
        "Required worker execution needs a real agent session; sessionless model helpers are unsupported.",
      );
    }
    const profile = options.getConfig().cloudWorkers?.profiles?.[required];
    if (!profile) {
      throw new RequiredWorkerProfileError(
        'Required worker profile "' + required + '" is not configured; configure it and retry.',
      );
    }
    const inferenceError =
      workerInferenceProfileError(options.getConfig(), required, true) ??
      options.targetError?.(required);
    if (inferenceError) {
      throw new RequiredWorkerProfileError(inferenceError);
    }
    const snapshot = structuredClone(profile);
    const assertProfileCurrent = () => {
      const workers = options.getConfig().cloudWorkers;
      if (
        workers?.requiredProfile !== required ||
        !isDeepStrictEqual(workers.profiles?.[required], snapshot)
      ) {
        throw new RequiredWorkerProfileError(
          "Session source or required worker policy changed during placement; retry.",
        );
      }
    };
    const assertPolicyCurrent = bindGatewayDeviceRevocation(
      composeSessionSourceAssertion([authorize], (assertSource) => {
        signal?.throwIfAborted();
        assertSource();
        assertProfileCurrent();
      }),
      authorize,
    );
    return await withGatewayWorkerSessionAdmission(
      {
        identity: {
          sessionId: identity.sessionId,
          sessionKey: identity.sessionKey,
          agentId: identity.agentId,
        },
        getConfig: options.getConfig,
        authorize,
        signal,
        retainEntryFields: ["agentRuntimeOverride", "execNode"],
      },
      async (source) => {
        const sandboxError = requiredSandboxDevicePlacementError(
          source.entry.sandbox,
          isPairedDeviceDestination(options.getConfig(), { profileId: required }),
          required,
        );
        if (sandboxError) {
          throw new RequiredWorkerProfileError(sandboxError);
        }
        let placementReady = false;
        const assertCurrent = composeSessionSourceAssertion(
          [source.assertCurrent],
          (assertSource) => {
            assertSource();
            if (!placementReady) {
              assertProfileCurrent();
              assertRequiredWorkerSelection(options.getConfig(), {
                agentRuntime: source.entry.agentRuntimeOverride,
                execNode: source.entry.execNode,
              });
            }
          },
        );
        const readNativeCredential =
          preparation?.readNativeCredential ??
          repositoryChatDispatchCredentialReader(
            {
              sessionId: identity.sessionId,
              sessionKey: identity.sessionKey!,
              agentId: identity.agentId!,
            },
            { profileId: required, executionMode: "remote-exec", runSetupScript: false },
            assertPolicyCurrent,
          );
        const placement = await options.dispatch.ensurePlacement({
          configuredProfile: snapshot,
          sandbox: source.entry.sandbox,
          request: {
            sessionId: identity.sessionId,
            sessionKey: identity.sessionKey!,
            agentId: identity.agentId!,
            profileId: required,
            executionMode: "remote-exec",
            requiredProfile: required,
            runSetupScript: false,
            readNativeCredential,
            devicePlacement:
              resolveWorkerPlacementCapabilities(OPENCLAW_AGENT_RUNTIME_ID).devicePlacement,
          },
          assertCurrent,
          authorizeDispatch: assertPolicyCurrent,
          signal: source.signal,
          waitForReady: preparation?.waitForReady,
          retainDispatch: preparation?.retainDispatch,
          workspaceMissing: () =>
            !source.entry.worktree &&
            !source.entry.repositoryWorkspaceId &&
            !source.entry.deviceFolder,
          prepareWorkspace: async (canPrepare, workspacePreparation) => {
            source.entry = await ensureSessionWorkspaceForPlacement({
              cfg: options.getConfig(),
              ...source,
              assertCurrent,
              canPrepare,
              ...workspacePreparation,
            });
          },
        });
        try {
          placement.assertCurrent();
          placementReady = preparation?.waitForReady !== false;
          return await task(placement.assertCurrent);
        } finally {
          placement.release();
        }
      },
    );
  };
}
