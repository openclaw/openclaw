import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { sanitizeEnvVars } from "../agents/sandbox/sanitize-env-vars.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import type { ExecSecurity } from "../infra/exec-approvals.js";
import { nodeSandboxExecIsolationError } from "../infra/node-runner-inventory.js";
import { isPathInside } from "../infra/path-guards.js";
import { findPathKey } from "../infra/path-prepend.js";
import type { OpenClawPluginNodeHostCommandIo } from "../plugins/types.node-host.js";
import { getProcessSupervisor, type ManagedRun } from "../process/supervisor/index.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import {
  NODE_WORKER_EXECUTION_ENV,
  type NodeExecutionContext,
} from "../worker/node-execution-context.js";
import {
  decodeNodeWorkerSandboxExecInput,
  encodeNodeWorkerSandboxExecMessage,
  NODE_WORKER_SANDBOX_EXEC_CHUNK_BYTES,
  parseNodeWorkerSandboxExecRequest,
  type NodeWorkerSandboxExecExit,
  type NodeWorkerSandboxExecInputMessage,
} from "../worker/node-sandbox-exec-protocol.js";
import { resolveNodeExecConfigPolicy } from "./exec-policy.js";
import type { NodeWorkerWorkspaceRuntime } from "./node-worker-workspace.js";

const MAX_PENDING_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_INPUT_MESSAGES = 64;

type NodeSandboxExecPolicy = { security: ExecSecurity; isolation?: string };

// A dedicated node's tool data and Git config reach placed commands as they
// did worker tools; a managed GitHub identity keeps its own Git config.
// The node's own PATH is the baseline; of the Gateway's requested PATH only
// directories the node admitted in pathPrepend are kept ahead of it.
function buildNodeExecutionEnv(
  context: NodeExecutionContext | undefined,
  nodeEnv: Record<string, string>,
  requested: Record<string, string>,
): Record<string, string> {
  const managedGit =
    requested.GH_CONFIG_DIR !== undefined || requested.GIT_CONFIG_COUNT !== undefined;
  const admitted = new Set(
    (requested[findPathKey(requested)] ?? "")
      .split(path.delimiter)
      .filter((dir) => context?.pathPrepend?.includes(dir)),
  );
  const nodePath = nodeEnv[findPathKey(nodeEnv)];
  const env: Record<string, string> = { ...nodeEnv, ...requested };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH" || key === NODE_WORKER_EXECUTION_ENV) {
      delete env[key];
    }
  }
  const searchPath = [...admitted, ...(nodePath ? [nodePath] : [])].join(path.delimiter);
  return {
    ...env,
    ...(searchPath ? { [findPathKey(nodeEnv)]: searchPath } : {}),
    ...(context?.gitConfigFile && !managedGit ? { GIT_CONFIG_SYSTEM: context.gitConfigFile } : {}),
    ...(context?.toolData ? { OPENCLAW_WORKER_TOOL_DATA: JSON.stringify(context.toolData) } : {}),
  };
}

async function readNodeSandboxExecPolicy(
  agentId: string | undefined,
): Promise<NodeSandboxExecPolicy> {
  const cfg = await captureRuntimeConfigAsyncReader()();
  return {
    security: resolveNodeExecConfigPolicy({ cfg, agentId }).security,
    isolation: cfg.nodeHost?.workerRuns?.isolation,
  };
}

