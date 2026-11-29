import { closeSync } from "node:fs";
import type { Socket } from "node:net";
import { PassThrough, pipeline, type Readable, type Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { releaseProcessStdin } from "../release-stdin.js";
import type { SpawnStdioEntry } from "../spawn-secret-input.js";
import type { ServiceChildAnchorPayload, ServiceChildStart } from "./service-child-protocol.js";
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

/** Relay owned output, returning a handoff that drains without breaking its writer. */
export function relayCommandOutput(
  source: Readable,
  destination: Writable,
  settled: () => void,
): () => Promise<void> {
  // The source cannot be in pipeline: ending the host output during handoff
  // would destroy the child's pipe, even after unpipe(), and break later writes.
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
  return async () => {
    released = true;
    source.unpipe(relay);
    // Flush the relayed tail to host EOF, then discard future service output.
    relay.end();
    const drained = finished(source, { cleanup: true }).catch(() => undefined);
    source.resume();
    await drained;
  };
}

/**
 * The anchor's last, pre-`ready` word when it exits non-zero.
 *
 * The anchor is a detached child-subreaper process: its stdout/stderr are inherited
 * by the relay host's pipe, but the relay destroys its own duplicate writers, so the
 * anchor must write this line itself. It reaches the host through the inherited pipe
 * even when the control channel is already gone.
 */
export function formatAnchorExitLine(code: number, reason?: string): string {
  return `openclaw: service child group anchor exiting with code ${code} before ready: ${
    reason ?? "unspecified"
  }\n`;
}

let preReadyExitReported = false;

/**
 * Flush the anchor's last receipt, then release every host channel.
 *
 * `sendPreReadyExit` is the anchor's own control sender, passed only while no command
 * exists. A non-zero pre-`ready` exit used to leave `observedError=none` and an empty
 * stderr, so it now names itself on the one channel that survives a control-pipe death
 * (the inherited stderr) and, best-effort, as a `startup-error` frame on a still-open
 * control pipe. The sender takes the anchor's own sequence and writes synchronously,
 * so the frame precedes `end()` below. Reported once per anchor process.
 */
export function finishAnchorTransport(
  control: Socket | undefined,
  code: number,
  sendPreReadyExit?: false | ((message: ServiceChildAnchorPayload) => Promise<void>),
): void {
  if (code !== 0 && sendPreReadyExit && !preReadyExitReported) {
    preReadyExitReported = true;
    try {
      process.stderr.write(formatAnchorExitLine(code));
    } catch {
      // A detached writer cannot fail an exit that is already decided.
    }
    // A peer EOF auto-ends the socket: only a still-writable control gets the frame.
    if (control && !control.destroyed && !control.writableEnded) {
      void sendPreReadyExit({
        type: "startup-error",
        anchorPid: process.pid,
        error: `anchor exited with code ${code} before ready: unspecified`,
      });
    }
  }
  process.exitCode = code;
  releaseProcessStdin();
  const disconnect = () => {
    // end() flushes the receipt; destroy() also releases the readable socket.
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

/** Close inherited descriptors once, ignoring duplicates. */
export function closeFds(fds: readonly number[] | undefined): void {
  for (const fd of new Set(fds ?? [])) {
    closeSync(fd);
  }
}
