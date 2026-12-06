import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripNodeStartupHooks } from "../node-runtime-env.mjs";

export type WriterStart = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
};

export const writerStdio = [5, 6, 7] as const;
export const writerOwnerStatus = { closed: 0, unverified: 1, groupFailed: 2 } as const;

export type WriterExit = { code: number | null; signal: NodeJS.Signals | null };
export async function prepareStagingWriter(
  root: string,
  invocation: WriterStart,
  pipeStderr: boolean,
  graceMs: number,
) {
  const generation = randomUUID();
  const entry = new URL(
    import.meta.url.endsWith(".mts")
      ? "./crabbox-staging-writer-owner.mts"
      : "./crabbox-staging-writer-owner.js",
    import.meta.url,
  );
  // A linked worktree can reuse the shim's synchronous package resolution
  // without starting a TSX loader that can reap children concurrently.
  const packageHook = import.meta.url.endsWith(".mts")
    ? process.execArgv.find((arg) =>
        arg.startsWith(import.meta.resolve("./lib/tooling-dependencies.mjs") + "?"),
      )
    : undefined;
  const directory = openSync(
    root,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(
      process.versions.bun ? "node" : process.execPath,
      [fileURLToPath(entry), generation, String(graceMs), ...(packageHook ? [packageHook] : [])],
      {
        detached: true,
        env: { ...process.env, NODE_OPTIONS: stripNodeStartupHooks(process.env.NODE_OPTIONS) },
        // The witness can outlive the wrapper. It passes these three native
        // descriptors on at spawn and does not hold the launcher's pipes.
        stdio: ["ignore", "ignore", "pipe", directory, "ipc", 0, 1, pipeStderr ? "pipe" : 2],
      },
    );
  } finally {
    closeSync(directory);
  }
  const { promise: exited, resolve: reportExit } = Promise.withResolvers<WriterExit>();
  const { promise: ready, resolve: reportReady } = Promise.withResolvers<boolean>();
  child.on("message", (message: "ready" | WriterExit) => {
    if (message === "ready") {
      reportReady(true);
    } else {
      reportExit(message);
    }
  });
  child.once("error", () => reportReady(false));
  child.once("exit", (code, signal) => {
    reportReady(false);
    // An owner crash can leave native output open; start the deadline at exit.
    reportExit({ code: code === writerOwnerStatus.closed ? 2 : code, signal });
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
  });
  child.stderr?.pipe(process.stderr, { end: false });
  if (!(await ready)) {
    return undefined;
  }
  const stderr = child.stdio.at(writerStdio[2]);
  return {
    child,
    stderr: stderr instanceof Readable ? stderr : null,
    generation,
    exited,
    start() {
      child.send(invocation, (error) => {
        if (error) {
          console.error("[crabbox] could not start the staging writer: " + error.message);
        }
      });
    },
    async finalize(signal: NodeJS.Signals | undefined, onTerminated: () => void) {
      if (signal && child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
      // Close joins native output. On timeout the owner keeps reaping and may
      // still publish durable closure after this producer has gone.
      const status = await Promise.race([
        closed,
        delay(signal ? graceMs * 2 + 1_000 : graceMs, undefined, { ref: false }),
      ]);
      if (status !== writerOwnerStatus.closed && status !== writerOwnerStatus.groupFailed) {
        throw Object.assign(new Error("Independent staging writer closure was not confirmed"), {
          processTreeState: "indeterminate",
        });
      }
      onTerminated();
      if (status === writerOwnerStatus.groupFailed) {
        throw new Error("Staging writer process group cleanup failed");
      }
    },
  };
}
