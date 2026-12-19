import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
import type { createQaGatewayChild, QaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../../packages/gateway-protocol/src/client-info.js";
import { WORKER_BUNDLE_PREWARM_VERSION } from "../../../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { OpenClawConfig } from "../../../../src/config/types.openclaw.js";
import type { DeviceIdentity } from "../../../../src/infra/device-identity.js";
import {
  NODE_DUPLEX_INVOKE_IDLE_TIMEOUT_MS,
  NODE_WORKER_BUNDLE_INSTALL_COMMAND,
  NODE_WORKER_SANDBOX_EXEC_COMMAND,
  NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
} from "../../../../src/infra/node-commands.js";
import { createNodeDuplexEndpoint } from "../../../../src/infra/node-duplex-framing.js";
import {
  NODE_RUNNER_INVENTORY_UPDATE_METHOD,
  NODE_WORKER_BUNDLE_RETENTION_VERSION,
  NODE_WORKER_BUNDLE_STATUS_VERSION,
  NODE_WORKER_ENVIRONMENT_SESSION_VERSION,
  NODE_WORKER_NATIVE_INFERENCE_VERSION,
  NODE_WORKER_PROMPT_CONTEXT_VERSION,
  NODE_WORKER_SANDBOX_EXEC_VERSION,
  NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE,
  NODE_WORKER_WORKSPACE_QUIESCENCE_VERSION,
  NODE_WORKSPACE_GIT_INSPECTION_VERSION,
  NODE_WORKSPACE_RESULT_VERSION,
} from "../../../../src/infra/node-runner-inventory.js";
import { createNodeInvokeResponder } from "../../../../src/node-host/client.js";
import {
  coerceNodeInvokeInputPayload,
  coerceNodeInvokeCancelPayload,
} from "../../../../src/node-host/invoke-payload.js";
import type { NodeInvokeRequestPayload } from "../../../../src/node-host/invoke.js";
import {
  dispatchNodeInvokeInput,
  registerNodeInvokeInputHandler,
  type NodeInvokeInputTarget,
} from "../../../../src/node-host/node-invoke-input.js";
import { createNodeInvokeProgressWriter } from "../../../../src/node-host/node-invoke-progress.js";
import type { NodeWorkerBundleInstaller } from "../../../../src/node-host/node-worker-bundle-installer.js";
import type { createNodeWorkerSupervisor } from "../../../../src/node-host/node-worker-supervisor.js";
import type { NodeWorkerWorkspaceRuntime } from "../../../../src/node-host/node-worker-workspace.js";
import type { OpenClawPluginNodeHostCommandIo } from "../../../../src/plugins/types.node-host.js";
import { BoundedBuffer } from "../../../../src/shared/bounded-buffer.js";
import { VERSION } from "../../../../src/version.js";
import { NODE_WORKER_SANDBOX_EXEC_MESSAGE_BYTES } from "../../../../src/worker/node-sandbox-exec-protocol.js";
import { createDeferred, withinTest, withTestTimeout } from "../../../helpers/promise.js";
import { MODEL_REF, PROOF_TIMEOUT_MS } from "./cloud-worker-midturn-loss-fixture.js";

const execFileAsync = promisify(execFile);
const NODE_DISPLAY_NAME = "QA Gateway-bundle worker node";

async function waitUntil<T>(read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  throw new Error("timed out waiting for paired worker node state");
}

export type WireGateway = QaGatewayChild;
type WireGatewayEvent = { event: string; payload?: unknown };

export function createWireWorkspaceSettlementWaiter() {
  const waiting = new Map<
    string,
    { accept: (placement: unknown) => void; refresh: () => Promise<void> }
  >();
  const settled = (placement: unknown, previousManifestRef?: string) =>
    isRecord(placement) &&
    placement.state === "active" &&
    placement.workspaceResultReconciling !== true &&
    (previousManifestRef === undefined ||
      (typeof placement.workspaceBaseManifestRef === "string" &&
        placement.workspaceBaseManifestRef !== previousManifestRef));
  return {
    onEvent: (event: WireGatewayEvent) => {
      if (event.event !== "sessions.changed" || !isRecord(event.payload)) {
        return;
      }
      const session = event.payload.session;
      const key = event.payload.sessionKey ?? (isRecord(session) ? session.key : undefined);
      if (isRecord(session)) {
        if (typeof key === "string") {
          waiting.get(key)?.accept(session.placement);
        }
      } else {
        const entries = typeof key === "string" ? [waiting.get(key)] : waiting.values();
        for (const entry of entries) {
          void entry?.refresh();
        }
      }
    },
    async wait(
      client: { request<T>(method: string, params: unknown): Promise<T> },
      key: string,
      signal: AbortSignal,
      previousManifestRef?: string,
    ) {
      const changed = createDeferred();
      const accept = (placement: unknown) => {
        if (settled(placement, previousManifestRef)) {
          changed.resolve();
        }
      };
      const refresh = async () => {
        try {
          const current = await client.request<{ session: { placement?: unknown } }>(
            "sessions.describe",
            { key },
          );
          accept(current.session.placement);
        } catch (error) {
          changed.reject(error);
        }
      };
      waiting.set(key, { accept, refresh });
      try {
        void refresh();
        await withinTest(changed.promise, signal);
      } finally {
        waiting.delete(key);
      }
    },
  };
}
export type WireNodeRead = {
  nodeId: string;
  commands?: string[];
  approvalState?: string;
  connected?: boolean;
  paired?: boolean;
  sessionHost?: boolean;
  workerBundle?: { status: "installed"; version: string } | { status: "missing" };
};
export type PublishedWireWorkspace = {
  commit: string;
  source: string;
  server: Server;
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 20_000,
  });
  return stdout.trim();
}

