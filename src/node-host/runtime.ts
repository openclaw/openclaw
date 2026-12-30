import type { OpenClawConfig } from "../config/config.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { throwCollectedErrors } from "../infra/error-graph-internal.js";
import { NODE_CLAUDE_SKILLS_MESSAGE_BYTES } from "../infra/node-claude-skill-protocol.js";
import {
  NODE_AGENT_CLI_CLAUDE_RUN_COMMAND,
  NODE_DUPLEX_INVOKE_IDLE_TIMEOUT_MS,
  NODE_WORKER_BUNDLE_INSTALL_COMMAND,
  NODE_WORKER_SANDBOX_EXEC_COMMAND,
  NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
  NODE_WORKER_WORKSPACE_PREPARE_COMMAND,
} from "../infra/node-commands.js";
import { createNodeDuplexEndpoint } from "../infra/node-duplex-framing.js";
import type { NodeWorkerCapacitySnapshot } from "../infra/node-runner-inventory.js";
import { ensureOpenClawCliOnPath } from "../infra/path-env.js";
import { ensureTerminalUploadCleanup } from "../infra/terminal-file-upload.js";
import { logDebug } from "../logger.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { OpenClawPluginNodeHostCommandIo } from "../plugins/types.js";
import type { OpenClawPluginNodeHostCommandContext } from "../plugins/types.node-host.js";
import { BoundedBuffer } from "../shared/bounded-buffer.js";
import { createDeferredCore } from "../shared/deferred.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../shared/node-desktop-stream.js";
import {
  NODE_WORKER_EXECUTION_ENV,
  parseNodeExecutionContext,
} from "../worker/node-execution-context.js";
import { NODE_WORKER_SANDBOX_EXEC_MESSAGE_BYTES } from "../worker/node-sandbox-exec-protocol.js";
import type { NodeWorkerProcessesChanged } from "../worker/worker-process-observation.js";
import { createNodeInvokeResponder, type NodeHostClient } from "./client.js";
import { resolveNodeDesktopHostConfig } from "./desktop-stream-command.js";
import type { NodeHostInvokeRuntime } from "./invoke-agent-cli-claude-handler.js";
import { requestsClaudeNodeSkillRuntime } from "./invoke-agent-cli-claude-params.js";
import { handleInvoke, type NodeInvokeRequestPayload } from "./invoke.js";
import { isNodeHostLauncherChild } from "./launcher-client.js";
import { listEnabledNodeHostMcpServers } from "./mcp-server-config.js";
import { startNodeHostMcpManager, type NodeHostMcpManager } from "./mcp.js";
import { buildNodeEventParams } from "./node-event-params.js";
import {
  dispatchNodeInvokeInput,
  registerNodeInvokeInputHandler,
  type NodeInvokeInputTarget,
} from "./node-invoke-input.js";
import { createNodeInvokeProgressWriter } from "./node-invoke-progress.js";
import { NodeWorkerBundleInstaller } from "./node-worker-bundle-installer.js";
import { resolveNodeWorkerContainerEngine } from "./node-worker-container-engine.js";
import { NodeWorkerContainerContextMismatchError } from "./node-worker-container-lifecycle.js";
import {
  captureNodeWorkerManagedIdentityTransport,
  captureNodeWorkerPlatformTrust,
} from "./node-worker-environment.js";
import { NodeWorkerMcpPolicy } from "./node-worker-mcp.js";
import { snapshotNodeWorkerNativeInference } from "./node-worker-native-inference.js";
import { createNodeWorkerSupervisor } from "./node-worker-supervisor.js";
import type { NodeWorkerTransferGateway } from "./node-worker-transfer-client.js";
import { NodeWorkerWorkspaceRuntime } from "./node-worker-workspace.js";
import {
  ensureNodeHostPluginRegistry,
  hasRegisteredNodeHostCommandActiveWork,
  isRegisteredNodeHostCommandDuplex,
  listRegisteredNodeHostCapsAndCommands,
  notifyRegisteredNodeHostCommandDisconnect,
  watchRegisteredNodeHostCommandAvailability,
} from "./plugin-node-host.js";
import {
  requireRequestedCommands,
  buildNodeHostManifest,
  createNodeHostInventory,
  sameNodeHostManifest,
  type NodeHostManifest,
  type NodeHostInventory,
} from "./runtime-manifest.js";
import { resolveExecutableTrustPathFromEnv, SkillBinsCache } from "./runtime-skill-bins.js";
import { scanNodeHostedSkills } from "./skills.js";
export type { NodeHostInventory } from "./runtime-manifest.js";

