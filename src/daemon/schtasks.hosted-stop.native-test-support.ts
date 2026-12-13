import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runGatewayLoop } from "../cli/gateway-cli/run-loop.js";
import { runSystemAgentGatewayTask } from "../gateway/server-methods/system-agent-execution.js";
import { createGatewayActiveWorkSnapshot } from "../infra/gateway-active-work.js";
import { setPreRestartDeferralCheck } from "../infra/restart.js";
import { createSqliteAuditRecordStore } from "../infra/sqlite-audit-record-store.js";
import {
  loadWindowsManagedHandoffSpawner,
  stageManagedHandoffNativeRuntime,
} from "../infra/update-managed-service-handoff-native.js";
import { getCommandLaneSnapshot, getTotalQueueSize } from "../process/command-queue.js";
import {
  getActiveGatewayRootWorkCount,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { CommandLane } from "../process/lanes.js";
import {
  SYSTEM_AGENT_AUDIT_MAX_ENTRIES,
  SYSTEM_AGENT_AUDIT_SCOPE,
  type SystemAgentAuditEntry,
} from "../system-agent/audit.js";
import { executeSystemAgentOperation } from "../system-agent/operations-execute.js";

export async function runHostedStopNativeProbe(params: {
  port: number;
  activePidPath: string;
  childPidPath: string;
  appendEvent: (phase: string, details?: Record<string, unknown>) => void;
}): Promise<void> {
  const { appendEvent } = params;
  const snapshot = () => ({
    roots: getActiveGatewayRootWorkCount(),
    active: getCommandLaneSnapshot(CommandLane.SystemAgent).activeCount,
    queued: getCommandLaneSnapshot(CommandLane.SystemAgent).queuedCount,
  });
  let requested = false;
  let responseFinished = false;
  let closed = false;
  const code = await runGatewayLoop({
    ownsProcessLifecycle: true,
    lockPort: params.port,
    completeBoot: (completion) => appendEvent("boot-completion", completion),
    start: async (options) => {
      setPreRestartDeferralCheck(() => createGatewayActiveWorkSnapshot().counts.totalActive);
      const host = options?.hostLifecycle;
      let requestWork: Promise<void> | undefined;
      const child = spawn(
        process.execPath,
        ["-e", "process.once('message', () => process.exit(0)); setInterval(() => {}, 1000)"],
        { stdio: ["ignore", "ignore", "ignore", "ipc"] },
      );
      const childExit = once(child, "exit");
      fs.writeFileSync(params.childPidPath, String(child.pid));
      const server = createServer((request, response) => {
        if (request.method === "POST" && request.url === "/prepare-update-escape") {
          void prepareUpdateEscape(path.dirname(params.activePidPath)).then(
            () => response.end(JSON.stringify({ ready: true })),
            () => response.writeHead(500).end(),
          );
          return;
        }
        const action =
          request.url === "/approved-stop"
            ? "stop"
            : request.url === "/approved-restart"
              ? "restart"
              : null;
        if (request.method !== "POST" || !action || requested) {
          response.writeHead(404).end();
          return;
        }
        requested = true;
        requestWork = runWithGatewayIndependentRootWorkAdmission(async () => {
          let callerLive = true;
          try {
            const lines: string[] = [];
            await runSystemAgentGatewayTask(async () => {
              const result = await executeSystemAgentOperation(
                { kind: action === "stop" ? "gateway-stop" : "gateway-restart" },
                {
                  log: (...args) => lines.push(args.join(" ")),
                  error: (...args) => {
                    throw new Error(`Native hosted-stop audit failed: ${args.join(" ")}`);
                  },
                  exit: () => {
                    throw new Error("SystemAgent attempted process exit");
                  },
                },
                {
                  approved: true,
                  beforePersistentApply: () => {
                    assert(callerLive && !closed);
                    assert.deepEqual(snapshot(), { roots: 1, active: 1, queued: 0 });
                    appendEvent("caller-live", snapshot());
                  },
                  deps: { setupSurface: "gateway", gatewayHostLifecycle: host },
                },
              );
              assert.equal(result.applied, true);
              const summary =
                action === "stop" ? "Scheduled Gateway stop" : "Scheduled Gateway restart";
              assert(lines.includes(summary));
              assert(lines.includes(`[openclaw] done: gateway.${action}`));
              const audits = createSqliteAuditRecordStore<SystemAgentAuditEntry>({
                scope: SYSTEM_AGENT_AUDIT_SCOPE,
                maxEntries: SYSTEM_AGENT_AUDIT_MAX_ENTRIES,
              }).entries();
              assert.equal(audits.filter((entry) => entry.value.summary === summary).length, 1);
              assert.equal(audits.at(-1)?.value.summary, summary);
              assert.equal(closed, false);
              assert.deepEqual(snapshot(), { roots: 1, active: 1, queued: 0 });
              appendEvent("operation-settled", { ...snapshot(), audit: summary });
            });
            assert.deepEqual(snapshot(), { roots: 1, active: 0, queued: 0 });
            await new Promise<void>((resolve, reject) => {
              response.once("error", reject);
              response.end(JSON.stringify({ outcome: "scheduled", nativeCompleted: false }), () => {
                responseFinished = true;
                appendEvent("response-finished", snapshot());
                resolve();
              });
            });
          } finally {
            callerLive = false;
          }
        }, `native-hosted-${action}`).catch((error: unknown) => {
          const detail = error instanceof Error ? error.message.slice(0, 500) : "Non-error failure";
          appendEvent("request-failed", { detail });
          response.destroy();
          process.exit(1);
        });
      });
      server.listen({ host: "127.0.0.1", port: params.port, exclusive: true });
      await once(server, "listening");
      const temporaryPidPath = `${params.activePidPath}.${process.pid}.tmp`;
      fs.writeFileSync(temporaryPidPath, String(process.pid));
      fs.renameSync(temporaryPidPath, params.activePidPath);
      appendEvent("listening");
      return {
        startupSettled: Promise.resolve(),
        getTailscaleIngressEndpoint: () => undefined,
        close: async () => {
          await requestWork;
          assert.equal(responseFinished, true);
          assert.deepEqual(snapshot(), { roots: 0, active: 0, queued: 0 });
          assert.equal(getTotalQueueSize(), 0);
          closed = true;
          appendEvent("close", snapshot());
          await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
          });
          child.send("stop");
          const [childCode, childSignal] = await childExit;
          assert.equal(childCode, 0);
          assert.equal(childSignal, null);
          appendEvent("descendant-exit", { code: childCode });
        },
      };
    },
  });
  appendEvent("gateway-exit", { code });
  process.exitCode = code;
}

