import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_IDS } from "../../../packages/gateway-protocol/src/client-info.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createExecTool } from "../../agents/bash-tools.exec-run.js";
import { createProcessTool } from "../../agents/bash-tools.process.js";
import type { BashSandboxConfig } from "../../agents/bash-tools.shared.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  NODE_WORKER_SANDBOX_EXEC_COMMAND,
  NODE_WORKER_WORKSPACE_EXEC_COMMAND,
} from "../../infra/node-commands.js";
import { createNodeDuplexEndpoint } from "../../infra/node-duplex-framing.js";
import {
  NODE_WORKER_SANDBOX_EXEC_VERSION,
  NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE,
} from "../../infra/node-runner-inventory.js";
import {
  clearGatewayAgentCliShim,
  mergeGatewayAgentCliPath,
  prepareGatewayAgentCliShim,
} from "../../infra/openclaw-cli-shim.js";
import { invokeNodeWorkerSupervisorCommand } from "../../node-host/node-worker-supervisor-commands.js";
import { NodeWorkerWorkspaceRuntime } from "../../node-host/node-worker-workspace.js";
import type { OpenClawPluginNodeHostCommandIo } from "../../plugins/types.node-host.js";
import { assertionSucceeds } from "../../shared/assertion.js";
import {
  NODE_WORKER_EXECUTION_ENV,
  parseNodeExecutionContext,
} from "../../worker/node-execution-context.js";
import {
  NODE_WORKER_SANDBOX_EXEC_MESSAGE_BYTES,
  type NodeWorkerSandboxExecRequest,
} from "../../worker/node-sandbox-exec-protocol.js";
import {
  getNodeWorkerSupervisorTransport,
  updateNodeRunnerInventory,
} from "../node-registry-private.js";
import { NodeRegistry } from "../node-registry.js";
import { makeClient, registerNodeSession } from "../node-registry.test-helpers.js";
import type { GatewayWsClient } from "../server/ws-types.js";
import { createNodeSandboxBackend, type OpenNodeSandboxProcess } from "./node-sandbox-backend.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => clearRuntimeConfigSnapshot());

const nodeConnection = { nodeId: "worker-node", connId: "connection-1" };
const placement = {
  environmentId: "environment-1",
  sessionId: "session-1",
  sessionKey: "agent:main:main",
  ownerEpoch: 4,
};

type InvokeEvent = {
  event: string;
  payload: { id: string; command?: string; paramsJSON?: string | null; payloadJSON?: string };
};