const DEFAULT_NODE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const WORKER_INITIALIZATION_RETRY_MS = 5_000;
const workerLog = createSubsystemLogger("node/worker");

function createNodeHostUpdatePause(params: {
  hasLocalActiveWork: () => boolean;
  hasWorkerActiveWork: () => Promise<boolean> | undefined;
}) {
  let updatePause = false;
  return {
    get isPaused() {
      return updatePause;
    },
    async tryPauseForUpdate(this: void) {
      if (updatePause || params.hasLocalActiveWork()) {
        return false;
      }
      updatePause = true;
      let admitted = false;
      try {
        const workerBusy = await params.hasWorkerActiveWork();
        admitted = !workerBusy && !params.hasLocalActiveWork();
        return admitted;
      } finally {
        if (!admitted) {
          updatePause = false;
        }
      }
    },
    resumeAfterUpdate(this: void) {
      updatePause = false;
    },
  };
}

type ActiveNodeInvoke = {
  controller: AbortController;
  framedFailure?: Error;
  input?: NodeInvokeInputTarget;
};

const MAX_PENDING_INVOKE_INPUT_BYTES = 64 * 1024;
declare const WORKER_DEPLOY_BUILD: boolean;

function ensureNodePathEnv(): string {
  ensureOpenClawCliOnPath();
  const current = process.env.PATH ?? "";
  if (current.trim()) {
    return current;
  }
  process.env.PATH = DEFAULT_NODE_PATH;
  return DEFAULT_NODE_PATH;
}

async function settleNodeHostCleanup(owners: Array<Promise<unknown> | undefined>): Promise<void> {
  const results = await Promise.allSettled(owners.filter((owner) => owner !== undefined));
  const errors = [
    ...new Set(results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))),
  ];
  throwCollectedErrors(errors, "node-host runtime cleanup failed");
}

