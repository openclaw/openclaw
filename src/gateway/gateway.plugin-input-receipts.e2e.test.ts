import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { ChatPendingInputsPage } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { createStartupTestState } from "./server-startup.test-support.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { createTrackedProvider } from "./test-helpers.tracked-provider.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it("lets a third-party reader reconcile cancelled queued input without generic Gateway access", async () => {
  await using state = await createStartupTestState("plugin-input-receipts", {
    OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
  });
  const started = createDeferred();
  const release = createDeferred();
  const provider = createTrackedProvider(async (_raw, response) => {
    started.resolve();
    await release.promise;
    if (!response.destroyed) {
      writeOpenAiResponsesText(response, {
        text: "Done",
        messageId: randomUUID(),
        responseId: randomUUID(),
      });
    }
  });
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
  let reader: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
  await runQaGatewayFixture(
    async () => {
      const pluginId = "input-receipt-proof";
      const pluginDir = state.path("plugin");
      await fs.mkdir(pluginDir);
      await fs.writeFile(
        path.join(pluginDir, "package.json"),
        JSON.stringify({
          name: pluginId,
          version: "1.0.0",
          openclaw: { extensions: ["./index.cjs"] },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: pluginId,
          activation: { onStartup: true },
          configSchema: { type: "object" },
        }),
      );
      await fs.writeFile(
        path.join(pluginDir, "index.cjs"),
        [
          'module.exports = { id: "input-receipt-proof", register(api) {',
          'api.registerGatewayMethod("receiptproof.send", async ({ params, respond }) => {',
          "respond(true, await api.runtime.subagent.run({ sessionKey: params.sessionKey, message: params.message, idempotencyKey: params.idempotencyKey, deliver: false }));",
          '}, { scope: "operator.write" });',
          'api.registerGatewayMethod("receiptproof.read", async ({ params, respond }) => {',
          "const result = await api.lifecycle.runInBackgroundContext(async () => {",
          "let gatewayError;",
          'try { await api.runtime.gateway.request("chat.history", params); }',
          "catch (error) { gatewayError = String(error.message); }",
          "return { gatewayError, ...await api.runtime.subagent.getSessionMessages(params) };",
          "}); respond(true, result);",
          '}, { scope: "operator.read" });',
          "} };",
        ].join("\n"),
      );
      const model = buildMockOpenAiResponsesProvider(await provider.listen());
      const token = "input-receipt-proof-token";
      const cfg: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          defaults: {
            workspace: state.workspaceDir,
            skipBootstrap: true,
            model: { primary: model.modelRef },
            models: { [model.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } } },
          },
          entries: { main: {} },
        },
        models: { mode: "replace", providers: { [model.providerId]: model.config } },
        plugins: { allow: [pluginId], load: { paths: [pluginDir] }, slots: { memory: "none" } },
        gateway: { auth: { mode: "token", token } },
      };
      state.applyEnv();
      gateway = await startGatewayWithClient({
        cfg,
        configPath: state.configPath,
        token,
        scopes: ["operator.admin", "operator.read", "operator.write"],
      });
      await gateway.server.startupSettled;
      reader = await connectGatewayClient({
        url: "ws://127.0.0.1:" + gateway.port,
        token,
        scopes: ["operator.read"],
      });
      const { client } = gateway;
      const sessionKey = "agent:main:dashboard:receipt-proof";
      await client.request("sessions.create", { key: sessionKey });
      const active = await client.request<{ runId: string }>("chat.send", {
        sessionKey,
        message: "Hold this turn",
        idempotencyKey: randomUUID(),
      });
      await started.promise;
      const message = "Retry this exact input after cancellation";
      const idempotencyKey = "plugin-queued-" + "x".repeat(300);
      const { runId } = await client.request<{ runId: string }>("receiptproof.send", {
        sessionKey,
        message,
        idempotencyKey,
      });
      expect(runId).toBe(idempotencyKey);
      const params = { sessionKey, inputRunIds: [runId], limit: 1 };
      const readHistory = () =>
        reader!.request<{ pendingInputs: ChatPendingInputsPage }>("chat.history", {
          sessionKey,
          limit: 1,
        });
      const pendingState = async () =>
        (await readHistory()).pendingInputs.items.find((item) =>
          JSON.stringify(item.message).includes(message),
        )?.state;
      await expect.poll(pendingState).toBe("queued");
      type ReadResult = Awaited<ReturnType<PluginRuntime["subagent"]["getSessionMessages"]>> & {
        gatewayError: string;
      };
      await client.request("chat.abort", { sessionKey, runId });
      await expect.poll(pendingState).toBe("cancelled");
      const cancelled = await reader.request<ReadResult>("receiptproof.read", params);
      expect(cancelled.gatewayError).toContain(
        "Gateway requests are only available to bundled or trusted official plugins",
      );
      expect(JSON.stringify(cancelled.messages)).not.toContain(message);
      const legacy = await reader.request<ReadResult>("receiptproof.read", {
        sessionKey,
        limit: 1,
      });
      expect(legacy).not.toHaveProperty("inputReceipts");
      expect(legacy.messages).toEqual(cancelled.messages);
      expect(cancelled.inputReceipts).toEqual([{ runId, state: "pending", cancelled: true }]);
      const consumed = await reader.request<ReadResult>("receiptproof.read", {
        sessionKey,
        inputRunIds: [active.runId],
        limit: 1,
      });
      expect(consumed.inputReceipts).toEqual([
        { runId: active.runId, state: "consumed", consumedByEventId: expect.any(String) },
      ]);
      const otherKey = "agent:main:dashboard:other-receipt-proof";
      await client.request("sessions.create", { key: otherKey });
      expect(
        (await reader.request<ReadResult>("receiptproof.read", { ...params, sessionKey: otherKey }))
          .inputReceipts,
      ).toEqual([]);
      for (const inputRunIds of [
        [],
        [runId, runId],
        [""],
        Array.from({ length: 51 }, (_, index) => String(index)),
      ]) {
        await expect(
          reader.request("receiptproof.read", { sessionKey, inputRunIds }),
        ).rejects.toThrow("invalid sessions.get params");
      }
      const retried = await client.request<{ runId: string }>("receiptproof.send", {
        sessionKey,
        message,
      });
      expect(retried.runId).not.toBe(runId);
      await expect
        .poll(
          async () =>
            (
              await reader!.request<ReadResult>("receiptproof.read", {
                sessionKey,
                inputRunIds: [retried.runId],
                limit: 1,
              })
            ).inputReceipts,
        )
        .toEqual([{ runId: retried.runId, state: "pending" }]);
      await client.request("chat.abort", { sessionKey });
    },
    () => {
      release.resolve();
    },
    () => reader && disconnectGatewayClient(reader),
    () => gateway && disconnectGatewayClient(gateway.client),
    () => gateway?.server.close({ reason: "input receipt proof complete" }),
    () => provider.close(),
  );
}, 120_000);
