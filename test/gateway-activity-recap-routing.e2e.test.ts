import fs from "node:fs";
import { text } from "node:stream/consumers";
import { expect, it, vi } from "vitest";
import {
  completionModelDefinition,
  completionChunk,
  startCompletionServer,
} from "../src/agents/simple-completion.test-support.js";
import { disconnectGatewayClient } from "../src/gateway/test-helpers.e2e.js";
import { createColdPluginFixture } from "../src/plugins/test-helpers/cold-plugin-fixtures.js";
import { createSyncSuiteTempRootTracker } from "../src/plugins/test-helpers/fs-fixtures.js";
import { connectProofClient } from "./helpers/gateway-integration-fixtures.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";

it(
  "sends automatic Side chat answers and archive recaps only to the session provider",
  { timeout: 180_000 },
  async () => {
    const marker = "The synthetic telescope inspection is complete.";
    const key = "agent:main:recap-routing";
    const roots = createSyncSuiteTempRootTracker("recap-route");
    const counts = { primary: 0, pinned: 0 };
    const sideRequests = { primary: 0, pinned: 0 };
    const question = "What did the telescope inspect?";
    const models = ["chat", "small"].map((id) =>
      completionModelDefinition({ id, contextWindow: 32_768 }),
    );
    const stub = (provider: keyof typeof counts) =>
      startCompletionServer((req, res) => {
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: models.map(({ id }) => ({ id, object: "model" })) }));
          return;
        }
        void text(req)
          .then((body) => {
            if (body.includes("previousRecap") && body.includes(marker)) {
              counts[provider]++;
            }
            if (body.includes(question) && body.includes(marker)) {
              sideRequests[provider]++;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(completionChunk("Telescope checked.", "small"));
          })
          .catch(() => res.destroy());
      });
    await using primary = await stub("primary");
    await using pinned = await stub("pinned");
    const providers = Object.fromEntries(
      Object.entries({ primary, pinned }).map(([id, server]) => [
        id,
        {
          api: "openai-completions" as const,
          baseUrl: server.baseUrl,
          apiKey: "fixture-key",
          request: { allowPrivateNetwork: true },
          models,
        },
      ]),
    );
    const fixture = createColdPluginFixture({
      rootDir: roots.makeTempDir(),
      providerId: "primary",
      manifest: {
        providers: Object.keys(providers),
        modelCatalog: {
          providers: Object.fromEntries(
            Object.keys(providers).map((id) => [
              id,
              {
                baseUrl: providers[id]!.baseUrl,
                api: "openai-completions",
                defaultUtilityModel: "small",
                models,
              },
            ]),
          ),
        },
      },
    });
    fs.writeFileSync(
      fixture.runtimeSource,
      'module.exports = {id:"cold-control-plane", register(api) { for (const id of ["primary","pinned"]) api.registerProvider({id,label:id,auth:[]}); }};',
    );
    const instance = await createOpenClawTestInstance({
      name: "activity-recap-routing",
      config: {
        agents: { defaults: { model: "primary/chat", skipBootstrap: true } },
        models: { mode: "replace", providers },
        plugins: {
          load: { paths: [fixture.rootDir] },
          entries: { [fixture.pluginId]: { enabled: true } },
          slots: { memory: "none" },
        },
      },
      env: { OPENCLAW_SKIP_PROVIDERS: undefined, OPENCLAW_TEST_MINIMAL_GATEWAY: undefined },
    });
    try {
      await instance.startGateway();
      const client = await connectProofClient(instance, {
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write"],
      });
      try {
        const created = await client.request<{
          sessionId: string;
          entry: { providerOverride?: string };
        }>("sessions.create", {
          key,
          agentId: "main",
          displayName: "Telescope",
          model: "pinned/chat",
        });
        expect(created.entry.providerOverride).toBe("pinned");
        const run = await client.request<{ runId: string }>("chat.send", {
          sessionKey: key,
          message: marker,
          idempotencyKey: "recap-routing-context",
        });
        expect(
          await client.request("agent.wait", { runId: run.runId, timeoutMs: 30_000 }),
        ).toMatchObject({ status: "ok" });
        const state = await client.request("sessions.companion.state", { sessionKey: key });
        const answer = await client.request("sessions.companion.ask", {
          sessionKey: key,
          question,
        });
        expect(answer).toMatchObject({ answer: "Telescope checked." });
        expect(sideRequests).toEqual({ primary: 0, pinned: 1 });
        expect(state).toMatchObject({ defaultModel: "pinned/chat" });
        await client.request("sessions.patch", {
          key,
          expectedSessionId: created.sessionId,
          archived: true,
        });
        await vi.waitFor(
          async () => {
            const row = await client.request<{ session: { activitySummary?: { text?: string } } }>(
              "sessions.describe",
              { key },
            );
            expect(row.session.activitySummary?.text).toBe("Telescope checked.");
          },
          { timeout: 30_000, interval: 500 },
        );
        expect(counts).toEqual({ primary: 0, pinned: 1 });
      } finally {
        await disconnectGatewayClient(client);
      }
    } finally {
      await instance.cleanup();
      roots.cleanup();
    }
  },
);
