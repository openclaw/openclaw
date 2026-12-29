import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../../test/helpers/fixture-receipts.js";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { isPidDefinitelyDead } from "../../shared/pid-alive.js";
import { createProcessSupervisor } from "../supervisor/supervisor.js";
import { signalFixturePid } from "./broker-fixture.test-support.js";
import { runWithSpawnBroker } from "./context.js";
import { createSpawnBrokerHost } from "./host.js";
import { supportsSpawnBrokerCommandTransport } from "./pipe.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const skipBrokerTests = !supportsSpawnBrokerCommandTransport();

it.skipIf(skipBrokerTests).for(["cancel before grant", "timeout", "broker death"] as const)(
  "settles scheduled argv during broker handoff (%s)",
  { timeout: 15_000 },
  async (interruption, { signal }) => {
    const wait = <T>(work: PromiseLike<T>) => withinTest(work, signal);
    const receipts = await openFixtureReceiptChannel();
    onTestFinished(() => receipts.close());
    const host = createSpawnBrokerHost();
    const marker = path.join(tempDirs.make("openclaw-broker-handoff-"), "pid");
    let pid: number | undefined = undefined;
    let stoppedBroker: number | undefined;
    let closeOutcome: Promise<unknown> | undefined = undefined;
    onTestFinished(async () => {
      [stoppedBroker, pid].forEach((candidate) => signalFixturePid(candidate));
      await (closeOutcome ?? host.close());
    });
    await wait(host.ready());
    const spawn = host.spawn;
    const started = Promise.withResolvers<ReturnType<typeof spawn>>();
    using intercepted = vi.spyOn(host, "spawn").mockImplementationOnce((...args) => {
      args[2] = { ...args[2], stdio: Array.from({ length: 32 }, () => "pipe" as const) };
      const child = spawn(...args);
      started.resolve(child);
      return child;
    });
    const onInputSubmitted = vi.fn();
    const supervisor = createProcessSupervisor();
    const startup = runWithSpawnBroker(host, () =>
      supervisor.spawn({
        mode: "child",
        runId: "handoff",
        argv: [
          "/bin/sh",
          "-c",
          'printf "%s" "$$" > "$1"; "$2" --input-type=module -e "$3"; exec sleep 30',
          "fixture",
          marker,
          process.execPath,
          `${fixtureReceiptClientSource(receipts.endpoint)}
sendReceipt(${JSON.stringify(marker)}, "ready");
fixtureReceiptSocket.ref();
fixtureReceiptSocket.end();`,
        ],
        input: "",
        onInputSubmitted,
      }),
    );
    void startup.catch(() => {});
    const child = await wait(started.promise);
    intercepted.mockRestore();
    if (interruption === "cancel before grant") {
      supervisor.cancel("handoff", "manual-cancel");
      const run = await wait(startup);
      await wait(child.waitForClose());
      await wait(supervisor.shutdown());
      expect((await run.wait()).reason).toBe("manual-cancel");
      expect.soft(child.pid).toBeUndefined();
      expect(onInputSubmitted).not.toHaveBeenCalled();
      return;
    }
    const readiness = child.ready().catch((error: unknown) => error);
    const pipeReady = Promise.withResolvers<void>();
    const attachPipe = child.attachPipe.bind(child);
    const attached = vi.spyOn(child, "attachPipe").mockImplementation((fd, socket) => {
      attachPipe(fd, socket);
      if (fd === 0) {
        pipeReady.resolve();
      }
    });
    onTestFinished(() => attached.mockRestore());
    await wait(
      awaitGateBeforeSettlement(
        pipeReady.promise,
        readiness,
        "Broker settled before stdin attached",
      ),
    );
    attached.mockRestore();
    expect(child.stdin).not.toBeNull();
    stoppedBroker = host.pid;
    process.kill(stoppedBroker!, "SIGSTOP");
    const readPid = () =>
      readFile(marker, "utf8").then(
        (content) => Number(content) || undefined,
        (error: unknown) => {
          if (!hasErrnoCode(error, "ENOENT")) {
            throw error;
          }
          return undefined;
        },
      );
    await wait(
      Promise.race([
        receipts.waitFor(marker, "ready"),
        readiness.then(async () => {
          if (!(await readPid())) {
            throw new Error("Broker settled before shell PID was recorded");
          }
        }),
      ]),
    );
    pid = await readPid();
    expect(pid).toBeTypeOf("number");
    expect(child.pid).toBeUndefined();
    if (interruption === "timeout") {
      supervisor.cancel("handoff", "overall-timeout");
      await expect((await wait(startup)).wait()).resolves.toMatchObject({
        reason: "overall-timeout",
      });
      expect.soft(onInputSubmitted).toHaveBeenCalledOnce();
    }
    process.kill(stoppedBroker!, "SIGKILL");
    closeOutcome = host.close().catch((error: unknown) => error);
    stoppedBroker = undefined;
    await expect(wait(readiness)).resolves.toMatchObject({
      code: "ERR_SPAWN_BROKER_UNAVAILABLE",
    });
    await expect(wait(closeOutcome)).resolves.toMatchObject({
      name: "AggregateError",
      errors: [
        {
          code: "ERR_SPAWN_BROKER_UNAVAILABLE",
          message: "Spawn broker shutdown failed",
          cause: { message: "exited with code=null signal=SIGKILL" },
        },
      ],
    });
    await wait(child.waitForClose());
    expect(child.stdin?.destroyed).toBe(true);
    expect(isPidDefinitelyDead(pid!)).toBe(true);
    if (interruption === "broker death") {
      await expect(wait(startup)).rejects.toMatchObject({ code: "ERR_SPAWN_BROKER_UNAVAILABLE" });
    }
    await wait(supervisor.shutdown());
    expect(onInputSubmitted).toHaveBeenCalledOnce();
  },
);
