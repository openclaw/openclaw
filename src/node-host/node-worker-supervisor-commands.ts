import { spawn } from "node:child_process";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CloudflareAccessCredentials } from "../../packages/gateway-client/src/cloudflare-access.js";
import type {
  SessionsProcessesListResult,
  SessionsProcessesStopResult,
} from "../../packages/gateway-protocol/src/schema/session-processes.js";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import {
  boundedWorkerError,
  boundedWorkerErrorWithCode,
} from "../gateway/worker-environments/worker-error.js";
import {
  NODE_WORKER_BUNDLE_INSTALL_COMMAND,
  NODE_WORKER_CAPACITY_EXHAUSTED_ERROR_CODE,
  NODE_WORKER_DESKTOP_LAUNCH_COMMAND,
  NODE_WORKER_DESKTOP_STREAM_COMMAND,
  NODE_WORKER_ENVIRONMENT_STOP_COMMAND,
  NODE_WORKER_PROCESSES_COMMAND,
  NODE_WORKER_PORTAL_STREAM_COMMAND,
  NODE_WORKER_SANDBOX_EXEC_COMMAND,
  NODE_WORKER_SUPERVISOR_CANCEL_COMMAND,
  NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
  NODE_WORKER_SUPERVISOR_STATUS_COMMAND,
  NODE_WORKER_WORKSPACE_EXEC_COMMAND,
  NODE_WORKER_WORKSPACE_PREPARE_COMMAND,
  NODE_WORKER_WORKSPACE_RETAIN_COMMAND,
} from "../infra/node-commands.js";
import { logWarn } from "../logger.js";
import type { OpenClawPluginNodeHostCommandIo } from "../plugins/types.node-host.js";
import { recordUnobservedProcessExecution } from "../process/process-execution-witness.js";
import { createDeferredCore } from "../shared/deferred.js";
import { NODE_PORTAL_ATTACH_PATH } from "../shared/node-desktop-stream.js";
import {
  NODE_WORKER_BUNDLE_INSTALL_ERROR_CODE,
  NodeWorkerBundleInstallError,
  parseNodeWorkerBundleInstallInput,
  type NodeWorkerBundleInstallResult,
} from "../worker/node-bundle-install-protocol.js";
import { parseNodeWorkerDesktopLaunchInput } from "../worker/node-desktop-protocol.js";
import type { NodeWorkerSandboxExecExit } from "../worker/node-sandbox-exec-protocol.js";
import {
  parseNodeWorkerCancelInput,
  parseNodeWorkerEnvironmentStopInput,
  parseNodeWorkerLaunchInput,
  parseNodeWorkerLookupInput,
  type NodeWorkerSupervisorReceipt,
} from "../worker/node-supervisor-protocol.js";
import {
  parseNodeWorkerPreparedWorkspaceInput,
  type NodeWorkerPreparedWorkspaceResult,
} from "../worker/node-workspace-prepared-protocol.js";
import {
  parseNodeWorkerWorkspaceExecInput,
  type NodeWorkerWorkspaceExecResult,
} from "../worker/node-workspace-protocol.js";
import {
  parseNodeWorkerWorkspaceRetainInput,
  type NodeWorkerWorkspaceRetainResult,
} from "../worker/node-workspace-retain-protocol.js";
import {
  NODE_WORKSPACE_TRANSFER_ERROR_CODE,
  NODE_WORKSPACE_PUBLICATION_CONFLICT_CODE,
  NodeWorkerPublicationConflictError,
  NodeWorkerWorkspaceTransferError,
} from "../worker/node-workspace-transfer-protocol.js";
import { decodeWorkerRequest } from "../worker/protocol-record.js";
import {
  parseNodeWorkerProcessInput,
  type WorkerProcessRequestersResult,
} from "../worker/worker-process-observation.js";
import { invokeNodeWorkerDesktopStream } from "./desktop-stream-command.js";
import { runNodeStreamTransport } from "./node-stream-transport.js";
import type { NodeWorkerBundleInstallerControl } from "./node-worker-bundle-installer.js";
import { NodeWorkerCapacityExhaustedError } from "./node-worker-capacity.js";
import { resolveWorkerConnectionEndpoint } from "./node-worker-gateway-proxy.js";
import type { NodeWorkerMcpSession } from "./node-worker-mcp.js";
import { runNodeWorkerSandboxExec } from "./node-worker-sandbox-exec.js";
import {
  projectNodeWorkerSupervisorReceipt,
  type NodeWorkerSupervisorControl,
} from "./node-worker-supervisor-contract.js";
import type { NodeWorkerWorkspaceRuntime } from "./node-worker-workspace.js";

