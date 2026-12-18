import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { gitReadOnlyEnvironment } from "../../infra/git-exec.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { hasNodeErrorCode } from "../../infra/path-guards.js";
import { STAGED_INPUT_GIT_PATHSPEC } from "../../media/staged-inputs.js";
import { idleIoPriorityArgv } from "../../process/idle-io-priority.js";
import { killProcessTree } from "../../process/kill-tree.js";
import { withGitProcessOperation } from "../../process/spawn-diagnostics.js";
import { spawnProcessToFile } from "../../process/spawn-to-file.js";
import { workerSshCommandOptions } from "./ssh.js";
import type { WorkspaceInventoryWriteCommand } from "./workspace-inventory-computation.js";
import { workspaceInventoryError } from "./workspace-inventory-error.js";

const STDERR_LIMIT = 4_096;
const COMMAND_KILL_GRACE_MS = 300;

// git echoes raw path bytes (e.g. latin1 filenames) into stderr; decode strictly and
// escape non-UTF-8 bytes instead of letting lossy decoding rewrite them to U+FFFD.
function formatStderrDetail(stderr: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(stderr).trim();
  } catch {
    let detail = "";
    for (const byte of stderr) {
      detail +=
        byte >= 0x80 ? `\\x${byte.toString(16).padStart(2, "0")}` : String.fromCharCode(byte);
    }
    return detail.trim();
  }
}

export async function readWorkspaceStagedInputDirectories(rootDir: string): Promise<string[]> {
  return await runGitWorkerOperation(
    { type: "workspace.inventory.staged-directories", input: { rootDir } },
    { inputBytes: Buffer.byteLength(rootDir) },
  );
}

export async function readWorkspaceTransferPaths(
  filePath: string,
  signal?: AbortSignal,
): Promise<Set<string>> {
  return await runGitWorkerOperation(
    { type: "workspace.inventory.paths", input: { filePath } },
    { signal, inputBytes: Buffer.byteLength(filePath) },
  );
}

async function writeInventory(
  command: WorkspaceInventoryWriteCommand,
  outputPath: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const output = await fs.open(outputPath, "wx", 0o600);
  try {
    await runGitWorkerOperation(command, {
      signal,
      inputBytes: Object.values(command.input).reduce(
        (bytes, value) => bytes + Buffer.byteLength(value),
        0,
      ),
      onInventoryChunk: async (bytes, context) => {
        context.signal.throwIfAborted();
        await output.writeFile(bytes, { signal: context.signal });
        context.signal.throwIfAborted();
      },
    });
    signal?.throwIfAborted();
    return outputPath;
  } finally {
    await output.close();
  }
}

export async function filterExistingGitTransferList(params: {
  gitRoot: string;
  preparedListPath: string;
  outputPath: string;
  signal?: AbortSignal;
}): Promise<string> {
  return await writeInventory(
    {
      type: "workspace.inventory.existing",
      input: { gitRoot: params.gitRoot, preparedListPath: params.preparedListPath },
    },
    params.outputPath,
    params.signal,
  );
}

