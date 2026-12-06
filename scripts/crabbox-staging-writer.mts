import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { stripNodeStartupHooks } from "../node-runtime-env.mjs";

export function writerClosureName(generation: string) {
  return "writers-" + generation + ".closed";
}

export type WriterStart = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
};

export const writerStdio = [5, 6, 7] as const;

export type WriterExit = { code: number | null; signal: NodeJS.Signals | null };
export type WriterMessage =
  | "ready"
  | ({ type: "exit" } & WriterExit)
  | { type: "closed"; groupError?: string };

export async function prepareStagingWriter(root: string, pipeStderr: boolean, graceMs: number) {
  const generation = randomUUID();
  const entry = new URL(
    import.meta.url.endsWith(".mts")
      ? "./crabbox-staging-writer-owner.mts"
      : "./crabbox-staging-writer-owner.js",
    import.meta.url,
  );
  // A linked worktree can reuse the shim's synchronous package resolution
  // without starting a TSX loader that can reap children concurrently.
  const resolver = new URL("./lib/tooling-dependencies.mjs", import.meta.url).href + "?";
  const packageHook = process.execArgv.find((arg) => arg.startsWith(resolver));
  const directory = openSync(
    root,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  const child = (() => {
    try {
      return spawn(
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
  })();
  let closed: Extract<WriterMessage, { type: "closed" }> | undefined;
  const { promise: exited, resolve: reportExit } = Promise.withResolvers<WriterExit>();
  const { promise: ready, resolve: reportReady } = Promise.withResolvers<boolean>();
  const joined = new Promise<typeof closed>((resolve) => {
    // Only the spawned owner can send on this private channel.
    child.on("message", (message: WriterMessage) => {
      if (message === "ready") {
        reportReady(true);
      } else if (message.type === "exit") {
        reportExit(message);
      } else {
        closed = message;
      }
    });
    child.once("error", () => reportReady(false));
    // An owner crash can leave native output open; do not wait for close here.
    child.once("exit", (code, signal) => reportExit({ code, signal }));
    child.once("close", () => {
      reportReady(false);
      resolve(closed);
    });
    child.stderr?.pipe(process.stderr, { end: false });
  });
  if (!(await ready)) {
    return undefined;
  }
  const stderr = child.stdio.at(writerStdio[2]);
  return {
    child,
    stderr: stderr instanceof Readable ? stderr : null,
    generation,
    exited,
    joined,
    start(invocation: WriterStart) {
      child.send(invocation, (error) => {
        if (error) {
          console.error("[crabbox] could not start the staging writer: " + error.message);
        }
      });
    },
  };
}
