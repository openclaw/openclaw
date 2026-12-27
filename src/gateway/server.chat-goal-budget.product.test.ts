import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { withinTest } from "../../test/helpers/promise.js";
import { createSessionGoal } from "../config/sessions/goals.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeProvider,
  listenProvider,
  writeToolCall,
} from "./gateway-provider-fixture.test-support.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "continues a moved Goal until settled usage crosses the cap at fixed context",
  {
    timeout: 120_000,
  },
  async ({ signal }) => {
    await using cleanup = new AsyncDisposableStack();
    const state = await createProductState("goal-settled-budget");
    cleanup.defer(() => state.cleanup());
    const started = createDeferredCore();
    const release = createDeferredCore();
    const receivedThird = createDeferredCore();
    const errors: unknown[] = [];
    const samples: Array<number | undefined> = [];
    const objective = "Index the public-domain poems";
    const poemFile = path.join(state.workspaceDir, "poems.txt");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(poemFile, "A synthetic poem for the Goal budget regression.\n");
    let needsRead = true;
    let moved = false;
    const storePath = state.path("agent", "openclaw-agent.sqlite");
    const scope = { storePath, sessionKey: "" };
    const provider = productProvider(errors, async (text, response) => {
      if (text.includes("conversationLabelSource")) {
        writeOpenAiResponsesText(response, {
          text: "Poem index",
          messageId: randomUUID(),
          responseId: randomUUID(),
        });
        return;
      }
      expect(text).toContain(objective);
      if (needsRead) {
        samples.push(loadSessionEntry(scope)?.goal?.tokensUsed);
        if (samples.length > 3) {
          response.writeHead(400).end("An extra turn exceeded the Goal budget");
          return;
        }
        needsRead = false;
        writeToolCall(response, "read", { path: poemFile }, 100, 50);
        return;
      }
      if (!moved) {
        started.resolve();
        await release.promise;
        moved = true;
        writeToolCall(response, "read", { path: poemFile, limit: 1 }, 100, 50);
        return;
      }
      needsRead = true;
      writeOpenAiResponsesText(response, {
        text: "There are more poems to index.",
        messageId: randomUUID(),
        responseId: randomUUID(),
        usage:
          samples.length === 1
            ? { input_tokens: 39_800, output_tokens: 4_900, total_tokens: 44_700 }
            : { input_tokens: 39_900, output_tokens: 4_950, total_tokens: 44_850 },
      });
      if (samples.length === 3) {
        receivedThird.resolve();
      }
    });
    cleanup.defer(() => closeProvider(provider));
    const model = buildMockOpenAiResponsesProvider(await listenProvider(provider), "goal-budget");
    const { defaults, models } = productModelConfig(state.workspaceDir, model);
    const gateway = await startGatewayWithClient({
      cfg: {
        agents: { defaults },
        models,
        session: { store: storePath },
        messages: { queue: { mode: "followup", debounceMsByChannel: { webchat: 0 } } },
      },
      configPath: state.configPath,
      token: "synthetic-goal-budget",
    });
    cleanup.defer(async () => {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "Goal budget proof complete" });
    });
    await gateway.server.startupSettled;
    const { key } = await gateway.client.request<{ key: string }>("sessions.create", {
      agentId: "main",
    });
    scope.sessionKey = key;
    await createSessionGoal({ ...scope, objective, tokenBudget: 100_000 });
    const { runId } = await gateway.client.request<{ runId: string }>("chat.send", {
      sessionKey: key,
      message: objective,
      idempotencyKey: randomUUID(),
    });
    await withinTest(started.promise, signal);
    try {
      const result = await gateway.client.request("chat.background", {
        sessionKey: key,
        sessionId: loadSessionEntry(scope)?.sessionId,
        runId,
      });
      expect(result).toMatchObject({ moved: true });
    } finally {
      release.resolve();
    }
    await withinTest(receivedThird.promise, signal);
    const activeWork = await waitForGatewayActiveWork(30_000);
    expect(
      activeWork.drained,
      JSON.stringify({
        activeWork,
        samples,
        errors: errors.map(String),
        goal: loadSessionEntry(scope)?.goal,
      }),
    ).toBe(true);
    expect(errors).toEqual([]);
    expect(samples).toEqual([0, 45_000, 90_000]);
    const history = await gateway.client.request<{
      messages: { role: string; usage?: { output?: number } }[];
    }>("chat.history", { sessionKey: key });
    expect(
      history.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.usage?.output),
    ).toEqual([50, 50, 4_900, 50, 4_950, 50, 4_950]);
    expect(loadSessionEntry(scope)).toMatchObject({
      totalTokens: 44_850,
      goal: { status: "budget_limited", tokensUsed: 135_000, continuationTurns: 2 },
    });
  },
);