async function startPairedNodeSandbox(
  options: { timeoutSec?: number; nodeEnv?: NodeJS.ProcessEnv; pathPrepend?: string[] } = {},
) {
  const root = tempDirs.make("node-sandbox-root-");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, ...options.nodeEnv };
  const workspace = new NodeWorkerWorkspaceRuntime({
    root,
    env,
    executionContext: parseNodeExecutionContext(env[NODE_WORKER_EXECUTION_ENV]),
  });
  const prepared = await invokeNodeWorkerSupervisorCommand({
    command: NODE_WORKER_WORKSPACE_EXEC_COMMAND,
    paramsJSON: JSON.stringify({
      gatewayNamespace: "gateway-1",
      environmentId: placement.environmentId,
      sessionId: placement.sessionId,
      generation: placement.ownerEpoch,
      argv: ["sh", "-c", "pwd -P"],
    }),
    workspace,
  });
  if (!prepared.handled || !prepared.ok) {
    throw new Error(`workspace preparation failed: ${JSON.stringify(prepared)}`);
  }
  const remoteWorkspaceDir = (prepared.payload as { workspaceDir: string }).workspaceDir;

  const registry = new NodeRegistry();
  const invocations = new Map<
    string,
    { endpoint: ReturnType<typeof createNodeDuplexEndpoint>; controller: AbortController }
  >();
  const tasks = new Set<Promise<void>>();
  const startNodeCommand = (frame: InvokeEvent["payload"]) => {
    const controller = new AbortController();
    let seq = 0;
    const endpoint = createNodeDuplexEndpoint({
      maxMessageBytes: NODE_WORKER_SANDBOX_EXEC_MESSAGE_BYTES,
      sendFrame: (payload) => {
        registry.handleInvokeProgress({
          invokeId: frame.id,
          ...nodeConnection,
          seq: seq++,
          chunk: JSON.stringify(payload),
        });
      },
      onError: (error) => controller.abort(error),
    });
    invocations.set(frame.id, { endpoint, controller });
    const io: OpenClawPluginNodeHostCommandIo = {
      signal: controller.signal,
      emitChunk: async () => {
        throw new Error("unexpected raw output");
      },
      onInput: () => {
        throw new Error("unexpected unframed input");
      },
      frames: {
        send: (bytes) => endpoint.send(bytes),
        onMessage: (listener) => {
          const unsubscribe = endpoint.onMessage(listener);
          void endpoint.sendReady();
          return unsubscribe;
        },
      },
    };
    const task = invokeNodeWorkerSupervisorCommand({
      command: frame.command ?? "",
      paramsJSON: frame.paramsJSON,
      workspace,
      io,
      signal: controller.signal,
    }).then((result) => {
      endpoint.close();
      invocations.delete(frame.id);
      registry.handleInvokeResult({
        id: frame.id,
        ...nodeConnection,
        ...(result.handled && result.ok
          ? { ok: true, payloadJSON: JSON.stringify(result.payload) }
          : {
              ok: false,
              error: result.handled
                ? { code: result.code, message: result.message }
                : { code: "UNAVAILABLE", message: "unhandled" },
            }),
      });
    });
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  };
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send(raw: string) {
      const event = JSON.parse(raw) as InvokeEvent;
      if (event.event === "node.invoke.request") {
        startNodeCommand(event.payload);
      } else if (event.event === "node.invoke.input" && event.payload.payloadJSON) {
        invocations.get(event.payload.id)?.endpoint.receive(event.payload.payloadJSON);
      } else if (event.event === "node.invoke.cancel") {
        invocations.get(event.payload.id)?.controller.abort();
      }
    },
  };
  const client = makeClient(nodeConnection.connId, nodeConnection.nodeId, [], {
    clientId: GATEWAY_CLIENT_IDS.NODE_HOST,
    platform: "linux",
    socket: socket as unknown as GatewayWsClient["socket"],
  });
  registerNodeSession(registry, client, { pairingGeneration: "generation-1" });
  updateNodeRunnerInventory({
    registry,
    ...nodeConnection,
    declaration: {
      protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
      workerHost: {
        enabled: true,
        sandboxExec: NODE_WORKER_SANDBOX_EXEC_VERSION,
        capacity: { total: 1, available: 1 },
      },
    },
  });
  const transport = getNodeWorkerSupervisorTransport(registry);
  const node = await transport.getCurrentNode(nodeConnection.nodeId);
  const openDuplex = transport.openDuplex?.bind(transport);
  if (!node || !openDuplex) {
    throw new Error("paired node proof is unavailable");
  }
  const openWith =
    (override: Partial<NodeWorkerSandboxExecRequest> = {}): OpenNodeSandboxProcess =>
    async ({ signal, assertCurrent, ...request }) =>
      await openDuplex({
        node,
        command: NODE_WORKER_SANDBOX_EXEC_COMMAND,
        params: {
          gatewayNamespace: "gateway-1",
          ...placement,
          workspaceDir: remoteWorkspaceDir,
          ...request,
          ...override,
        },
        signal,
        maxMessageBytes: NODE_WORKER_SANDBOX_EXEC_MESSAGE_BYTES,
        isDispatchAuthorized: () => assertionSucceeds(assertCurrent),
      });
  const createBackend = (open: OpenNodeSandboxProcess = openWith()) => {
    const localWorkspaceDir = tempDirs.make("node-sandbox-local-");
    return createNodeSandboxBackend(
      {
        sessionKey: placement.sessionKey,
        scopeKey: placement.sessionKey,
        workspaceDir: localWorkspaceDir,
        agentWorkspaceDir: localWorkspaceDir,
        cfg: { ...resolveSandboxConfigForAgent(undefined, "main"), backend: "node", mode: "all" },
        assertRuntimeCurrent: () => {},
      },
      {
        nodeId: nodeConnection.nodeId,
        runtimeId: "remote-exec:test",
        remoteWorkspaceDir,
        open,
      },
    );
  };
  const backend = await createBackend();
  const sandbox: BashSandboxConfig = {
    containerName: backend.runtimeId,
    workspaceDir: tempDirs.make("node-sandbox-host-"),
    containerWorkdir: remoteWorkspaceDir,
    workdirValidation: backend.workdirValidation,
    validateWorkdir: backend.validateWorkdir?.bind(backend),
    workdirRoots: backend.workdirRoots,
    buildExecSpec: backend.buildExecSpec.bind(backend),
    finalizeExec: backend.finalizeExec?.bind(backend),
    placementNodeId: nodeConnection.nodeId,
  };
  const scopeKey = `agent:main:node-sandbox-${Math.random().toString(16).slice(2)}`;
  const exec = createExecTool({
    host: "sandbox",
    security: "full",
    ask: "off",
    sandbox,
    allowBackground: true,
    scopeKey,
    timeoutSec: options.timeoutSec ?? 20,
    ...(options.pathPrepend ? { pathPrepend: options.pathPrepend } : {}),
  });
  const processTool = createProcessTool({ scopeKey });
  return {
    remoteWorkspaceDir,
    backend,
    createBackend,
    openWith,
    exec,
    processTool,
    settled: async () => await Promise.all(tasks),
  };
}

