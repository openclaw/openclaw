import { closeSync } from "node:fs";
import type { Socket } from "node:net";
import { PassThrough, pipeline, type Readable, type Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { EXIT_STDIO_MAX_DRAIN_MS } from "../child-process.js";
import { releaseProcessStdin } from "../release-stdin.js";
import type { SpawnStdioEntry } from "../spawn-secret-input.js";
import { ROOT_EXIT_OUTPUT_GRACE_MS } from "./cancellation-policy.js";
import type { ServiceChildStart } from "./service-child-protocol.js";
import { reserveStdioEntry, setStdioEntry } from "./service-child-stdio.js";

export function commandStdio(start: ServiceChildStart) {
  const stdio: SpawnStdioEntry[] = [
    start.stdinMode === "inherit" ? "inherit" : "pipe",
    "pipe",
    "pipe",
  ];
  if (start.secretFd !== undefined) {
    setStdioEntry(stdio, start.secretFd, start.secretFd);
  }
  const lineageFd = reserveStdioEntry(stdio, start.lineageFd ?? "pipe");
  const inheritedLineageFds = [
    lineageFd,
    ...(start.parentLineageFds ?? []).map((fd) => reserveStdioEntry(stdio, fd)),
  ];
  if (start.ownedWorker) {
    stdio.push("ipc");
  }
  return { stdio, lineageFd, inheritedLineageFds };
}

export function delay(ms: number, retainOwner = false): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!retainOwner) {
      timer.unref?.();
    }
  });
}

const OUTPUT_DRAIN_POLL_MS = 25;

export type CommandOutputRelay = {
  isDraining: () => boolean;
  release: () => Promise<void>;
};

export async function waitForCommandOutput(
  relays: CommandOutputRelay[],
  settled: Promise<unknown>,
): Promise<void> {
  const drainMs = resolveTimeoutMs("process.exit-stdio-max-drain", EXIT_STDIO_MAX_DRAIN_MS);
  const deadline = performance.now() + drainMs;
  const completed = settled.then(() => true);
  const settledWithin = (ms: number) => Promise.race([completed, delay(ms).then(() => false)]);
  const graceMs = resolveTimeoutMs("process.root-exit-output-grace", ROOT_EXIT_OUTPUT_GRACE_MS);
  let done = await settledWithin(Math.min(graceMs, drainMs));
  while (!done && performance.now() < deadline && relays.some((relay) => relay.isDraining())) {
    done = await settledWithin(
      Math.min(OUTPUT_DRAIN_POLL_MS, Math.ceil(deadline - performance.now())),
    );
  }
}

export function relayCommandOutput(
  source: Readable,
  destination: Writable,
  settled: () => void,
): CommandOutputRelay {
  const relay = new PassThrough();
  let released = false;
  source.once("error", (error) => relay.destroy(error));
  relay.once("close", () => {
    if (!released) {
      source.destroy();
    }
  });
  pipeline(relay, destination, settled);
  source.pipe(relay);
  let lastReadAt = Number.NEGATIVE_INFINITY;
  source.on("data", () => {
    lastReadAt = performance.now();
  });
  return {
    isDraining: () =>
      relay.writableNeedDrain ||
      source.readableLength > 0 ||
      performance.now() - lastReadAt < OUTPUT_DRAIN_POLL_MS,
    release: async () => {
      released = true;
      source.unpipe(relay);
      relay.end();
      const drained = finished(source, { cleanup: true }).catch(() => undefined);
      source.resume();
      await drained;
    },
  };
}

export function finishAnchorTransport(control: Socket | undefined, code: number): void {
  process.exitCode = code;
  releaseProcessStdin();
  const disconnect = () => {
    control?.off("close", disconnect);
    control?.destroy();
    if (process.connected) {
      process.disconnect?.();
    }
  };
  if (control && !control.destroyed) {
    control.once("close", disconnect);
    control.end(disconnect);
  } else {
    disconnect();
  }
}

export function closeFds(fds: readonly number[] | undefined): void {
  for (const fd of new Set(fds ?? [])) {
    closeSync(fd);
  }
}
