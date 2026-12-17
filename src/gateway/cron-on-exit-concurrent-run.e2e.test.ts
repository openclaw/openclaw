import { readFile } from "node:fs/promises";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../test/helpers/fixture-receipts.js";
import { waitForDead } from "../../test/helpers/process-wait.js";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { createDeferredCore } from "../shared/deferred.js";
import { deleteTestEnvValue } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it.skipIf(process.platform === "win32")(
  "runs a watched exit after a concurrent Run Now settles through the Gateway",
  { timeout: 120_000 },
  async ({ signal }) => {
    await withOpenClawTestState(
      kernelGatewayTestStateOptions("cron-exit-concurrent-run"),
      async (state) => {
        const receipts = await openFixtureReceiptChannel();
        console.info("cron-exit-proof: receipt-opened");
        const firstEntered = createDeferredCore();
        const releaseFirst = createDeferredCore();
        const finished = createDeferredCore();
        const outcomes: Record<string, unknown>[] = [];
        const requests: string[] = [];
        let jobId = "";
        let firstReplied = false;
        const fixture = createChatFixture("cron-exit-concurrent-run", {
          configure: (config) => {
            deleteTestEnvValue("OPENCLAW_SKIP_CRON");
            return {
              ...config,
              agents: { ...config.agents, entries: { main: {} } },
              plugins: { slots: { memory: "none" } },
              tools: { profile: "coding", codeMode: false, toolSearch: false },
              cron: { enabled: true, triggers: { enabled: false } },
            };
          },
          onEvent: ({ event, payload }) => {
            const value = asOptionalRecord(payload);
            if (event === "cron" && value?.action === "finished" && value.jobId === jobId) {
              outcomes.push(value);
              if (outcomes.length === 2) {
                finished.resolve();
              }
            }
          },
          respond: async (body, _sessionId, response) => {
            if (!body.includes("CRON_EXIT_CONCURRENT_PAYLOAD")) {
              return "ok";
            }
            requests.push(body);
            if (requests.length === 1) {
              firstEntered.resolve();
              const disconnected = createDeferredCore();
              response.once("close", () => disconnected.resolve());
              await Promise.race([releaseFirst.promise, disconnected.promise]);
              firstReplied = true;
            } else {
              expect(firstReplied).toBe(true);
            }
            return response.destroyed ? undefined : "CRON_EXIT_CONCURRENT_DONE";
          },
        });
        await runQaGatewayFixture(
          async () => {
            const pidPath = state.path("watched.pid");
            const commandPath = await state.writeText(
              "watched.mjs",
              `${fixtureReceiptClientSource(receipts.endpoint)}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
sendReceipt("watch", "ready");
await awaitRelease("watch", "exit");
process.exit(0);
`,
            );
            console.info("cron-exit-proof: fixture-starting");
            await fixture.start();
            expect(await fixture.client.request("cron.status", {})).toMatchObject({
              enabled: true,
            });
            console.info("cron-exit-proof: fixture-started-cron-enabled");
            const job = await fixture.client.request<{ id: string }>("cron.add", {
              name: "Concurrent watched exit",
              agentId: "main",
              deleteAfterRun: false,
              schedule: {
                kind: "on-exit",
                command: `${quoteCliArg(process.execPath)} ${quoteCliArg(commandPath)}`,
              },
              sessionTarget: "isolated",
              wakeMode: "now",
              payload: {
                kind: "agentTurn",
                message: "CRON_EXIT_CONCURRENT_PAYLOAD",
                toolsAllow: [],
              },
              delivery: { mode: "none" },
            });
            jobId = job.id;
            await withinTest(receipts.waitFor("watch", "ready"), signal);
            console.info("cron-exit-proof: watch-ready");
            expect(
              await fixture.client.request("cron.run", { id: jobId, mode: "force" }),
            ).toMatchObject({ enqueued: true });
            await withinTest(firstEntered.promise, signal);
            console.info("cron-exit-proof: first-http-held");
            receipts.release("watch", "exit");
            await waitForDead(Number(await readFile(pidPath, "utf8")), signal);
            console.info("cron-exit-proof: child-dead");
            expect(outcomes).toEqual([]);
            expect(requests).toHaveLength(1);
            releaseFirst.resolve();
            await withinTest(finished.promise, signal);
            const history = await fixture.client.request<{
              entries: Array<{ status: string; runAtMs: number; durationMs: number }>;
            }>("cron.runs", { id: jobId, limit: 10 });
            expect(history.entries).toHaveLength(2);
            expect(history.entries.map((run) => run.status)).toEqual(["ok", "ok"]);
            const [first, second] = history.entries.toSorted((a, b) => a.runAtMs - b.runAtMs);
            expect(second!.runAtMs).toBeGreaterThanOrEqual(first!.runAtMs + first!.durationMs);
            expect(requests).toHaveLength(2);
            expect(requests[1]).toContain("Watched command finished.");
            expect(requests[1]).toContain("Exit code: 0");
            expect(await fixture.client.request("cron.get", { id: jobId })).toMatchObject({
              enabled: false,
              state: { oneShotEnded: true },
            });
            expect(fixture.errors).toEqual([]);
          },
          async () => {
            releaseFirst.resolve();
            try {
              receipts.release("watch", "exit");
            } finally {
              await fixture.close();
            }
          },
          () => receipts.close(),
        );
      },
    );
    console.info("cron-exit-proof: complete");
  },
);