export async function prepareNodeHostRuntime(params?: {
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  enableAgentRuns?: boolean;
  receivesLocalMcpPolicy?: true;
  forceWorkerRuns?: boolean;
  ephemeral?: boolean;
  installedAppsSharingEnabled?: boolean;
  desktopSharingEnabled?: boolean;
  nativeDesktopComputer?: NodeHostInvokeRuntime["nativeDesktopComputer"];
  commands?: readonly string[];
}) {
  const commandAllowlist = params?.commands === undefined ? undefined : new Set(params.commands);
  if (!commandAllowlist) {
    void ensureTerminalUploadCleanup();
  }
  const config = params?.config ?? (await captureRuntimeConfigAsyncReader()());
  const env = params?.env ?? process.env;
  const platform = process.platform;
  await ensureNodeHostPluginRegistry({ config, env, commandAllowlist });
  const pathEnv = ensureNodePathEnv();
  env.PATH = pathEnv;
  const installedAppsSharingEnabled =
    platform === "darwin" && params?.installedAppsSharingEnabled === true;
  const desktopHostConfig = resolveNodeDesktopHostConfig({
    config: config.desktop?.host,
    desktopSharingEnabled: params?.desktopSharingEnabled,
    platform,
    ephemeral: params?.ephemeral,
  });
  const availabilityContext = { config, env };
  const resolvePluginNodeHost = () =>
    listRegisteredNodeHostCapsAndCommands(
      availabilityContext,
      commandAllowlist ? { commandAllowlist } : {},
    );
  const pluginNodeHost = resolvePluginNodeHost();
  const claudePath =
    params?.enableAgentRuns === true && config.nodeHost?.agentRuns?.claude?.enabled === true
      ? await resolveExecutableTrustPathFromEnv("claude", pathEnv)
      : null;
  let workerRunsEnabled =
    !commandAllowlist &&
    (params?.forceWorkerRuns === true ||
      (config.nodeHost?.workerRuns?.enabled ?? platform !== "win32"));
  const containerIsolation = config.nodeHost?.workerRuns?.isolation === "container";
  const dedicatedNodeExecution =
    workerRunsEnabled && params?.ephemeral === true && !containerIsolation;
  const managedIdentityTransport = dedicatedNodeExecution
    ? captureNodeWorkerManagedIdentityTransport(env)
    : undefined;
  const platformTrust = dedicatedNodeExecution ? captureNodeWorkerPlatformTrust(env) : undefined;
  const executionContext = dedicatedNodeExecution
    ? parseNodeExecutionContext(env[NODE_WORKER_EXECUTION_ENV])
    : undefined;
  const workspaceOptions = {
    env,
    containerIsolation,
    gatewayProxyEnv: dedicatedNodeExecution ? env : undefined,
    filesystemIsolation: config.nodeHost?.workerRuns?.isolation === "filesystem",
    ephemeral: params?.ephemeral,
    managedIdentityTransport,
    platformTrust,
    executionContext,
    folders: config.nodeHost?.workerRuns?.folders,
  };
  let preparedWorkerWorkspace: NodeWorkerWorkspaceRuntime | undefined;
  let preparedContainerSupervisor: ReturnType<typeof createNodeWorkerSupervisor> | undefined;
  let preparedContainerCapacity: NodeWorkerCapacitySnapshot | undefined;
  let preparedContainerInitialized = false;
  let workerCleanupIncomplete = false;
  let publishContainerCapacity: ((capacity: NodeWorkerCapacitySnapshot) => void) | undefined;
  let publishProcessChanges: ((binding: NodeWorkerProcessesChanged) => void) | undefined;
  let workerHostingDisabledReason: string | undefined;
  const disablePreparedWorkerHosting = async (error: unknown) => {
    let failure = error;
    workerCleanupIncomplete ||= error instanceof NodeWorkerContainerContextMismatchError;
    try {
      await preparedContainerSupervisor?.close();
    } catch (closeError) {
      workerCleanupIncomplete = true;
      if (closeError !== error) {
        failure = new Error(`${String(error)}; supervisor cleanup failed: ${String(closeError)}`);
      }
    }
    workerRunsEnabled = false;
    preparedWorkerWorkspace = undefined;
    preparedContainerSupervisor = undefined;
    preparedContainerCapacity = undefined;
    workerHostingDisabledReason = failure instanceof Error ? failure.message : String(failure);
  };
  if (workerRunsEnabled) {
    try {
      preparedWorkerWorkspace = new NodeWorkerWorkspaceRuntime(workspaceOptions);
      await preparedWorkerWorkspace.checkAdmission();
    } catch (error) {
      await disablePreparedWorkerHosting(error);
    }
  }
  if (workerRunsEnabled && containerIsolation) {
    try {
      if (platform === "win32") {
        throw new Error(
          'Container-isolated node workers are unsupported on Windows because native paths cannot be mounted at their container paths; run the node host on Linux or macOS, or set isolation to "none".',
        );
      }
      const containerEngine = await resolveNodeWorkerContainerEngine({ env });
      preparedContainerSupervisor = createNodeWorkerSupervisor({
        env,
        capacity: config.nodeHost?.workerRuns?.capacity,
        workspace: preparedWorkerWorkspace,
        containerEngine,
        containerImage: config.nodeHost?.workerRuns?.containerImage || undefined,
        onCapacityChanged: (capacity) => {
          preparedContainerCapacity = capacity;
          publishContainerCapacity?.(capacity);
        },
        onProcessesChanged: (binding) => publishProcessChanges?.(binding),
      });
      try {
        await preparedContainerSupervisor.initialize();
        preparedContainerInitialized = true;
      } catch (error) {
        if (error instanceof NodeWorkerContainerContextMismatchError) {
          await disablePreparedWorkerHosting(error);
        } else {
          logDebug(`node-host: worker capacity reconciliation failed: ${String(error)}`);
        }
      }
    } catch (error) {
      await disablePreparedWorkerHosting(error);
    }
  }
  const subprocessWorkers = workerRunsEnabled && !containerIsolation;
  const localMcpEnabled =
    params?.receivesLocalMcpPolicy === true &&
    subprocessWorkers &&
    listEnabledNodeHostMcpServers(config.nodeHost?.mcp?.servers).length > 0;
  const nativeInferenceSnapshot = subprocessWorkers
    ? await snapshotNodeWorkerNativeInference(config, env, platform)
    : undefined;
  const skills =
    commandAllowlist || config.nodeHost?.skills?.enabled === false ? null : scanNodeHostedSkills();
  const systemRunPty =
    platform === "linux" &&
    !(typeof WORKER_DEPLOY_BUILD === "boolean" && WORKER_DEPLOY_BUILD) &&
    (!commandAllowlist || commandAllowlist.has("system.run")) &&
    (await import("@lydell/node-pty").then(
      () => true,
      () => false,
    ));
  const buildManifest = (pluginManifest: typeof pluginNodeHost) =>
    buildNodeHostManifest({
      pluginManifest,
      commandAllowlist,
      systemRunPty,
      claudeEnabled: Boolean(claudePath),
      installedAppsSharingEnabled,
      desktopStreamingEnabled: desktopHostConfig.enabled,
      ephemeral: params?.ephemeral === true,
      selfUpdate: isNodeHostLauncherChild() && params?.ephemeral !== true,
      pathEnv,
    });
  const manifest = requireRequestedCommands(buildManifest(pluginNodeHost), commandAllowlist);

  return {
    manifest,
    workerHostingEnabled: workerRunsEnabled,
    ...(workerRunsEnabled && workspaceOptions.folders?.length !== 0
      ? { deviceFoldersEnabled: true as const }
      : {}),
    preparedWorkspacesEnabled: workerRunsEnabled && params?.ephemeral === true,
    ...(localMcpEnabled ? { localMcpEnabled: true as const } : {}),
    nativeInferenceEnabled: workerRunsEnabled && nativeInferenceSnapshot !== undefined,
    ...(workerRunsEnabled &&
    config.nodeHost?.workerRuns?.isolation !== undefined &&
    config.nodeHost.workerRuns.isolation !== "none"
      ? { workerIsolation: config.nodeHost.workerRuns.isolation }
      : {}),
    ...(commandAllowlist ? { restrictedSurface: true as const } : {}),
    ...(workerHostingDisabledReason ? { workerHostingDisabledReason } : {}),
    initialInventory: createNodeHostInventory(skills, pluginNodeHost.nodePluginTools),
    start({
      client,
      onInventoryChanged,
      onManifestChanged,
      onRunnerCapacityChanged,
      onProcessesChanged,
      onWorkerHostingDisabled,
    }: {
      client: NodeHostClient;
      onInventoryChanged?: (inventory: NodeHostInventory) => void;
      onManifestChanged?: (manifest: NodeHostManifest) => void;
      onRunnerCapacityChanged?: (capacity: NodeWorkerCapacitySnapshot) => void;
      onProcessesChanged?: (binding: NodeWorkerProcessesChanged) => void;
      onWorkerHostingDisabled?: (reason: string) => void;
    }) {
      const mcpAbort = new AbortController();
      let closing = false;
      let closePromise: Promise<void> | undefined;
      let supervisorClose: Promise<void> | undefined;
      let mcpClose: Promise<void> | undefined;
      let initializationRetry: ReturnType<typeof setTimeout> | undefined;
      publishProcessChanges = onProcessesChanged;
      const workerWorkspace = preparedWorkerWorkspace;
      const workerBundleInstaller = workerRunsEnabled
        ? new NodeWorkerBundleInstaller({ env })
        : undefined;
      let manager: NodeHostMcpManager | undefined;
      const localMcpPolicy = localMcpEnabled ? new NodeWorkerMcpPolicy() : undefined;
      let workerSupervisor =
        preparedContainerSupervisor ??
        (workerRunsEnabled
          ? createNodeWorkerSupervisor({
              env,
              capacity: config.nodeHost?.workerRuns?.capacity,
              nativeInferenceSnapshot,
              executionContext,
              filesystemIsolation: config.nodeHost?.workerRuns?.isolation === "filesystem",
              managedIdentityTransport,
              platformTrust,
              onCapacityChanged: onRunnerCapacityChanged,
              onProcessesChanged: publishProcessChanges,
              workspace: workerWorkspace,
            })
          : undefined);
      if (preparedContainerSupervisor) {
        publishContainerCapacity = onRunnerCapacityChanged;
        if (preparedContainerCapacity) {
          onRunnerCapacityChanged?.(preparedContainerCapacity);
        }
      }
      const initializeWorkerSupervisor = () => {
        const supervisor = workerSupervisor;
        if (!supervisor || closing) {
          return;
        }
        void supervisor.initialize().catch(async (error: unknown) => {
          logDebug(`node-host: worker capacity reconciliation failed: ${String(error)}`);
          if (closing || workerSupervisor !== supervisor) {
            return;
          }
          if (error instanceof NodeWorkerContainerContextMismatchError) {
            workerCleanupIncomplete = true;
            workerSupervisor = undefined;
            onWorkerHostingDisabled?.(error.message);
            await supervisor.close().catch((closeError: unknown) => {
              logDebug(`node-host: worker supervisor cleanup failed: ${String(closeError)}`);
            });
            return;
          }
          initializationRetry = setTimeout(() => {
            initializationRetry = undefined;
            initializeWorkerSupervisor();
          }, WORKER_INITIALIZATION_RETRY_MS);
          initializationRetry.unref?.();
        });
      };
      if (workerSupervisor && !preparedContainerInitialized) {
        initializeWorkerSupervisor();
      }
      let skillBins = new SkillBinsCache(client, pathEnv);
      const activeInvokes = new Map<string, ActiveNodeInvoke>();
      const pendingInvokes = new Set<Promise<void>>();
      let provisioningInvokes = 0;
      let manifestChangePending = false;
      let disconnectCleanup: Promise<void> = Promise.resolve();
      let pendingDisconnectCleanups = 0;
      let disconnectCleanupFailed = false;
      const pluginCommandContext: OpenClawPluginNodeHostCommandContext = {
        sendNodeEvent: async (event, payload) =>
          await client.request("node.event", buildNodeEventParams(event, payload)),
        ...(workerWorkspace
          ? {
              acquireManagedWorkspaceAsync: (request) =>
                workerWorkspace.acquireManagedWorkspaceAsync(request),
              acquireManagedWorkspace: (request) =>
                workerWorkspace.acquireManagedWorkspace(request),
            }
          : {}),
      };
      let currentPluginNodeHost = pluginNodeHost;
      let currentManifest = manifest;
      let gatewayConnection: NodeWorkerTransferGateway | undefined;
      let mcpStartupComplete = Boolean(commandAllowlist);
      const publishInventory = () =>
        onInventoryChanged?.(
          createNodeHostInventory(
            skills,
            currentPluginNodeHost.nodePluginTools,
            manager?.descriptors,
          ),
        );
      const startup = commandAllowlist
        ? Promise.resolve(undefined)
        : startNodeHostMcpManager(config.nodeHost?.mcp?.servers, {
            ...(config.mcp?.apps?.enabled === true ? { elicitationClient: client } : {}),
            signal: mcpAbort.signal,
            onDescriptorsChanged: () => {
              if (!closing && manager) {
                publishInventory();
              }
            },
          }).then((resolved) => {
            manager = resolved;
            mcpStartupComplete = true;
            if (!closing) {
              publishInventory();
            }
            return resolved;
          });
      const refreshAvailability = () => {
        if (closing) {
          return;
        }
        const nextPluginNodeHost = resolvePluginNodeHost();
        const nextManifest = buildManifest(nextPluginNodeHost);
        currentPluginNodeHost = nextPluginNodeHost;
        if (!sameNodeHostManifest(currentManifest, nextManifest)) {
          if (provisioningInvokes > 0) {
            manifestChangePending = true;
            return;
          }
          currentManifest = nextManifest;
          onManifestChanged?.(nextManifest);
        }
        publishInventory();
      };
      const stopAvailabilityWatch = onManifestChanged
        ? watchRegisteredNodeHostCommandAvailability(
            availabilityContext,
            refreshAvailability,
            commandAllowlist,
          )
        : async () => {};
      if (onManifestChanged) {
        refreshAvailability();
      }
      const updatePause = createNodeHostUpdatePause({
        hasLocalActiveWork: () =>
          closing ||
          !mcpStartupComplete ||
          pendingInvokes.size > 0 ||
          pendingDisconnectCleanups > 0 ||
          disconnectCleanupFailed ||
          hasRegisteredNodeHostCommandActiveWork() ||
          workerCleanupIncomplete,
        hasWorkerActiveWork: async () => {
          if (await workerSupervisor?.hasActiveWork()) {
            return true;
          }
          await workerSupervisor?.retireIdle();
          return false;
        },
      });
      return {
        async invoke(frame: NodeInvokeRequestPayload) {
          if (frame.command === NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND) {
            workerLog.debug("Worker launch phase", {
              phase: "rpc-received",
              invokeId: frame.id,
              launchId: frame.idempotencyKey,
            });
          }
          if (closing) {
            return;
          }
          if (updatePause.isPaused) {
            await createNodeInvokeResponder(client, frame).error(
              "UNAVAILABLE",
              "node host is updating; retry shortly",
            );
            return;
          }
          const settled = createDeferredCore();
          pendingInvokes.add(settled.promise);
          const provisioning =
            frame.command === NODE_WORKER_BUNDLE_INSTALL_COMMAND ||
            frame.command === NODE_WORKER_WORKSPACE_PREPARE_COMMAND;
          if (provisioning) {
            provisioningInvokes++;
          }
          const localMcp = localMcpPolicy?.sessionForCommand(frame.command, manager);
          const controller = new AbortController();
          const active: ActiveNodeInvoke = { controller };
          activeInvokes.get(frame.id)?.controller.abort();
          activeInvokes.set(frame.id, active);
          try {
            try {
              await disconnectCleanup;
            } catch {
              if (!closing && !controller.signal.aborted) {
                await createNodeInvokeResponder(client, frame).error(
                  "UNAVAILABLE",
                  "Node disconnect cleanup failed. Reconnect the node to retry cleanup.",
                );
              }
              return;
            }
            if (closing || controller.signal.aborted) {
              return;
            }
            if (commandAllowlist && !currentManifest.commands.includes(frame.command)) {
              await createNodeInvokeResponder(client, frame).error(
                "UNAVAILABLE",
                "command not advertised by this node",
              );
              return;
            }
            const claudeSkills =
              frame.command === NODE_AGENT_CLI_CLAUDE_RUN_COMMAND &&
              requestsClaudeNodeSkillRuntime(frame.paramsJSON);
            const sandboxExec = frame.command === NODE_WORKER_SANDBOX_EXEC_COMMAND;
            const duplexCommand =
              claudeSkills || sandboxExec || isRegisteredNodeHostCommandDuplex(frame.command);
            const progressEnabled = duplexCommand || frame.command === NODE_DESKTOP_STREAM_COMMAND;
            const input: NodeInvokeInputTarget | undefined = duplexCommand
              ? {
                  nextInputSeq: 0,
                  pendingInput: new BoundedBuffer<string>(
                    MAX_PENDING_INVOKE_INPUT_BYTES,
                    {
                      mode: "fail-closed",
                      onOverflow: () =>
                        controller.abort(
                          new Error("terminal input exceeded the 64 KiB pre-spawn buffer"),
                        ),
                    },
                    (payload) => Buffer.byteLength(payload, "utf8"),
                  ),
                  inputFailed: false,
                }
              : undefined;
            active.input = input;
            const progress = progressEnabled
              ? createNodeInvokeProgressWriter({
                  client,
                  frame,
                  idleTimeoutMs: NODE_DUPLEX_INVOKE_IDLE_TIMEOUT_MS,
                  signal: controller.signal,
                  onError: () => controller.abort(),
                })
              : undefined;
            if (duplexCommand) {
              progress?.startHeartbeats();
            }
            const framedIo =
              input && progress
                ? createNodeDuplexEndpoint({
                    ...(claudeSkills ? { maxMessageBytes: NODE_CLAUDE_SKILLS_MESSAGE_BYTES } : {}),
                    ...(sandboxExec
                      ? { maxMessageBytes: NODE_WORKER_SANDBOX_EXEC_MESSAGE_BYTES }
                      : {}),
                    sendFrame: async (payload) => await progress.write(JSON.stringify(payload)),
                    onError: (error) => {
                      active.framedFailure = error;
                      controller.abort(error);
                    },
                  })
                : undefined;
            if (framedIo) {
              controller.signal.addEventListener("abort", () => framedIo.close(), { once: true });
            }
            let framedInputRegistered = false;
            const pluginCommandIo: OpenClawPluginNodeHostCommandIo | undefined =
              input && progress && framedIo
                ? {
                    signal: controller.signal,
                    emitChunk: async (chunk) => await progress.write(chunk),
                    onInput: (callback) => {
                      if (activeInvokes.get(frame.id) === active) {
                        registerNodeInvokeInputHandler(input, callback);
                      }
                    },
                    frames: {
                      send: async (message) => await framedIo.send(message),
                      onMessage: (callback) => {
                        const unsubscribe = framedIo.onMessage(callback);
                        if (!framedInputRegistered) {
                          framedInputRegistered = true;
                          registerNodeInvokeInputHandler(input, (payloadJSON) => {
                            try {
                              framedIo.receive(payloadJSON);
                            } catch (error) {
                              controller.abort(error);
                            }
                          });
                          void framedIo.sendReady().catch(controller.abort.bind(controller));
                        }
                        return unsubscribe;
                      },
                    },
                  }
                : undefined;
            try {
              await handleInvoke(frame, client, skillBins, manager, {
                ...(claudePath ? { claudePath } : {}),
                signal: controller.signal,
                pluginCommandIo,
                localMcp,
                ...(framedIo && progress
                  ? {
                      flushPluginCommandIo: async () => {
                        await framedIo.drain();
                        await progress.flush();
                      },
                    }
                  : {}),
                canReportAbortedFailure: (error) =>
                  controller.signal.aborted &&
                  error === active.framedFailure &&
                  error === controller.signal.reason &&
                  activeInvokes.get(frame.id) === active,
                ...(gatewayConnection?.url ? { gatewayUrl: gatewayConnection.url } : {}),
                ...(gatewayConnection?.tlsFingerprint
                  ? { gatewayTlsFingerprint: gatewayConnection.tlsFingerprint }
                  : {}),
                ...(gatewayConnection?.cloudflareAccess
                  ? { gatewayCloudflareAccess: gatewayConnection.cloudflareAccess }
                  : {}),
                desktopHostConfig,
                nativeDesktopComputer: params?.nativeDesktopComputer,
                ...(progress ? { emitProgress: (text) => progress.write(text) } : {}),
                installedAppsSharingEnabled,
                pluginCommandContext,
                ...(params?.ephemeral === true && !commandAllowlist
                  ? { workerComputer: { capabilities: () => resolvePluginNodeHost().computerUse } }
                  : {}),
                ...(workerBundleInstaller ? { workerBundleInstaller } : {}),
                ...(workerSupervisor ? { workerSupervisor } : {}),
                ...(workerWorkspace ? { workerWorkspace } : {}),
              });
            } finally {
              framedIo?.close();
              progress?.stop();
              await progress?.flush();
            }
          } finally {
            if (activeInvokes.get(frame.id) === active) {
              activeInvokes.delete(frame.id);
            }
            pendingInvokes.delete(settled.promise);
            settled.resolve();
            if (provisioning && --provisioningInvokes === 0 && manifestChangePending) {
              manifestChangePending = false;
              refreshAvailability();
            }
          }
        },
        handleInput(invokeId: string, seq: number, payloadJSON: string) {
          const input = activeInvokes.get(invokeId)?.input;
          if (!dispatchNodeInvokeInput(input, seq, payloadJSON)) {
            logDebug(`node-host: dropped inactive or duplicate input for invoke ${invokeId}`);
          }
        },
        cancel(invokeId: string) {
          activeInvokes.get(invokeId)?.controller.abort();
        },
        setLocalMcpAllowed: (allowed: boolean) => localMcpPolicy?.setAllowed(allowed),
        cancelAll() {
          localMcpPolicy?.setAllowed(false);
          skillBins = new SkillBinsCache(client, pathEnv);
          pendingDisconnectCleanups += 1;
          const idleCleanup = workerSupervisor?.retireIdle();
          const cleanup = settleNodeHostCleanup([
            disconnectCleanup.catch(() => {}).then(notifyRegisteredNodeHostCommandDisconnect),
            idleCleanup,
          ]).finally(() => {
            pendingDisconnectCleanups -= 1;
          });
          disconnectCleanup = cleanup;
          void cleanup.then(
            () => {
              if (disconnectCleanup === cleanup) {
                disconnectCleanupFailed = false;
              }
            },
            (error: unknown) => {
              if (disconnectCleanup === cleanup) {
                disconnectCleanupFailed = true;
              }
              logDebug(`node-host: disconnect cleanup failed: ${String(error)}`);
            },
          );
          for (const active of activeInvokes.values()) {
            active.controller.abort();
          }
          activeInvokes.clear();
          return cleanup;
        },
        tryPauseForUpdate: updatePause.tryPauseForUpdate,
        localAgentSessionConfig: () =>
          resolvePluginNodeHost().readsLocalAgentSessions ? config : undefined,
        resumeAfterUpdate: updatePause.resumeAfterUpdate,
        updateGatewayConnection(connection?: NodeWorkerTransferGateway & { bootId?: string }) {
          gatewayConnection = connection;
          if (connection && workerWorkspace) {
            workerWorkspace.quiescence.gatewayBootId = connection.bootId;
          }
        },
        close(): Promise<void> {
          if (closePromise) {
            return closePromise;
          }
          const wasClosing = closing;
          closing = true;
          const completion = createDeferredCore();
          closePromise = completion.promise;
          const closeOwners = async () => {
            if (!wasClosing && initializationRetry) {
              clearTimeout(initializationRetry);
              initializationRetry = undefined;
            }
            if (!wasClosing || disconnectCleanupFailed) {
              void this.cancelAll();
            }
            const watcherClose = stopAvailabilityWatch();
            mcpAbort.abort();
            const disconnectClose = disconnectCleanup;
            supervisorClose ??= Promise.resolve()
              .then(() => workerSupervisor?.close())
              .catch((error: unknown) => {
                supervisorClose = undefined;
                throw error;
              });
            mcpClose ??= startup.then((resolved) => resolved?.close());
            await settleNodeHostCleanup([
              watcherClose,
              disconnectClose,
              supervisorClose,
              mcpClose,
              ...pendingInvokes,
            ]);
          };
          void closeOwners().then(completion.resolve, (error: unknown) => {
            closePromise = undefined;
            completion.reject(error);
          });
          return completion.promise;
        },
      };
    },
  };
}
