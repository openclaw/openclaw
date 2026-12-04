/**
 * Shared local container-engine process execution and backend selection.
 */
import { createAbortError } from "../../infra/abort-signal.js";
import { toErrorObject } from "../../infra/errors.js";
import { stripGatewayAllocatorEnv } from "../../process/child-env.js";
import { isPlainCommandExitFailure, spawnCommand } from "../../process/exec.js";
import { resolveGatewayServiceCgroupDirectory } from "../../process/linux-exec-cgroup.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import type { SandboxBackendCommandResult } from "./backend-handle.types.js";
import { SANDBOX_COMMAND_MAX_BUFFER_BYTES } from "./constants.js";
import { isSandboxKeyringQuotaError, sandboxKeyringQuotaError } from "./container-keyring.js";

export type ExecContainerRawOptions = {
  allowFailure?: boolean;
  input?: Buffer | string;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  prepareCurrent?: () => Promise<void>;
};

export type SandboxContainerEngine = {
  id: "docker" | "podman";
  command: "docker" | "podman";
  displayName: "Docker" | "Podman";
  globalArgs?: readonly string[];
  /** A captured transport must not follow later ambient Docker context changes. */
  baseEnv?: NodeJS.ProcessEnv;
  stateGuard?: WorkspaceStateGuard;
};

export type SandboxContainerEngineTarget = {
  key: string;
  globalArgs: string[];
};

export const DOCKER_SANDBOX_ENGINE: SandboxContainerEngine = {
  id: "docker",
  command: "docker",
  displayName: "Docker",
};

export const PODMAN_SANDBOX_ENGINE: SandboxContainerEngine = {
  id: "podman",
  command: "podman",
  displayName: "Podman",
};

export type ExecDockerRawResult = SandboxBackendCommandResult;

export function buildSandboxContainerEngineArgv(engine: SandboxContainerEngine, args: string[]) {
  const argv = [engine.command, ...(engine.globalArgs ?? []), ...args];
  // Explicit native mode identifies a bound local Podman target; discovery and remote
  // clients do not launch container processes on this host.
  if (
    engine.id !== "podman" ||
    engine.globalArgs?.[0] !== "--remote=false" ||
    process.platform !== "linux" ||
    process.getuid?.() === 0
  ) {
    return argv;
  }
  try {
    if (!resolveGatewayServiceCgroupDirectory()) {
      return argv;
    }
  } catch {
    // Ordinary CLI hosts and services without delegation keep native placement.
    return argv;
  }
  // Podman's reused conmon scopes cannot migrate across delegated service trees.
  // Scope mode execs in place, preserving supervision, streams, and literal argv.
  return [
    "systemd-run",
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "--expand-environment=no",
    "--description=OpenClaw-sandbox-runtime",
    "--",
    ...argv,
  ];
}

function missingContainerEngineMessage(engine: SandboxContainerEngine): string {
  if (engine.id === "docker") {
    return 'Sandbox mode requires Docker, but the "docker" command was not found in PATH. Install Docker (and check that "docker" is available), or set `agents.defaults.sandbox.mode=off` to disable sandboxing.';
  }
  return 'Sandbox mode requires Podman, but the "podman" command was not found in PATH. Install Podman (and check that "podman" is available), choose another sandbox backend, or set `agents.defaults.sandbox.mode=off` to disable sandboxing.';
}

function containerCommandAbort(
  engine: SandboxContainerEngine,
  operation: string | undefined,
  signal?: AbortSignal,
): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error && reason.name === "TimeoutError") {
    // Only report the verb: remaining arguments can contain mounted secrets.
    return Object.assign(
      new Error(`${engine.displayName} sandbox ${operation ?? "command"} timed out`, {
        cause: reason,
      }),
      { name: "SandboxCommandTimeoutError", code: "SANDBOX_COMMAND_TIMEOUT" },
    );
  }
  return createAbortError("Aborted");
}