export async function closeWireServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

export async function createPublishedWireWorkspace(
  root: string,
  files: ReadonlyArray<{ path: string; content: string; executable?: boolean }> = [],
  options: { smartHttp?: boolean } = {},
): Promise<PublishedWireWorkspace> {
  const source = path.join(root, "source");
  const bare = path.join(root, "repo.git");
  await fs.mkdir(source, { recursive: true });
  await execFileAsync("git", ["init", "--bare", bare]);
  await git(source, "init", "-b", "main");
  await git(source, "config", "user.name", "OpenClaw QA");
  await git(source, "config", "user.email", "openclaw-qa@example.invalid");
  await fs.mkdir(path.join(source, "nested"));
  await fs.writeFile(path.join(source, "launch-wire.txt"), "local-install launch wire\n");
  await fs.writeFile(path.join(source, "nested", "tracked.txt"), "nested tracked input\n");
  for (const file of files) {
    const target = path.join(source, file.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.content, { mode: file.executable ? 0o755 : 0o644 });
  }
  if (files.length > 0) {
    await git(source, "add", "--force", "--", ...files.map((file) => file.path));
  }
  await git(source, "add", ".");
  await git(source, "commit", "-m", "initialize node worker launch wire workspace");
  await git(source, "remote", "add", "publish", bare);
  await git(source, "push", "publish", "main");
  await git(source, "remote", "remove", "publish");
  if (options.smartHttp) {
    await git(bare, "symbolic-ref", "HEAD", "refs/heads/main");
  }
  await git(bare, "update-server-info");

  const server = createServer((request, response) => {
    if (options.smartHttp) {
      const url = new URL(request.url ?? "/", "http://localhost");
      const child = spawn("git", ["http-backend"], {
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: request.method ?? "GET",
          CONTENT_TYPE: request.headers["content-type"] ?? "",
          CONTENT_LENGTH: request.headers["content-length"] ?? "",
          REMOTE_ADDR: "127.0.0.1",
          HTTP_GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
        },
        stdio: ["pipe", "pipe", "ignore"],
      });
      let headers: Buffer | undefined = Buffer.alloc(0);
      child.stdout.on("data", (data: Buffer) => {
        if (headers === undefined) {
          response.write(data);
          return;
        }
        headers = Buffer.concat([headers, data]);
        const boundary = headers.indexOf("\r\n\r\n");
        if (boundary < 0) {
          return;
        }
        for (const line of headers.subarray(0, boundary).toString().split("\r\n")) {
          const colon = line.indexOf(":");
          const key = line.slice(0, colon);
          const value = line.slice(colon + 1).trim();
          if (key.toLowerCase() === "status") {
            response.statusCode = Number(value.split(" ")[0]);
          } else {
            response.setHeader(key, value);
          }
        }
        response.write(headers.subarray(boundary + 4));
        headers = undefined;
      });
      child.on("error", () => {
        response.writeHead(500).end();
      });
      child.on("close", () => {
        response.end();
      });
      child.stdin.on("error", () => {});
      response.on("close", () => {
        child.kill();
      });
      request.pipe(child.stdin);
      return;
    }
    void (async () => {
      const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
      if (!pathname.startsWith("/repo.git/")) {
        response.writeHead(404).end();
        return;
      }
      const candidate = path.resolve(bare, pathname.slice("/repo.git/".length));
      if (candidate !== bare && !candidate.startsWith(`${bare}${path.sep}`)) {
        response.writeHead(404).end();
        return;
      }
      try {
        const contents = await fs.readFile(candidate);
        response.writeHead(200, {
          "content-type": pathname.endsWith("/info/refs")
            ? "text/plain; charset=utf-8"
            : "application/octet-stream",
          "content-length": String(contents.byteLength),
        });
        response.end(request.method === "HEAD" ? undefined : contents);
      } catch {
        response.writeHead(404).end();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("published workspace server did not bind");
  }
  const origin = `http://127.0.0.1:${address.port}/repo.git`;
  await git(source, "remote", "add", "origin", origin);
  const commit = await git(source, "rev-parse", "HEAD");
  await git(source, "ls-remote", "--exit-code", origin, "refs/heads/main");
  return { commit, source: await fs.realpath(source), server };
}

export async function connectWireClient(params: {
  gateway: Pick<WireGateway, "wsUrl" | "token" | "runtimeEnv">;
  role: "operator" | "node";
  identity: DeviceIdentity | null;
  password?: string;
  includeApprovals?: boolean;
  onEvent?: (event: WireGatewayEvent) => void;
  onHelloOk?: () => void;
  onClose?: (code: number, reason: string) => void;
  timeoutMs?: number;
  nodeManifest?: { caps: string[]; commands: string[] };
}): Promise<GatewayClient> {
  const { acquireGatewayTestClient } = await import("../../../helpers/gateway-client.js");
  const node = params.role === "node";
  const connectionOptions = {
    url: params.gateway.wsUrl,
    ...(params.password !== undefined
      ? { password: params.password }
      : { token: params.gateway.token }),
    env: params.gateway.runtimeEnv,
    deviceIdentity: params.identity,
  };
  return await acquireGatewayTestClient(
    {
      ...connectionOptions,
      role: params.role,
      clientName: node ? GATEWAY_CLIENT_NAMES.NODE_HOST : GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      clientDisplayName: node ? NODE_DISPLAY_NAME : "Paired node worker wire operator",
      clientVersion: VERSION,
      platform: node ? "macos" : process.platform,
      deviceFamily: node ? "Mac" : undefined,
      mode: node ? GATEWAY_CLIENT_MODES.NODE : GATEWAY_CLIENT_MODES.BACKEND,
      scopes: node
        ? []
        : [
            "operator.admin",
            "operator.pairing",
            "operator.read",
            "operator.write",
            ...(params.includeApprovals ? ["operator.approvals"] : []),
          ],
      caps: node
        ? ["system", ...(params.nodeManifest?.caps ?? [])]
        : params.includeApprovals
          ? [GATEWAY_CLIENT_CAPS.APPROVALS, GATEWAY_CLIENT_CAPS.EXEC_APPROVALS]
          : undefined,
      commands: node ? (params.nodeManifest?.commands ?? []) : undefined,
      requestTimeoutMs: PROOF_TIMEOUT_MS,
      onEvent: params.onEvent,
      onHelloOk: params.onHelloOk,
      onClose: params.onClose,
    },
    {
      timeoutMs: params.timeoutMs ?? 30_000,
      timeoutMessage: "Gateway client connection timed out",
      closeMessage: "Gateway closed",
      unrefTimeout: true,
    },
  );
}

function isPairingRequired(error: unknown): boolean {
  const details =
    error && typeof error === "object"
      ? (error as { details?: { code?: unknown } }).details
      : undefined;
  return details?.code === "PAIRING_REQUIRED" || String(error).includes("PAIRING_REQUIRED");
}

async function approveNodePairing(operator: GatewayClient, nodeId: string): Promise<void> {
  const nodeRequestId = await waitUntil(async () => {
    const result = await operator.request<{
      pending?: Array<{ requestId?: string; nodeId?: string }>;
    }>("node.pair.list", {});
    return result.pending?.find((entry) => entry.nodeId === nodeId)?.requestId;
  });
  await operator.request("node.pair.approve", { requestId: nodeRequestId });
}

async function approvePairing(operator: GatewayClient, nodeId: string): Promise<void> {
  const deviceRequestId = await waitUntil(async () => {
    const result = await operator.request<{
      pending?: Array<{ requestId?: string; deviceId?: string; role?: string }>;
    }>("device.pair.list", {});
    return result.pending?.find((entry) => entry.deviceId === nodeId || entry.role === "node")
      ?.requestId;
  });
  await operator.request("device.pair.approve", { requestId: deviceRequestId });
  await approveNodePairing(operator, nodeId);
}

async function ensureNodeApproved(operator: GatewayClient, nodeId: string): Promise<boolean> {
  const approvalState = await waitUntil(async () => {
    const result = await operator.request<{ nodes?: WireNodeRead[] }>("node.list", {});
    return result.nodes?.find((node) => node.nodeId === nodeId)?.approvalState;
  });
  if (approvalState !== "approved") {
    await approveNodePairing(operator, nodeId);
    return true;
  }
  return false;
}

async function waitForApprovedWireNode(
  operator: GatewayClient,
  nodeId: string,
  requiredCommands: readonly string[],
): Promise<WireNodeRead> {
  return await waitUntil(async () => {
    const result = await operator.request<{ nodes?: WireNodeRead[] }>("node.list", {});
    const approved = result.nodes?.find((node) => node.nodeId === nodeId);
    return approved?.approvalState === "approved" &&
      approved.connected === true &&
      approved.paired === true &&
      approved.sessionHost === true &&
      requiredCommands.every((command) => approved.commands?.includes(command))
      ? approved
      : undefined;
  });
}

type WireWorkerHostOptions = {
  gateway: Pick<WireGateway, "wsUrl" | "token" | "runtimeEnv">;
  operator: GatewayClient;
  root: string;
  label?: string;
  capacity?: number;
  workerGatewayUrl?: string;
  password?: string;
  workspaceGatewayUrl?: (frame: NodeInvokeRequestPayload) => string;
  workerEnv?: NodeJS.ProcessEnv;
  nodeConfig?: OpenClawConfig;
  pluginRuntime?: Awaited<
    ReturnType<typeof import("../../../../src/node-host/runtime.js").prepareNodeHostRuntime>
  >;
  bundlePrewarm?: boolean;
  workspaceQuiescence?: boolean;
  publicationIntegration?: boolean;
  bundleRetention?: boolean;
  bundleStatus?: boolean;
  environmentSession?: boolean;
  /** Existing folders this node consents to run sessions in; advertises device folders. */
  deviceFolders?: readonly string[];
  onInvoke?: (frame: NodeInvokeRequestPayload) => void;
  beforeInvoke?: (frame: NodeInvokeRequestPayload, host: PairedNodeWorkerHost) => Promise<void>;
  afterInvoke?: (frame: NodeInvokeRequestPayload, host: PairedNodeWorkerHost) => Promise<void>;
};

export type PairedNodeWorkerHost = {
  readonly identity: DeviceIdentity;
  readonly commands: string[];
  readonly frames: NodeInvokeRequestPayload[];
  readonly invokeErrors: unknown[];
  readonly supervisor: ReturnType<typeof createNodeWorkerSupervisor>;
  readonly bundleInstaller: NodeWorkerBundleInstaller;
  readonly workspace: NodeWorkerWorkspaceRuntime;
  readonly client: GatewayClient | undefined;
  connect(options?: { environmentSession?: boolean; operator?: GatewayClient }): Promise<void>;
  disconnect(): Promise<void>;
  publishInventory(): Promise<void>;
  waitForInvokes(): Promise<void>;
  stopPluginCommands(): Promise<void>;
  waitForWorkersIdle(): Promise<void>;
  installedBundleDirectory(bundleHash: string): Promise<string>;
  stop(): Promise<void>;
};

export async function createPairedNodeWorkerHost(
  requested: WireWorkerHostOptions,
): Promise<PairedNodeWorkerHost> {
  const [
    { loadOrCreateDeviceIdentity },
    { handleInvoke },
    { NodeWorkerBundleInstaller },
    { createNodeWorkerSupervisor },
    { snapshotNodeWorkerNativeInference },
    { NodeWorkerWorkspaceRuntime },
  ] = await Promise.all([
    import("../../../../src/infra/device-identity.js"),
    import("../../../../src/node-host/invoke.js"),
    import("../../../../src/node-host/node-worker-bundle-installer.js"),
    import("../../../../src/node-host/node-worker-supervisor.js"),
    import("../../../../src/node-host/node-worker-native-inference.js"),
    import("../../../../src/node-host/node-worker-workspace.js"),
  ]);
  // Like a current node host, it answers command review for its placed sessions.
  const options: WireWorkerHostOptions = requested.pluginRuntime
    ? requested
    : {
        ...requested,
        pluginRuntime: await (
          await import("../../../../src/node-host/runtime.js")
        ).prepareNodeHostRuntime({
          config: requested.nodeConfig ?? {},
          env: {
            ...process.env,
            OPENCLAW_STATE_DIR: path.join(
              requested.root,
              `${requested.label ?? "node"}-review-state`,
            ),
          },
          commands: ["system.run", "system.run.prepare"],
        }),
      };
  const label = options.label ?? "node";
  const nodeStateDir = path.join(options.root, `${label}-state`);
  const nodeHostRoot = path.join(nodeStateDir, "node-host");
  const nodeEnv = {
    ...process.env,
    HOME: path.join(options.root, `${label}-home`),
    NODE_DISABLE_COMPILE_CACHE: undefined,
    OPENCLAW_STATE_DIR: nodeStateDir,
    ...options.workerEnv,
  };
  await fs.mkdir(options.root, { recursive: true, mode: 0o700 });
  await fs.mkdir(nodeEnv.HOME, { recursive: true, mode: 0o700 });
  const workspace = new NodeWorkerWorkspaceRuntime({
    root: nodeHostRoot,
    env: nodeEnv,
    ...(options.deviceFolders ? { folders: options.deviceFolders } : {}),
  });
  const bundleInstaller = new NodeWorkerBundleInstaller({ root: nodeHostRoot, env: nodeEnv });
  const nativeInferenceSnapshot = options.nodeConfig
    ? await snapshotNodeWorkerNativeInference(options.nodeConfig, nodeEnv)
    : undefined;
  let capacity = { total: options.capacity ?? 2, available: 0 };
  let environmentSession = options.environmentSession ?? true;
  let client: GatewayClient | undefined;
  let connection: { hello: boolean; changed: ReturnType<typeof createDeferred<void>> } | undefined;
  let closing = false;
  const retireConnection = () => {
    const previous = connection;
    connection = undefined;
    previous?.changed.resolve();
  };
  let pluginRuntime:
    | ReturnType<NonNullable<WireWorkerHostOptions["pluginRuntime"]>["start"]>
    | undefined;
  let pluginRuntimeStopping = false;
  const invokeTasks = new Set<Promise<void>>();
  const invokeErrors: unknown[] = [];
  const commands: string[] = [];
  const frames: NodeInvokeRequestPayload[] = [];
  const identity = loadOrCreateDeviceIdentity({ env: nodeEnv });
  const sandboxInvokes = new Map<
    string,
    { controller: AbortController; input: NodeInvokeInputTarget }
  >();
  // Mirrors the node runtime's duplex plumbing for sandbox exec invokes.
  const openSandboxIo = (frame: NodeInvokeRequestPayload, receiver: GatewayClient) => {
    const controller = new AbortController();
    const input: NodeInvokeInputTarget = {
      nextInputSeq: 0,
      pendingInput: new BoundedBuffer<string>(
        64 * 1024,
        {
          mode: "fail-closed",
          onOverflow: () => controller.abort(new Error("sandbox input exceeded the buffer")),
        },
        (payload) => Buffer.byteLength(payload, "utf8"),
      ),
      inputFailed: false,
    };
    sandboxInvokes.set(frame.id, { controller, input });
    const progress = createNodeInvokeProgressWriter({
      client: receiver,
      frame,
      idleTimeoutMs: NODE_DUPLEX_INVOKE_IDLE_TIMEOUT_MS,
      signal: controller.signal,
      onError: () => controller.abort(),
    });
    progress.startHeartbeats();
    const framed = createNodeDuplexEndpoint({
      maxMessageBytes: NODE_WORKER_SANDBOX_EXEC_MESSAGE_BYTES,
      sendFrame: async (payload) => await progress.write(JSON.stringify(payload)),
      onError: (error) => controller.abort(error),
    });
    let registered = false;
    const io: OpenClawPluginNodeHostCommandIo = {
      signal: controller.signal,
      emitChunk: async (chunk) => await progress.write(chunk),
      onInput: (callback) => registerNodeInvokeInputHandler(input, callback),
      frames: {
        send: async (message) => await framed.send(message),
        onMessage: (callback) => {
          const unsubscribe = framed.onMessage(callback);
          if (!registered) {
            registered = true;
            registerNodeInvokeInputHandler(input, (payloadJSON) => framed.receive(payloadJSON));
            void framed.sendReady().catch(() => controller.abort());
          }
          return unsubscribe;
        },
      },
    };
    return {
      io,
      signal: controller.signal,
      drain: framed.drain,
      close: async () => {
        framed.close();
        progress.stop();
        await progress.flush();
        sandboxInvokes.delete(frame.id);
      },
    };
  };

  const inventory = () => ({
    protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
    workerHost: {
      enabled: true as const,
      capturedExecPolicy: true as const,
      ...(options.publicationIntegration
        ? {
            workspaceResultVersion: NODE_WORKSPACE_RESULT_VERSION,
            workspaceGitInspection: NODE_WORKSPACE_GIT_INSPECTION_VERSION,
            publicationIntegration: 1 as const,
          }
        : {}),
      promptContext: NODE_WORKER_PROMPT_CONTEXT_VERSION,
      sandboxExec: NODE_WORKER_SANDBOX_EXEC_VERSION,
      ...(environmentSession
        ? { environmentSession: NODE_WORKER_ENVIRONMENT_SESSION_VERSION }
        : {}),
      capacity,
      ...(options.workspaceQuiescence
        ? { workspaceQuiescence: NODE_WORKER_WORKSPACE_QUIESCENCE_VERSION }
        : {}),
      ...(options.bundlePrewarm ? { bundlePrewarm: WORKER_BUNDLE_PREWARM_VERSION } : {}),
      ...(options.bundleRetention ? { bundleRetention: NODE_WORKER_BUNDLE_RETENTION_VERSION } : {}),
      ...(options.bundleStatus ? { bundleStatus: NODE_WORKER_BUNDLE_STATUS_VERSION } : {}),
      ...(nativeInferenceSnapshot ? { nativeInference: NODE_WORKER_NATIVE_INFERENCE_VERSION } : {}),
      ...(options.deviceFolders ? { deviceFolders: true as const } : {}),
    },
  });

  const supervisor = createNodeWorkerSupervisor({
    env: nodeEnv,
    workspace,
    capacity: options.capacity,
    nativeInferenceSnapshot,
    onCapacityChanged: (nextCapacity) => {
      capacity = nextCapacity;
    },
  });

  const onEvent = (event: WireGatewayEvent) => {
    if (event.event === "node.invoke.input") {
      const input = coerceNodeInvokeInputPayload(event.payload);
      const sandbox = input && sandboxInvokes.get(input.invokeId);
      if (input && sandbox) {
        dispatchNodeInvokeInput(sandbox.input, input.seq, input.payloadJSON);
      } else if (input) {
        pluginRuntime?.handleInput(input.invokeId, input.seq, input.payloadJSON);
      }
      return;
    }
    if (event.event === "node.invoke.cancel") {
      const cancel = coerceNodeInvokeCancelPayload(event.payload);
      if (cancel) {
        sandboxInvokes.get(cancel.invokeId)?.controller.abort();
        pluginRuntime?.cancel(cancel.invokeId);
      }
      return;
    }
    if (closing || event.event !== "node.invoke.request" || !client) {
      return;
    }
    const receiver = client;
    const receiverRuntime = pluginRuntime;
    const frame = event.payload as NodeInvokeRequestPayload;
    commands.push(frame.command);
    frames.push(frame);
    options.onInvoke?.(frame);
    const sandboxIo =
      frame.command === NODE_WORKER_SANDBOX_EXEC_COMMAND
        ? openSandboxIo(frame, receiver)
        : undefined;
    const task = Promise.resolve()
      .then(async () => await options.beforeInvoke?.(frame, host))
      .then(async () => {
        if (options.pluginRuntime?.manifest.commands.includes(frame.command)) {
          if (
            closing ||
            pluginRuntimeStopping ||
            !receiverRuntime ||
            receiverRuntime !== pluginRuntime
          ) {
            const error = new Error("paired worker plugin runtime is unavailable");
            await createNodeInvokeResponder(receiver, frame).error("UNAVAILABLE", error.message);
            throw error;
          }
          await receiverRuntime.invoke(frame);
          return;
        }
        await handleInvoke(frame, receiver, { current: async () => [] }, undefined, {
          ...(sandboxIo
            ? {
                pluginCommandIo: sandboxIo.io,
                flushPluginCommandIo: sandboxIo.drain,
                signal: sandboxIo.signal,
              }
            : {}),
          workerBundleInstaller: bundleInstaller,
          workerSupervisor: supervisor,
          workerWorkspace: workspace,
          gatewayUrl:
            frame.command === NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND
              ? (options.workerGatewayUrl ?? options.gateway.wsUrl)
              : (options.workspaceGatewayUrl?.(frame) ?? options.gateway.wsUrl),
        });
      })
      .then(
        async () => await sandboxIo?.close(),
        async (error: unknown) => {
          await sandboxIo?.close();
          throw error;
        },
      )
      .then(async () => await options.afterInvoke?.(frame, host))
      .catch((error: unknown) => {
        invokeErrors.push(error);
      })
      .finally(() => invokeTasks.delete(task));
    invokeTasks.add(task);
  };

  const connect = async (connectOptions?: {
    environmentSession?: boolean;
    operator?: GatewayClient;
  }) => {
    const operator = connectOptions?.operator ?? options.operator;
    await host.disconnect();
    if (closing) {
      throw new Error("paired worker node is closing");
    }
    environmentSession = connectOptions?.environmentSession ?? environmentSession;
    const open = () => {
      client = undefined;
      retireConnection();
      const next = { hello: false, changed: createDeferred() };
      connection = next;
      return connectWireClient({
        gateway: {
          wsUrl: options.gateway.wsUrl,
          token: options.gateway.token,
          runtimeEnv: nodeEnv,
        },
        role: "node",
        password: options.password,
        identity,
        onEvent,
        onHelloOk: () => {
          next.hello = true;
          next.changed.resolve();
        },
        onClose: (code, reason) => {
          next.hello = false;
          if (
            connection === next &&
            code === 4001 &&
            (reason === "device removed" || reason === "client invalidated: device-pair-removed")
          ) {
            retireConnection();
            client?.stop();
            return;
          }
          const previous = next.changed;
          next.changed = createDeferred();
          previous.resolve();
        },
        nodeManifest: options.pluginRuntime?.manifest,
      });
    };
    let next: GatewayClient;
    try {
      next = await open();
    } catch (error) {
      if (!isPairingRequired(error)) {
        throw error;
      }
      await approvePairing(operator, identity.deviceId);
      next = await open();
    }
    client = next;
    if (await ensureNodeApproved(operator, identity.deviceId)) {
      await client.stopAndWait({ timeoutMs: 2_000 });
      client = await open();
    }
    pluginRuntime = options.pluginRuntime?.start({ client });
    pluginRuntimeStopping = false;
    await host.publishInventory();
  };
  const drainInvokeTasks = async () => {
    while (invokeTasks.size > 0) {
      await Promise.allSettled(invokeTasks);
    }
  };

  const host: PairedNodeWorkerHost = {
    identity,
    commands,
    frames,
    invokeErrors,
    supervisor,
    bundleInstaller,
    workspace,
    get client() {
      return client;
    },
    connect,
    async disconnect() {
      // Retire readiness first: a publication racing this disconnect must fail, not
      // wait for plugin commands to stop on the outgoing client.
      retireConnection();
      if (pluginRuntime) {
        await host.stopPluginCommands();
      }
      const current = client;
      client = undefined;
      retireConnection();
      await current?.stopAndWait({ timeoutMs: 2_000 });
    },
    async publishInventory() {
      const current = client;
      const readiness = connection;
      if (!current || !readiness) {
        throw new Error("paired worker node is disconnected");
      }
      const deadline = Date.now() + 30_000;
      while (true) {
        if (closing || client !== current || connection !== readiness) {
          throw new Error("paired worker node is disconnected");
        }
        if (readiness.hello) {
          await current.request(NODE_RUNNER_INVENTORY_UPDATE_METHOD, inventory());
          return;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new Error("paired worker node hello timed out");
        }
        await withTestTimeout(
          readiness.changed.promise,
          remainingMs,
          "paired worker node hello timed out",
        );
      }
    },
    async stopPluginCommands() {
      const current = pluginRuntime;
      pluginRuntimeStopping = true;
      await current?.close();
      if (pluginRuntime === current) {
        pluginRuntime = undefined;
      }
    },
    async waitForInvokes() {
      await drainInvokeTasks();
    },
    async waitForWorkersIdle() {
      await waitUntil(async () => {
        return capacity.available === capacity.total && !(await supervisor.hasActiveWork())
          ? true
          : undefined;
      });
    },
    async installedBundleDirectory(bundleHash) {
      const namespaces = await fs.readdir(nodeHostRoot, { withFileTypes: true });
      const matches: string[] = [];
      for (const entry of namespaces) {
        if (!entry.isDirectory()) {
          continue;
        }
        const candidate = path.join(nodeHostRoot, entry.name, "bundles", bundleHash);
        try {
          if ((await fs.stat(candidate)).isDirectory()) {
            matches.push(candidate);
          }
        } catch {}
      }
      if (matches.length !== 1) {
        throw new Error(`expected one proof-owned installed bundle, found ${matches.length}`);
      }
      return matches[0]!;
    },
    async stop() {
      closing = true;
      pluginRuntimeStopping = true;
      const cancellation = pluginRuntime?.cancelAll();
      const current = client;
      client = undefined;
      retireConnection();
      const connectionCleanup = await Promise.allSettled([
        cancellation,
        current?.stopAndWait({ timeoutMs: 2_000 }) ?? Promise.resolve(),
      ]);
      await drainInvokeTasks();
      const cleanup = await Promise.allSettled([supervisor.close(), host.stopPluginCommands()]);
      const failures = [...connectionCleanup, ...cleanup].flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length === 0) {
        try {
          const [auth, agents, state, paths, admissions] = await Promise.all([
            import("../../../../src/agents/auth-profiles/sqlite.js"),
            import("../../../../src/state/openclaw-agent-db.js"),
            import("../../../../src/state/openclaw-state-db.js"),
            import("../../../../src/state/openclaw-state-db.paths.js"),
            import("../../../../src/infra/sqlite-database-admission.js"),
          ]);
          const databasePath = paths.resolveOpenClawStateSqlitePath(nodeEnv);
          const rootPath = paths.resolveOpenClawStateDirForDatabasePath(databasePath);
          auth.closeAuthProfileReadPool({ kind: "root", rootPath });
          await agents.closeOpenClawAgentDatabasesAsync(rootPath);
          await state.closeOpenClawStateDatabaseByPathAsync(databasePath);
          const ownedLocations = () =>
            [...admissions.captureSqliteDatabaseDescriptorCustodyLocations()].filter((location) =>
              location.startsWith(rootPath + path.sep),
            );
          for (const location of ownedLocations()) {
            admissions.retireSqliteDatabaseAdmissionForPath(location, {
              requireSoleDescriptor: true,
            });
          }
          if (ownedLocations().length > 0) {
            throw new Error("paired node state descriptor custody remains held");
          }
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length === 1) {
        throw failures[0];
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, "paired node worker cleanup failed");
      }
    },
  };

  await supervisor.initialize();
  await connect();
  await waitForApprovedWireNode(
    options.operator,
    identity.deviceId,
    options.pluginRuntime?.manifest.commands ?? [],
  );
  return host;
}

export async function startPairedNodeWorkerGateway(params: {
  owner: ReturnType<typeof createQaGatewayChild>;
  providerBaseUrl: string;
  command?: Parameters<ReturnType<typeof createQaGatewayChild>["start"]>[0]["command"];
  executionIdentity?: boolean;
  repoRoot?: string;
  useRepoCli?: boolean;
  workspaceDir?: string;
  controlUiEnabled?: boolean;
  fullAccess?: boolean;
  nativeWorkerDeviceId?: string;
  requiredProfile?: string;
  mockAuthAgentIds?: readonly string[];
  enabledPluginIds?: string[];
  rpcPassword?: string;
  runtimeEnvPatch?: Parameters<
    ReturnType<typeof createQaGatewayChild>["start"]
  >[0]["runtimeEnvPatch"];
  mutateConfig?: Parameters<ReturnType<typeof createQaGatewayChild>["start"]>[0]["mutateConfig"];
}): Promise<WireGateway> {
  return await params.owner.start({
    repoRoot: params.repoRoot ?? process.cwd(),
    command: params.command,
    useRepoCli: params.useRepoCli ?? true,
    providerBaseUrl: `${params.providerBaseUrl}/v1`,
    providerMode: "mock-openai",
    mockAuthAgentIds: params.mockAuthAgentIds,
    enabledPluginIds: params.enabledPluginIds,
    runtimeEnvPatch: params.runtimeEnvPatch,
    rpcPassword: params.rpcPassword,
    primaryModel: MODEL_REF,
    alternateModel: MODEL_REF,
    transportBaseUrl: "http://127.0.0.1",
    controlUiEnabled: params.controlUiEnabled ?? false,
    mutateConfig: (config) => {
      const next: typeof config = {
        ...config,
        agents: {
          ...config.agents,
          defaults: {
            ...config.agents?.defaults,
            ...(params.workspaceDir ? { workspace: params.workspaceDir } : {}),
            subagents: {
              ...config.agents?.defaults?.subagents,
              maxSpawnDepth: 2,
            },
          },
        },
        ...(params.nativeWorkerDeviceId
          ? {
              cloudWorkers: {
                ...(params.requiredProfile ? { requiredProfile: params.requiredProfile } : {}),
                profiles: {
                  native: {
                    provider: "device",
                    settings: { device: params.nativeWorkerDeviceId, inference: "gateway" },
                  },
                },
              },
            }
          : {}),
        logging: params.executionIdentity
          ? {
              ...config.logging,
              audit: { ...config.logging?.audit, enabled: true, executionIdentity: true },
            }
          : config.logging,
        ...(params.fullAccess
          ? {
              tools: {
                ...config.tools,
                exec: { ...config.tools?.exec, mode: "full" as const },
              },
            }
          : {}),
        nodeHost: {
          ...config.nodeHost,
          workerRuns: { enabled: true },
        },
      };
      return params.mutateConfig ? params.mutateConfig(next) : next;
    },
  });
}

export function wireMessageText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (typeof content === "string") {
    return content;
  }
  return Array.isArray(content)
    ? content
        .flatMap((part) =>
          part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
            ? [(part as { text: string }).text]
            : [],
        )
        .join("")
    : "";
}

export function bundleInstallFrames(host: PairedNodeWorkerHost): NodeInvokeRequestPayload[] {
  return host.frames.filter((frame) => frame.command === NODE_WORKER_BUNDLE_INSTALL_COMMAND);
}
