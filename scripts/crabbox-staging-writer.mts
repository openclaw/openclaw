import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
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
          stdio: ["inherit", "inherit", pipeStderr ? "pipe" : "inherit", directory, "ipc"],
        },
      );
    } finally {
      closeSync(directory);
    }
  })();
  let closed = false;
  const { promise: ready, resolve: reportReady } = Promise.withResolvers<boolean>();
  const joined = new Promise<boolean>((resolve) => {
    child.on("message", (message: unknown) => {
      if (message === "ready") {
        reportReady(true);
      } else if (message === "closed") {
        closed = true;
      }
    });
    child.once("error", () => reportReady(false));
    child.once("close", () => {
      reportReady(false);
      resolve(closed);
    });
    child.stderr?.pipe(process.stderr, { end: false });
  });
  if (!(await ready)) {
    return undefined;
  }
  child.stderr?.unpipe(process.stderr);
  return {
    child,
    generation,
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
