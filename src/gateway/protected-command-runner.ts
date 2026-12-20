import { isAbsolute } from "node:path";
import { Writable } from "node:stream";
import type { OpenApprovedStdin } from "../infra/protected-command-gate.js";
import { getProcessSupervisor, type ProcessSupervisor } from "../process/supervisor/index.js";

export function createProtectedCommandRunner(
  getSupervisor: () => ProcessSupervisor = getProcessSupervisor,
  revalidate?: () => Promise<void>,
  observeExit?: (result: Promise<number | null>) => void,
  signal?: AbortSignal,
): OpenApprovedStdin {
  return async (binding, { assertCurrent }) => {
    if (
      process.platform === "win32" ||
      binding.hostId !== "gateway" ||
      !isAbsolute(binding.executable) ||
      !isAbsolute(binding.cwd)
    ) {
      throw new Error("Unsupported protected command launch");
    }
    assertCurrent();
    const run = await getSupervisor().spawn({
      mode: "child",
      // Fixed source; executable and arguments remain separate positional parameters.
      argv: [
        "/bin/sh",
        "-c",
        'exec "$@" >/dev/null 2>&1',
        "openclaw-protected",
        binding.executable,
        ...binding.argv,
      ],
      cwd: binding.cwd,
      exactEnv: true,
      env: {
        PATH: "/usr/bin:/bin",
        ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      },
      stdinMode: "pipe-open",
      captureOutput: false,
      timeoutMs: 60_000,
      executionIntent: "agent-tool",
      assertCurrent,
      prepareTargetSpawn: async () => {
        assertCurrent();
        await revalidate?.();
        assertCurrent();
      },
    });
    const abort = () => run.cancel();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
    }
    observeExit?.(
      run
        .wait()
        .then(
          (result) => (result.reason === "exit" ? result.exitCode : null),
          () => null,
        )
        .finally(() => signal?.removeEventListener("abort", abort)),
    );
    const stdin = run.stdin;
    if (!stdin) {
      run.cancel();
      throw new Error("Protected command stdin is unavailable");
    }
    return new Writable({
      write(chunk, _encoding, done) {
        stdin.write(chunk, (error) =>
          done(error ? new Error("Protected input write failed") : null),
        );
      },
      final(done) {
        try {
          stdin.end();
          done();
        } catch {
          done(new Error("Protected input close failed"));
        }
      },
      destroy(error, done) {
        if (!this.writableFinished) {
          run.cancel();
          stdin.destroy?.();
        }
        done(error);
      },
    });
  };
}