// Exercise the retained public spawner inside the real task's outer and inner Jobs.
async function prepareUpdateEscape(root: string): Promise<void> {
  const directory = path.join(root, `update-escape-${process.pid}`);
  const ready = `${directory}.ready`;
  const result = `${directory}.json`;
  fs.mkdirSync(path.join(directory, "runtime"), { recursive: true });
  stageManagedHandoffNativeRuntime(directory, { windowsBreakaway: true });
  const spawnRetained = loadWindowsManagedHandoffSpawner(directory);
  const child = spawnRetained(
    process.execPath,
    [
      "-e",
      `
    const fs = require("node:fs");
    const parentPid = ${process.pid};
    const result = ${JSON.stringify(result)};
    const ready = ${JSON.stringify(ready)};
    fs.writeFileSync(ready, JSON.stringify({ pid: process.pid, parentPid }));
    const deadline = Date.now() + 30000;
    const timer = setInterval(() => {
      try { process.kill(parentPid, 0); }
      catch (error) {
        if (error.code !== "ESRCH") throw error;
        fs.writeFileSync(result, JSON.stringify({ pid: process.pid, parentPid, survived: true }));
        clearInterval(timer);
        return;
      }
      if (Date.now() >= deadline) process.exit(2);
    }, 25);
  `,
    ],
    { detached: true, stdio: "ignore", breakawayFromJob: true },
  );
  const failed = new Promise<never>((_, reject) => child.once("error", reject));
  await Promise.race([
    failed,
    (async () => {
      const deadline = Date.now() + 30000;
      while (!fs.existsSync(ready)) {
        if (Date.now() >= deadline) throw new Error("Native update escape did not become ready");
        await delay(25);
      }
    })(),
  ]);
  child.unref();
}
