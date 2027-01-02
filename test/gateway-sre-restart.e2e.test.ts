import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { judgeUsabilityTargets } from "../scripts/perf/team-shape-usability-targets.ts";
import type { GatewayShutdownStatus } from "../src/gateway/server-public.js";
import { connectRestartClient, restartResumeEnv } from "./gateway-restart.test-support.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

it.runIf(process.platform === "linux")(
  "measures an idle Gateway restart against its reported deadline",
  { timeout: 180_000 },
  async ({ signal }) => {
    const instance = await createOpenClawTestInstance({
      name: "sre-idle-restart",
      state: { layout: "split" },
      startTimeoutMs: 90_000,
      stopTimeoutMs: 95_000,
      gracefulShutdownTimeoutMs: 95_000,
      signal,
      env: restartResumeEnv,
      config: {
        gateway: { mode: "local", bind: "loopback" },
        cron: { enabled: false },
        hooks: { enabled: false },
      },
    });
    let client: Awaited<ReturnType<typeof connectRestartClient>> | undefined;
    const proof = await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(
          instance,
          { env: instance.env, deviceIdentity: null },
          signal,
        );
        let idleBudget: GatewayShutdownStatus | undefined;
        await expect
          .poll(
            async () => {
              const status = await client!.request<{ shutdownBudget?: GatewayShutdownStatus }>(
                "status",
                { includeChannelSummary: false },
              );
              idleBudget = status.shutdownBudget;
              return idleBudget?.activeWork;
            },
            { timeout: 30_000, interval: 250 },
          )
          .toEqual({
            rootRequests: 0,
            cronRuns: 0,
            sessionMutations: 0,
            terminalPersistence: 0,
            lifecycleWrites: 0,
          });
        const deadlineMs = idleBudget?.timeoutMs;
        expect(typeof deadlineMs).toBe("number");
        if (typeof deadlineMs !== "number" || !Number.isFinite(deadlineMs) || deadlineMs <= 0) {
          throw new Error("Gateway did not report its shutdown deadline");
        }
        const child = instance.child;
        if (!child?.pid) {
          throw new Error("Owned Gateway is not running");
        }
        expect(child.exitCode).toBeNull();
        expect(child.signalCode).toBeNull();
        const initialPid = child.pid;
        await client.stopAndWait();
        client = undefined;
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => {
            child.once("exit", (code: number | null, exitSignal: NodeJS.Signals | null) =>
              resolve({ code, signal: exitSignal }),
            );
          },
        );
        const started = performance.now();
        child.kill("SIGTERM");
        const exit = await exited;
        const shutdownMs = performance.now() - started;
        expect(exit.code).toBe(0);
        expect(exit.signal).toBeNull();
        const restart = {
          shutdownMs,
          deadlineMs,
          deadlineReached: shutdownMs >= deadlineMs,
          exitCode: exit.code,
          signal: exit.signal,
        };
        const target = judgeUsabilityTargets({ restarts: [restart] }).find(
          (row) => row.id === "T4",
        );
        expect(target?.verdict).toBe("PASS");
        await instance.stopGateway();
        await instance.startGateway();
        expect(instance.child?.pid).toBeTruthy();
        expect(instance.child?.pid).not.toBe(initialPid);
        client = await connectRestartClient(
          instance,
          { env: instance.env, deviceIdentity: null },
          signal,
        );
        const health = await client.request<{ ok: boolean }>("health", {});
        expect(health.ok).toBe(true);
        return {
          initialPid,
          restartedPid: instance.child?.pid,
          idleWork: idleBudget?.activeWork,
          restart,
          target,
          restartedHealthy: true,
        };
      },
      async () => {
        await client?.stopAndWait();
      },
      () => instance.cleanup(),
    );
    console.log(`SRE_IDLE_RESTART ${JSON.stringify({ ...proof, cleanupVerified: true })}`);
  },
);