export async function runNodeWorkerSandboxExec(params: {
  paramsJSON?: string | null;
  io: OpenClawPluginNodeHostCommandIo;
  workspace: Pick<NodeWorkerWorkspaceRuntime, "acquireManagedWorkspaceAsync" | "executionContext">;
  readPolicy?: (
    agentId: string | undefined,
  ) => NodeSandboxExecPolicy | Promise<NodeSandboxExecPolicy>;
}): Promise<NodeWorkerSandboxExecExit> {
  const { io } = params;
  const frames = io.frames;
  if (!frames) {
    throw new Error("INVALID_REQUEST: sandbox exec requires duplex frames");
  }
  const request = parseNodeWorkerSandboxExecRequest(params.paramsJSON);
  const agentId = parseAgentSessionKey(request.sessionKey)?.agentId;
  const readPolicy = params.readPolicy ?? readNodeSandboxExecPolicy;
  const assertExecAllowed = async () => {
    const policy = await readPolicy(agentId);
    if (policy.isolation !== undefined && policy.isolation !== "none") {
      throw new Error(`UNAVAILABLE: ${nodeSandboxExecIsolationError(policy.isolation)}`);
    }
    if (policy.security === "deny") {
      throw new Error("SYSTEM_RUN_DISABLED: node-local exec policy is security=deny");
    }
  };
  await assertExecAllowed();
  io.signal.throwIfAborted();
  const lease = await params.workspace.acquireManagedWorkspaceAsync({
    gatewayNamespace: request.gatewayNamespace,
    workspaceDir: request.workspaceDir,
    environmentId: request.environmentId,
    sessionId: request.sessionId,
    ownerEpoch: request.ownerEpoch,
    sessionKey: request.sessionKey,
  });
  let run: ManagedRun | undefined;
  const pendingInput: NodeWorkerSandboxExecInputMessage[] = [];
  let unsubscribe = () => {};
  let outputFailure: Error | undefined;
  let sending = Promise.resolve();
  let pendingOutputBytes = 0;
  const onAbort = () => run?.cancel("manual-cancel");
  try {
    const root = await fs.realpath(lease.workspaceDir);
    const cwd = await fs.realpath(request.cwd).catch(() => undefined);
    if (!cwd || !isPathInside(root, cwd)) {
      throw new Error("INVALID_REQUEST: sandbox exec cwd is outside the placement workspace");
    }
    const assertCurrent = () => {
      io.signal.throwIfAborted();
      lease.processEnvironment?.assertCurrent();
    };
    const requested = buildNodeExecutionEnv(
      params.workspace.executionContext,
      sanitizeEnvVars(process.env).allowed,
      request.env,
    );
    const env = lease.processEnvironment?.prepare(requested) ?? requested;
    const redact = lease.processEnvironment?.redactOutput;
    const emit = (type: "stdout" | "stderr", chunk: Buffer) => {
      const text = redact ? chunk.toString("utf8") : "";
      const redacted = redact ? redact(text) : text;
      const bytes = redacted === text ? chunk : Buffer.from(redacted, "utf8");
      for (let offset = 0; offset < bytes.length; offset += NODE_WORKER_SANDBOX_EXEC_CHUNK_BYTES) {
        const part = bytes.subarray(offset, offset + NODE_WORKER_SANDBOX_EXEC_CHUNK_BYTES);
        pendingOutputBytes += part.length;
        if (pendingOutputBytes > MAX_PENDING_OUTPUT_BYTES) {
          outputFailure ??= new Error("sandbox exec output exceeded the transport buffer");
          run?.cancel("manual-cancel");
          return;
        }
        sending = sending
          .then(async () => {
            await frames.send(
              encodeNodeWorkerSandboxExecMessage({ type, data: part.toString("base64") }),
            );
          })
          .catch((error: unknown) => {
            outputFailure ??= error instanceof Error ? error : new Error(String(error));
            run?.cancel("manual-cancel");
          })
          .finally(() => {
            pendingOutputBytes -= part.length;
          });
      }
    };
    const applyInput = (active: ManagedRun, message: NodeWorkerSandboxExecInputMessage) => {
      if (message.type === "signal") {
        active.cancel("manual-cancel");
      } else if (message.type === "stdin") {
        active.stdin?.write(Buffer.from(message.data, "base64"));
      } else {
        active.stdin?.end();
      }
    };
    unsubscribe = frames.onMessage((bytes) => {
      const message = decodeNodeWorkerSandboxExecInput(bytes);
      if (run) {
        applyInput(run, message);
      } else if (pendingInput.push(message) > MAX_PENDING_INPUT_MESSAGES) {
        throw new Error("sandbox exec input exceeded the pre-spawn buffer");
      }
    });
    io.signal.addEventListener("abort", onAbort, { once: true });
    const base = {
      executionIntent: "agent-tool" as const,
      runId: randomUUID(),
      cwd,
      env,
      captureOutput: false,
      beforeSpawn: assertCurrent,
    };
    await assertExecAllowed();
    run = await getProcessSupervisor().spawn(
      request.pty && process.platform === "linux"
        ? {
            ...base,
            mode: "pty",
            argv: request.argv,
            onStdout: (chunk) => emit("stdout", Buffer.from(chunk, "utf8")),
          }
        : {
            ...base,
            mode: "child",
            argv: request.argv,
            exactEnv: true,
            stdinMode: request.stdin,
            onStdoutRaw: (chunk) => emit("stdout", chunk),
            onStderrRaw: (chunk) => emit("stderr", chunk),
          },
    );
    if (io.signal.aborted) {
      run.cancel("manual-cancel");
    }
    for (const message of pendingInput.splice(0)) {
      applyInput(run, message);
    }
    const exit = await run.wait();
    await sending;
    if (outputFailure) {
      throw outputFailure;
    }
    return {
      code: exit.exitCode,
      signal: typeof exit.exitSignal === "string" ? exit.exitSignal : null,
    };
  } finally {
    io.signal.removeEventListener("abort", onAbort);
    unsubscribe();
    if (run) {
      run.cancel("manual-cancel");
      await run.waitForExtinction?.().catch(() => undefined);
    }
    lease.release();
  }
}