const WORKSPACE_TRANSFER_DIAGNOSTIC_MAX_CHARS = 1_024;
const WORKSPACE_DIAGNOSTIC_MAX_CHARS = 500;
const DESKTOP_LAUNCH_TIMEOUT_MS = 30_000;

type NodeWorkerSupervisorCommandPayload =
  | SessionsProcessesListResult
  | SessionsProcessesStopResult
  | WorkerProcessRequestersResult
  | NodeWorkerBundleInstallResult
  | NodeWorkerSupervisorReceipt
  | NodeWorkerWorkspaceExecResult
  | NodeWorkerPreparedWorkspaceResult
  | NodeWorkerWorkspaceRetainResult
  | NodeWorkerSandboxExecExit
  | { status: "ready" }
  | null;

function signalError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("node worker desktop launch aborted");
}

async function invokeNodeWorkerDesktopLaunch(params: {
  paramsJSON?: string | null;
  signal?: AbortSignal;
}): Promise<{ status: "ready" }> {
  const app = parseNodeWorkerDesktopLaunchInput(params.paramsJSON);
  const signal = params.signal;
  signal?.throwIfAborted();
  recordUnobservedProcessExecution();
  const child = spawn(app.executablePath, app.args ?? [], {
    shell: false,
    stdio: "ignore",
    windowsHide: true,
  });
  const exited = createDeferredCore();
  let settled = false;
  const stop = (error: Error): void => {
    if (settled) {
      return;
    }
    try {
      child.kill("SIGKILL");
    } catch {}
    settled = true;
    throw error;
  };
  const onError = (error: Error) => {
    settled = true;
    exited.reject(error);
  };
  const onExit = (code: number | null, terminationSignal: NodeJS.Signals | null) => {
    settled = true;
    if (code === 0) {
      exited.resolve();
    } else {
      exited.reject(
        new Error(
          terminationSignal
            ? `node worker desktop launcher terminated by ${terminationSignal}`
            : `node worker desktop launcher exited with code ${code ?? "unknown"}`,
        ),
      );
    }
  };
  child.once("error", onError);
  child.once("exit", onExit);
  try {
    await raceWithTimeout(
      exited.promise,
      resolveTimeoutMs("node-host.desktop-launch", DESKTOP_LAUNCH_TIMEOUT_MS),
      () => stop(new Error("node worker desktop launcher timed out")),
      { ref: false, signal, onAbort: (aborted) => stop(signalError(aborted)) },
    );
  } finally {
    child.off("error", onError);
    child.off("exit", onExit);
  }
  return { status: "ready" };
}

function workspaceTransferDiagnostic(error: NodeWorkerWorkspaceTransferError): string {
  if (!error.operation || !error.stage) {
    return error.message;
  }
  const prefix = `workspace-transfer-failed: operation=${error.operation} stage=${error.stage}: `;
  return `${prefix}${boundedWorkerErrorWithCode(
    error.cause ?? error,
    WORKSPACE_TRANSFER_DIAGNOSTIC_MAX_CHARS - prefix.length,
  )}`;
}

