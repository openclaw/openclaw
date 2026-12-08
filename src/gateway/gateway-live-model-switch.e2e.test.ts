import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createTrackedProvider } from "./test-helpers.tracked-provider.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it.each(["equivalent runtime", "new auth pin"] as const)(
  "handles a replay-safe sessions.patch with %s",
  { timeout: 90_000 },
  async (selection) => {
    const home = await createOpenClawTestState({
      label: "live-model-switch",
      env: {
        OPENCLAW_SKIP_CHANNELS: "1",
        OPENCLAW_SKIP_CRON: "1",
        OPENCLAW_SKIP_GMAIL_WATCHER: "1",
        OPENCLAW_SKIP_CANVAS_HOST: "1",
        OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
        OPENCLAW_SKIP_PROVIDERS: "1",
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      },
    });
    const arrived = createDeferred();
    const release = createDeferred();
    const seen: Array<string | undefined> = [];
    const provider = createTrackedProvider(async (_raw, response, request) => {
      if (request.method !== "POST" || request.url !== "/v1/responses") {
        response.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
        return;
      }
      seen.push(request.headers.authorization);
      if (seen.length === 1) {
        arrived.resolve();
        await release.promise;
        // No reply or tool output has escaped; attempt recovery can replay the turn.
        response.writeHead(401, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: { message: "Synthetic rejected key", type: "authentication_error" },
          }),
        );
        return;
      }
      writeOpenAiResponsesText(response, {
        text: "Recovered fixture turn.",
        messageId: "msg_recovered",
        responseId: "resp_recovered",
      });
    });
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const model = buildMockOpenAiResponsesProvider(
        await provider.listen(),
        "live-selection-fixture",
      );
      const token = randomUUID();
      const sessionKey = "agent:main:live-model-switch";
      const first = `${model.providerId}:first`;
      const automatic = `${model.providerId}:automatic`;
      const pinned = `${model.providerId}:pinned`;
      await home.writeAuthProfiles({
        version: 1,
        profiles: Object.fromEntries(
          [first, automatic, pinned].map((id) => [
            id,
            {
              type: "api_key",
              provider: model.providerId,
              key: id,
            },
          ]),
        ),
      });
      gateway = await startGatewayWithClient({
        cfg: {
          gateway: { auth: { mode: "token", token } },
          agents: {
            defaults: {
              workspace: home.workspaceDir,
              skipBootstrap: true,
              model: { primary: model.modelRef, fallbacks: [] },
              models: { [model.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } } },
            },
          },
          auth: { order: { [model.providerId]: [first, automatic, pinned] } },
          models: {
            mode: "replace",
            providers: {
              [model.providerId]: {
                ...model.config,
                apiKey: undefined,
                request: { allowPrivateNetwork: true },
              },
            },
          },
          tools: { profile: "minimal" },
        },
        configPath: home.configPath,
        token,
        clientDisplayName: "live-model-switch-test",
      });
      const { client } = gateway;
      const { runId } = await client.request<{ runId: string }>("chat.send", {
        sessionKey,
        message: "Answer this fixture prompt.",
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      const done = client.request<{ status: string }>("agent.wait", { runId, timeoutMs: 30_000 });
      await awaitGateBeforeSettlement(
        arrived.promise,
        done,
        "Turn settled before reaching the provider",
      );
      const patch =
        selection === "equivalent runtime"
          ? { model: model.modelRef, agentRuntime: "openclaw" }
          : { model: `${model.modelRef}@${pinned}` };
      await expect(
        client.request("sessions.patch", { key: sessionKey, ...patch }),
      ).resolves.toMatchObject({
        ok: true,
        entry: { liveModelSwitchPending: true },
      });
      release.resolve();
      await expect(done).resolves.toMatchObject({ status: "ok" });
      expect(seen).toEqual([
        "Bearer " + first,
        "Bearer " + (selection === "equivalent runtime" ? automatic : pinned),
      ]);
    } finally {
      release.resolve();
      try {
        if (gateway) {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "live model switch proof complete" });
        }
      } finally {
        await provider.close();
        await home.cleanup();
      }
    }
  },
);
