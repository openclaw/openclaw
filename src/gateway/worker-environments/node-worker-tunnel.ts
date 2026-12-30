import { addTimerTimeoutGraceMs } from "@openclaw/normalization-core/number-coercion";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { sleepWithAbort } from "../../infra/backoff.js";
import {
  NODE_WORKER_SANDBOX_EXEC_COMMAND,
  NODE_WORKER_WORKSPACE_EXEC_COMMAND,
} from "../../infra/node-commands.js";
import {
  createNodeRunnerInventoryIssueError,
  NODE_RUNNER_UPDATE_REQUIRED_ISSUE,
  resolveNodeSandboxExecIssue,
  NODE_WORKER_WORKSPACE_QUIESCENCE_VERSION,
  NODE_WORKSPACE_RESULT_VERSION,
  NODE_WORKSPACE_GIT_INSPECTION_VERSION,
} from "../../infra/node-runner-inventory.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getProcessCleanupBudget } from "../../process/supervisor/cleanup-budget.js";
import { assertionSucceeds } from "../../shared/assertion.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  NODE_WORKER_SANDBOX_EXEC_MESSAGE_BYTES,
  type NodeWorkerSandboxExecRequest,
} from "../../worker/node-sandbox-exec-protocol.js";
import {
  NODE_WORKER_WORKSPACE_TIMEOUT_MAX_MS,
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
import {
  isWorkerGitInspectionCommand,
  NODE_WORKSPACE_GIT_INSPECTION_COMMAND,
} from "../../worker/workspace-git-policy.js";
import type { NodeWorkerSupervisorTransport } from "../node-registry-private.js";
import { measureGatewayCloseStep } from "../restart-trace.js";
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
import { readWorkerProjectPreparation } from "./preparation-identity.schema.js";
import {
  WorkerEnvironmentInventoryClosedError,
  WorkerEnvironmentMutationPendingError,
} from "./store-errors.js";
import {
  RETRYABLE_NODE_WORKER_TRANSPORT_CODES,
  joinWorkerTunnelStops,
  WorkerTunnelOwnerDisconnectedError,
  type WorkerTunnelStopReason,
  type WorkerTunnelStatus,
  type WorkerWorkspaceTunnelHandle,
  type WorkerWorkspaceCommand,
} from "./tunnel-contract.js";
import { boundedWorkerError } from "./worker-error.js";
import { workerWorkspaceCommandSucceeded } from "./workspace-sync-helpers.js";

const getDefaultCommandTimeoutMs = () =>
  Math.min(
    resolveTimeoutMs("gateway.node-worker-tunnel.command", 60_000),
    NODE_WORKER_WORKSPACE_TIMEOUT_MAX_MS,
  );
const COMMAND_RESULT_GRACE_MS = 5_000;
const RETRY_DELAY_MS = 100;
const WORKSPACE_DIAGNOSTIC_MAX_CHARS = 500;
const tunnelLog = createSubsystemLogger("gateway/worker-tunnel");

export type { NodeWorkerWorkspaceBindingResolver };

type NodeWorkerSessionBinding = {
  environmentId: string;
  ownerEpoch: number;
  sessionId: string;
  sessionKey: string;
};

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
    const remainingMs = (getProcessCleanupBudget()?.deadline ?? Infinity) - performance.now();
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

  const hasDurableBinding = (entry: NodeTunnelEntry): boolean => {
    const current = options.getEnvironment(entry.environmentId);
    return Boolean(
      current &&
      current.ownerEpoch === entry.ownerEpoch &&
      current.bootstrapReceipt &&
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
      timeoutMs: getDefaultCommandTimeoutMs(),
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
    const requestedTimeoutMs = command.timeoutMs ?? getDefaultCommandTimeoutMs();
    const commandTimeoutMs = command.transfer
      ? requestedTimeoutMs
      : Math.min(requestedTimeoutMs, NODE_WORKER_WORKSPACE_TIMEOUT_MAX_MS);
    const transportTimeoutMs =
      addTimerTimeoutGraceMs(
        commandTimeoutMs,
        resolveTimeoutMs(
          "gateway.node-worker-tunnel.command-result-grace",
          COMMAND_RESULT_GRACE_MS,
        ),
      ) ?? commandTimeoutMs;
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
      ...(command.transfer && commandTimeoutMs > NODE_WORKER_WORKSPACE_TIMEOUT_MAX_MS
        ? {}
        : { timeoutMs: commandTimeoutMs }),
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
          ...(input.transfer ? { workTimeoutMs: commandTimeoutMs } : {}),
          signal,
          onDispatchReady: () => {
            if (input.quiescence?.action === "acquire") {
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
    handle: WorkerWorkspaceTunnelHandle;
    validateRestoredWorkspace: (authorize?: () => void) => Promise<void>;
  } => {
    const readWorkspaceCapabilities = async () => {
      const { node } = await findNode(entry, entry.abortController.signal);
      if (!isLiveEntry(entry)) {
        throw new Error("node worker workspace authority closed");
      }
      return node.workerHost;
    };
    const { validateRestoredWorkspace, ...workspaceActions } = createNodeWorkerWorkspaceActions({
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
      supportsGitInspection: async () =>
        (await readWorkspaceCapabilities()).workspaceGitInspection ===
        NODE_WORKSPACE_GIT_INSPECTION_VERSION,
      workspaceTransfer: options.workspaceTransfer,
      runWorkspaceCommand: (command) => runWorkspaceCommand(entry, command),
    });
    const handle: WorkerWorkspaceTunnelHandle = {
      ...workspaceActions,
      environmentId: entry.environmentId,
      ownerEpoch: entry.ownerEpoch,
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
            timeoutMs: getDefaultCommandTimeoutMs(),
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
        retiredEntries.delete(entry);
      }
    })().finally(() => {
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
      const record = options.getEnvironment(environmentId);
      if (record?.nodeDeviceId && (ownerEpoch === undefined || record.ownerEpoch === ownerEpoch)) {
        if (reason === "provider-destroying" || reason === "provider-destroyed") {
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

  async function acquireSessionOwner(
    binding: NodeWorkerSessionBinding,
    authorize: () => void,
    access: { requireDeviceFolder: boolean },
  ): Promise<NodeTunnelEntry> {
    authorize();
    const record = options.getEnvironment(binding.environmentId);
    if (
      !record ||
      record.ownerEpoch !== binding.ownerEpoch ||
      !record.nodeDeviceId ||
      !record.bootstrapReceipt
    ) {
      throw new Error("Attached environment node workspace is unavailable");
    }
    if (record.sharedHost !== false) {
      const workspace = await resolveWorkspaceBinding?.(binding);
      authorize();
      if (
        workspace?.source.kind === "device-folder"
          ? workspace.source.deviceId !== record.nodeDeviceId
          : access.requireDeviceFolder
      ) {
        throw new Error("Attached environment node workspace is unavailable");
      }
    }
    await manager.start({
      environmentId: binding.environmentId,
      ownerEpoch: binding.ownerEpoch,
      sessionId: binding.sessionId,
      deviceId: record.nodeDeviceId,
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
    return entry;
  }

  const manager = {
    observeProcesses: createNodeWorkerProcessObserver({ ...options, gatewayNamespace }),
    async runSessionCommand(
      binding: NodeWorkerSessionBinding,
      command: WorkerWorkspaceCommand,
    ): Promise<NodeWorkerWorkspaceExecResult> {
      const entry = await acquireSessionOwner(
        binding,
        () => {
          command.signal?.throwIfAborted();
          command.assertCurrent?.();
        },
        { requireDeviceFolder: true },
      );
      return await runWorkspaceCommand(entry, { ...command, sessionKey: binding.sessionKey });
    },
    async openSandboxProcess(
      binding: NodeWorkerSessionBinding & { workspaceDir: string },
      request: Pick<NodeWorkerSandboxExecRequest, "argv" | "cwd" | "env" | "stdin" | "pty"> & {
        signal: AbortSignal;
        assertCurrent: () => void;
      },
    ) {
      const authorize = () => {
        request.signal.throwIfAborted();
        request.assertCurrent();
      };
      const entry = await acquireSessionOwner(binding, authorize, {
        requireDeviceFolder: false,
      });
      const signal = AbortSignal.any([entry.abortController.signal, request.signal]);
      const { node, transport } = await findNode(entry, signal);
      authorize();
      const sandboxIssue =
        resolveNodeSandboxExecIssue(node.workerHost) ??
        (transport.openDuplex ? undefined : NODE_RUNNER_UPDATE_REQUIRED_ISSUE);
      if (sandboxIssue || !transport.openDuplex) {
        throw createNodeRunnerInventoryIssueError(
          node.nodeId,
          sandboxIssue ?? NODE_RUNNER_UPDATE_REQUIRED_ISSUE,
        );
      }
      let started = false;
      const channel = await transport.openDuplex({
        node,
        command: NODE_WORKER_SANDBOX_EXEC_COMMAND,
        params: {
          gatewayNamespace,
          environmentId: binding.environmentId,
          sessionId: binding.sessionId,
          sessionKey: binding.sessionKey,
          ownerEpoch: binding.ownerEpoch,
          workspaceDir: binding.workspaceDir,
          cwd: request.cwd,
          argv: request.argv,
          env: request.env,
          stdin: request.stdin,
          pty: request.pty,
        } satisfies NodeWorkerSandboxExecRequest,
        signal,
        maxMessageBytes: NODE_WORKER_SANDBOX_EXEC_MESSAGE_BYTES,
        isDispatchAuthorized: () =>
          isEnvironmentOwner(entry) &&
          entry.ownerEpoch === binding.ownerEpoch &&
          entry.sessionId === binding.sessionId &&
          (started || assertionSucceeds(authorize)),
      });
      started = true;
      return channel;
    },
    bindWorkspaceBindingResolver(resolver: NodeWorkerWorkspaceBindingResolver): void {
      resolveWorkspaceBinding = resolver;
    },
    async start(request: NodeWorkerTunnelStartRequest): Promise<WorkerWorkspaceTunnelHandle> {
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
        request.authorize?.();
        return handle;
      }
      const readiness = createDeferredCore<WorkerWorkspaceTunnelHandle>();
      void readiness.promise.catch(() => undefined);
      const entry: NodeTunnelEntry = {
        executionMode: request.executionMode,
        environmentId: request.environmentId,
        ownerEpoch: request.ownerEpoch,
        deviceId: request.deviceId,
        sessionId: request.sessionId,
        expectedBuild: request.expectedBuild,
        abortController: new AbortController(),
        workspaceTasks: new Set(),
        nativeWorkspaceLeases: new Map(),
        readiness,
      };
      entry.drainLocalWork = async () => {
        await measureGatewayCloseStep("shutdown.worker-environment.node-initialization", () =>
          entry.initialization?.catch(() => undefined),
        );
        await measureGatewayCloseStep("shutdown.worker-environment.node-workspace-operations", () =>
          Promise.allSettled(entry.workspaceTasks),
        );
      };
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
    async stopAll(retryPendingAfter?: Promise<void>): Promise<void> {
      const live = new Set(
        [...entries.values(), ...retiredEntries].map((entry) => entry.environmentId),
      );
      const tunnelStops = joinWorkerTunnelStops([
        ...[...live].map((environmentId) => stop(environmentId)),
        (async () => {
          try {
            return joinWorkerTunnelStops(
              options
                .listEnvironments()
                .filter((record) => record.nodeDeviceId && !live.has(record.environmentId))
                .map((record) =>
                  stop(record.environmentId).catch(async (error: unknown) => {
                    if (
                      !retryPendingAfter ||
                      !(error instanceof WorkerEnvironmentMutationPendingError)
                    ) {
                      throw error;
                    }
                    await retryPendingAfter;
                    await stop(record.environmentId);
                  }),
                ),
            );
          } catch (error) {
            if (!(error instanceof WorkerEnvironmentInventoryClosedError)) {
              throw error;
            }
          }
        })(),
      ]);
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
  return manager;
}

export type NodeWorkerTunnelManager = ReturnType<typeof createNodeWorkerTunnelManager>;
