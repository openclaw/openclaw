import { addTimerTimeoutGraceMs } from "@openclaw/normalization-core/number-coercion";
import { captureSessionEntryView } from "../../config/sessions/session-entry-view.js";
import { sleepWithAbort } from "../../infra/backoff.js";
import {
  currentExecRequestOwners,
  getExecRequestAccessLossLineage,
  matchesExecRequestTurn,
  type ExecRequestWorkerTarget,
} from "../../infra/exec-request-context.js";
import { NODE_WORKER_WORKSPACE_EXEC_COMMAND } from "../../infra/node-commands.js";
import {
  NODE_WORKER_WORKSPACE_QUIESCENCE_VERSION,
  NODE_WORKSPACE_RESULT_VERSION,
  NODE_WORKSPACE_GIT_INSPECTION_VERSION,
  resolveNodeWorkerLaunchToolNames,
} from "../../infra/node-runner-inventory.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getProcessCleanupBudget } from "../../process/supervisor/cleanup-budget.js";
import { createDeferredCore } from "../../shared/deferred.js";
import type { NodeWorkerLaunchInput } from "../../worker/node-supervisor-protocol.js";
import {
  NODE_WORKSPACE_VALIDATE_DEVICE_FOLDER_COMMAND,
  parseNodeWorkerWorkspaceExecResult,
  type NodeWorkerWorkspaceExecInput,
  type NodeWorkerWorkspaceExecResult,
} from "../../worker/node-workspace-protocol.js";
import {
  NODE_WORKSPACE_TRANSFER_ERROR_CODE,
  NodeWorkerWorkspaceTransferError,
  NODE_WORKSPACE_PUBLICATION_CONFLICT_CODE,
  NodeWorkerPublicationConflictError,
} from "../../worker/node-workspace-transfer-protocol.js";
import { sameWorkerBuild } from "../../worker/worker-build-identity.js";
import type { NodeWorkerProcessesChanged } from "../../worker/worker-process-observation.js";
import {
  isWorkerGitInspectionCommand,
  NODE_WORKSPACE_GIT_INSPECTION_COMMAND,
} from "../../worker/workspace-git-policy.js";
import { canInvokeNodeMcpLocally } from "../node-command-policy.js";
import type { NodeWorkerSupervisorTransport } from "../node-registry-private.js";
import { measureGatewayCloseStep } from "../restart-trace.js";
import {
  measureNodeWorkerLaunchBytes,
  nodeWorkerSpawnResultFromReceipt,
  RETRYABLE_NODE_WORKER_TRANSPORT_CODES,
} from "./node-launch-adapter.js";
import { raceNodeWorkerOperation } from "./node-worker-abort.js";
import { findNodeWorker } from "./node-worker-discovery.js";
import { nodeWorkerGatewayNamespace } from "./node-worker-gateway-namespace.js";
import { createNodeWorkerProcessObserver } from "./node-worker-process-observation.js";
import { parseNodeWorkerResponse } from "./node-worker-response.js";
import type {
  NodeEnvironmentOwner,
  NodeTunnelEntry,
  NodeWorkerTunnelManagerOptions,
  NodeWorkerTunnelStartRequest,
  NodeWorkerWorkspaceBinding,
} from "./node-worker-tunnel.types.js";
import { createNodeWorkerWorkspaceActions } from "./node-worker-workspace-actions.js";
import {
  drainNodeWorkerWorkspace,
  restoreNodeWorkerWorkspaceDrainOwner,
  stopNodeWorkerWorkspaceOwner,
  type NodeWorkerWorkspaceBindingResolver,
} from "./node-worker-workspace-drain.js";
import type { WorkerSessionTurnClaim } from "./placement-record.js";
import { matchesWorkerPlacementTarget } from "./placement-target.js";
import { readWorkerProjectPreparation } from "./preparation-identity.schema.js";
import { WorkerEnvironmentInventoryClosedError } from "./store-errors.js";
import {
  joinWorkerTunnelStops,
  WorkerTunnelOwnerDisconnectedError,
  type WorkerTunnelStopReason,
  type WorkerTunnelStatus,
  type WorkerTurnTunnelHandle,
  type WorkerWorkspaceCommand,
} from "./tunnel-contract.js";
import { boundedWorkerError } from "./worker-error.js";
import { workerWorkspaceCommandSucceeded } from "./workspace-sync-helpers.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const COMMAND_RESULT_GRACE_MS = 5_000;
const RETRY_DELAY_MS = 100;
const WORKSPACE_DIAGNOSTIC_MAX_CHARS = 500;
const tunnelLog = createSubsystemLogger("gateway/worker-tunnel");

