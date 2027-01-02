import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  assertStableProviderPrefix,
  snapshotProviderPrefix,
} from "../../scripts/e2e/lib/anthropic-cache/prefix-stability.mts";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { onAgentAuditEvent, onAgentEvent, type AgentEventPayload } from "../infra/agent-events.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";

const childResponse = createDeferred();
const spawnPrompt = "Start the cache-prefix child.";
const childTask = "Return the child cache-prefix result.";
const childReply = "Child verification completed.";
const fallbackPrompt = "Continue after deactivating the primary model.";
const codeModel = "surface-alt";
let spawnSessionId: string | undefined;
let providerScope: { baseUrl: string; modelId: string };
const fixture = createChatFixture("prompt-cache", {
  async respond(body, sessionId, response) {
    // The marker stays in the transcript, so subsequent attempts also hit the fallback.
    if (
      body.includes(fallbackPrompt) &&
      (JSON.parse(body) as { model: string }).model === providerScope.modelId
    ) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "model_not_found",
            message: "The model has been deactivated.",
          },
        }),
      );
      return undefined;
    }
    if (!spawnSessionId && body.includes(spawnPrompt)) {
      expect(sessionId).toBeTruthy();
      spawnSessionId = sessionId;
      writeToolCall(
        response,
        "sessions_spawn",
        {
          task: childTask,
          agentId: "main",
          context: "isolated",
          completionTarget: "parent",
        },
        1,
        1,
      );
      return undefined;
    }
    const isChild = body.includes(childTask) && sessionId !== spawnSessionId;
    if (isChild) {
      await childResponse.promise;
    }
    return isChild ? childReply : "Fixture reply complete.";
  },
  configure(config, model) {
    providerScope = { baseUrl: model.config.baseUrl, modelId: model.modelId };
    const modelRef = `openai/${model.modelId}`;
    model.config.models[0].compat = {
      supportsPromptCacheKey: true,
      supportsStore: false,
      sendSessionIdHeader: true,
    };
    model.config.models.push({ ...model.config.models[0], id: codeModel });
    const params = { transport: "sse", openaiWsWarmup: false };
    return {
      ...config,
      agents: {
        defaults: {
          ...config.agents?.defaults,
          utilityModel: "",
          model: { primary: modelRef, fallbacks: [`openai/${codeModel}`] },
          models: {
            [modelRef]: { params, codeMode: false },
            [`openai/${codeModel}`]: { params, codeMode: true },
          },
        },
      },
      models: { mode: "replace", providers: { openai: model.config } },
      tools: { allow: ["exec", "sessions_spawn"], toolSearch: false },
      plugins: {
        allow: ["openai"],
        load: { paths: [path.resolve("extensions/openai")] },
        slots: { memory: "none" },
      },
    };
  },
});
const { requests, sessionIds: requestSessionIds, errors: providerErrors } = fixture;
beforeAll(() => fixture.start(), 90_000);
afterAll(() => fixture.close());

async function waitForRun(runId: string | undefined, timeoutMs = 30_000) {
  const result = await fixture.client.request<{ status: string }>(
    "agent.wait",
    { runId, timeoutMs },
    { timeoutMs: timeoutMs + 5_000 },
  );
  expect(result.status).toBe("ok");
}

