import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { NODE_WORKER_WORKSPACE_PREPARE_COMMAND } from "../../infra/node-commands.js";
import { pathEntryExists } from "../../infra/path-existence.js";
import {
  parseNodeWorkerPreparedWorkspaceResult,
  type NodeWorkerPreparedWorkspaceInput,
} from "../../worker/node-workspace-prepared-protocol.js";
import { NODE_WORKSPACE_EMPTY_MANIFEST_REF } from "../../worker/node-workspace-transfer-protocol.js";
import type { NodeWorkerSupervisorTransport } from "../node-registry-private.js";
import { withNodeWorkerProvisioningReconnect } from "./node-worker-provisioning-reconnect.js";
import type { NodeWorkspaceTransferService } from "./node-workspace-transfer-service.js";
import type { WorkerSessionPlacementStore } from "./placement-store.js";
import { readWorkerProjectPreparation } from "./preparation-identity.schema.js";
import {
  prepareRepositoryCheckpoint,
  preparedRepositoryArtifactPath,
  readPreparedRepositoryCheckpoint,
} from "./prepared-repository-checkpoint.js";
import { readWorkerProjectSnapshot } from "./project-preparation.js";
import type { WorkerProviderLifecycleInputOptions } from "./provider-lifecycle.types.js";
import type { WorkerEnvironmentStore } from "./store.js";

type PreparedWorkspaceTransport = Required<
  Pick<WorkerProviderLifecycleInputOptions, "registerPreparedWorkspace" | "bindPreparedWorkspace">
>;

