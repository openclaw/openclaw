import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { runGatewayLoop } from "../cli/gateway-cli/run-loop.js";
import { createGatewayActiveWorkSnapshot } from "../infra/gateway-active-work.js";
import { setPreRestartDeferralCheck } from "../infra/restart.js";
import { getTotalQueueSize } from "../process/command-queue.js";
import {
  getActiveGatewayRootWorkCount,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";

export async function runHostedStopNativeProbe(params: {
  port: number;
  activePidPath: string;
  childPidPath: string;
  appendEvent: (phase: string, details?: Record<string, unknown>) => void;
}): Promise<void> {
  const { appendEvent } = params;
  const snapshot = () => ({
    roots: getActiveGatewayRootWorkCount(),
    queued: getTotalQueueSize(),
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
            assert(host, "hosted Gateway lifecycle is unavailable");
            const result = await host.request(action, () => {
              assert(callerLive && !closed);
              assert.deepEqual(snapshot(), { roots: 1, queued: 0 });
              appendEvent("caller-live", snapshot());
            });
            assert(result.ok, result.ok ? undefined : result.error);
            assert.equal(result.value.outcome, "scheduled");
            assert.equal(closed, false);
            appendEvent("operation-settled", snapshot());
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
          assert.deepEqual(snapshot(), { roots: 0, queued: 0 });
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
