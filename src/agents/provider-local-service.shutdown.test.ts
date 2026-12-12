import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenLoopback } from "../../test/helpers/gateway-integration-fixtures.js";
import { createDeferred, withinTest, withTestTimeout } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { killPidIfAlive } from "../test-utils/process-tree.js";
import {
  ensureProviderLocalService,
  getManagedProviderLocalServiceDiagnosticsForTest,
  stopManagedProviderLocalServices,
} from "./provider-local-service.js";
import { createProviderLocalServiceTestFixture } from "./provider-local-service.test-support.js";
import { hasManagedProviderLocalServices } from "./provider-runtime-lifecycle.js";

function serviceTarget(
  port: number,
  providerId: string,
  script = `require("node:http").createServer((request,response)=>response.end("ready")).listen(${port},"127.0.0.1");`,
  idleStopMs = 0,
) {
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  return {
    providerId,
    baseUrl,
    service: {
      command: process.execPath,
      args: ["-e", script],
      healthUrl: `${baseUrl}/models`,
      readyTimeoutMs: 5_000,
      idleStopMs,
    },
  };
}

async function acquireService(target: ReturnType<typeof serviceTarget>) {
  const lease = await ensureProviderLocalService(target);
  if (!lease) {
    throw new Error("Expected provider local service lease");
  }
  return lease;
}

const servicePids = new Set<number>();
function captureServicePid(healthUrl: string): number {
  const pid = getManagedProviderLocalServiceDiagnosticsForTest().find(
    (service) => service.healthUrl === healthUrl,
  )?.pid;
  if (!pid) {
    throw new Error("Expected managed provider local service pid");
  }
  servicePids.add(pid);
  return pid;
}

const serviceClosures = new Map<ChildProcess, Promise<void>>();
// Retain the channel before the first spawn; Bun's channel registry holds it weakly.
const serviceSpawnChannel = channel("child_process");
const observeServiceSpawn = (message: unknown) => {
  if (
    message &&
    typeof message === "object" &&
    "process" in message &&
    message.process instanceof ChildProcess
  ) {
    const child = message.process;
    // Node publishes child_process from the constructor, before spawn assigns its PID.
    serviceClosures.set(
      child,
      new Promise<void>((resolve) => {
        child.once("close", () => resolve());
      }),
    );
  }
};

async function killOwnedServices(pids: Set<number>, signal: AbortSignal): Promise<void> {
  for (const pid of pids) {
    killPidIfAlive(pid);
  }
  for (const pid of pids) {
    const closed = [...serviceClosures].find(([child]) => child.pid === pid)?.[1];
    if (!closed) {
      throw new Error(`Expected retained local service ${pid}`);
    }
    await withinTest(closed, signal);
    expect(isPidAlive(pid)).toBe(false);
  }
}