export type { NodeWorkerWorkspaceBindingResolver };

/** Owns node-channel handles without treating the persistent machine as a disposable lease. */
export function createNodeWorkerTunnelManager(options: NodeWorkerTunnelManagerOptions) {
  const entries = new Map<string, NodeTunnelEntry>();
  const retiredEntries = new Set<NodeEnvironmentOwner>();
  const shutdown = new AbortController();
  let closing = false;
  const beginClose = () => {
    if (closing) {
      return;
    }
    closing = true;
    // A reconcile may already be stopping a node outside the shutdown async scope.
    // Bound its remote acknowledgements too, while local writes keep their custody.
    const remainingMs = (getProcessCleanupBudget()?.deadline ?? Infinity) - performance.now();
    // Keep the original deadline armed when the sidecar owner retries cleanup.
    setTimeout(
      () => {
        shutdown.abort(
          new WorkerTunnelOwnerDisconnectedError(
            "Node workspace cleanup exceeded the Gateway shutdown deadline; retry on reconnect",
          ),
        );
      },
      Math.max(0, Math.ceil(Math.min(5_000, remainingMs))),
    ).unref();
  };
  let resolveWorkspaceBinding: NodeWorkerWorkspaceBindingResolver | undefined;
  const gatewayNamespace = nodeWorkerGatewayNamespace(options.gatewayDeviceId);
  const observeProcesses = createNodeWorkerProcessObserver({ ...options, gatewayNamespace });

  const hasDurableBinding = (entry: NodeTunnelEntry): boolean => {
    const current = options.getEnvironment(entry.environmentId);
    return Boolean(
      current &&
      current.ownerEpoch === entry.ownerEpoch &&
      current.bootstrapReceipt?.installKind === "bundle" &&
      sameWorkerBuild(current.bootstrapReceipt, entry.expectedBuild) &&
      current.attachedSessionIds.length <= 1 &&
      (current.attachedSessionIds.length === 0 ||
        current.attachedSessionIds[0] === entry.sessionId),
    );
  };

  const isLiveEntry = (entry: NodeTunnelEntry): boolean =>
    entries.get(entry.environmentId) === entry && !entry.abortController.signal.aborted;

  const isEnvironmentOwner = (entry: NodeTunnelEntry): boolean =>
    hasDurableBinding(entry) && isLiveEntry(entry);

  const refreshProcessCustody = (
    binding: NodeWorkerProcessesChanged,
    assertCurrent: () => void,
  ): Promise<void> => {
    const sessionView = captureSessionEntryView(binding, ["sessionId"]);
    const entry = entries.get(binding.environmentId);
    if (
      !entry ||
      entry.ownerEpoch !== binding.ownerEpoch ||
      !sessionView.matches({ sessionId: entry.sessionId }) ||
      entry.launchTasks.size > 0 ||
      !entry.requestOwners.size
    ) {
      return Promise.resolve();
    }
    const matches = (target: ExecRequestWorkerTarget) =>
      sessionView.matches(target.placement) &&
      matchesWorkerPlacementTarget(target.placement, {
        state: "active",
        generation: binding.placementGeneration,
        environmentId: binding.environmentId,
        activeOwnerEpoch: binding.ownerEpoch,
      });
    const owners = [...entry.requestOwners];
    const targets = new Set(
      owners.flatMap((owner) =>
        [...getExecRequestAccessLossLineage(owner).remoteTargets.values()].filter(matches),
      ),
    );
    const current = () => {
      assertCurrent();
      if (!isEnvironmentOwner(entry)) {
        throw new Error("Remote process custody owner changed");
      }
    };
    const operation = (async () => {
      const absent = new Set<ExecRequestWorkerTarget>();
      const observed = new Map<string, Set<string>>();
      for (const target of targets) {
        if (!target.requester) {
          continue;
        }
        const requester = target.requester.gatewayAccessGrant
          ? { gatewayAccessGrant: target.requester.gatewayAccessGrant }
          : { profileId: target.requester.profileId };
        const key = JSON.stringify(requester);
        let runs = observed.get(key);
        if (!runs) {
          const result = await observeProcesses(
            {
              ...binding,
              expectedBundleHash: entry.expectedBuild.bundleHash,
              operation: { action: "list-requesters", requester },
            },
            current,
          );
          if (!("requesters" in result)) {
            throw new Error("Worker did not return retained requesters");
          }
          runs = new Set(result.requesters.map((source) => source.runId));
          observed.set(key, runs);
        }
        if (!runs.has(target.runId)) {
          absent.add(target);
        }
      }
      current();
      for (const owner of owners) {
        const lineage = getExecRequestAccessLossLineage(owner);
        for (const [key, target] of lineage.remoteTargets) {
          if (absent.has(target)) {
            lineage.remoteTargets.delete(key);
          }
        }
        const retained = [...lineage.remoteTargets.values()].filter(
          (target) =>
            target.placement.environmentId === entry.environmentId &&
            target.placement.activeOwnerEpoch === entry.ownerEpoch &&
            sessionView.matches(target.placement),
        );
        if (!retained.length) {
          entry.requestOwners.delete(owner);
        }
      }
    })();
    entry.workspaceTasks.add(operation);
    return operation.finally(() => entry.workspaceTasks.delete(operation));
  };

  const readPreparation = (entry: NodeTunnelEntry) =>
    readWorkerProjectPreparation(
      options.getEnvironment(entry.environmentId)?.profileSnapshot.project,
    );
  const findNode = (entry: NodeEnvironmentOwner, signal: AbortSignal) =>
    findNodeWorker({ getTransport: options.getTransport, deviceId: entry.deviceId, signal });

  const drainWorkspace = (entry: NodeEnvironmentOwner, isAuthorized: () => boolean) =>
    drainNodeWorkerWorkspace({
      ...entry,
      gatewayNamespace,
      timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
      findNode: (signal) => findNode(entry, signal),
      isAuthorized,
    });

  const invokeWorkspaceCommand = async (
    entry: NodeTunnelEntry,
    command: WorkerWorkspaceCommand & {
      resetWorkspace?: boolean;
      sessionKey?: string;
      deviceFolder?: string;
    },
    onDispatchReady: () => void,
  ): Promise<NodeWorkerWorkspaceExecResult> => {
    const assertCurrent = () => {
      if (!isEnvironmentOwner(entry)) {
        throw new Error("node worker workspace authority closed");
      }
      command.assertCurrent?.();
    };
    const commandTimeoutMs = command.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    // Keep the subprocess deadline authoritative while allowing its terminal result to cross the
    // node transport. Equal deadlines turn an ordinary process timeout into a transport failure.
    const transportTimeoutMs =
      addTimerTimeoutGraceMs(commandTimeoutMs, COMMAND_RESULT_GRACE_MS) ?? commandTimeoutMs;
    const deadline = performance.now() + transportTimeoutMs;
    const signals = [entry.abortController.signal, AbortSignal.timeout(transportTimeoutMs)];
    if (command.signal) {
      signals.push(command.signal);
    }
    const signal = AbortSignal.any(signals);
    const deviceFolder = command.deviceFolder ?? entry.deviceFolder;
    const preparationKey = deviceFolder === undefined ? readPreparation(entry)?.key : undefined;
    let nativeContractError: Error | undefined;
    const input: NodeWorkerWorkspaceExecInput = {
      gatewayNamespace,
      environmentId: entry.environmentId,
      sessionId: entry.sessionId,
      ...(deviceFolder === undefined ? {} : { deviceFolder }),
      ...(preparationKey === undefined ? {} : { preparationKey, sessionKey: command.sessionKey }),
      generation: entry.ownerEpoch,
      argv: isWorkerGitInspectionCommand(command.argv)
        ? [NODE_WORKSPACE_GIT_INSPECTION_COMMAND, ...command.argv.slice(3)]
        : [...command.argv],
      ...(command.input === undefined ? {} : { input: command.input }),
      timeoutMs: commandTimeoutMs,
      ...(command.resetWorkspace === undefined ? {} : { resetWorkspace: command.resetWorkspace }),
      ...(command.transfer === undefined ? {} : { transfer: command.transfer }),
      ...(command.seed === undefined ? {} : { seed: command.seed }),
      ...(command.process === undefined ? {} : { process: command.process }),
      ...(command.quiescence === undefined ? {} : { quiescence: command.quiescence }),
    };
    if (
      input.deviceFolder !== undefined &&
      (input.transfer || input.seed || input.resetWorkspace)
    ) {
      throw new Error("Device folders cannot receive workspace transfers, seeds, or resets");
    }
    while (true) {
      assertCurrent();
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0 || signal.aborted) {
        throw signal.reason ?? new Error("node worker workspace command timed out");
      }
      let result: Awaited<ReturnType<NodeWorkerSupervisorTransport["invoke"]>>;
      try {
        const { node, transport } = await findNode(entry, signal);
        assertCurrent();
        const nativeOwnership =
          node.workerHost.workspaceQuiescence === NODE_WORKER_WORKSPACE_QUIESCENCE_VERSION;
        const assertNativeContract = () => {
          if (
            input.argv[0] === NODE_WORKSPACE_GIT_INSPECTION_COMMAND &&
            node.workerHost.workspaceGitInspection !== NODE_WORKSPACE_GIT_INSPECTION_VERSION
          ) {
            nativeContractError ??= new Error(
              "Workspace Git inspection is unavailable; update and reconnect the node host",
            );
            throw nativeContractError;
          }
          if (deviceFolder !== undefined && node.workerHost.deviceFolders !== true) {
            nativeContractError ??= new Error(
              "Device folder support is unavailable; update and reconnect the node host",
            );
            throw nativeContractError;
          }
          if ((input.quiescence || entry.nativeWorkspaceLeases.size > 0) && !nativeOwnership) {
            nativeContractError ??= new Error(
              "node workspace quiescence support changed; reconnect a compatible node host",
            );
            throw nativeContractError;
          }
        };
        assertNativeContract();
        const params: NodeWorkerWorkspaceExecInput = {
          ...input,
          ...(nativeOwnership &&
          !command.legacyQuiescence &&
          !input.quiescence &&
          !input.process &&
          !input.transfer &&
          !input.seed &&
          input.argv[0] !== NODE_WORKSPACE_VALIDATE_DEVICE_FOLDER_COMMAND
            ? { nativeProcessOwner: true }
            : {}),
        };
        result = await transport.invoke({
          node,
          command: NODE_WORKER_WORKSPACE_EXEC_COMMAND,
          params,
          timeoutMs: remainingMs,
          signal,
          onDispatchReady: () => {
            if (input.quiescence?.action === "acquire") {
              // An unacknowledged acquisition can still own a helper. Keep its contract
              // until this exact nonce is released, not merely until this request ends.
              entry.nativeWorkspaceLeases.set(input.quiescence.nonce, input);
            }
            onDispatchReady();
          },
          isDispatchAuthorized: () => {
            assertCurrent();
            assertNativeContract();
            return true;
          },
        });
      } catch (error) {
        assertCurrent();
        if (
          (nativeContractError !== undefined && error === nativeContractError) ||
          command.transportRetry !== "idempotent" ||
          signal.aborted ||
          !isEnvironmentOwner(entry)
        ) {
          throw error;
        }
        await sleepWithAbort(Math.min(RETRY_DELAY_MS, remainingMs), signal);
        continue;
      }
      if (!result.ok) {
        const code = result.error?.code ?? "UNAVAILABLE";
        if (code === NODE_WORKSPACE_PUBLICATION_CONFLICT_CODE) {
          throw new NodeWorkerPublicationConflictError();
        }
        if (code === NODE_WORKSPACE_TRANSFER_ERROR_CODE) {
          throw new NodeWorkerWorkspaceTransferError(
            boundedWorkerError(
              result.error?.message ?? "workspace-transfer-failed: transfer did not complete",
              WORKSPACE_DIAGNOSTIC_MAX_CHARS,
            ),
          );
        }
        if (
          command.transportRetry === "idempotent" &&
          RETRYABLE_NODE_WORKER_TRANSPORT_CODES.has(code)
        ) {
          await sleepWithAbort(Math.min(RETRY_DELAY_MS, remainingMs), signal);
          continue;
        }
        throw new Error(
          result.error?.message
            ? `node workspace command failed (${code}): ${boundedWorkerError(result.error.message, WORKSPACE_DIAGNOSTIC_MAX_CHARS)}`
            : `node workspace command failed (${code})`,
        );
      }
      const parsed = parseNodeWorkerWorkspaceExecResult(
        parseNodeWorkerResponse(result.payloadJSON, "node workspace command"),
        command.argv,
      );
      if (!parsed) {
        throw new Error("node workspace command violated its private result contract");
      }
      if (input.quiescence?.action === "release" && workerWorkspaceCommandSucceeded(parsed)) {
        entry.nativeWorkspaceLeases.delete(input.quiescence.nonce);
      }
      return parsed;
    }
  };

  const runWorkspaceCommand = (
    entry: NodeTunnelEntry,
    command: WorkerWorkspaceCommand & {
      resetWorkspace?: boolean;
      sessionKey?: string;
      deviceFolder?: string;
    },
  ): Promise<NodeWorkerWorkspaceExecResult> => {
    let dispatched = false;
    const operation = invokeWorkspaceCommand(entry, command, () => {
      dispatched = true;
    }).catch(async (error: unknown) => {
      if (dispatched && isEnvironmentOwner(entry)) {
        try {
          // Keep the caller's lifecycle lock until an unknown result has physically settled.
          await drainWorkspace(entry, () => isEnvironmentOwner(entry));
        } catch (drainError) {
          retireEntry(entry);
          throw drainError;
        }
      }
      throw error;
    });
    entry.workspaceTasks.add(operation);
    return operation.finally(() => entry.workspaceTasks.delete(operation));
  };

  const createHandle = (
    entry: NodeTunnelEntry,
    restoredWorkspace: NodeWorkerWorkspaceBinding | undefined,
  ): {
    handle: WorkerTurnTunnelHandle;
    validateRestoredWorkspace: (authorize?: () => void) => Promise<void>;
  } => {
    const buildLaunchInput = (
      plan: NodeWorkerLaunchInput["descriptor"],
      claim: WorkerSessionTurnClaim,
    ): NodeWorkerLaunchInput => ({
      environmentSession: 1,
      launchId: plan.assignment.turnId,
      gatewayNamespace,
      expectedBundleHash: entry.expectedBuild.bundleHash,
      placementGeneration: claim.placementGeneration,
      ...(readPreparation(entry) || entry.deviceFolder ? { sessionKey: getSessionKey() } : {}),
      descriptor: plan,
    });
    const readWorkspaceCapabilities = async () => {
      const { node } = await findNode(entry, entry.abortController.signal);
      if (!isLiveEntry(entry)) {
        throw new Error("node worker workspace authority closed");
      }
      return node.workerHost;
    };
    const { validateRestoredWorkspace, getSessionKey, ...workspaceActions } =
      createNodeWorkerWorkspaceActions({
        environmentId: entry.environmentId,
        ownerEpoch: entry.ownerEpoch,
        sessionId: entry.sessionId,
        deviceId: entry.deviceId,
        onDeviceFolderBound: (folder) => {
          entry.deviceFolder = folder;
        },
        ownerSignal: entry.abortController.signal,
        isOwnerCurrent: () => isLiveEntry(entry),
        restoredWorkspace,
        supportsNativeQuiescence: async () =>
          (await readWorkspaceCapabilities()).workspaceQuiescence ===
          NODE_WORKER_WORKSPACE_QUIESCENCE_VERSION,
        supportsGitResults: async () =>
          (await readWorkspaceCapabilities()).workspaceResultVersion ===
          NODE_WORKSPACE_RESULT_VERSION,
        workspaceTransfer: options.workspaceTransfer,
        runWorkspaceCommand: (command) => runWorkspaceCommand(entry, command),
      });
    const handle: WorkerTurnTunnelHandle = {
      ...workspaceActions,
      environmentId: entry.environmentId,
      ownerEpoch: entry.ownerEpoch,
      measureLaunchTurn: (plan, claim) =>
        measureNodeWorkerLaunchBytes(entry.deviceId, buildLaunchInput(plan, claim)),
      readLaunchCapabilities: async () => {
        const node = await options.getTransport()?.getCurrentNode(entry.deviceId);
        return {
          toolNames: resolveNodeWorkerLaunchToolNames(node?.workerHost),
          localMcp: node?.workerHost.localMcp === true && canInvokeNodeMcpLocally(node.commands),
          requesterProcessStop: node?.workerHost.requesterProcessStop === 1,
        };
      },
      launchTurn: async (request) => {
        if (entry.executionMode !== "worker-turn") {
          throw new Error("remote-exec environments do not launch embedded worker turns");
        }
        const { plan, turnClaim: claim } = request;
        const requestOwners = currentExecRequestOwners() ?? [];
        for (const owner of requestOwners) {
          if (
            [...getExecRequestAccessLossLineage(owner).remoteTargets.values()].some(
              (target) =>
                matchesExecRequestTurn(
                  { runId: target.runId, sessionId: target.placement.sessionId },
                  claim,
                ) &&
                target.placement.environmentId === entry.environmentId &&
                target.placement.activeOwnerEpoch === entry.ownerEpoch,
            )
          ) {
            entry.requestOwners.add(owner);
          }
        }
        const isDispatchAuthorized = Object.assign(() => {
          request.assertCurrent?.();
          return (
            isEnvironmentOwner(entry) &&
            claim.owner.kind === "worker" &&
            claim.owner.environmentId === entry.environmentId &&
            claim.owner.ownerEpoch === entry.ownerEpoch &&
            claim.sessionId === plan.admission.sessionId &&
            claim.runId === plan.assignment.runId &&
            options.validateWorkerTurn(claim)
          );
        }, request.assertCurrent);
        const operation = options.launchNodeWorker({
          deviceId: entry.deviceId,
          input: buildLaunchInput(plan, claim),
          isDispatchAuthorized,
          isCancellationAuthorized: () => hasDurableBinding(entry),
          timeoutMs: request.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
          ...(request.credentialExpiresAtMs === undefined
            ? {}
            : { credentialExpiresAtMs: request.credentialExpiresAtMs }),
          onDispatchReady: request.onDispatchReady,
          cancellationSignal: shutdown.signal,
          signal: request.signal
            ? AbortSignal.any([entry.abortController.signal, request.signal])
            : entry.abortController.signal,
        });
        entry.launchTasks.add(operation);
        try {
          return nodeWorkerSpawnResultFromReceipt(await operation);
        } finally {
          entry.launchTasks.delete(operation);
          for (const owner of requestOwners) {
            if (getExecRequestAccessLossLineage(owner).facts.size === 0) {
              entry.requestOwners.delete(owner);
            }
          }
          void refreshProcessCustody(
            {
              environmentId: entry.environmentId,
              ownerEpoch: entry.ownerEpoch,
              sessionId: entry.sessionId,
              placementGeneration: claim.placementGeneration,
            },
            () => {},
          ).catch((error: unknown) =>
            tunnelLog.warn(`Remote process custody remains retained: ${boundedWorkerError(error)}`),
          );
        }
      },
      stop: async () => {
        await stopEntry(entry);
      },
    };
    return { handle, validateRestoredWorkspace };
  };

  function retireEntry(entry: NodeTunnelEntry): void {
    if (entries.get(entry.environmentId) === entry) {
      entries.delete(entry.environmentId);
    }
    entry.abortController.abort(new Error("node worker tunnel owner stopped"));
    entry.readiness.reject(new Error("node worker tunnel stopped before connecting"));
    retiredEntries.add(entry);
  }

  function stopEntry(entry: NodeTunnelEntry, reason?: WorkerTunnelStopReason): Promise<void> {
    retireEntry(entry);
    return stopEnvironmentOwner(entry, reason);
  }

  function stopEnvironmentOwner(
    entry: NodeEnvironmentOwner,
    reason?: WorkerTunnelStopReason,
  ): Promise<void> {
    if (entry.stopPromise) {
      if (entry.stopReason === reason || !retiredEntries.has(entry)) {
        return entry.stopPromise;
      }
      // Shutdown and provider reconciliation can overlap. Drain the earlier operation,
      // then apply the stronger proof without treating local fencing as physical cleanup.
      return entry.stopPromise
        .catch((error: unknown) => {
          if (!reason) {
            throw error;
          }
        })
        .then(() => (retiredEntries.has(entry) ? stopEnvironmentOwner(entry, reason) : undefined));
    }
    retiredEntries.add(entry);
    entry.stopReason = reason;
    entry.stopPromise = (async () => {
      let stopping = true;
      try {
        await stopNodeWorkerWorkspaceOwner(
          entry,
          {
            ...entry,
            gatewayNamespace,
            timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
            signal: shutdown.signal,
            findNode: (signal) => findNode(entry, signal),
            isAuthorized: () => stopping && retiredEntries.has(entry),
          },
          reason,
        );
      } finally {
        stopping = false;
        await measureGatewayCloseStep("shutdown.worker-environment.node-transfers", () =>
          options.workspaceTransfer.close(entry.environmentId),
        );
      }
      if (reason !== "provider-destroying") {
        entry.requestOwners?.clear();
        retiredEntries.delete(entry);
      }
    })().finally(() => {
      // Failed or unconfirmed provider teardown keeps the exact owner retryable. Only
      // physical-stop proof may release it and make subsequent stops idempotent.
      if (retiredEntries.has(entry)) {
        entry.stopPromise = undefined;
      }
    });
    return entry.stopPromise;
  }

  async function stop(
    environmentId: string,
    ownerEpoch?: number,
    reason?: WorkerTunnelStopReason,
  ): Promise<void> {
    const matches = (entry: NodeEnvironmentOwner) =>
      entry.environmentId === environmentId &&
      (ownerEpoch === undefined || ownerEpoch === entry.ownerEpoch);
    const live = [...entries.values()].filter(matches);
    const retired = [...retiredEntries].filter(matches);
    const operations = [
      ...live.map((entry) => stopEntry(entry, reason)),
      ...retired.map((entry) => stopEnvironmentOwner(entry, reason)),
    ];
    if (operations.length === 0) {
      // A restarted Gateway has no tunnel object. The durable attachment is the only
      // source of the retired scope; bundle metadata is not cleanup authority.
      const record = options.getEnvironment(environmentId);
      if (record?.nodeDeviceId && (ownerEpoch === undefined || record.ownerEpoch === ownerEpoch)) {
        if (reason === "provider-destroying" || reason === "provider-destroyed") {
          // Provider teardown owns the whole dedicated machine. No remote session tuple is
          // needed for local transfer cleanup; durable ownership remains until its proof.
          operations.push(options.workspaceTransfer.close(environmentId));
        } else {
          const owner = await restoreNodeWorkerWorkspaceDrainOwner(record, resolveWorkspaceBinding);
          if (owner) {
            operations.push(stopEnvironmentOwner(owner, reason));
          }
        }
      }
    }
    await joinWorkerTunnelStops(operations);
  }

  return {
    observeProcesses,
    refreshProcessCustody,
    async runSessionCommand(
      binding: { environmentId: string; ownerEpoch: number; sessionId: string; sessionKey: string },
      command: WorkerWorkspaceCommand,
    ): Promise<NodeWorkerWorkspaceExecResult> {
      const authorize = () => {
        command.signal?.throwIfAborted();
        command.assertCurrent?.();
      };
      authorize();
      const record = options.getEnvironment(binding.environmentId);
      if (
        !record ||
        record.ownerEpoch !== binding.ownerEpoch ||
        !record.nodeDeviceId ||
        !record.bootstrapReceipt ||
        record.bootstrapReceipt.installKind !== "bundle"
      ) {
        throw new Error("Attached environment node workspace is unavailable");
      }
      if (record.sharedHost !== false) {
        const workspace = await resolveWorkspaceBinding?.(binding);
        authorize();
        if (
          workspace?.source.kind !== "device-folder" ||
          workspace.source.deviceId !== record.nodeDeviceId
        ) {
          throw new Error("Attached environment node workspace is unavailable");
        }
      }
      await this.start({
        environmentId: binding.environmentId,
        ownerEpoch: binding.ownerEpoch,
        sessionId: binding.sessionId,
        deviceId: record.nodeDeviceId,
        // The node workspace owns attached apps independently of this Gateway connection.
        // Closing its transport must not retire the still-live attachment's process scope.
        executionMode: "remote-exec",
        expectedBuild: record.bootstrapReceipt,
        authorize,
      });
      authorize();
      const entry = entries.get(binding.environmentId);
      if (
        !entry ||
        entry.ownerEpoch !== binding.ownerEpoch ||
        entry.sessionId !== binding.sessionId
      ) {
        throw new Error("Attached environment execution owner changed");
      }
      return await runWorkspaceCommand(entry, { ...command, sessionKey: binding.sessionKey });
    },
    bindWorkspaceBindingResolver(resolver: NodeWorkerWorkspaceBindingResolver): void {
      resolveWorkspaceBinding = resolver;
    },
    async start(request: NodeWorkerTunnelStartRequest): Promise<WorkerTurnTunnelHandle> {
      request.authorize?.();
      const current = entries.get(request.environmentId);
      const retiring = [...retiredEntries].filter(
        (entry) => entry.environmentId === request.environmentId,
      );
      if ([current, ...retiring].some((owner) => owner && owner.ownerEpoch > request.ownerEpoch)) {
        throw new Error("node worker tunnel owner epoch is stale");
      }
      if (current?.ownerEpoch === request.ownerEpoch) {
        if (
          current.abortController.signal.aborted ||
          current.executionMode !== request.executionMode ||
          current.deviceId !== request.deviceId ||
          current.sessionId !== request.sessionId ||
          !sameWorkerBuild(current.expectedBuild, request.expectedBuild)
        ) {
          throw new Error("node worker tunnel owner binding changed within one epoch");
        }
        const handle = await current.readiness.promise;
        // Recheck the joining caller without stopping the independently owned tunnel.
        request.authorize?.();
        return handle;
      }
      const readiness = createDeferredCore<WorkerTurnTunnelHandle>();
      void readiness.promise.catch(() => undefined);
      const entry: NodeTunnelEntry = {
        executionMode: request.executionMode,
        environmentId: request.environmentId,
        ownerEpoch: request.ownerEpoch,
        deviceId: request.deviceId,
        sessionId: request.sessionId,
        expectedBuild: request.expectedBuild,
        abortController: new AbortController(),
        launchTasks: new Set(),
        requestOwners: new Set(),
        workspaceTasks: new Set(),
        nativeWorkspaceLeases: new Map(),
        readiness,
      };
      entry.drainLocalWork = async () => {
        await measureGatewayCloseStep("shutdown.worker-environment.node-initialization", () =>
          entry.initialization?.catch(() => undefined),
        );
        await measureGatewayCloseStep("shutdown.worker-environment.node-launches", () =>
          Promise.allSettled(entry.launchTasks),
        );
        await measureGatewayCloseStep("shutdown.worker-environment.node-workspace-operations", () =>
          Promise.allSettled(entry.workspaceTasks),
        );
      };
      // Publish the new epoch before any teardown or initialization await so stop and replacement
      // can fence it, while exact same-owner callers share this readiness barrier.
      entries.set(entry.environmentId, entry);
      entry.initialization = (async () => {
        if (current) {
          await stopEntry(current);
        }
        await Promise.all(retiring.map((owner) => stopEnvironmentOwner(owner)));
        request.authorize?.();
        if (!isLiveEntry(entry)) {
          return;
        }
        const restoredWorkspace = resolveWorkspaceBinding
          ? await raceNodeWorkerOperation(
              resolveWorkspaceBinding({
                environmentId: request.environmentId,
                ownerEpoch: request.ownerEpoch,
                sessionId: request.sessionId,
              }),
              entry.abortController.signal,
            )
          : undefined;
        request.authorize?.();
        if (!isLiveEntry(entry)) {
          return;
        }
        if (restoredWorkspace?.source.kind === "device-folder") {
          if (restoredWorkspace.source.deviceId !== entry.deviceId) {
            throw new Error("Device folder does not belong to this workspace runner");
          }
          entry.deviceFolder = restoredWorkspace.remoteWorkspaceDir;
        }
        const created = createHandle(entry, restoredWorkspace);
        if (restoredWorkspace) {
          await drainWorkspace(entry, () => isEnvironmentOwner(entry));
        }
        await created.validateRestoredWorkspace(request.authorize);
        request.authorize?.();
        if (!isLiveEntry(entry)) {
          return;
        }
        entry.handle = created.handle;
        readiness.resolve(created.handle);
      })();
      void entry.initialization.catch((error: unknown) => {
        readiness.reject(error);
        // Startup already reports the owning error through readiness. Keep secondary cleanup
        // failures visible without replacing that shared result for concurrent callers.
        void stopEntry(entry).catch((cleanupError: unknown) => {
          tunnelLog.warn("node worker tunnel cleanup failed after initialization error", {
            environmentId: entry.environmentId,
            ownerEpoch: entry.ownerEpoch,
            error: boundedWorkerError(cleanupError),
          });
        });
      });
      return await readiness.promise;
    },
    beginClose,
    cleanupSignal: shutdown.signal,
    stop,
    async stopAll(): Promise<void> {
      const live = new Set(
        [...entries.values(), ...retiredEntries].map((entry) => entry.environmentId),
      );
      const tunnelStops = joinWorkerTunnelStops([
        ...[...live].map((environmentId) => stop(environmentId)),
        // Retained owners drain above even after their inventory retires.
        (async () => {
          try {
            // Return without awaiting so teardown failures stay outside this lookup catch.
            return joinWorkerTunnelStops(
              options
                .listEnvironments()
                .filter((record) => record.nodeDeviceId && !live.has(record.environmentId))
                .map((record) => stop(record.environmentId)),
            );
          } catch (error) {
            if (!(error instanceof WorkerEnvironmentInventoryClosedError)) {
              throw error;
            }
          }
        })(),
      ]);
      // Shared transfer state outlives every tunnel, even when a sibling's cleanup fails.
      const closeTransfers = () => options.workspaceTransfer.closeAll();
      await joinWorkerTunnelStops([tunnelStops, tunnelStops.then(closeTransfers, closeTransfers)]);
    },
    status(environmentId: string): WorkerTunnelStatus {
      const entry = entries.get(environmentId);
      if (!entry || entry.abortController.signal.aborted) {
        return "stopped";
      }
      return entry.handle ? "connected" : "connecting";
    },
  };
}

export type NodeWorkerTunnelManager = ReturnType<typeof createNodeWorkerTunnelManager>;
