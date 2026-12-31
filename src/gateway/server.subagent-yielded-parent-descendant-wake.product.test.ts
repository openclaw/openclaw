import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { createSubagentModelConfig } from "./server.subagent-stop-settlement.product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

const ROOT_PROMPT = "Check both partitions through a coordinator and report the combined result.";
const COORDINATOR_TASK = "Coordinator: delegate the alpha and bravo checks, then report both.";
const ALPHA_TASK = "Alpha check: answer with the alpha marker.";
const BRAVO_TASK = "Bravo check: answer with the bravo marker.";
const ALPHA = "ALPHA-RESULT-5d21";
const BRAVO = "BRAVO-RESULT-9c07";
const INTERIM = "Both checks started; waiting for them.";
const FINAL = `COORDINATOR-FINAL: ${ALPHA} ${BRAVO}`;

type ResponsesItem = { type?: unknown; name?: unknown; call_id?: unknown };

function inputItems(body: unknown): ResponsesItem[] {
  const input = (body as { input?: unknown }).input;
  return Array.isArray(input) ? (input as ResponsesItem[]) : [];
}

function calls(body: unknown, name: string): number {
  return inputItems(body).filter((item) => item.type === "function_call" && item.name === name)
    .length;
}

async function startModelServer(rootYields: boolean) {
  const rootInputs: string[] = [];
  let rootAnswered = false;
  const coordinatorWaiting = createDeferred();
  const rootFinal = createDeferred<string>();
  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    const raw = await readRequestText(request);
    const body = JSON.parse(raw) as unknown;
    const reply = (text: string, id: string) =>
      writeOpenAiResponsesText(response, { text, messageId: id, responseId: `${id}_response` });
    if (raw.includes(ROOT_PROMPT)) {
      if (calls(body, "sessions_spawn") === 0) {
        writeToolCall(response, "sessions_spawn", { task: COORDINATOR_TASK, context: "isolated" });
        return;
      }
      if (rootYields && calls(body, "sessions_yield") === 0) {
        writeToolCall(response, "sessions_yield", {});
        return;
      }
      if (!rootYields && !rootAnswered) {
        rootAnswered = true;
        reply("Started the coordinator; I will report its result.", "root_started");
        return;
      }
      rootInputs.push(raw);
      if (raw.includes(FINAL)) {
        rootFinal.resolve(raw);
      }
      reply("NO_REPLY", `root_${rootInputs.length}`);
      return;
    }
    if (raw.includes(COORDINATOR_TASK)) {
      const spawns = calls(body, "sessions_spawn");
      if (spawns < 2) {
        writeToolCall(response, "sessions_spawn", {
          task: spawns === 0 ? ALPHA_TASK : BRAVO_TASK,
          context: "isolated",
        });
        return;
      }
      if (raw.includes(ALPHA) && raw.includes(BRAVO)) {
        reply(FINAL, "coordinator_final");
        return;
      }
      if (!raw.includes(ALPHA) && !raw.includes(BRAVO)) {
        coordinatorWaiting.resolve();
        reply(INTERIM, "coordinator_interim");
        return;
      }
      reply("NO_REPLY", "coordinator_partial");
      return;
    }
    if (raw.includes(ALPHA_TASK)) {
      await coordinatorWaiting.promise;
      reply(ALPHA, "alpha");
      return;
    }
    if (raw.includes(BRAVO_TASK)) {
      await coordinatorWaiting.promise;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 500);
      });
      reply(BRAVO, "bravo");
      return;
    }
    reply("NO_REPLY", "fallback");
  }
  const server = await startOpenAiResponsesModelServer({
    modelId: "descendant-wake",
    bindError: "Expected descendant wake model server address",
    onRequest: async (request, response) => {
      try {
        await handleRequest(request, response);
      } catch (error) {
        response.destroy(error instanceof Error ? error : undefined);
      }
    },
  });
  return {
    url: `${server.baseUrl}/v1`,
    rootInputs,
    rootFinal: rootFinal.promise,
    close: server.close,
  };
}

async function within<T>(promise: Promise<T>, ms: number, describe: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(describe())), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

afterEach(() => resetSubagentRegistryForTests({ persist: false }));

it.each([
  ["yields", true],
  ["answers without yielding", false],
] as const)(
  "delivers a nested subagent's answer written after its workers finish when the parent %s",
  async (_label, rootYields) => {
    const model = await startModelServer(rootYields);
    const state = await createOpenClawTestState({ label: "subagent-descendant-wake" });
    const base = createSubagentModelConfig(state.workspaceDir, {
      baseUrl: model.url,
      modelId: "descendant-wake",
      runtime: true,
    });
    const gateway = await startGatewayWithClient({
      cfg: {
        ...base,
        agents: {
          ...base.agents,
          defaults: {
            ...base.agents?.defaults,
            subagents: { ...base.agents?.defaults?.subagents, maxSpawnDepth: 2 },
          },
        },
        gateway: { controlUi: { enabled: false } },
      },
      configPath: state.configPath,
      token: "descendant-wake-token",
    });
    try {
      await gateway.server.startupSettled;
      await gateway.client.request("chat.send", {
        sessionKey: "main",
        message: ROOT_PROMPT,
        idempotencyKey: `descendant-wake-${randomUUID()}`,
        deliver: false,
      });
      const delivered = await within(
        model.rootFinal,
        30_000,
        () =>
          `root never received the coordinator's final answer; root inputs carried the interim reply: ${model.rootInputs.some((input) => input.includes(INTERIM))}`,
      );
      expect(delivered).toContain(FINAL);
      expect(model.rootInputs.filter((input) => input.includes(INTERIM))).toEqual([]);
    } finally {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "descendant wake proof complete" });
      await model.close();
      await state.cleanup();
    }
  },
);
