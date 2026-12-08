import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { observeCronJobCommits } from "../../test/helpers/cron/runtime-mutation.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import type { CronRunLogEntry } from "../cron/run-log-types.js";
import type { CronJob } from "../cron/types.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "clears a waiting scheduled occurrence on whole-session Stop without disabling its job",
  {
    timeout: 90_000,
  },
  async ({ signal }) => {
    const state = await createProductState("cron-session-stop");
    vi.stubEnv("OPENCLAW_SKIP_CRON", undefined);
    const entered = createDeferred();
    const release = createDeferred();
    const errors: unknown[] = [];
    let requests = 0;
    const providerServer = productProvider(errors, async (_body, response) => {
      requests += 1;
      if (requests === 1) {
        response.once("close", () => release.resolve());
        entered.resolve();
        await release.promise;
      }
      if (!response.destroyed) {
        writeOpenAiResponsesText(response, {
          text: "Hello.",
          messageId: randomUUID(),
          responseId: randomUUID(),
        });
      }
    });
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    let stopObserving: (() => void) | undefined;
    try {
      const provider = buildMockOpenAiResponsesProvider(
        await listenProvider(providerServer),
        "cron-stop",
      );
      const model = productModelConfig(state.workspaceDir, provider);
      gateway = await startGatewayWithClient({
        cfg: {
          agents: { defaults: model.defaults },
          models: model.models,
          plugins: { enabled: false, slots: { memory: "none" } },
          tools: { profile: "minimal" },
        },
        configPath: state.configPath,
        token: randomUUID(),
        scopes: ["operator.admin"],
      });
      await gateway.server.startupSettled;
      const { client } = gateway;
      const sessionKey = "agent:main:main";
      await client.request("chat.send", {
        sessionKey,
        message: "Hold for Stop.",
        idempotencyKey: randomUUID(),
      });
      await withinTest(entered.promise, signal);

      const everyMs = 8_000;
      const job = await client.request<CronJob>("cron.add", {
        name: "Scheduled hello",
        agentId: "main",
        schedule: { kind: "every", everyMs },
        sessionTarget: `session:${sessionKey}`,
        payload: { kind: "agentTurn", message: "Say hello without tools." },
        delivery: { mode: "none" },
      });
      const waiting = createDeferred();
      stopObserving = observeCronJobCommits(job.id, (runtime) => {
        if (runtime.queuedAtMs !== undefined && runtime.runningAtMs === undefined) {
          waiting.resolve();
        }
      });
      await withinTest(waiting.promise, signal);
      expect(requests).toBe(1);
      await expect(
        client.request("sessions.abort", { key: sessionKey, clearQueued: true }),
      ).resolves.toMatchObject({ ok: true, status: "aborted" });

      const readRuns = async () =>
        (
          await client.request<{ entries: CronRunLogEntry[] }>("cron.runs", {
            id: job.id,
            limit: 10,
          })
        ).entries;
      await expect
        .poll(async () => (await readRuns()).length, { timeout: 15_000 })
        .toBeGreaterThan(0);
      expect((await readRuns()).at(-1)?.status).toBe("skipped");
      expect(requests).toBe(1);
      await expect
        .poll(async () => (await readRuns()).map((entry) => entry.status), {
          timeout: 15_000,
        })
        .toEqual(["ok", "skipped"]);
      expect(requests).toBe(2);
      expect(errors).toEqual([]);
    } finally {
      release.resolve();
      stopObserving?.();
      try {
        if (gateway) {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "cron session Stop proof complete" });
        }
      } finally {
        await closeProvider(providerServer);
        vi.unstubAllEnvs();
        await state.cleanup();
      }
    }
  },
);
