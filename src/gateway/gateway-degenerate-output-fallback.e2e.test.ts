import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesItem } from "../../test/helpers/openai-responses-item.test-support.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { resetGatewayTestState } from "./gateway.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

const TURN_TIMEOUT_MS = 90_000;
const GATEWAY_STARTUP_TIMEOUT_MS = 180_000;
const PRIMARY = "runaway-primary";
const BACKUP = "steady-backup";
const ANSWER = "The note was saved once.";

function writeWhitespaceRunaway(response: ServerResponse, id: string, answer?: string) {
  const message = answer
    ? {
        type: "message",
        id: `msg_${id}`,
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: answer, annotations: [] }],
      }
    : undefined;
  const toolIndex = message ? 1 : 0;
  const item = {
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name: "exec",
    arguments: "",
    status: "in_progress",
  };
  writeOpenAiResponsesSse(response, [
    { type: "response.created", response: { id } },
    ...(message
      ? [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...message, status: "in_progress", content: [] },
          },
          {
            type: "response.output_text.delta",
            item_id: message.id,
            output_index: 0,
            content_index: 0,
            delta: answer,
          },
          { type: "response.output_item.done", output_index: 0, item: message },
        ]
      : []),
    { type: "response.output_item.added", output_index: toolIndex, item },
    {
      type: "response.function_call_arguments.delta",
      output_index: toolIndex,
      item_id: item.id,
      delta: `{"command": "${" ".repeat(2_048)}`,
    },
  ]);
}

