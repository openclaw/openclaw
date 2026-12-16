import { closeSync } from "node:fs";
import type { Socket } from "node:net";
import { PassThrough, pipeline, type Readable, type Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { releaseProcessStdin } from "../release-stdin.js";
import type { SpawnStdioEntry } from "../spawn-secret-input.js";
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

export function relayCommandOutput(
  source: Readable,
  destination: Writable,
  settled: () => void,
): { release: () => Promise<void>; cut: () => void } {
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
  return {
    release: async () => {
      released = true;
      source.unpipe(relay);
      relay.end();
      const drained = finished(source, { cleanup: true }).catch(() => undefined);
      source.resume();
      await drained;
    },
    // For a source that a process we cannot stop still holds open: forward what
    // was already read, end the output so it settles, and stop reading.
    cut: () => {
      if (released) {
        return;
      }
      released = true;
      source.unpipe(relay);
      for (let chunk: unknown = source.read(); chunk !== null; chunk = source.read()) {
        relay.write(chunk);
      }
      relay.end();
      source.destroy();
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
