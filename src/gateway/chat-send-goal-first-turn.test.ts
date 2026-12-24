import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import {
  closeHttpServer,
  readRequestText,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it("starts goals in new, completed-turn, and interrupted sessions without losing history", async ({
  signal,
}) => {
  const state = await createOpenClawTestState(
    kernelGatewayTestStateOptions("chat-send-goal-first-turn"),
  );
  const providerStarted = createDeferred();
  const requests: string[] = [];
  const endpoint = createServer((request, response) => {
    void (async () => {
      requests.push(await readRequestText(request));
      if (requests.length === 1) {
        providerStarted.resolve();
        return;
      }
      writeOpenAiResponsesText(response, {
        text: "ok",
        messageId: `msg_${randomUUID()}`,
        responseId: `resp_${randomUUID()}`,
      });
    })().catch((error: unknown) => response.destroy(error as Error));
  });
  const claim = await acquireTestPortBlock({ offsets: [0] });
  try {
    await new Promise<void>((resolve) => {
      endpoint.listen(claim.port, "127.0.0.1", resolve);
    });
    const address = endpoint.address();
    if (!address || typeof address === "string") {
      throw new Error("model endpoint has no port");
    }
    const model = buildMockOpenAiResponsesProvider(
      `http://127.0.0.1:${address.port}/v1`,
      "goal-first-turn",
    );
    const token = "chat-send-goal-first-turn-token";
    const cfg = {
      gateway: {
        mode: "local",
        auth: { mode: "token", token },
        controlUi: { enabled: false },
        reload: { mode: "off" },
      },
      agents: {
        defaults: {
          workspace: state.workspaceDir,
          skipBootstrap: true,
          model: { primary: model.modelRef, fallbacks: [] },
          models: {
            [model.modelRef]: {
              params: { transport: "sse", openaiWsWarmup: false },
            },
          },
        },
      },
      models: {
        mode: "replace",
        catalogRefresh: { enabled: false },
        providers: { [model.providerId]: { ...model.config, agentRuntime: { id: "openclaw" } } },
      },
      hooks: { enabled: false },
      plugins: { enabled: false },
    } satisfies OpenClawConfig;
    await state.writeConfig(cfg);
    const { client, server } = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
    });
    const goals: Array<{ sessionKey: string; goalId: string }> = [];
    const settleChat = async (sessionKey: string) => {
      const session = await loadSessionEntryAsync(sessionKey);
      await captureSessionControllerSettlement({
        scope: session.storePath,
        identities: [sessionKey, session.entry!.sessionId],
      });
      return loadSessionEntryAsync(sessionKey);
    };
    const startGoal = async (sessionKey: string) => {
      const accepted = await client.request<{ runId: string; status: string }>("chat.send", {
        sessionKey,
        message: "Reply with ok.",
        deliver: false,
        idempotencyKey: randomUUID(),
        intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
      });
      expect(accepted.status).toBe("started");
      const completion = await client.request<{ status: string }>(
        "agent.wait",
        { runId: accepted.runId, timeoutMs: 20_000 },
        { timeoutMs: 25_000 },
      );
      const { session } = await client.request<{ session: Record<string, unknown> }>(
        "sessions.describe",
        { key: sessionKey },
      );
      const goal = session.goal as Record<string, unknown> | undefined;
      if (typeof goal?.id === "string") {
        goals.push({ sessionKey, goalId: goal.id });
      }
      return { turnStatus: completion.status, goal: goal?.status, note: goal?.lastStatusNote };
    };
    try {
      await server.startupSettled;
      const interruptedKey = `agent:main:goal-after-stop-${randomUUID()}`;
      const previousMessage = "Keep the rendering investigation in this conversation.";
      const running = await client.request<{ runId: string }>("chat.send", {
        sessionKey: interruptedKey,
        message: previousMessage,
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      await withinTest(providerStarted.promise, signal);
      await client.request("sessions.abort", { key: interruptedKey, runId: running.runId });
      await client.request(
        "agent.wait",
        { runId: running.runId, timeoutMs: 20_000 },
        { timeoutMs: 25_000 },
      );
      const stopped = await settleChat(interruptedKey);
      expect(stopped.entry?.abortedLastRun).toBe(true);
      await expect(startGoal(interruptedKey)).resolves.toMatchObject({
        turnStatus: "ok",
        goal: "active",
      });
      expect((await loadSessionEntryAsync(interruptedKey)).entry?.sessionId).toBe(
        stopped.entry?.sessionId,
      );
      expect(requests[1]).toContain(previousMessage);
      expect(requests[1]).toContain("Reply with ok.");

      const afterTurn = `agent:main:goal-after-turn-${randomUUID()}`;
      await sendChatAndWait(client, afterTurn, "Say ok.");
      await settleChat(afterTurn);
      const expected = await startGoal(afterTurn);
      expect(expected).toMatchObject({ turnStatus: "ok", goal: "active" });

      await expect(startGoal(`agent:main:goal-first-turn-${randomUUID()}`)).resolves.toEqual(
        expected,
      );
    } finally {
      for (const { sessionKey, goalId } of goals) {
        await client.request("sessions.goal.clear", {
          sessionKey,
          goalId,
          operationId: randomUUID(),
          issuedAtMs: Date.now(),
        });
        await client.request("sessions.abort", { key: sessionKey, clearQueued: true });
      }
      await disconnectGatewayClient(client);
      await server.close({ reason: "goal first turn test complete" });
    }
  } finally {
    endpoint.closeAllConnections();
    if (endpoint.listening) {
      await closeHttpServer(endpoint);
    }
    await claim.release();
    await state.cleanup();
  }
}, 120_000);
