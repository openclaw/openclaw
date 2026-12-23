import { StringDecoder } from "node:string_decoder";
import type { CreateSandboxBackendParams } from "../../agents/sandbox/backend.types.js";
import { SANDBOX_COMMAND_MAX_BUFFER_BYTES } from "../../agents/sandbox/constants.js";
import { createRemoteShellSandboxBackend } from "../../agents/sandbox/remote-shell-backend.js";
import type { RemoteShellSandboxSession } from "../../agents/sandbox/remote-shell-transport.js";
import { createAbortError } from "../../infra/abort-signal.js";
import { normalizeEnvVarKey } from "../../infra/host-env-security.js";
import type { ManagedRunStdin, SpawnProcessAdapter } from "../../process/supervisor/types.js";
import {
  decodeNodeWorkerSandboxExecOutput,
  encodeNodeWorkerSandboxExecMessage,
  NODE_WORKER_SANDBOX_EXEC_CHUNK_BYTES,
  parseNodeWorkerSandboxExecExit,
  type NodeWorkerSandboxExecExit,
  type NodeWorkerSandboxExecRequest,
} from "../../worker/node-sandbox-exec-protocol.js";
import type { NodeWorkerDuplexChannel } from "../node-registry-private.js";

type NodeSandboxProcessRequest = Pick<
  NodeWorkerSandboxExecRequest,
  "argv" | "cwd" | "env" | "stdin" | "pty"
> & { signal: AbortSignal; assertCurrent: () => void };

export type OpenNodeSandboxProcess = (
  request: NodeSandboxProcessRequest,
) => Promise<NodeWorkerDuplexChannel>;

type NodeSandboxProcess = {
  exit: Promise<NodeWorkerSandboxExecExit>;
  write: (data: Buffer) => Promise<void>;
  end: () => Promise<void>;
  kill: (signal?: NodeJS.Signals) => void;
  close: () => void;
};

function readExit(result: unknown): NodeWorkerSandboxExecExit {
  const payloadJSON =
    typeof result === "object" && result !== null && "payloadJSON" in result
      ? result.payloadJSON
      : undefined;
  if (typeof payloadJSON !== "string") {
    throw new Error("Node sandbox process ended without an exit status.");
  }
  return parseNodeWorkerSandboxExecExit(JSON.parse(payloadJSON));
}

async function startNodeSandboxProcess(
  open: OpenNodeSandboxProcess,
  request: NodeSandboxProcessRequest,
  onOutput: (stream: "stdout" | "stderr", chunk: Buffer) => void,
): Promise<NodeSandboxProcess> {
  const channel = await open(request);
  const unsubscribe = channel.onMessage((bytes) => {
    const message = decodeNodeWorkerSandboxExecOutput(bytes);
    onOutput(message.type, Buffer.from(message.data, "base64"));
  });
  const send = (message: Parameters<typeof encodeNodeWorkerSandboxExecMessage>[0]) =>
    channel.send(encodeNodeWorkerSandboxExecMessage(message));
  const exit = channel.closed.then(readExit).finally(unsubscribe);
  void exit.catch(() => undefined);
  return {
    exit,
    async write(data) {
      for (let offset = 0; offset < data.length; offset += NODE_WORKER_SANDBOX_EXEC_CHUNK_BYTES) {
        const part = data.subarray(offset, offset + NODE_WORKER_SANDBOX_EXEC_CHUNK_BYTES);
        await send({ type: "stdin", data: part.toString("base64") });
      }
    },
    end: () => send({ type: "stdin-end" }),
    kill(signal) {
      void send({ type: "signal", signal: signal === "SIGKILL" ? "SIGKILL" : "SIGTERM" }).catch(
        () => channel.close(),
      );
    },
    close: () => channel.close(),
  };
}

function createNodeSandboxProcessAdapter(
  open: OpenNodeSandboxProcess,
  request: NodeSandboxProcessRequest,
): Promise<SpawnProcessAdapter> {
  const listeners = {
    stdout: new Set<(chunk: string) => void>(),
    stderr: new Set<(chunk: string) => void>(),
  };
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  const emit = (stream: "stdout" | "stderr", text: string) => {
    if (text) {
      for (const listener of listeners[stream]) {
        listener(text);
      }
    }
  };
  return startNodeSandboxProcess(open, request, (stream, chunk) =>
    emit(stream, decoders[stream].write(chunk)),
  ).then((process) => {
    const exit = process.exit.finally(() => {
      emit("stdout", decoders.stdout.end());
      emit("stderr", decoders.stderr.end());
    });
    let ended = false;
    const stdin: ManagedRunStdin = {
      write(data, cb) {
        process.write(Buffer.from(data)).then(
          () => cb?.(),
          (error: unknown) => cb?.(error instanceof Error ? error : new Error(String(error))),
        );
      },
      end() {
        if (!ended) {
          ended = true;
          void process.end().catch(() => undefined);
        }
      },
      get writableEnded() {
        return ended;
      },
    };
    return {
      ...(request.stdin === "pipe-open" ? { stdin } : {}),
      supportsRawOutput: false,
      onStdout: (listener) => {
        listeners.stdout.add(listener);
      },
      onStderr: (listener) => {
        listeners.stderr.add(listener);
      },
      wait: async () => await exit,
      waitForExtinction: async () => {
        await exit.catch(() => undefined);
      },
      kill: (signal) => process.kill(signal),
      dispose: () => {
        listeners.stdout.clear();
        listeners.stderr.clear();
        process.close();
      },
    };
  });
}