export class SandboxContainerEngineNotFoundError extends Error {
  readonly code = "INVALID_CONFIG";
  readonly engineId: SandboxContainerEngine["id"];

  constructor(engine: SandboxContainerEngine, cause: unknown) {
    super(missingContainerEngineMessage(engine), { cause });
    this.engineId = engine.id;
  }
}

export async function execContainerRaw(
  engine: SandboxContainerEngine,
  args: string[],
  opts?: ExecContainerRawOptions,
): Promise<ExecDockerRawResult> {
  const baseEnv = { ...(engine.baseEnv ?? process.env) };
  stripGatewayAllocatorEnv(baseEnv);
  if (opts?.assertCurrent) {
    await (opts.prepareCurrent ?? engine.stateGuard?.prepareHost)?.();
    opts.assertCurrent();
  }
  let result;
  try {
    result = await spawnCommand(buildSandboxContainerEngineArgv(engine, args), {
      baseEnv,
      cancelSignal: opts?.signal,
      encoding: "buffer",
      input: opts?.input ?? Buffer.alloc(0),
      maxBuffer: SANDBOX_COMMAND_MAX_BUFFER_BYTES,
      reject: false,
      stripFinalNewline: false,
    });
  } catch (error) {
    if (opts?.signal?.aborted) {
      throw containerCommandAbort(engine, args[0], opts.signal);
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new SandboxContainerEngineNotFoundError(engine, error);
    }
    throw error;
  }
  if (opts?.signal?.aborted || result.isCanceled) {
    throw containerCommandAbort(engine, args[0], opts?.signal);
  }
  if (result.failed && !isPlainCommandExitFailure(result)) {
    if (result.code === "ENOENT") {
      throw new SandboxContainerEngineNotFoundError(engine, result);
    }
    throw toErrorObject(result, `${engine.displayName} command execution failed`);
  }
  const stdout = Buffer.from(result.stdout);
  const stderr = Buffer.from(result.stderr);
  const exitCode = result.exitCode ?? (result.failed ? 1 : 0);
  if (exitCode !== 0 && !opts?.allowFailure) {
    let message = stderr.length > 0 ? stderr.toString("utf8").trim() : "";
    if (
      engine.id === "podman" &&
      args[0] === "create" &&
      /^(?:Error: )?(?:lookup init binary|container-init binary not found on the host):/mu.test(
        message,
      )
    ) {
      // Podman owns init resolution, including helpers outside PATH and inside Podman Machine.
      message +=
        "\nInstall catatonit on the Podman engine host, or repair its configured init_path/helper_binaries_dir in containers.conf, then retry. The init executable must be available to the engine, not only inside the sandbox image. Keep --init and sandboxing enabled so orphaned processes are reaped.";
    }
    throw Object.assign(
      new Error(message || `${engine.displayName} command failed (exit ${exitCode})`),
      { code: exitCode, stdout, stderr },
    );
  }
  return { stdout, stderr, code: exitCode };
}

export async function execContainer(
  engine: SandboxContainerEngine,
  args: string[],
  opts?: ExecContainerRawOptions,
) {
  let result;
  try {
    result = await execContainerRaw(engine, args, opts);
  } catch (error) {
    if (!["create", "start"].includes(args[0] ?? "") || !isSandboxKeyringQuotaError(error)) {
      throw error;
    }
    const { reclaimIdleSandboxContainer } = await import("./container-keyring-recovery.js");
    try {
      await reclaimIdleSandboxContainer({
        engine,
        assertCurrent: opts?.assertCurrent,
      });
    } catch {
      // Cleanup is best effort; the single retry decides whether provisioning can proceed.
    }
    opts?.assertCurrent?.();
    try {
      result = await execContainerRaw(engine, args, opts);
    } catch (retryError) {
      if (!isSandboxKeyringQuotaError(retryError)) {
        throw retryError;
      }
      throw sandboxKeyringQuotaError(retryError);
    }
  }
  return {
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
    code: result.code,
  };
}