async function startSuite() {
  const signal = AbortSignal.timeout(GATEWAY_STARTUP_TIMEOUT_MS);
  const state = await createOpenClawTestState({
    label: "degenerate-output-fallback",
    env: createAuthorityGatewayTestEnv(),
  });
  const effects = path.join(state.workspaceDir, "effects.txt");
  const chatEvents: unknown[] = [];
  const requests: Array<{ model: string; body: string }> = [];
  let answerBeforeSecondRunaway = false;
  const { listener, claim, releaseListener } = await reserveTestPortListener({
    offsets: [0],
    signal,
    createListener: () =>
      createServer((request, response) => {
        void (async () => {
          const body = await readRequestText(request);
          const { model, tools } = JSON.parse(body) as { model: string; tools?: unknown[] };
          if (!tools?.length) {
            writeOpenAiResponsesText(response, {
              text: "Saved note",
              messageId: "title",
              responseId: "response-title",
            });
            return;
          }
          requests.push({ model, body });
          if (requests.length === 1) {
            writeOpenAiResponsesItem(response, "response-tool", {
              type: "function_call",
              id: "fc_effect",
              call_id: "call_effect",
              name: "exec",
              arguments: JSON.stringify({ command: `echo ran >> ${effects}`, yieldMs: 60_000 }),
            });
          } else if (model === BACKUP) {
            writeOpenAiResponsesText(response, {
              text: ANSWER,
              messageId: "answer",
              responseId: "response-answer",
            });
          } else {
            writeWhitespaceRunaway(
              response,
              `response-runaway-${requests.length}`,
              answerBeforeSecondRunaway && requests.length === 3 ? ANSWER : undefined,
            );
          }
        })().catch((error: unknown) => response.destroy(error as Error));
      }),
  });
  const baseUrl = `http://127.0.0.1:${claim.port}/v1`;
  const provider = (id: string) => ({
    ...buildMockOpenAiResponsesProvider(baseUrl, id).config,
    remote: true,
    agentRuntime: { id: "openclaw" },
    request: { allowPrivateNetwork: true },
  });
  const params = { params: { transport: "sse", openaiWsWarmup: false } } as const;
  const primaryRef = `${PRIMARY}/${PRIMARY}`;
  const backupRef = `${BACKUP}/${BACKUP}`;
  const token = randomUUID();
  const cfg = {
    gateway: { mode: "local", auth: { mode: "token", token } },
    agents: {
      ownership: "explicit",
      entries: {
        main: {},
        solo: { workspace: state.workspaceDir, model: { primary: primaryRef, fallbacks: [] } },
      },
      defaults: {
        workspace: state.workspaceDir,
        skipBootstrap: true,
        utilityModel: "",
        model: { primary: primaryRef, fallbacks: [backupRef] },
        models: { [primaryRef]: params, [backupRef]: params },
      },
    },
    models: {
      mode: "replace",
      catalogRefresh: { enabled: false },
      providers: { [PRIMARY]: provider(PRIMARY), [BACKUP]: provider(BACKUP) },
    },
    tools: {
      allow: ["exec"],
      codeMode: false,
      toolSearch: false,
      exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: false },
    },
    plugins: { enabled: false, slots: { memory: "none" } },
    cron: { enabled: false },
    update: { checkOnStart: false },
  } satisfies OpenClawConfig;
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
  const close = async () => {
    try {
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "degenerate output proof complete" });
      }
    } finally {
      listener.closeAllConnections();
      await releaseListener();
      await claim.release();
      resetGatewayTestState();
      await state.cleanup();
    }
  };
  try {
    gateway = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
      onEvent: (event) => {
        if (event.event === "chat") {
          chatEvents.push(event.payload);
        }
      },
    });
    await gateway.server.startupSettled;
  } catch (error) {
    await close();
    throw error;
  }
  const { client } = gateway;

  return {
    close,
    async run(agentId: "main" | "solo", options: { answerBeforeSecondRunaway?: boolean } = {}) {
      answerBeforeSecondRunaway = options.answerBeforeSecondRunaway ?? false;
      requests.length = 0;
      chatEvents.length = 0;
      await rm(effects, { force: true });
      const sessionKey = `agent:${agentId}:degenerate-output-${randomUUID()}`;
      const accepted = await client.request<{ runId: string }>("chat.send", {
        sessionKey,
        message: "Save the note, then tell me when it is done.",
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      const completed = await client.request<{ status: string }>(
        "agent.wait",
        { runId: accepted.runId, timeoutMs: TURN_TIMEOUT_MS },
        { timeoutMs: TURN_TIMEOUT_MS + 5_000 },
      );
      const history = await client.request<{ messages: unknown[] }>("chat.history", {
        sessionKey,
      });
      return {
        status: completed.status,
        shown: JSON.stringify([chatEvents, history.messages]),
        models: requests.map((request) => request.model),
        lastBody: requests.at(-1)?.body ?? "",
        effects: (await readFile(effects, "utf8")).trim().split("\n"),
      };
    },
  };
}

let suite: Awaited<ReturnType<typeof startSuite>> | undefined;

beforeAll(async () => {
  suite = await startSuite();
}, GATEWAY_STARTUP_TIMEOUT_MS);

afterAll(async () => {
  await suite?.close();
});

async function runTurn(
  agentId: "main" | "solo",
  options?: { answerBeforeSecondRunaway?: boolean },
) {
  if (!suite) {
    throw new Error("Gateway has not started");
  }
  return await suite.run(agentId, options);
}

it(
  "finishes the reply on the backup after two whitespace runaways",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async () => {
    const outcome = await runTurn("main");
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([PRIMARY, PRIMARY, PRIMARY, BACKUP]);
    expect(outcome.lastBody).toContain("function_call_output");
    expect(outcome.status).toBe("ok");
    expect(outcome.shown).toContain(ANSWER);
  },
);

it(
  "ends the turn after two runaways when no fallback is configured",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async () => {
    const outcome = await runTurn("solo");
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([PRIMARY, PRIMARY, PRIMARY]);
    expect(outcome.shown).not.toContain(ANSWER);
  },
);

it(
  "keeps an answer written before the second runaway and does not ask the backup",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async () => {
    const outcome = await runTurn("main", { answerBeforeSecondRunaway: true });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([PRIMARY, PRIMARY, PRIMARY]);
    expect(outcome.shown).toContain(ANSWER);
  },
);