/** Register and bind only while the durable owner and paired node still authorize the operation. */
export function createNodeWorkerPreparedWorkspaceTransport(options: {
  store: Pick<WorkerEnvironmentStore, "get" | "getCredential">;
  placementStore: Pick<WorkerSessionPlacementStore, "get" | "getAsync">;
  getNodeTransport: () => NodeWorkerSupervisorTransport | undefined;
  gatewayNamespace: string;
  workspaceTransfer: NodeWorkspaceTransferService;
}): PreparedWorkspaceTransport {
  const invokePreparedWorkspace = async (request: {
    deviceId: string;
    input: NodeWorkerPreparedWorkspaceInput;
    signal?: AbortSignal;
    assertCurrent: () => void;
  }) => {
    const { input, signal } = request;
    const assertCurrent = () => {
      signal?.throwIfAborted();
      request.assertCurrent();
    };
    assertCurrent();
    const transport = options.getNodeTransport();
    if (!transport) {
      throw new Error("Prepared workspace node transport is unavailable");
    }
    const node = await racePromiseWithAbortSignal(
      transport.getCurrentNode(
        request.deviceId,
        input.action === "register" && signal ? { signal, assertCurrent } : undefined,
      ),
      signal,
    );
    assertCurrent();
    if (!node || !transport.isCurrent(node)) {
      throw new Error("Prepared workspace node protocol is unavailable");
    }
    // Registration may capture initial artifacts; first binding verifies contents and replay preserves edits.
    const timeoutMs = input.action === "register" ? 10 * 60_000 + 5_000 : 30_000;
    const result = await withNodeWorkerProvisioningReconnect({
      node,
      transport,
      signal,
      timeoutMs,
      retry: input.action === "register",
      assertCurrent: () => {
        assertCurrent();
        if (options.getNodeTransport() !== transport) {
          throw new Error("Prepared workspace node transport was replaced");
        }
      },
      operation: async (currentNode, attemptSignal, remainingMs) => {
        let attemptInput = input;
        if (
          currentNode.connId !== node.connId &&
          input.action === "register" &&
          input.initialCheckpointCapture
        ) {
          // Capture uploads are single-use too, including an interrupted body.
          await Promise.all(
            Object.values(input.initialCheckpointCapture).map((token) =>
              options.workspaceTransfer.revoke(input.environmentId, token),
            ),
          );
          attemptSignal.throwIfAborted();
          attemptInput = {
            ...input,
            initialCheckpointCapture: {
              checkpointToken: options.workspaceTransfer.prepareUpload(
                input.environmentId,
                input.sourceManifestRef,
                assertCurrent,
                2,
              ),
              publicationToken: options.workspaceTransfer.prepareUpload(
                input.environmentId,
                NODE_WORKSPACE_EMPTY_MANIFEST_REF,
                assertCurrent,
              ),
            },
          };
        }
        return await transport.invoke({
          node: currentNode,
          command: NODE_WORKER_WORKSPACE_PREPARE_COMMAND,
          params: attemptInput,
          signal: attemptSignal,
          timeoutMs: remainingMs,
          idempotencyKey: `${input.environmentId}:${input.preparationKey}:${input.action}`,
          isDispatchAuthorized: () => {
            assertCurrent();
            return transport.isCurrent(currentNode);
          },
        });
      },
    });
    assertCurrent();
    if (!result.ok) {
      throw new Error(
        `Prepared workspace ${input.action} failed${result.error?.message ? `: ${result.error.message}` : ""}`,
      );
    }
    const payload = result.payloadJSON
      ? (JSON.parse(result.payloadJSON) as unknown)
      : result.payload;
    const registered = parseNodeWorkerPreparedWorkspaceResult(payload);
    if (
      !registered ||
      registered.gatewayNamespace !== input.gatewayNamespace ||
      registered.environmentId !== input.environmentId ||
      registered.preparationKey !== input.preparationKey ||
      registered.cacheKey !== input.cacheKey ||
      (input.action === "register" &&
        (registered.workspaceDir !== input.workspaceDir ||
          registered.homeDir !== input.homeDir ||
          registered.sourceManifestRef !== input.sourceManifestRef ||
          registered.preparedManifestRef !== input.preparedManifestRef))
    ) {
      throw new Error("Node did not acknowledge the exact prepared workspace");
    }
    return registered;
  };
  return {
    registerPreparedWorkspace: async ({
      record,
      checkpointSnapshot: snapshot,
      deviceId,
      workspace,
      assertCurrent,
      signal,
    }) => {
      const enrollment = options.store.get(record.environmentId);
      const assertRegistrationCurrent = () => {
        signal?.throwIfAborted();
        assertCurrent();
        const current = options.store.get(record.environmentId);
        const preparation =
          current && readWorkerProjectPreparation(current.profileSnapshot.project);
        if (
          !(
            current?.state === "provisioning" ||
            (current?.state === "idle" && current.preparation?.consumedAtMs === null) ||
            (current?.state === "ready" && current.preparation?.consumedAtMs != null)
          ) ||
          current.ownerEpoch !== record.ownerEpoch ||
          current.provisionOperationId !== record.provisionOperationId ||
          !enrollment?.nodeSetupId ||
          current.nodeSetupId !== enrollment.nodeSetupId ||
          current.nodeDeviceId !== deviceId ||
          current.attachedSessionIds.length !== 0 ||
          current.destroyRequestedAtMs !== null ||
          preparation?.key !== workspace.preparationKey ||
          preparation.cacheKey !== workspace.cacheKey
        ) {
          throw new Error("Prepared workspace lost its exact provisioning owner");
        }
      };
      const register = (initialCheckpointCapture?: {
        checkpointToken: string;
        publicationToken: string;
      }) =>
        invokePreparedWorkspace({
          deviceId,
          assertCurrent: assertRegistrationCurrent,
          signal,
          input: {
            action: "register",
            gatewayNamespace: options.gatewayNamespace,
            environmentId: record.environmentId,
            ...workspace,
            ...(initialCheckpointCapture ? { initialCheckpointCapture } : {}),
          },
        });
      const project = readWorkerProjectSnapshot(record.profileSnapshot.project);
      if (!project || !("source" in project)) {
        await register();
        return;
      }
      if (snapshot) {
        const root = preparedRepositoryArtifactPath(
          record.environmentId,
          { baseCommit: project.baseCommit, ...workspace },
          snapshot,
        );
        if (await pathEntryExists(root)) {
          // Admit immutable Gateway artifacts alongside the serving node's
          // mutable-tree witness, before this reserve reports READY.
          await Promise.all([
            register(),
            readPreparedRepositoryCheckpoint({
              environmentId: record.environmentId,
              baseCommit: project.baseCommit,
              ...workspace,
              snapshot,
            }),
          ]);
          return;
        }
      }
      await prepareRepositoryCheckpoint({
        snapshot,
        environmentId: record.environmentId,
        ownerEpoch: record.ownerEpoch,
        provisionOperationId: record.provisionOperationId,
        baseCommit: project.baseCommit,
        ...workspace,
        transfer: options.workspaceTransfer,
        assertCurrent: assertRegistrationCurrent,
        signal,
        capture: register,
      });
    },
    bindPreparedWorkspace: async ({ assertCurrent, signal, ...binding }) => {
      const record = options.store.get(binding.environmentId);
      const placement = await options.placementStore.getAsync(binding.sessionId);
      const assertBindingCurrent = () => {
        signal?.throwIfAborted();
        assertCurrent();
        const current = options.store.get(binding.environmentId);
        const currentPlacement = options.placementStore.get(binding.sessionId);
        const credential = options.store.getCredential(binding.environmentId);
        const preparation =
          current && readWorkerProjectPreparation(current.profileSnapshot.project);
        if (
          !record?.nodeDeviceId ||
          current?.nodeDeviceId !== record.nodeDeviceId ||
          current.state !== "attached" ||
          current.sharedHost !== false ||
          current.ownerEpoch !== binding.ownerEpoch ||
          current.attachedSessionIds.length !== 1 ||
          current.attachedSessionIds[0] !== binding.sessionId ||
          current.destroyRequestedAtMs !== null ||
          credential?.ownerEpoch !== binding.ownerEpoch ||
          credential.sessionId !== binding.sessionId ||
          preparation?.key !== binding.preparationKey ||
          preparation.cacheKey !== binding.cacheKey ||
          !placement ||
          !currentPlacement ||
          currentPlacement.generation !== placement.generation ||
          currentPlacement.sessionKey !== binding.sessionKey ||
          currentPlacement.environmentId !== binding.environmentId ||
          !["syncing", "starting", "active"].includes(currentPlacement.state) ||
          (currentPlacement.state === "active" &&
            currentPlacement.activeOwnerEpoch !== binding.ownerEpoch)
        ) {
          throw new Error("Prepared workspace lost its exact attached placement owner");
        }
        return record.nodeDeviceId;
      };
      const deviceId = assertBindingCurrent();
      return await invokePreparedWorkspace({
        deviceId,
        assertCurrent: assertBindingCurrent,
        signal,
        input: {
          action: "bind",
          gatewayNamespace: options.gatewayNamespace,
          ...binding,
        },
      });
    },
  };
}
