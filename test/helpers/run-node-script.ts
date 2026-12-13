import type { ChildProcess } from "node:child_process";
import { runManagedCommand } from "../../scripts/lib/managed-child-process.mts";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../src/infra/runtime-worker-url.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { createBoundedChildOutput } from "./bounded-child-output.js";

/** Worker argv is resolved against the executable selected for this child. */
export async function runNodeScript(
  scriptPathOrArgs: string | string[] | ((workerArgv: (url: URL) => string[]) => string[]),
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
  {
    cwd,
    signal,
    maxBuffer,
    requireProcessTreeExit,
    onReady,
    executable,
  }: {
    cwd?: string;
    signal?: AbortSignal;
    maxBuffer?: number;
    requireProcessTreeExit?: boolean;
    onReady?: (child: ChildProcess, readOutput: () => { stdout: string; stderr: string }) => void;
    /** Override only for a test that must exercise its current Node-compatible runtime. */
    executable?: string;
  } = {},
) {
  const stdout = createBoundedChildOutput(maxBuffer);
  const stderr = createBoundedChildOutput(maxBuffer);
  const overflow = new AbortController();
  const commandSignal = signal ? AbortSignal.any([signal, overflow.signal]) : overflow.signal;
  let status: number | null = null;
  let error: unknown;
  try {
    const execPath = executable ?? resolveTestNodeExecPath();
    const args =
      typeof scriptPathOrArgs === "function"
        ? scriptPathOrArgs((url) => resolveRuntimeWorkerArgv(url, execPath))
        : typeof scriptPathOrArgs === "string"
          ? [scriptPathOrArgs]
          : scriptPathOrArgs;
    status = await runManagedCommand({
      bin: execPath,
      args,
      cwd,
      env,
      timeoutMs,
      signal: commandSignal,
      requireProcessTreeExit,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      onReady(child) {
        for (const [name, pipe, output] of [
          ["stdout", child.stdout!, stdout],
          ["stderr", child.stderr!, stderr],
        ] as const) {
          let bytes = 0;
          pipe.on("data", (chunk: Buffer) => {
            output.append(chunk);
            bytes += chunk.byteLength;
            if (maxBuffer !== undefined && bytes > maxBuffer && !overflow.signal.aborted) {
              error = Object.assign(new Error(`${name} maxBuffer length exceeded`), {
                code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
              });
              overflow.abort(error);
            }
          });
        }
        onReady?.(child, () => ({ stdout: stdout.text(), stderr: stderr.text() }));
      },
    });
  } catch (cause) {
    // Overflow is a failure, not silent tail capture. Keep cleanup uncertainty
    // alongside it so fixture lifetime cannot mistake failed joining for safety.
    if (!error) {
      error = cause;
    } else if (!(cause instanceof Error && "code" in cause && cause.code === "ABORT_ERR")) {
      error = new AggregateError([error, cause], "Node script failed", { cause });
    }
  }
  return { error, status, stderr: stderr.text(), stdout: stdout.text() };
}

export function runRetentionNodeScript(
  entrypoint: Parameters<typeof resolveRuntimeWorkerUrl>[0],
  { cwd, signal }: { cwd: string; signal: AbortSignal },
  args: readonly string[] = [],
) {
  return runNodeScript(
    (workerArgv) => ["--expose-gc", ...workerArgv(resolveRuntimeWorkerUrl(entrypoint)), ...args],
    { ...process.env, NODE_OPTIONS: "", TSX_DISABLE_CACHE: "1" },
    15_000,
    {
      cwd,
      signal,
      maxBuffer: 64 * 1024,
      requireProcessTreeExit: process.platform !== "win32",
    },
  );
}