const text = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((part) => part.text ?? "").join("");

it.skipIf(process.platform === "win32")(
  "streams output and reports a nonzero exit from the paired node workspace",
  async () => {
    const node = await startPairedNodeSandbox();

    const result = await node.exec.execute("exec-1", {
      command: "printf 'out:%s' \"$(pwd -P)\"; printf 'err-line' >&2; exit 3",
    });

    expect(text(result)).toContain(`out:${node.remoteWorkspaceDir}`);
    expect(text(result)).toContain("err-line");
    expect(result.details).toMatchObject({ status: "completed", exitCode: 3 });
    await node.settled();
  },
);

it.skipIf(process.platform === "win32")(
  "feeds stdin to a background process and cancels another through the process tool",
  async () => {
    const node = await startPairedNodeSandbox();
    const reader = await node.exec.execute("exec-reader", {
      command: 'read line; printf "got:%s" "$line"',
      background: true,
    });
    const readerId = (reader.details as { sessionId: string }).sessionId;

    await node.processTool.execute("write", {
      action: "write",
      sessionId: readerId,
      data: "hello\n",
    });
    await expect
      .poll(
        async () =>
          text(
            await node.processTool.execute("poll", {
              action: "poll",
              sessionId: readerId,
              timeout: 250,
            }),
          ),
        { timeout: 10_000, interval: 50 },
      )
      .toContain("got:hello");

    const sleeper = await node.exec.execute("exec-sleeper", {
      command: "sleep 30",
      background: true,
    });
    const sleeperId = (sleeper.details as { sessionId: string }).sessionId;
    await node.processTool.execute("kill", { action: "kill", sessionId: sleeperId });
    await expect
      .poll(
        async () =>
          (
            (
              await node.processTool.execute("poll", {
                action: "poll",
                sessionId: sleeperId,
                timeout: 250,
              })
            ).details as { status?: string }
          ).status,
        { timeout: 10_000, interval: 50 },
      )
      .not.toBe("running");
    await node.settled();
  },
);

it.skipIf(process.platform === "win32")("stops a node process at the exec timeout", async () => {
  const node = await startPairedNodeSandbox({ timeoutSec: 1 });
  const startedAt = performance.now();

  const result = await node.exec.execute("exec-timeout", { command: "sleep 30" });

  expect(performance.now() - startedAt).toBeLessThan(15_000);
  expect(text(result)).toMatch(/timed out/i);
  expect(result.details).toMatchObject({ status: "failed", timedOut: true });
  await node.settled();
});

it.skipIf(process.platform === "win32")(
  "reads, writes and edits workspace files through the remote filesystem bridge",
  async () => {
    const node = await startPairedNodeSandbox();
    const bridge = node.backend.createFsBridge!({
      sandbox: {
        workspaceDir: tempDirs.make("node-sandbox-bridge-"),
        agentWorkspaceDir: tempDirs.make("node-sandbox-agent-"),
        workspaceAccess: "rw",
        containerName: node.backend.runtimeId,
        containerWorkdir: node.remoteWorkspaceDir,
        docker: {},
        backend: node.backend,
      },
    });

    await bridge.writeFile({ filePath: "notes/plan.txt", data: "alpha beta\n", mkdir: true });
    const original = (await bridge.readFile({ filePath: "notes/plan.txt" })).toString("utf8");
    await bridge.writeFile({
      filePath: "notes/plan.txt",
      data: original.replace("beta", "gamma"),
    });

    expect(original).toBe("alpha beta\n");
    expect(await fs.readFile(path.join(node.remoteWorkspaceDir, "notes/plan.txt"), "utf8")).toBe(
      "alpha gamma\n",
    );
    await node.settled();
  },
);

