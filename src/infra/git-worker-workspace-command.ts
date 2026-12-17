import fs from "node:fs/promises";
import path from "node:path";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import { runCommandWithTimeout, runExec } from "../process/exec.js";
import { WORKSPACE_GIT_TIMEOUT_MS, type WorkspaceGitCommand } from "./git-worker-contract.js";

const CAPTURE_BYTES = 1024 * 1024;

export async function runWorkspaceGitCommand(
  command: WorkspaceGitCommand,
  baseEnv: NodeJS.ProcessEnv,
  signal: AbortSignal,
  directories: ReadonlySet<string>,
): Promise<{ stdout: string; outputLimitExceeded?: true }> {
  const inOperationDirectory = (file: string) => {
    const relative = path.relative(command.cwd, file);
    return (
      directories.has(command.cwd) &&
      relative !== "" &&
      !relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative)
    );
  };
  const args = ["-C", command.cwd, ...command.args];
  const options = {
    timeoutMs: WORKSPACE_GIT_TIMEOUT_MS,
    baseEnv,
    signal,
    joinBrokerCleanup: true,
  } as const;
  if (command.kind === "import") {
    if (!inOperationDirectory(command.file.source.path)) {
      throw new Error("Workspace Git input is outside the operation directory");
    }
    return await runExec("git", args, {
      ...options,
      stdinFile: command.file,
      maxBuffer: CAPTURE_BYTES,
    });
  }
  const finish = (
    result: Awaited<ReturnType<typeof runCommandWithTimeout>>,
    limitExceeded = false,
  ) => {
    if (result.cleanup === "uncertain") {
      throw new CommandProcessCleanupError();
    }
    if (limitExceeded) {
      return { stdout: "", outputLimitExceeded: true as const };
    }
    if (result.termination !== "exit" || result.code !== 0) {
      const fallback = `git ${command.args[0]} failed`;
      throw new Error(
        command.kind === "output"
          ? result.stderr.trim() || fallback
          : (result.stderr || result.stdout || fallback).trim(),
      );
    }
    return { stdout: result.stdout.trim() };
  };
  if (command.kind === "command") {
    if (command.gitDir && !directories.has(path.dirname(command.gitDir))) {
      throw new Error("Workspace Git directory is outside the operation directory");
    }
    if (
      command.stdinSocket &&
      (!command.gitDir ||
        (await fs.realpath(command.stdinSocket)) !==
          path.join(await fs.realpath(path.dirname(command.gitDir)), "in"))
    ) {
      throw new Error("Workspace Git input socket is outside the operation directory");
    }
    return finish(
      await runCommandWithTimeout(["git", ...args], {
        ...options,
        input: command.input,
        env: command.gitDir === undefined ? undefined : { GIT_DIR: command.gitDir },
        stdinSocket: command.stdinSocket,
        maxOutputBytes: CAPTURE_BYTES,
      }),
    );
  }
  if (
    !inOperationDirectory(command.path) ||
    !Number.isSafeInteger(command.maxBytes) ||
    command.maxBytes <= 0
  ) {
    throw new Error("Invalid workspace Git output file or byte limit");
  }
  const output = await fs.open(command.path, "wx", 0o600);
  let bytes = 0;
  let limitExceeded = false;
  try {
    const result = await runCommandWithTimeout(["git", ...args], {
      ...options,
      input: command.input,
      killProcessTree: true,
      outputCapture: { stdout: "discard", stderr: "head" },
      maxOutputBytes: { stdout: command.maxBytes, stderr: CAPTURE_BYTES },
      terminateOnOutputLimit: true,
      onOutputChunk(chunk, stream) {
        if (stream === "stdout") {
          bytes += chunk.byteLength;
          if (bytes > command.maxBytes) {
            limitExceeded = true;
            return false;
          }
        }
        return true;
      },
      async writeStdoutChunk(chunk) {
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await output.write(chunk, offset, chunk.byteLength - offset);
          if (bytesWritten === 0) {
            throw new Error("Cloud workspace Git output write made no progress");
          }
          offset += bytesWritten;
        }
      },
    });
    return finish(result, limitExceeded);
  } finally {
    await output.close();
  }
}