function validateExecEnv(env: Record<string, string>): void {
  for (const [key, value] of Object.entries(env)) {
    if (normalizeEnvVarKey(key, { portable: true }) !== key || value.includes("\0")) {
      throw new Error(
        `Invalid sandbox environment variable ${JSON.stringify(key)}; use a POSIX name without NUL bytes.`,
      );
    }
  }
}

function createNodeSandboxSession(params: {
  open: OpenNodeSandboxProcess;
  remoteWorkspaceDir: string;
  assertCurrent: () => void;
}): RemoteShellSandboxSession {
  const request = (
    remoteCommand: string,
    options: { env: Record<string, string>; stdin: boolean; pty: boolean; signal: AbortSignal },
  ): NodeSandboxProcessRequest => ({
    argv: ["/bin/sh", "-c", remoteCommand],
    cwd: params.remoteWorkspaceDir,
    env: options.env,
    stdin: options.stdin ? "pipe-open" : "pipe-closed",
    pty: options.pty,
    signal: options.signal,
    assertCurrent: params.assertCurrent,
  });
  return {
    async runCommand({ remoteCommand, stdin, allowFailure, signal }) {
      signal?.throwIfAborted();
      const controller = new AbortController();
      const output: { stdout: Buffer[]; stderr: Buffer[]; bytes: number } = {
        stdout: [],
        stderr: [],
        bytes: 0,
      };
      let overflow = false;
      const process = await startNodeSandboxProcess(
        params.open,
        request(remoteCommand, {
          env: {},
          stdin: stdin !== undefined,
          pty: false,
          signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        }),
        (stream, chunk) => {
          output.bytes += chunk.length;
          if (output.bytes > SANDBOX_COMMAND_MAX_BUFFER_BYTES) {
            overflow = true;
            controller.abort();
            return;
          }
          output[stream].push(chunk);
        },
      );
      try {
        if (stdin !== undefined) {
          await process.write(Buffer.from(stdin));
          await process.end();
        }
        const exit = await process.exit;
        if (signal?.aborted) {
          throw createAbortError("Aborted");
        }
        const code = exit.code ?? 1;
        const stdoutBuffer = Buffer.concat(output.stdout);
        const stderrBuffer = Buffer.concat(output.stderr);
        if (code !== 0 && !allowFailure) {
          const message =
            stderrBuffer.toString("utf8").trim() || `node sandbox exited with code ${code}`;
          throw Object.assign(new Error(message), {
            code,
            stdout: stdoutBuffer,
            stderr: stderrBuffer,
          });
        }
        return { stdout: stdoutBuffer, stderr: stderrBuffer, code };
      } catch (error) {
        if (overflow) {
          throw new Error("Node sandbox command output exceeded the buffer limit.", {
            cause: error,
          });
        }
        throw error;
      } finally {
        process.close();
      }
    },
    async uploadDirectory() {
      throw new Error(
        "Node sandbox workspaces are prepared by the placement and cannot be uploaded.",
      );
    },
    async prepareExec({ remoteCommand, env, tty }) {
      const execEnv = tty && env.TERM === undefined ? { TERM: "xterm-256color", ...env } : env;
      validateExecEnv(execEnv);
      return {
        argv: [],
        env: {},
        cleanup: async () => {},
        launch: (signal) =>
          createNodeSandboxProcessAdapter(
            params.open,
            request(remoteCommand, { env: execEnv, stdin: true, pty: tty === true, signal }),
          ),
      };
    },
    async dispose() {},
  };
}

export async function createNodeSandboxBackend(
  params: CreateSandboxBackendParams & { assertRuntimeCurrent: () => void },
  options: {
    nodeId: string;
    runtimeId: string;
    remoteWorkspaceDir: string;
    open: OpenNodeSandboxProcess;
  },
) {
  const session = createNodeSandboxSession({
    open: options.open,
    remoteWorkspaceDir: options.remoteWorkspaceDir,
    assertCurrent: params.assertRuntimeCurrent,
  });
  return await createRemoteShellSandboxBackend(params, {
    backendId: "node",
    configLabel: options.nodeId,
    configLabelKind: "Node",
    preprovisionedWorkdir: {
      runtimeId: options.runtimeId,
      remoteWorkspaceDir: options.remoteWorkspaceDir,
    },
    createSession: async () => session,
  });
}