it.skipIf(process.platform === "win32")(
  "refuses a cwd outside the placement workspace and a stale owner epoch on the node",
  async () => {
    const node = await startPairedNodeSandbox();
    const outside = await node.createBackend(
      node.openWith({ cwd: path.dirname(node.remoteWorkspaceDir) }),
    );
    const stale = await node.createBackend(node.openWith({ ownerEpoch: placement.ownerEpoch - 1 }));

    await expect(outside.runShellCommand({ script: "true" })).rejects.toThrow(
      "outside the placement workspace",
    );
    await expect(stale.runShellCommand({ script: "true" })).rejects.toThrow(
      "does not own the requested workspace",
    );
    await node.settled();
  },
);

it.skipIf(process.platform === "win32")(
  "refuses sandbox exec when the node's own exec policy is deny",
  async () => {
    const node = await startPairedNodeSandbox();
    setRuntimeConfigSnapshot({ tools: { exec: { security: "deny" } } });

    await expect(node.backend.runShellCommand({ script: "true" })).rejects.toThrow(
      "node-local exec policy is security=deny",
    );
    await node.settled();
  },
);

it.skipIf(process.platform === "win32")(
  "gives placed commands the dedicated node's tool data and Git config",
  async () => {
    const gitConfigFile = path.join(tempDirs.make("node-sandbox-git-"), "gitconfig");
    const node = await startPairedNodeSandbox({
      nodeEnv: {
        [NODE_WORKER_EXECUTION_ENV]: JSON.stringify({
          gitConfigFile,
          toolData: { region: "test-1" },
        }),
      },
    });

    const result = await node.exec.execute("exec-node-execution", {
      command: 'printf \'tool=%s git=%s\' "$OPENCLAW_WORKER_TOOL_DATA" "$GIT_CONFIG_SYSTEM"',
    });

    expect(text(result)).toContain(`tool={"region":"test-1"} git=${gitConfigFile}`);
    await node.settled();
  },
);

it.skipIf(process.platform === "win32")(
  "keeps the node's search path and only the directories it admitted",
  async () => {
    const toolDirs = tempDirs.make("node-sandbox-path-");
    const writeMarker = async (name: string) => {
      const dir = path.join(toolDirs, name);
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, "worker-marker"), `#!/bin/sh\necho ${name}\n`, {
        mode: 0o755,
      });
      return dir;
    };
    const gatewayTools = await writeMarker("gateway-tools");
    const nodeTools = await writeMarker("node-tools");
    // A real ephemeral node reads its execution config from its own process env.
    const carrier = JSON.stringify({ pathPrepend: [nodeTools] });
    vi.stubEnv(NODE_WORKER_EXECUTION_ENV, carrier);
    try {
      const node = await startPairedNodeSandbox({
        nodeEnv: { [NODE_WORKER_EXECUTION_ENV]: carrier },
        pathPrepend: [gatewayTools, nodeTools],
      });
      const result = await node.exec.execute("exec-node-path", {
        command: `printf 'marker=%s carrier=%s' "$(worker-marker)" "$${NODE_WORKER_EXECUTION_ENV}"`,
      });
      expect(text(result)).toContain("marker=node-tools carrier=");
      expect(text(result)).not.toContain("pathPrepend");
      await node.settled();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "does not promote the Gateway's own PATH directories on the node",
  async () => {
    // The node admits a directory that is also on the Gateway's PATH, but the
    // agent configured no prefix, so the node's own PATH must stay first.
    const gatewayFirst = (process.env.PATH ?? "").split(path.delimiter)[0] ?? "";
    const nodeFirst = tempDirs.make("node-sandbox-own-path-");
    const nodePath = [nodeFirst, process.env.PATH ?? ""].join(path.delimiter);
    // The shipped exec assembly also adds the Gateway's agent-cli/agent-git dirs.
    vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("node-sandbox-gateway-state-"));
    await prepareGatewayAgentCliShim();
    const pathPrepend = mergeGatewayAgentCliPath() ?? [];
    expect(pathPrepend.length).toBeGreaterThan(0);
    const carrier = JSON.stringify({ pathPrepend: [gatewayFirst, ...pathPrepend] });
    vi.stubEnv(NODE_WORKER_EXECUTION_ENV, carrier);
    vi.stubEnv("PATH", nodePath);
    try {
      const node = await startPairedNodeSandbox({
        nodeEnv: { [NODE_WORKER_EXECUTION_ENV]: carrier },
        pathPrepend,
      });
      const result = await node.exec.execute("exec-node-own-path", {
        command: "printf 'path=%s' \"$PATH\"",
      });
      expect(text(result)).toContain(`path=${nodePath}`);
      await node.settled();
    } finally {
      clearGatewayAgentCliShim();
      vi.unstubAllEnvs();
    }
  },
);
