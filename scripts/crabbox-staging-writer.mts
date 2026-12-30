import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripNodeStartupHooks } from "../node-runtime-env.mjs";
import { stagingPrefix } from "./crabbox-staging-location.mts";
import { finalizeManagedChild } from "./lib/managed-child-process.mts";

export type WriterStart = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
};

export const writerStdio = [5, 6, 7] as const;
export const writerOwnerStatus = { closed: 0, unverified: 1, groupFailed: 2 } as const;

export type WriterExit = { code: number | null; signal: NodeJS.Signals | null };

export const sshTransportOwnerEnv = "CRABBOX_SSH_TRANSPORT_OWNER";

export async function startSshTransportOwner(
  invocation: { command: string; args: string[] },
  cwd: string,
  env: NodeJS.ProcessEnv,
  readyTimeoutMs: number,
  graceMs: number,
) {
  const child = spawn(invocation.command, invocation.args, {
    cwd,
    detached: true,
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const { promise: announced, resolve: announce } = Promise.withResolvers<string | undefined>();
  lines.once("line", announce);
  lines.once("close", () => announce(undefined));
  child.once("error", () => announce(undefined));
  const timer = setTimeout(() => announce(undefined), readyTimeoutMs);
  const endpoint = await announced;
  clearTimeout(timer);
  let closed: Promise<void> | undefined;
  const close = () =>
    (closed ??= (async () => {
      child.stdin.end();
      if (child.pid === undefined) {
        return;
      }
      try {
        await finalizeManagedChild(child, undefined, {
          platform: "linux",
          runTaskkill: spawnSync,
          forceKillDelayMs: graceMs,
          drainTimeoutMs: graceMs,
        });
      } catch (error) {
        console.error(
          "[crabbox] SSH transport owner cleanup failed: " +
            (error instanceof Error ? error.message : String(error)),
        );
        process.exitCode ||= 1;
      }
    })());
  if (!endpoint || !isAbsolute(endpoint) || child.exitCode !== null) {
    await close();
    return undefined;
  }
  return { path: endpoint, close };
}

export async function prepareStagingWriter(
  root: string,
  invocation: WriterStart,
  pipeStderr: boolean,
  graceMs: number,
  closureTimeoutMs: number,
) {
  const generation = randomUUID();
  const stoppedClosureMs = graceMs * 2 + 1_000;
  const entry = new URL(
    import.meta.url.endsWith(".mts")
      ? "./crabbox-staging-writer-owner.mts"
      : "./crabbox-staging-writer-owner.js",
    import.meta.url,
  );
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
        stdio: ["ignore", "ignore", "pipe", directory, "ipc", 0, 1, pipeStderr ? "pipe" : 2],
      },
    );
  } finally {
    closeSync(directory);
  }
  const { promise: exited, resolve: reportExit } = Promise.withResolvers<WriterExit>();
  const { promise: ready, resolve: reportReady } = Promise.withResolvers<boolean>();
  const { promise: interrupted, resolve: interrupt } = Promise.withResolvers<number>();
  child.on("message", (message: "ready" | WriterExit) => {
    if (message === "ready") {
      reportReady(true);
    } else {
      if (message.code !== 0 || message.signal) {
        interrupt(stoppedClosureMs);
      }
      reportExit(message);
    }
  });
  child.once("error", () => reportReady(false));
  child.once("exit", (code, signal) => {
    reportReady(false);
    if (code !== writerOwnerStatus.closed && code !== writerOwnerStatus.groupFailed) {
      interrupt(graceMs);
    }
    reportExit({ code: code === writerOwnerStatus.closed ? 2 : code, signal });
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
  });
  child.stderr?.pipe(process.stderr, { end: false });
  if (!(await ready)) {
    return undefined;
  }
  function cancel(signal: NodeJS.Signals) {
    interrupt(stoppedClosureMs);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  }
  const stderr = child.stdio.at(writerStdio[2]);
  return {
    child,
    cancel,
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
      if (signal) {
        cancel(signal);
      }
      const deadline = (ms: number) =>
        delay(ms, `Timed out after ${ms} ms waiting for the staging writer closure receipt`, {
          ref: false,
        });
      const status = await Promise.race([
        closed,
        deadline(closureTimeoutMs),
        interrupted.then(deadline),
      ]);
      if (status !== writerOwnerStatus.closed && status !== writerOwnerStatus.groupFailed) {
        const reason =
          typeof status === "string"
            ? status
            : "Staging writer exited without confirming its closure receipt";
        const id = basename(root).slice(stagingPrefix.length);
        throw Object.assign(
          new Error(
            `${reason}. Check with: node scripts/crabbox-wrapper.mjs staging inspect ${id}`,
          ),
          { processTreeState: "indeterminate" },
        );
      }
      onTerminated();
      if (status === writerOwnerStatus.groupFailed) {
        throw new Error("Staging writer process group cleanup failed");
      }
    },
  };
}