export async function invokeNodeWorkerSupervisorCommand(params: {
  command: string;
  paramsJSON?: string | null;
  workTimeoutMs?: number;
  supervisor?: NodeWorkerSupervisorControl;
  localMcp?: NodeWorkerMcpSession;
  bundleInstaller?: NodeWorkerBundleInstallerControl;
  workspace?: NodeWorkerWorkspaceRuntime;
  gatewayUrl?: string;
  gatewayTlsFingerprint?: string;
  gatewayCloudflareAccess?: CloudflareAccessCredentials;
  io?: OpenClawPluginNodeHostCommandIo;
  signal?: AbortSignal;
}) {
  const { supervisor, bundleInstaller, workspace, paramsJSON, signal, io } = params;
  const receipt = (value: Awaited<ReturnType<NodeWorkerSupervisorControl["status"]>>) =>
    value ? projectNodeWorkerSupervisorReceipt(value) : null;
  const commands: Record<
    string,
    () => Promise<NodeWorkerSupervisorCommandPayload | undefined> | undefined
  > = {
    [NODE_WORKER_WORKSPACE_PREPARE_COMMAND]: () =>
      workspace?.prepare(
        parseNodeWorkerPreparedWorkspaceInput(paramsJSON),
        signal,
        params.gatewayUrl
          ? {
              url: params.gatewayUrl,
              tlsFingerprint: params.gatewayTlsFingerprint,
              cloudflareAccess: params.gatewayCloudflareAccess,
            }
          : undefined,
      ),
    [NODE_WORKER_BUNDLE_INSTALL_COMMAND]: () => {
      if (!bundleInstaller) {
        return undefined;
      }
      if (!params.gatewayUrl) {
        throw new Error("node worker gateway connection unavailable");
      }
      return bundleInstaller.ensure({
        input: parseNodeWorkerBundleInstallInput(paramsJSON),
        gatewayUrl: params.gatewayUrl,
        ...(params.gatewayTlsFingerprint
          ? { gatewayTlsFingerprint: params.gatewayTlsFingerprint }
          : {}),
        ...(params.gatewayCloudflareAccess
          ? { gatewayCloudflareAccess: params.gatewayCloudflareAccess }
          : {}),
        signal,
      });
    },
    [NODE_WORKER_WORKSPACE_EXEC_COMMAND]: () => {
      if (!workspace) {
        return undefined;
      }
      const input = parseNodeWorkerWorkspaceExecInput(paramsJSON);
      const budgetMs = Math.min(input.timeoutMs ?? Infinity, params.workTimeoutMs || Infinity);
      const deadline =
        input.transfer && Number.isFinite(budgetMs)
          ? AbortSignal.timeout(resolveTimerTimeoutMs(budgetMs, 1))
          : undefined;
      return workspace.exec(
        input,
        deadline && signal ? AbortSignal.any([signal, deadline]) : (deadline ?? signal),
        params.gatewayUrl
          ? {
              url: params.gatewayUrl,
              ...(params.gatewayTlsFingerprint
                ? { tlsFingerprint: params.gatewayTlsFingerprint }
                : {}),
              ...(params.gatewayCloudflareAccess
                ? { cloudflareAccess: params.gatewayCloudflareAccess }
                : {}),
            }
          : undefined,
      );
    },
    [NODE_WORKER_SANDBOX_EXEC_COMMAND]: () =>
      workspace && io ? runNodeWorkerSandboxExec({ paramsJSON, io, workspace }) : undefined,
    [NODE_WORKER_WORKSPACE_RETAIN_COMMAND]: async () => {
      if (!supervisor) {
        return undefined;
      }
      const input = parseNodeWorkerWorkspaceRetainInput(paramsJSON);
      const retained = await supervisor.retainWorkspaces(input, signal);
      let bundles: { deleted: number; hasMore: boolean; generation: number } | undefined;
      if (retained.applied && input.bundleHashes) {
        if (!bundleInstaller?.retain) {
          throw new Error("node worker bundle retention unavailable");
        }
        bundles = await bundleInstaller.retain({
          gatewayNamespace: input.gatewayNamespace,
          bundleHashes: input.bundleHashes,
        });
      }
      const hasMore = retained.hasMore || bundles?.hasMore === true;
      const inspectBundle = bundleInstaller?.inspect?.bind(bundleInstaller);
      if (retained.applied && input.bundleStatusHash && !hasMore && !inspectBundle) {
        throw new Error("node worker bundle status unavailable");
      }
      const bundleStatus =
        retained.applied && input.bundleStatusHash && !hasMore && inspectBundle
          ? await inspectBundle({
              gatewayNamespace: input.gatewayNamespace,
              bundleHash: input.bundleStatusHash,
            })
          : undefined;
      return bundles || bundleStatus
        ? {
            ...retained,
            ...(bundles
              ? { bundleDeleted: bundles.deleted, bundleGeneration: bundles.generation, hasMore }
              : {}),
            ...(bundleStatus ? { bundleStatus } : {}),
          }
        : retained;
    },
    [NODE_WORKER_DESKTOP_STREAM_COMMAND]: () =>
      supervisor && invokeNodeWorkerDesktopStream(params).then(() => null),
    [NODE_WORKER_PORTAL_STREAM_COMMAND]: () =>
      supervisor && invokeNodeWorkerPortalStream(params).then(() => null),
    [NODE_WORKER_DESKTOP_LAUNCH_COMMAND]: () =>
      supervisor && invokeNodeWorkerDesktopLaunch({ paramsJSON, signal }),
    [NODE_WORKER_PROCESSES_COMMAND]: () =>
      supervisor?.observeProcesses(parseNodeWorkerProcessInput(paramsJSON), signal),
    [NODE_WORKER_ENVIRONMENT_STOP_COMMAND]: () =>
      supervisor?.stopEnvironment(parseNodeWorkerEnvironmentStopInput(paramsJSON)).then(() => null),
    [NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND]: () =>
      supervisor
        ?.launch(
          parseNodeWorkerLaunchInput(paramsJSON),
          resolveWorkerConnectionEndpoint(params),
          signal,
          params.localMcp,
        )
        .then(receipt),
    [NODE_WORKER_SUPERVISOR_STATUS_COMMAND]: () => {
      if (!supervisor) {
        return undefined;
      }
      const input = parseNodeWorkerLookupInput(paramsJSON);
      return supervisor
        .status(
          input.launchId,
          ...(input.waitMs === undefined ? [] : [{ waitMs: input.waitMs, signal }]),
        )
        .then(receipt);
    },
    [NODE_WORKER_SUPERVISOR_CANCEL_COMMAND]: () =>
      supervisor?.cancel(parseNodeWorkerCancelInput(paramsJSON)).then(receipt),
  };
  const invoke = Object.hasOwn(commands, params.command) ? commands[params.command] : undefined;
  if (!invoke) {
    return { handled: false as const };
  }
  const workspaceCommand =
    params.command === NODE_WORKER_SANDBOX_EXEC_COMMAND ||
    params.command === NODE_WORKER_WORKSPACE_EXEC_COMMAND ||
    params.command === NODE_WORKER_WORKSPACE_PREPARE_COMMAND ||
    params.command === NODE_WORKER_WORKSPACE_RETAIN_COMMAND;
  try {
    const payload = await invoke();
    if (payload === undefined && workspaceCommand) {
      logWarn(
        `node workspace command failed (${params.command}, UNAVAILABLE): node worker runtime unavailable`,
      );
    }
    return payload === undefined
      ? {
          handled: true as const,
          ok: false as const,
          code: "UNAVAILABLE" as const,
          message: "node worker runtime unavailable",
        }
      : { handled: true as const, ok: true as const, payload };
  } catch (error) {
    const invalid = error instanceof Error && error.message.startsWith("INVALID_REQUEST:");
    const bundleInstallFailure = error instanceof NodeWorkerBundleInstallError;
    const capacityFailure = error instanceof NodeWorkerCapacityExhaustedError;
    const transferFailure = error instanceof NodeWorkerWorkspaceTransferError;
    const code = invalid
      ? ("INVALID_REQUEST" as const)
      : bundleInstallFailure
        ? NODE_WORKER_BUNDLE_INSTALL_ERROR_CODE
        : capacityFailure
          ? NODE_WORKER_CAPACITY_EXHAUSTED_ERROR_CODE
          : error instanceof NodeWorkerPublicationConflictError
            ? NODE_WORKSPACE_PUBLICATION_CONFLICT_CODE
            : transferFailure
              ? NODE_WORKSPACE_TRANSFER_ERROR_CODE
              : ("UNAVAILABLE" as const);
    const message = transferFailure
      ? workspaceTransferDiagnostic(error)
      : workspaceCommand
        ? boundedWorkerErrorWithCode(error, WORKSPACE_DIAGNOSTIC_MAX_CHARS)
        : invalid || bundleInstallFailure || capacityFailure
          ? error.message
          : "node worker supervisor command failed";
    logWarn(
      workspaceCommand
        ? `node workspace command failed (${params.command}, ${code}): ${boundedWorkerError(message, WORKSPACE_DIAGNOSTIC_MAX_CHARS)}`
        : `node worker supervisor command failed (${params.command}, ${code}): ${boundedWorkerError(error, WORKSPACE_DIAGNOSTIC_MAX_CHARS)}`,
    );
    return { handled: true as const, ok: false as const, code, message };
  }
}

