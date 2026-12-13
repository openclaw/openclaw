import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../test/helpers/openclaw-test-instance.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayTestFixture } from "../../test/helpers/qa-gateway-test-lifetime.js";
import { isRecord } from "../utils.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";

it.skipIf(process.platform !== "win32")(
  "Windows cron process identity completes a scheduled Gateway job with a durable owner identity",
  { timeout: 90_000 },
  (context) => {
    let instance: OpenClawTestInstance | undefined;
    let jobId: string | undefined;
    let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
    const finished = createDeferred<Record<string, unknown>>();
    const earlyFinishes = new Map<string, Record<string, unknown>>();
    const agentId = "main";
    return runQaGatewayTestFixture(
      context,
      async ({ signal, verifyCleanup }) => {
        instance = await createOpenClawTestInstance({
          name: `windows-cron-process-identity-${process.pid}`,
          signal,
          verifyCleanup,
          config: { agents: { entries: { [agentId]: {} } } },
          env: {
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
            OPENCLAW_SKIP_CRON: undefined,
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          },
        });
        signal.throwIfAborted();
        await instance.startGateway();
        signal.throwIfAborted();
        client = await connectGatewayClient({
          url: instance.url,
          token: instance.gatewayToken,
          requestTimeoutMs: 30_000,
          signal,
          verifyCleanup,
          onEvent: (event) => {
            if (
              event.event === "cron" &&
              isRecord(event.payload) &&
              typeof event.payload.jobId === "string" &&
              event.payload.action === "finished"
            ) {
              if (event.payload.jobId === jobId) {
                finished.resolve(event.payload);
              } else if (!jobId) {
                earlyFinishes.set(event.payload.jobId, event.payload);
              }
            }
          },
        });
        signal.throwIfAborted();
        const job = await client.request<{ id: string }>(
          "cron.add",
          {
            name: "Windows process identity proof",
            agentId,
            enabled: true,
            deleteAfterRun: false,
            schedule: { kind: "at", at: new Date().toISOString() },
            sessionTarget: "main",
            wakeMode: "next-heartbeat",
            // Exercise receipt ownership without waiting for a session to adopt a reminder.
            payload: { kind: "script", script: "return {};", toolsAllow: [] },
          },
          { signal },
        );
        jobId = job.id;
        signal.throwIfAborted();

        // History is recorded before receipt finalization; the finished event follows its commit.
        const terminal = earlyFinishes.get(jobId) ?? (await withinTest(finished.promise, signal));

        signal.throwIfAborted();
        using database = new DatabaseSync(
          path.join(instance.stateDir, "state", "openclaw.sqlite"),
          { readOnly: true },
        );
        const receipt = database
          .prepare(
            `SELECT status, owner_pid AS ownerPid, owner_start_time AS ownerStartTime,
                    finished_at_ms AS finishedAtMs
               FROM cron_run_receipts WHERE job_id = ?
               ORDER BY started_at_ms DESC LIMIT 1`,
          )
          .get(job.id);

        expect(terminal).toMatchObject({ status: "ok", completionStatus: "succeeded" });
        expect(receipt).toMatchObject({
          status: "ok",
          ownerPid: expect.any(Number),
          ownerStartTime: expect.any(Number),
          finishedAtMs: expect.any(Number),
        });
      },
      async () => {
        if (jobId && client) {
          await client.request("cron.remove", { id: jobId }).catch(() => undefined);
        }
      },
      () => client && disconnectGatewayClient(client),
      () => instance?.cleanup(),
    );
  },
);