export async function runWorkspaceInventoryCommandToFile(params: {
  argv: string[];
  inputPath?: string;
  outputPath: string;
  signal: AbortSignal;
  timeoutMs: number;
  maxOutputBytes?: number;
  baseEnv?: NodeJS.ProcessEnv;
  idleIoPriority?: boolean;
}): Promise<void> {
  const [command, ...args] = params.argv;
  if (!command) {
    throw new Error("Worker workspace command requires an executable");
  }
  let input: FileHandle | undefined;
  let stderr = Buffer.alloc(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let terminationTimer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let abortedCommand = false;
  let timedOut = false;
  let outputError: Error | undefined;
  let inputWrite = Promise.resolve();
  try {
    input = params.inputPath ? await fs.open(params.inputPath, "r") : undefined;
    params.signal.throwIfAborted();
    const env = params.baseEnv ?? workerSshCommandOptions({ timeoutMs: params.timeoutMs }).baseEnv;
    const argv = idleIoPriorityArgv(params.argv, params.idleIoPriority);
    const { child, output } = await withGitProcessOperation(
      "workspace.inventory",
      () =>
        spawnProcessToFile(
          argv[0]!,
          argv.slice(1),
          {
            env: command === "git" ? gitReadOnlyEnvironment(args, env) : env,
            stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
            ...(process.platform !== "win32" ? { detached: true } : {}),
            windowsHide: true,
          },
          { path: params.outputPath, maxBytes: params.maxOutputBytes },
          (launch) => {
            params.signal.throwIfAborted();
            if (timedOut) {
              throw new Error(
                `Worker workspace file enumeration failed: timed out after ${params.timeoutMs}ms`,
              );
            }
            return launch();
          },
        ),
      "default",
    );
    const outputWrite = output.catch((error: unknown) => {
      outputError = hasNodeErrorCode(error, "ERR_PROCESS_OUTPUT_LIMIT")
        ? workspaceInventoryError(
            `Cloud workspace pack exceeds the ${params.maxOutputBytes} byte limit`,
          )
        : error instanceof Error
          ? error
          : new Error(String(error));
    });
    const result = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
      let settled = false;
      const finish = (value: { code: number | null; error?: Error }) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(value);
      };
      let terminationStarted = false;
      const terminate = () => {
        if (settled || terminationStarted) {
          return;
        }
        terminationStarted = true;
        const pid = child.pid;
        if (typeof pid === "number" && pid > 0) {
          killProcessTree(pid, {
            graceMs: COMMAND_KILL_GRACE_MS,
            detached: process.platform !== "win32",
          });
        } else {
          child.kill("SIGTERM");
        }
        terminationTimer = setTimeout(() => {
          if (typeof pid === "number" && pid > 0) {
            killProcessTree(pid, { force: true, detached: process.platform !== "win32" });
          } else {
            child.kill("SIGKILL");
          }
          child.stderr?.destroy();
          child.stdout?.destroy();
          finish({ code: child.exitCode });
        }, COMMAND_KILL_GRACE_MS + 1_000).unref();
      };
      child.once("spawn", () => {
        const childStderr = child.stderr!;
        childStderr.on("data", (chunk: Buffer) => {
          stderr = Buffer.concat([stderr, chunk]);
          if (stderr.length > STDERR_LIMIT) {
            let start = stderr.length - STDERR_LIMIT;
            // Drop orphaned continuation bytes so the tail starts on a character boundary.
            while (start < stderr.length && (stderr[start]! & 0xc0) === 0x80) {
              start += 1;
            }
            stderr = stderr.subarray(start);
          }
        });
        if (input) {
          const source = input.createReadStream({ autoClose: false });
          child.once("close", () => source.destroy());
          inputWrite = pipeline(source, child.stdin!).catch((error: unknown) => {
            if (
              !hasNodeErrorCode(error, "EPIPE") &&
              !hasNodeErrorCode(error, "ERR_STREAM_PREMATURE_CLOSE")
            ) {
              outputError = error instanceof Error ? error : new Error(String(error));
              terminate();
            }
          });
        }
      });
      child.once("error", (error) => finish({ code: null, error }));
      child.once("close", (code) => finish({ code }));
      abort = () => {
        abortedCommand =
          !terminationStarted && child.exitCode === null && child.signalCode === null;
        terminate();
      };
      params.signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => {
        timedOut = !terminationStarted && child.exitCode === null && child.signalCode === null;
        terminate();
      }, params.timeoutMs).unref();
      if (params.signal.aborted) {
        abort();
      }
    });
    await Promise.all([outputWrite, inputWrite]);
    if (outputError) {
      throw outputError;
    }
    if (result.error) {
      throw result.error;
    }
    if (abortedCommand) {
      params.signal.throwIfAborted();
    }
    if (result.code !== 0 || timedOut) {
      const detail = timedOut
        ? `timed out after ${params.timeoutMs}ms`
        : formatStderrDetail(stderr);
      throw new Error(
        detail
          ? `Worker workspace file enumeration failed: ${detail}`
          : "Worker workspace file enumeration failed",
      );
    }
    params.signal.throwIfAborted();
  } finally {
    clearTimeout(timer);
    clearTimeout(terminationTimer);
    if (abort) {
      params.signal.removeEventListener("abort", abort);
    }
    await input?.close();
  }
}

export async function settleWorkspaceInventoryCommands(
  commands: Promise<void>[],
  signal: AbortSignal,
): Promise<void> {
  for (const result of await Promise.allSettled(commands)) {
    if (result.status === "rejected" && (!signal.aborted || result.reason !== signal.reason)) {
      throw result.reason;
    }
  }
  signal.throwIfAborted();
}

export async function createWorkspaceGitTransferList(params: {
  gitRoot: string;
  temporaryDirectory: string;
  signal: AbortSignal;
  timeoutMs: number;
}): Promise<string> {
  const eligiblePath = path.join(params.temporaryDirectory, "eligible");
  const ignoredPath = path.join(params.temporaryDirectory, "ignored");
  const selectedPath = path.join(params.temporaryDirectory, "selected");
  const outputPath = path.join(params.temporaryDirectory, "transfer-list");
  const listFiles = (args: string[], destination: string) =>
    runWorkspaceInventoryCommandToFile({
      argv: ["git", "-C", params.gitRoot, "ls-files", "--full-name", ...args],
      outputPath: destination,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
    });
  await fs.mkdir(params.temporaryDirectory, { mode: 0o700 });
  await listFiles(["--cached", "--others", "--exclude-standard", "-z"], eligiblePath);
  const worktreeIncludePath = path.join(params.gitRoot, ".worktreeinclude");
  const worktreeInclude = await fs.lstat(worktreeIncludePath).catch((error: unknown) => {
    if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  });
  const hasWorktreeInclude = worktreeInclude?.isFile() === true;
  await settleWorkspaceInventoryCommands(
    [
      listFiles(
        [
          "--others",
          "--ignored",
          "--exclude-standard",
          "-z",
          ...(hasWorktreeInclude ? [] : ["--", STAGED_INPUT_GIT_PATHSPEC]),
        ],
        ignoredPath,
      ),
      hasWorktreeInclude
        ? listFiles(
            ["--others", "--ignored", `--exclude-from=${worktreeIncludePath}`, "-z"],
            selectedPath,
          )
        : fs.writeFile(selectedPath, "", { mode: 0o600 }),
    ],
    params.signal,
  );
  await writeInventory(
    {
      type: "workspace.inventory.select",
      input: { gitRoot: params.gitRoot, eligiblePath, ignoredPath, selectedPath },
    },
    outputPath,
    params.signal,
  );
  return outputPath;
}
