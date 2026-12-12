/** Remote-shell transport operations shared by SSH and provider-owned execution. */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream";
import { createAbortError } from "../../infra/abort-signal.js";
import { resolveRootPath } from "../../infra/boundary-path.js";
import { toErrorObject } from "../../infra/errors.js";
import { normalizeEnvVarKey } from "../../infra/host-env-security.js";
import { isPlainCommandExitFailure, spawnCommand } from "../../process/exec.js";
import { runWithSpawnBroker } from "../../process/spawn-broker/context.js";
import type { SandboxBackendCommandResult } from "./backend-handle.types.js";
import { SANDBOX_COMMAND_MAX_BUFFER_BYTES } from "./constants.js";
import {
  buildRemoteCommand,
  shellEscape,
  ENSURE_REMOTE_REAL_DIRECTORY_SCRIPT,
} from "./remote-shell-command.js";
import { sanitizeEnvVars } from "./sanitize-env-vars.js";

export type RemoteShellCommandSpec = {
  argv: string[];
  env: NodeJS.ProcessEnv;
  /** Local transport cwd; independent of the remote command's workdir. */
  cwd?: string;
};
type RemoteShellRunParams = {
  remoteCommand: string;
  stdin?: Buffer | string;
  allowFailure?: boolean;
  signal?: AbortSignal;
  tty?: boolean;
};
type RemoteShellUploadParams = {
  localDir: string;
  remoteDir: string;
  remoteRootDir?: string;
  signal?: AbortSignal;
};
type RemoteShellExecParams = {
  remoteCommand: string;
  env: Record<string, string>;
  tty?: boolean;
};
export type RemoteShellSandboxSession = {
  runCommand(params: RemoteShellRunParams): Promise<SandboxBackendCommandResult>;
  uploadDirectory(params: RemoteShellUploadParams): Promise<void>;
  prepareExec(
    params: RemoteShellExecParams,
  ): Promise<RemoteShellCommandSpec & { cleanup: () => Promise<void> }>;
  dispose(): Promise<void>;
};
export type RemoteShellSessionOptions = {
  buildCommand(params: { remoteCommand: string; tty?: boolean }): RemoteShellCommandSpec;
  prepareCurrent?: () => Promise<void>;
  assertCurrent?: () => void;
  dispose?: () => Promise<void>;
  formatFailure?: (stderr: string, exitCode: number) => string;
};

/** Build all remote I/O from one provider-owned local command boundary. */
export function createRemoteShellSandboxSession(
  options: RemoteShellSessionOptions,
): RemoteShellSandboxSession {
  const runCommand = async (
    params: RemoteShellRunParams,
    checkCurrent = true,
  ): Promise<SandboxBackendCommandResult> => {
    const command = options.buildCommand(params);
    if (command.argv.length === 0) {
      throw new Error("Remote shell command argv is empty");
    }
    if (checkCurrent && options.prepareCurrent) {
      await options.prepareCurrent();
    }
    const launch = () => {
      if (checkCurrent) {
        options.assertCurrent?.();
      }
      params.signal?.throwIfAborted();
      return spawnCommand(command.argv, {
        baseEnv: command.env,
        cwd: command.cwd,
        cancelSignal: params.signal,
        encoding: "buffer",
        input: params.stdin ?? Buffer.alloc(0),
        maxBuffer: SANDBOX_COMMAND_MAX_BUFFER_BYTES,
        reject: false,
        stripFinalNewline: false,
      });
    };
    // Released guards cannot retain foreign-writer authority across broker IPC.
    // Keep the final check and native launch synchronous while these guards remain supported.
    const result = await (checkCurrent && options.assertCurrent
      ? runWithSpawnBroker(undefined, launch)
      : launch());
    if (params.signal?.aborted || result.isCanceled) {
      throw createAbortError("Aborted");
    }
    if (result.failed && !isPlainCommandExitFailure(result)) {
      throw toErrorObject(result, "Remote shell command execution failed");
    }
    const stdout = Buffer.from(result.stdout);
    const stderr = Buffer.from(result.stderr);
    const exitCode = result.exitCode ?? (result.failed ? 1 : 0);
    if (exitCode !== 0 && !params.allowFailure) {
      const message =
        options.formatFailure?.(stderr.toString("utf8"), exitCode) ??
        (stderr.toString("utf8").trim() || `remote shell exited with code ${exitCode}`);
      throw Object.assign(new Error(message), { code: exitCode, stdout, stderr });
    }
    return { stdout, stderr, code: exitCode };
  };
  return {
    runCommand,
    uploadDirectory: (params) => uploadDirectoryToRemoteCommand(params, options),
    prepareExec: async (params) => {
      const env =
        params.tty && params.env.TERM === undefined
          ? { TERM: "xterm-256color", ...params.env }
          : params.env;
      for (const [key, value] of Object.entries(env)) {
        if (normalizeEnvVarKey(key, { portable: true }) !== key) {
          throw new Error(
            `Invalid sandbox environment variable name ${JSON.stringify(key)}; use a POSIX variable name.`,
          );
        }
        if (value.includes("\0")) {
          throw new Error(
            `Invalid sandbox environment variable ${JSON.stringify(key)}; values must not contain NUL bytes.`,
          );
        }
      }
      const remoteDir = `/tmp/openclaw-sandbox-exec-${randomUUID()}`;
      const remoteScript = `${remoteDir}/exec.sh`;
      const script = [
        "#!/bin/sh",
        "set -e",
        `rm -rf -- ${shellEscape(remoteDir)}`,
        ...Object.entries(env).map(([key, value]) => `export ${key}=${shellEscape(value)}`),
        `exec ${params.remoteCommand}`,
        "",
      ].join("\n");
      const cleanup = async () => {
        // Cleanup owns this exact staged artifact even after core runtime revocation.
        // The provider command still enforces its own current claim authority.
        await runCommand(
          {
            remoteCommand: buildRemoteCommand([
              "/bin/sh",
              "-c",
              'rm -rf -- "$1"',
              "openclaw-sandbox-exec-cleanup",
              remoteDir,
            ]),
            allowFailure: true,
          },
          false,
        );
      };
      try {
        await runCommand({
          remoteCommand: buildRemoteCommand([
            "/bin/sh",
            "-c",
            'umask 077 && mkdir -- "$1" && cat > "$1/exec.sh" && chmod 700 "$1/exec.sh"',
            "openclaw-sandbox-exec-stage",
            remoteDir,
          ]),
          stdin: script,
        });
        return {
          ...options.buildCommand({
            remoteCommand: buildRemoteCommand(["/bin/sh", remoteScript]),
            tty: params.tty,
          }),
          cleanup,
        };
      } catch (error) {
        await cleanup().catch(() => undefined);
        throw error;
      }
    },
    dispose: options.dispose ?? (async () => {}),
  };
}

