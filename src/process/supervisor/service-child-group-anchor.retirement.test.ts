import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Duplex } from "node:stream";
import { expect, it } from "vitest";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createAnchorFixture } from "./anchor-protocol.test-support.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "./cancellation-policy.js";
import type { ServiceChildAnchorMessage, ServiceChildStart } from "./service-child-protocol.js";

it
  .skipIf(process.platform === "win32")
  .each([
    "matching",
    "missing",
    "stale-generation",
    "wrong-receipt",
    "malformed-receipt",
    "non-monotonic",
    "pre-armed",
    "control-lost",
    "relay-lost",
    "startup-error",
    "legacy-host",
    "unsupported-capability",
    "forced-matching",
    "forced-missing",
    "forced-control-lost",
    "forced-legacy-host",
  ] as const)(
  "retires gracefully only after the closing receipt is acknowledged (%s)",
  async (acknowledgement) => {
    const forced = acknowledgement.startsWith("forced-");
    const mode = acknowledgement.replace("forced-", "");
    const legacy = mode === "legacy-host";
    const { child, generation, control, messages, send, exited, onMessage, nextSequence } =
      createAnchorFixture({ legacy });
    let prearmedSequence: number | undefined;
    let forcedCancellationAt = 0;
    const startupFailure = acknowledgement === "pre-armed" || acknowledgement === "startup-error";
    const invalidReceipt = [
      "stale-generation",
      "wrong-receipt",
      "malformed-receipt",
      "non-monotonic",
    ].includes(acknowledgement);
    let stderr = "";
    child.stdout?.resume();
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const reply = (closingSequence: unknown, replyGeneration: string, sequence: number) =>
      control.write(
        `${JSON.stringify({ type: "closing-ack", generation: replyGeneration, sequence, closingSequence })}\n`,
      );
    onMessage((message) => {
      if (message.type === "ready" && forced) {
        forcedCancellationAt = performance.now();
        send({ type: "cancel", signal: "SIGKILL" });
      }
      if (message.type === "startup-error") {
        if (acknowledgement === "pre-armed") {
          // Both frames share the ordered control channel: the early ACK must
          // be consumed before startup acknowledgement can begin retirement.
          prearmedSequence = message.sequence + 1;
          reply(prearmedSequence, generation, nextSequence());
        }
        send({ type: "startup-error-ack" });
      }
      if (message.type !== "closing") {
        return;
      }
      if (mode === "control-lost") {
        control.destroy();
      } else if (acknowledgement === "relay-lost") {
        child.disconnect();
      } else if (mode !== "missing" && mode !== "pre-armed" && acknowledgement !== "legacy-host") {
        reply(
          acknowledgement === "malformed-receipt"
            ? String(message.sequence)
            : acknowledgement === "wrong-receipt"
              ? message.sequence - 1
              : message.sequence,
          acknowledgement === "stale-generation" ? `${generation}-stale` : generation,
          acknowledgement === "non-monotonic" ? 0 : nextSequence(),
        );
        if (invalidReceipt) {
          // EOF follows the invalid frame on the same ordered control pipe.
          control.end();
        }
      }
    });
    try {
      child.send({
        type: "start",
        generation,
        command: startupFailure ? `/openclaw-missing-command-${generation}` : process.execPath,
        args: ["-e", forced ? "setInterval(() => {}, 1000)" : ""],
        env: {},
        stdinMode: "pipe-closed",
        controlFd: 3,
        ...(legacy ? {} : { lineageFd: 4 }),
        ...(acknowledgement === "legacy-host"
          ? {}
          : { acknowledgeClosing: acknowledgement !== "unsupported-capability" }),
      });
      const result = await exited;
      if (acknowledgement === "forced-legacy-host") {
        expect(result, stderr).toEqual({ code: null, signal: "SIGKILL" });
        expect(messages.some((message) => message.type === "closing")).toBe(false);
        return;
      }
      if (acknowledgement === "unsupported-capability") {
        expect(result, stderr).toEqual({ code: 1, signal: null });
        expect(messages).toEqual([]);
        return;
      }
      const expectMessage = (message: Partial<ServiceChildAnchorMessage>) =>
        expect(messages, stderr).toContainEqual(
          expect.objectContaining({ ...message, generation }),
        );
      expectMessage(
        forced
          ? { type: "ready" }
          : startupFailure
            ? { type: "startup-error" }
            : { type: "root-result", code: 0, signal: null },
      );
      expectMessage({ type: "closing" });
      if (acknowledgement === "pre-armed") {
        expect(messages.find((message) => message.type === "closing")?.sequence).toBe(
          prearmedSequence,
        );
      }
      if (startupFailure) {
        expect(messages.find((message) => message.type === "startup-error")).toMatchObject({
          anchorPid: child.pid,
        });
      }
      if (forced) {
        expect(result, stderr).toEqual({ code: null, signal: "SIGKILL" });
        if (acknowledgement === "forced-missing") {
          expect(performance.now() - forcedCancellationAt).toBeGreaterThanOrEqual(
            GRACEFUL_CANCEL_TIMEOUT_MS,
          );
        }
        return;
      }
      if (["matching", "startup-error", "legacy-host"].includes(acknowledgement)) {
        expect(result, stderr).toEqual({ code: 0, signal: null });
      } else {
        expect(
          result.code,
          "An unacknowledged closing receipt must not retire gracefully",
        ).not.toBe(0);
      }
    } finally {
      child.kill("SIGKILL");
      await exited;
      control.destroy();
      child.stdio[4]?.destroy();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps /dev/null stdin on fd 0 through retirement",
  async () => {
    // Node 26 closes fd 0 when destroying a /dev/null stdin ReadStream; a later
    // sync spawn then gets fd 0 for a pipe and libuv aborts when closing it.
    const { child, generation, control, messages, send, exited, onMessage } = createAnchorFixture({
      env: {
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(
          'import { spawnSync } from "node:child_process"; process.once("beforeExit", () => spawnSync(process.execPath, ["-e", ""], { env: {} }));',
        )}`,
      },
    });
    child.stdout?.resume();
    child.stderr?.resume();
    onMessage((message) => {
      if (message.type === "closing") {
        send({ type: "closing-ack", closingSequence: message.sequence });
      }
    });
    try {
      child.send({
        type: "start",
        generation,
        command: process.execPath,
        args: ["-e", ""],
        env: {},
        stdinMode: "pipe-closed",
        controlFd: 3,
        lineageFd: 4,
        acknowledgeClosing: true,
      } satisfies ServiceChildStart);
      expect(await exited).toEqual({ code: 0, signal: null });
      expect(messages.map((message) => message.type)).toContain("stdin-closed");
    } finally {
      child.kill("SIGKILL");
      await exited;
      control.destroy();
      child.stdio[4]?.destroy();
    }
  },
);

// Red against the pure wall clock: with the anchor's event loop blocked past
// its 5s grace the expiry timer fires late, so the old code reads
// `monotonicNow() >= deadline` and SIGKILLs before the (also stalled) host can
// acknowledge. The stall-tolerant grace credits the late timer and resumes.
it.skipIf(process.platform === "win32")(
  "retires gracefully when the closing receipt arrives after a stalled event loop",
  async () => {
    const generation = randomUUID();
    const argv = resolveRuntimeWorkerArgv(
      resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.serviceChildGroupAnchor),
    );
    // Imported before the anchor entry: the stall trigger below blocks this
    // anchor's own event loop synchronously, exactly like the observed 6161 ms
    // Gateway main-thread stall during plugin load.
    const probe = `data:text/javascript,${encodeURIComponent(
      [
        'import { createReadStream } from "node:fs";',
        "const SAB = new Int32Array(new SharedArrayBuffer(4));",
        "const trigger = createReadStream(null, { fd: 6, autoClose: false });",
        'trigger.on("data", () => { Atomics.wait(SAB, 0, 0, 6000); trigger.close(); });',
        "trigger.resume();",
      ].join("\n"),
    )}`;
    const child = spawn(process.execPath, [...argv.slice(0, -1), "--import", probe, argv.at(-1)!], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "ipc", "pipe"],
    });
    const exited = createDeferredCore<{ code: number | null; signal: NodeJS.Signals | null }>();
    child.once("exit", (code, signal) => exited.resolve({ code, signal }));
    child.once("error", exited.reject);
    const control = child.stdio[3];
    const lineage = child.stdio[4];
    const stallTrigger = child.stdio[6];
    if (!(control instanceof Duplex) || !(lineage instanceof Duplex) || !stallTrigger) {
      child.kill("SIGKILL");
      throw new Error("Missing anchor fixture pipes");
    }
    let stderr = "";
    let pending = "";
    let outboundSequence = 0;
    let closingAt = 0;
    child.stdout?.resume();
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    lineage.once("end", () => {
      if (!control.destroyed) {
        control.write(
          `${JSON.stringify({ type: "lineage-closed", generation, sequence: ++outboundSequence })}\n`,
        );
      }
    });
    lineage.resume();
    control.on("error", () => {});
    control.setEncoding("utf8").on("data", (chunk: string) => {
      pending += chunk;
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline < 0) {
          return;
        }
        // SAFETY: this exact spawned anchor is the sole writer on its control channel.
        const message = JSON.parse(pending.slice(0, newline)) as ServiceChildAnchorMessage;
        pending = pending.slice(newline + 1);
        if (message.type !== "closing") {
          continue;
        }
        closingAt = performance.now();
        // Model the stalled Gateway: it cannot acknowledge during the stall, so
        // the receipt only becomes possible once both loops have resumed.
        stallTrigger.write("stall");
        setTimeout(() => {
          if (!control.destroyed) {
            control.write(
              `${JSON.stringify({ type: "closing-ack", generation, sequence: ++outboundSequence, closingSequence: message.sequence })}\n`,
            );
          }
        }, GRACEFUL_CANCEL_TIMEOUT_MS + 1_100);
      }
    });
    try {
      child.send({
        type: "start",
        generation,
        command: process.execPath,
        args: ["-e", ""],
        env: {},
        stdinMode: "pipe-closed",
        controlFd: 3,
        lineageFd: 4,
        acknowledgeClosing: true,
      } satisfies ServiceChildStart);
      const result = await exited.promise;
      expect(result, stderr).toEqual({ code: 0, signal: null });
      expect(closingAt, "the closing frame must be observed").toBeGreaterThan(0);
      expect(
        performance.now() - closingAt,
        "the receipt join must outlive the blocked event loop",
      ).toBeGreaterThanOrEqual(6_000);
    } finally {
      child.kill("SIGKILL");
      await exited.promise;
      control.destroy();
      lineage.destroy();
    }
  },
);