it("keeps cache identity through operator, WebChat, completion and restart turns", async ({
  signal,
}) => {
  const sessionKey = `agent:main:cache-prefix-${randomUUID()}`;
  const requestStart = requests.length;
  const initialized = await fixture.client.request<{ runId: string; status: string }>("agent", {
    sessionKey,
    message: "Remember this conversation.",
    deliver: false,
    idempotencyKey: randomUUID(),
  });
  expect(initialized.status).toBe("accepted");
  await waitForRun(initialized.runId, 60_000);
  await fixture.client.request("agents.files.set", {
    agentId: "main",
    name: "AGENTS.md",
    content: "Prefer bullets.\n",
  });
  const initializedRunId = await sendChatAndWait(
    fixture.client,
    sessionKey,
    "Continue in WebChat.",
    60_000,
  );
  const completion = createDeferred();
  const terminalRuns = new Set<string>();
  const observeCompletion = (event: AgentEventPayload) => {
    if (
      event.sessionKey === sessionKey &&
      event.runId !== initializedRunId &&
      event.stream === "lifecycle" &&
      (event.data.phase === "end" || event.data.phase === "error")
    ) {
      terminalRuns.add(event.runId);
      if (terminalRuns.size === 2) {
        completion.resolve();
      }
    }
  };
  const stopObserving = onAgentEvent(observeCompletion);
  const stopObservingPrivate = onAgentAuditEvent(observeCompletion);
  try {
    const parentRunId = await sendChatAndWait(fixture.client, sessionKey, spawnPrompt);
    const outputs = requests.slice(requestStart).flatMap((body) => {
      const payload = JSON.parse(body) as {
        input: Array<{ type?: string; output?: string }>;
      };
      return payload.input.filter((item) => item.type === "function_call_output");
    });
    const spawnResult = JSON.parse(outputs[0]?.output ?? "null") as {
      status?: string;
      runId?: string;
    } | null;
    expect(spawnResult?.status).toBe("accepted");
    childResponse.resolve();
    expect(spawnResult?.runId).toBeTruthy();
    await waitForRun(spawnResult!.runId);
    await withinTest(completion.promise, signal);
    const completionRunId = [...terminalRuns].find((runId) => runId !== parentRunId);
    expect(completionRunId).toBeTruthy();
    await waitForRun(completionRunId);
  } finally {
    childResponse.resolve();
    stopObserving();
    stopObservingPrivate();
  }
  await fixture.restart();
  await sendChatAndWait(fixture.client, sessionKey, "Continue after completion.");
  expect(providerErrors.length).toBe(0);
  expect(
    requests.slice(requestStart).some((body) => {
      const payload = JSON.parse(body) as { previous_response_id?: unknown };
      return payload.previous_response_id !== undefined;
    }),
    "the capturing provider receives full history without stored-response continuation",
  ).toBe(false);
  const parentSessionId = requestSessionIds[requestStart];
  expect(parentSessionId).toBeTruthy();
  const turnRequests = requests
    .slice(requestStart)
    .filter((_body, index) => requestSessionIds[requestStart + index] === parentSessionId);
  expect(turnRequests).toHaveLength(6);
  const { baseUrl, modelId } = providerScope;
  const scope = JSON.stringify(["main", "openai", "openai-responses", baseUrl, modelId, null]);
  const scopedKey = `openclaw-${createHash("sha256").update(scope).digest("hex").slice(0, 32)}`;
  const prefixes = turnRequests.map((body) => {
    const payload = JSON.parse(body) as { prompt_cache_key?: unknown };
    expect(payload.prompt_cache_key).toBe(scopedKey);
    return snapshotProviderPrefix("openai-responses", payload);
  });
  expect(prefixes[4]!.history.join("\n")).toContain(childReply);
  for (let index = 1; index < prefixes.length; index += 1) {
    assertStableProviderPrefix(prefixes[index - 1]!, prefixes[index]!, {
      label: `Gateway chat/completion turn ${index + 1}`,
    });
  }
}, 120_000);

it("switches exec schemas with the selected model on warm fallback", async () => {
  const key = `agent:main:cache-fallback-${randomUUID()}`;
  const start = requests.length;
  for (const message of [
    "Warm this route.",
    "Continue.",
    fallbackPrompt,
    "Continue after fallback.",
  ]) {
    await sendChatAndWait(fixture.client, key, message, 60_000);
  }
  expect(providerErrors).toEqual([]);
  const primary = providerScope.modelId;
  const turns = requests.slice(start).map(
    (body) =>
      JSON.parse(body) as {
        model: string;
        prompt_cache_key: string;
        tools: Array<{ name: string; parameters: { properties: Record<string, unknown> } }>;
      },
  );
  expect(turns.map((t) => t.model)).toEqual([
    primary,
    primary,
    primary,
    codeModel,
    primary,
    codeModel,
  ]);
  const last = new Map<string, ReturnType<typeof snapshotProviderPrefix>>();
  for (const turn of turns) {
    const code = turn.model === codeModel;
    const exec = turn.tools.filter((tool) => tool.name === "exec");
    expect(exec).toHaveLength(1);
    const fields = exec[0]!.parameters.properties;
    expect(fields).toHaveProperty(code ? "code" : "command");
    expect(fields).not.toHaveProperty(code ? "command" : "code");
    const snapshot = snapshotProviderPrefix("openai-responses", turn);
    expect((snapshot.system + snapshot.history[0]).includes("Run JavaScript Code Mode")).toBe(code);
    const previous = last.get(turn.model);
    if (previous) {
      assertStableProviderPrefix(previous, snapshot, { label: turn.model });
    }
    last.set(turn.model, snapshot);
  }
  expect(turns[0]!.prompt_cache_key).toBeTruthy();
  expect(turns[3]!.prompt_cache_key).toBeTruthy();
  expect(turns[0]!.prompt_cache_key).not.toBe(turns[3]!.prompt_cache_key);
}, 120_000);