const REQUEST_MAX_BYTES = 16 * 1024;
const TICKET_PATTERN = /^[a-f0-9]{48}$/u;

function parseNodeWorkerPortalStreamInput(raw?: string | null) {
  const value = decodeWorkerRequest(raw, REQUEST_MAX_BYTES, "node worker portal stream");
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 3 ||
    typeof value.ticket !== "string" ||
    !TICKET_PATTERN.test(value.ticket) ||
    value.attachPath !== `${NODE_PORTAL_ATTACH_PATH}?ticket=${value.ticket}` ||
    typeof value.port !== "number" ||
    !Number.isSafeInteger(value.port) ||
    value.port < 1 ||
    value.port > 65_535
  ) {
    throw new Error("INVALID_REQUEST: invalid node worker portal stream request");
  }
  return { ticket: value.ticket, attachPath: value.attachPath, port: value.port };
}

async function invokeNodeWorkerPortalStream(
  params: Parameters<typeof invokeNodeWorkerDesktopStream>[0],
): Promise<void> {
  if (!params.gatewayUrl || !params.signal) {
    throw new Error("node worker portal gateway connection is unavailable");
  }
  const command = parseNodeWorkerPortalStreamInput(params.paramsJSON);
  await runNodeStreamTransport({
    gatewayUrl: params.gatewayUrl,
    gatewayTlsFingerprint: params.gatewayTlsFingerprint,
    gatewayCloudflareAccess: params.gatewayCloudflareAccess,
    attachPath: command.attachPath,
    expectedAttachPath: NODE_PORTAL_ATTACH_PATH,
    target: { port: command.port },
    metadata: { ok: true },
    streamName: "portal",
    signal: params.signal,
  });
}