async function uploadDirectoryToRemoteCommand(
  params: RemoteShellUploadParams,
  options: RemoteShellSessionOptions,
): Promise<void> {
  await assertSafeUploadSymlinks(params.localDir, params.signal);
  const remoteCommand = buildRemoteCommand([
    "/bin/sh",
    "-c",
    // Tar can finish at the archive end marker before the upload stream reaches EOF.
    // Drain trailing padding so a successful extraction does not close the pipe early.
    `${ENSURE_REMOTE_REAL_DIRECTORY_SCRIPT}\ntar -xf - -C "$1" && exec cat >/dev/null`,
    "openclaw-sandbox-upload",
    params.remoteDir,
    params.remoteRootDir ?? params.remoteDir,
  ]);
  const command = options.buildCommand({ remoteCommand });
  const [executable, ...args] = command.argv;
  if (!executable) {
    throw new Error("Remote shell command argv is empty");
  }
  const tarEnv = sanitizeEnvVars(process.env).allowed;
  await options.prepareCurrent?.();
  options.assertCurrent?.();
  params.signal?.throwIfAborted();
  const tar: ChildProcess = spawn("tar", ["-C", params.localDir, "-cf", "-", "."], {
    stdio: ["ignore", "pipe", "pipe"],
    env: tarEnv,
    signal: params.signal,
  });
  const remote: ChildProcess = spawn(executable, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: command.env,
    cwd: command.cwd,
    signal: params.signal,
  });
  let failure: Error | undefined;
  const fail = (error: unknown) => {
    if (failure) {
      return;
    }
    // Abort and stream errors can precede close; cleanup must still join both children.
    failure = toErrorObject(error, "Non-Error rejection");
    for (const child of [tar, remote]) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Preserve the pipeline error while still terminating the peer.
      }
    }
  };
  const completion = (child: ChildProcess, name: string) => {
    const stderr: Buffer[] = [];
    child.on("error", fail);
    // EMFILE/ENFILE can leave streams absent; native close still settles the child.
    child.stderr?.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    child.stderr?.on("error", fail);
    child.stdout?.on("error", fail);
    return new Promise<Error | undefined>((resolve) => {
      child.on("close", (code, signal) => {
        resolve(
          code === 0
            ? undefined
            : new Error(
                code === null
                  ? `${name} exited from signal ${signal ?? "unknown"}`
                  : Buffer.concat(stderr).toString("utf8").trim() ||
                      `${name} exited with code ${code}`,
              ),
        );
      });
    });
  };
  const pending = [completion(tar, "tar"), completion(remote, "remote")];
  remote.stdout?.resume();
  if (tar.stdout && remote.stdin) {
    pipeline(tar.stdout, remote.stdin, (error) => {
      if (error) {
        fail(error);
      }
    });
  }
  // Neither a pipe error nor an unknown exit status proves a completed transfer.
  const results = await Promise.all(pending);
  const error = failure ?? results.find((result) => result !== undefined);
  if (error) {
    throw error;
  }
}

async function assertSafeUploadSymlinks(localDir: string, signal?: AbortSignal): Promise<void> {
  const rootDir = path.resolve(localDir);
  await walkDirectory(rootDir);

  async function walkDirectory(currentDir: string): Promise<void> {
    signal?.throwIfAborted();
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        // The remote tar extract should not recreate links that escape the
        // uploaded workspace tree.
        try {
          await resolveRootPath({
            absolutePath: entryPath,
            rootPath: rootDir,
            boundaryLabel: "Remote sandbox upload tree",
          });
        } catch (error) {
          const relativePath = path.relative(rootDir, entryPath).split(path.sep).join("/");
          throw new Error(
            `Remote sandbox upload refuses symlink escaping the workspace: ${relativePath}`,
            { cause: error },
          );
        }
        continue;
      }
      if (entry.isDirectory()) {
        await walkDirectory(entryPath);
      }
    }
  }
}