describe("provider local service shutdown", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const fixture = createProviderLocalServiceTestFixture();
  beforeEach(() => serviceSpawnChannel.subscribe(observeServiceSpawn));
  afterEach(async ({ signal }) => {
    await runQaGatewayFixture(
      fixture.cleanup,
      () => killOwnedServices(servicePids, signal),
      () => {
        serviceSpawnChannel.unsubscribe(observeServiceSpawn);
        serviceClosures.clear();
        servicePids.clear();
      },
    );
  });

  it("waits for a stubborn descendant after its parent exits", async () => {
    const port = await fixture.claimPort();
    const descendantPidPath = path.join(tempDirs.make("local-service-tree-"), "descendant.pid");
    let pid: number | undefined;
    let descendantPid: number | undefined;

    try {
      const lease = await acquireService(
        serviceTarget(
          port,
          "local-stubborn-stop",
          `const {spawn}=require("node:child_process");const fs=require("node:fs");const http=require("node:http");const child=spawn(process.execPath,["-e",'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);'],{stdio:"ignore"});fs.writeFileSync(${JSON.stringify(descendantPidPath)},String(child.pid));http.createServer((req,res)=>res.end("ok")).listen(${port},"127.0.0.1");`,
        ),
      );
      pid = captureServicePid(`http://127.0.0.1:${port}/v1/models`);
      descendantPid = Number(await fs.readFile(descendantPidPath, "utf8"));

      await stopManagedProviderLocalServices();

      expect(isPidAlive(pid)).toBe(false);
      expect(isPidAlive(descendantPid)).toBe(false);
      lease.release();
    } finally {
      killPidIfAlive(descendantPid);
      killPidIfAlive(pid);
    }
  });

  // Windows terminates SIGTERM targets directly, so it cannot exercise a gated signal handler.
  it.runIf(process.platform !== "win32")(
    "joins an idle stop before shutdown or same-key acquisition can finish",
    async () => {
      const port = await fixture.claimPort();
      const healthUrl = `http://127.0.0.1:${port}/v1/models`;
      const stopping = createDeferred();
      const gate = createDeferred();
      const releaseGate = () => gate.resolve();
      const control = http.createServer((request, response) => {
        request.resume();
        stopping.resolve();
        void gate.promise.then(() => response.end("continue"));
      });
      const controlUrl = `${await listenLoopback(control)}/stopping`;
      const target = serviceTarget(
        port,
        "local-idle-stop-join",
        [
          'const http = require("node:http");',
          "let stopping = false;",
          "const server = http.createServer((request, response) => {",
          "  response.writeHead(stopping ? 503 : 200);",
          '  response.end("ready");',
          "});",
          'process.once("SIGTERM", () => {',
          "  stopping = true;",
          `  http.get(${JSON.stringify(controlUrl)}, { agent: false }, (response) => {`,
          "    response.resume();",
          '    response.once("end", () => {',
          "      server.close(() => process.exit(0));",
          "      server.closeAllConnections();",
          "    });",
          '  }).once("error", () => process.exit(1));',
          "});",
          `server.listen(${port}, "127.0.0.1");`,
        ].join("\n"),
        1,
      );
      const pending: Promise<unknown>[] = [];
      const settled = { stop: false, acquisition: false };
      const track = <T>(job: Promise<T>, key: keyof typeof settled) => {
        const tracked = job.finally(() => (settled[key] = true));
        pending.push(tracked);
        void tracked.catch(() => {});
        return tracked;
      };

      const capturePid = () => captureServicePid(healthUrl);
      await runQaGatewayFixture(
        async () => {
          const lease = await acquireService(target);
          const originalPid = capturePid();
          lease.release();
          await withTestTimeout(stopping.promise, 5_000, "Provider did not enter SIGTERM handler");
          expect(hasManagedProviderLocalServices()).toBe(true);

          const stopped = track(stopManagedProviderLocalServices(), "stop");
          const replacement = track(
            acquireService(target).then((nextLease) => {
              capturePid();
              return nextLease;
            }),
            "acquisition",
          );

          await nextEventLoopTurn();
          expect({ ...settled, alive: isPidAlive(originalPid) }).toEqual({
            stop: false,
            acquisition: false,
            alive: true,
          });

          releaseGate();
          await stopped;
          const nextLease = await replacement;
          expect(capturePid()).not.toBe(originalPid);
          expect(isPidAlive(originalPid)).toBe(false);
          expect((await fetch(healthUrl)).ok).toBe(true);
          nextLease.release();
          await stopManagedProviderLocalServices();
          expect(hasManagedProviderLocalServices()).toBe(false);
        },
        async () => {
          releaseGate();
          await Promise.allSettled(pending);
          await stopManagedProviderLocalServices();
        },
        () =>
          new Promise<void>((resolve, reject) => {
            control.close((error) => (error ? reject(error) : resolve()));
          }),
      );
    },
  );

  it("protects only the child serving the outstanding request", async ({ signal }) => {
    const port = await fixture.claimPort();
    const target = serviceTarget(
      port,
      "local-process-leases",
      `let status=200;require("node:http").createServer((req,res)=>{if(req.url==="/busy")status=503;res.writeHead(status);res.end(String(process.pid));}).listen(${port},"127.0.0.1");`,
    );
    const { healthUrl } = target.service;
    const oldLease = await acquireService(target);
    const oldPid = captureServicePid(healthUrl);
    await killOwnedServices(new Set([oldPid]), signal);

    const replacement = await acquireService(target);
    const replacementPid = captureServicePid(healthUrl);
    expect(replacementPid).not.toBe(oldPid);
    expect((await fetch(new URL("/busy", healthUrl), { signal })).status).toBe(503);
    const overlapping = await acquireService(target);
    expect(captureServicePid(healthUrl)).toBe(replacementPid);
    overlapping.release();
    replacement.release();

    // The unreleased request belonged to the dead child, not this idle replacement.
    const recovered = await acquireService(target);
    expect(captureServicePid(healthUrl)).not.toBe(replacementPid);
    expect((await fetch(healthUrl, { signal })).status).toBe(200);
    oldLease.release();
    recovered.release();
  });

  it("keeps a replacement service owned when a retired lease releases late", async () => {
    const port = await fixture.claimPort();
    const healthUrl = `http://127.0.0.1:${port}/v1/models`;
    const target = serviceTarget(port, "local-late-lease-release");

    const capturePid = () => captureServicePid(healthUrl);
    const retiredLease = await acquireService(target);
    const retiredPid = capturePid();
    await stopManagedProviderLocalServices();
    expect(isPidAlive(retiredPid)).toBe(false);

    const replacementLease = await acquireService(target);
    const replacementPid = capturePid();
    expect(replacementPid).not.toBe(retiredPid);
    retiredLease.release();
    expect(hasManagedProviderLocalServices()).toBe(true);
    expect((await fetch(healthUrl)).ok).toBe(true);

    await stopManagedProviderLocalServices();
    expect(isPidAlive(replacementPid)).toBe(false);
    replacementLease.release();
  });

  it("recovers on a later acquisition after a failed process-exit observation", async () => {
    const port = await fixture.claimPort();
    const healthUrl = `http://127.0.0.1:${port}/v1/models`;
    const target = serviceTarget(port, "local-stop-observation-recovery");

    const capturePid = () => captureServicePid(healthUrl);
    const lease = await acquireService(target);
    const originalPid = capturePid();
    const child = [...serviceClosures.keys()].find((spawned) => spawned.pid === originalPid);
    if (!child) {
      throw new Error("Expected the owned child process");
    }
    // Hold the platform's authoritative completion fact while the child really exits.
    let restoreObservation: () => void;
    if (process.platform === "win32") {
      const realEmit = child.emit.bind(child);
      let closeArgs: unknown[] | undefined;
      const emit = vi.spyOn(child, "emit").mockImplementation((event, ...args) => {
        if (event === "close") {
          closeArgs = args;
          return false;
        }
        return realEmit(event, ...args);
      });
      restoreObservation = () => {
        emit.mockRestore();
        if (closeArgs) {
          child.emit("close", ...closeArgs);
        }
      };
    } else {
      const realKill = process.kill.bind(process);
      const kill = vi.spyOn(process, "kill").mockImplementation((pid, processSignal) => {
        if (pid === -originalPid && processSignal === 0) {
          return true;
        }
        return realKill(pid, processSignal);
      });
      restoreObservation = () => kill.mockRestore();
    }
    const closed =
      process.platform === "win32"
        ? undefined
        : once(child, "close", { signal: AbortSignal.timeout(5_000) });
    try {
      if (closed) {
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
      }
      lease.release();
      const stopped = stopManagedProviderLocalServices();
      void stopped.catch(() => {});
      if (closed) {
        try {
          // Native close must finish before advancing the withheld observation's deadlines.
          await closed;
        } finally {
          await vi.runAllTimersAsync();
        }
      }
      await expect(stopped).rejects.toThrow(
        `Local model service process tree ${originalPid} did not stop`,
      );
      expect(hasManagedProviderLocalServices()).toBe(true);
    } finally {
      if (closed) {
        vi.useRealTimers();
      }
      restoreObservation();
    }

    expect(isPidAlive(originalPid)).toBe(false);
    const replacementLease = await acquireService(target);
    const replacementPid = capturePid();
    expect(replacementPid).not.toBe(originalPid);
    expect((await fetch(healthUrl)).ok).toBe(true);
    replacementLease.release();
    await stopManagedProviderLocalServices();
    expect(isPidAlive(replacementPid)).toBe(false);
    expect(hasManagedProviderLocalServices()).toBe(false);
  });

  function denySignals(
    denied: (pid: number, processSignal: string | number | undefined) => boolean,
  ) {
    const realKill = process.kill.bind(process);
    return vi.spyOn(process, "kill").mockImplementation((pid, processSignal) => {
      if (denied(pid, processSignal)) {
        throw Object.assign(new Error(`kill ${pid}: operation not permitted`), { code: "EPERM" });
      }
      return realKill(pid, processSignal);
    });
  }

  // Some sandboxes refuse group signals (kill(-pgid)) with EPERM and deliver only single-pid signals.
  it.runIf(process.platform === "linux")(
    "stops a detached service and its SIGTERM-resistant group member when group signals are denied",
    async () => {
      const port = await fixture.claimPort();
      const memberPidPath = path.join(tempDirs.make("local-service-group-"), "member.pid");
      let pid: number | undefined;
      let memberPid: number | undefined;
      const lease = await acquireService(
        serviceTarget(
          port,
          "local-group-signal-denied",
          `const {spawn}=require("node:child_process");const fs=require("node:fs");const http=require("node:http");const child=spawn(process.execPath,["-e",'process.on("SIGTERM",()=>{});setInterval(()=>{},1000);'],{stdio:"ignore"});fs.writeFileSync(${JSON.stringify(memberPidPath)},String(child.pid));http.createServer((req,res)=>res.end("ok")).listen(${port},"127.0.0.1");`,
        ),
      );
      const kill = denySignals((signalled) => signalled < 0);
      try {
        pid = captureServicePid(`http://127.0.0.1:${port}/v1/models`);
        memberPid = Number(await fs.readFile(memberPidPath, "utf8"));
        lease.release();

        await stopManagedProviderLocalServices();

        expect(isPidAlive(pid)).toBe(false);
        expect(isPidAlive(memberPid)).toBe(false);
        expect(hasManagedProviderLocalServices()).toBe(false);
      } finally {
        kill.mockRestore();
        killPidIfAlive(memberPid);
        killPidIfAlive(pid);
      }
    },
    20_000,
  );

  it.runIf(process.platform !== "win32")(
    "reuses a healthy service after a stop that could not signal it",
    async () => {
      const port = await fixture.claimPort();
      const healthUrl = `http://127.0.0.1:${port}/v1/models`;
      const target = serviceTarget(port, "local-stop-denied-reuse");
      const lease = await acquireService(target);
      const originalPid = captureServicePid(healthUrl);
      const kill = denySignals(
        (signalled, processSignal) =>
          processSignal !== 0 && (signalled === originalPid || signalled === -originalPid),
      );
      try {
        lease.release();
        await expect(stopManagedProviderLocalServices()).rejects.toThrow(
          `Local model service process tree ${originalPid} did not stop`,
        );
        expect(isPidAlive(originalPid)).toBe(true);

        // Signals are still denied: the next acquisition must not re-run the failed stop.
        const reused = await acquireService(target);
        expect(captureServicePid(healthUrl)).toBe(originalPid);
        expect((await fetch(healthUrl)).ok).toBe(true);
        reused.release();
      } finally {
        kill.mockRestore();
      }
      await stopManagedProviderLocalServices();
      expect(isPidAlive(originalPid)).toBe(false);
      expect(hasManagedProviderLocalServices()).toBe(false);
    },
    20_000,
  );
});
