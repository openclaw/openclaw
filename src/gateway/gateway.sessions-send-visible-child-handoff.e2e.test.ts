import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, onTestFailed, vi } from "vitest";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import { withTestTimeout } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import * as subagentRegistry from "../agents/subagents/registry/subagent-registry.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { retainSessionEntryWorkerPublication } from "../config/sessions/session-accessor.sqlite-entry-worker-publication.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readOpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import {
  createGatewayConfigPath,
  removeGatewayTempHome,
  resetGatewayTestState,
  setupGatewayTempHome,
} from "./gateway.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createTrackedProvider } from "./test-helpers.tracked-provider.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

const PARENT_KEY = "agent:main:main";
const PROMPT_SPAWN = "Spawn a visible child worker for waited handoff proof.";
const PROMPT_SEND = "Send a waited message to the visible child worker.";
const CHILD_TASK = "Visible child worker. Reply with CHILD_SPAWN_READY.";
const CHILD_PING = "Parent ping: return CHILD_WAITED_REPLY.";
const CHILD_SPAWN_READY = "CHILD_SPAWN_READY";
const CHILD_WAITED_REPLY = "CHILD_WAITED_REPLY";
const PARENT_SPAWN_DONE = "PARENT_SPAWN_DONE";
const PARENT_SEND_DONE = "PARENT_SEND_DONE";

type ModelCall = {
  kind: "parent" | "child" | "reply" | "announce";
  raw: string;
};

type AgentResult = {
  runId?: string;
  status?: string;
};

type SessionsListResult = {
  sessions: Array<{
    key: string;
    spawnedBy?: string;
    parentSessionKey?: string;
  }>;
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await runQaGatewayFixture(async () => {}, ...cleanups.splice(0).toReversed());
  resetGatewayTestState();
});

function writeText(response: ServerResponse, text: string): void {
  writeOpenAiResponsesText(response, {
    text,
    messageId: `msg_${randomUUID()}`,
    responseId: `resp_${randomUUID()}`,
  });
}

function writeFixedToolCall(
  response: ServerResponse,
  name: string,
  callId: string,
  args: Record<string, unknown>,
): void {
  const item = {
    type: "function_call",
    id: `fc_${callId}`,
    call_id: callId,
    name,
    arguments: JSON.stringify(args),
    status: "completed",
  };
  writeOpenAiResponsesSse(response, [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", arguments: "" },
    },
    {
      type: "response.function_call_arguments.done",
      item_id: item.id,
      output_index: 0,
      arguments: item.arguments,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `resp_${callId}`,
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      },
    },
  ]);
}

function readToolOutput(
  body: {
    input?: Array<{ type?: string; call_id?: string; output?: string | Record<string, unknown> }>;
  },
  callId: string,
): Record<string, unknown> | undefined {
  const item = body.input?.find(
    (entry) => entry.type === "function_call_output" && entry.call_id === callId,
  );
  if (!item?.output) {
    return undefined;
  }
  const parsed =
    typeof item.output === "string"
      ? (JSON.parse(item.output) as Record<string, unknown>)
      : item.output;
  return parsed && typeof parsed === "object" ? parsed : undefined;
}

async function startProvider() {
  const calls: ModelCall[] = [];
  let spawnResult: Record<string, unknown> | undefined;
  let sendResult: Record<string, unknown> | undefined;

  const server = createTrackedProvider(async (raw, response, request) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "model-a", object: "model" }] }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    const body = JSON.parse(raw) as {
      input?: Array<{ type?: string; call_id?: string; output?: string | Record<string, unknown> }>;
    };
    if (raw.includes("Agent-to-agent reply step:")) {
      calls.push({ kind: "reply", raw });
      writeText(response, "REPLY_SKIP");
      return;
    }
    if (
      raw.includes("Agent-to-agent announce step:") ||
      raw.includes("Agent-to-agent announce step.")
    ) {
      calls.push({ kind: "announce", raw });
      writeText(response, "ANNOUNCE_SKIP");
      return;
    }
    const isParentConversation = raw.includes(PROMPT_SPAWN) || raw.includes(PROMPT_SEND);
    if (!isParentConversation && raw.includes(CHILD_PING)) {
      calls.push({ kind: "child", raw });
      writeText(response, CHILD_WAITED_REPLY);
      return;
    }
    if (!isParentConversation && raw.includes(CHILD_TASK)) {
      calls.push({ kind: "child", raw });
      writeText(response, CHILD_SPAWN_READY);
      return;
    }

    calls.push({ kind: "parent", raw });
    spawnResult = readToolOutput(body, "call_handoff_spawn") ?? spawnResult;
    sendResult = readToolOutput(body, "call_handoff_send") ?? sendResult;
    if (sendResult) {
      writeText(response, PARENT_SEND_DONE);
    } else if (spawnResult && raw.includes(PROMPT_SEND)) {
      writeFixedToolCall(response, "sessions_send", "call_handoff_send", {
        sessionKey: spawnResult.childSessionKey,
        message: CHILD_PING,
        timeoutSeconds: 30,
      });
    } else if (spawnResult) {
      writeText(response, PARENT_SPAWN_DONE);
    } else {
      writeFixedToolCall(response, "sessions_spawn", "call_handoff_spawn", {
        task: CHILD_TASK,
        label: "visible-child-handoff",
        visible: true,
        mode: "run",
        expectsCompletionMessage: false,
      });
    }
  });

  const baseUrl = await server.listen();
  return {
    baseUrl,
    calls,
    spawnResult: () => spawnResult,
    sendResult: () => sendResult,
    close: async () => {
      await server.close();
    },
  };
}

describe("sessions_send waited visible child reply during writer handoff", () => {
  it(
    "returns the child reply inline once without extra reply or announce turns",
    { timeout: 420_000 },
    async () => {
      const provider = await startProvider();
      cleanups.push(provider.close);
      let phase = "starting Gateway";
      onTestFailed(() => {
        process.stderr.write(
          `sessions_send visible child handoff failure: ${JSON.stringify({
            phase,
            calls: provider.calls.map(({ kind }) => kind),
            spawnResult: provider.spawnResult(),
            sendResult: provider.sendResult(),
          })}\n`,
        );
      });

      resetGatewayTestState();
      const {
        tempHome: home,
        workspaceDir: workspace,
        envSnapshot,
      } = await setupGatewayTempHome({
        prefix: "openclaw-visible-child-handoff-",
      });
      cleanups.push(() => removeGatewayTempHome(home));
      cleanups.push(async () => {
        await closeOpenClawAgentDatabasesAsync();
      });
      cleanups.push(async () => envSnapshot.restore());
      const configPath = await createGatewayConfigPath(home);
      const token = `visible-child-handoff-${randomUUID()}`;
      setTestEnvValue("OPENCLAW_GATEWAY_TOKEN", token);
      deleteTestEnvValue("OPENCLAW_TEST_GATEWAY_OVERRIDE_TOKEN");
      deleteTestEnvValue("OPENCLAW_TEST_RUNTIME_OVERRIDE_TOKEN");

      const mockProvider = buildMockOpenAiResponsesProvider(provider.baseUrl, "model-a");
      const cfg = {
        agents: {
          ownership: "explicit",
          defaults: {
            workspace,
            skipBootstrap: true,
            skills: [],
            model: { primary: mockProvider.modelRef },
            models: {
              [mockProvider.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } },
            },
          },
          entries: { main: {} },
        },
        gateway: { auth: { mode: "token", token } },
        hooks: { enabled: false },
        models: {
          mode: "replace",
          providers: {
            [mockProvider.providerId]: {
              ...mockProvider.config,
              request: { allowPrivateNetwork: true },
            },
          },
        },
        plugins: { slots: { memory: "none" } },
        tools: {
          profile: "full",
          codeMode: false,
          toolSearch: false,
          sessions: { visibility: "all" },
          agentToAgent: { enabled: true, allow: ["*"] },
        },
      } satisfies OpenClawConfig;

      const gateway = await startGatewayWithClient({
        cfg,
        configPath,
        token,
        scopes: ["operator.admin", "operator.read", "operator.write"],
      });
      cleanups.push(async () => {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "visible child handoff proof complete" });
      });
      await gateway.server.startupSettled;

      const spawnTurnId = randomUUID();
      phase = "spawning visible child";
      await expect(
        withTestTimeout(
          gateway.client.request<AgentResult>(
            "agent",
            {
              sessionKey: PARENT_KEY,
              message: PROMPT_SPAWN,
              deliver: false,
              idempotencyKey: spawnTurnId,
            },
            { expectFinal: false, timeoutMs: 60_000 },
          ),
          60_000,
          "spawn turn admission timed out",
        ),
      ).resolves.toMatchObject({ runId: spawnTurnId, status: "accepted" });
      await expect(
        gateway.client.request<AgentResult>(
          "agent.wait",
          {
            runId: spawnTurnId,
            timeoutMs: 180_000,
          },
          { timeoutMs: 185_000 },
        ),
      ).resolves.toMatchObject({ runId: spawnTurnId, status: "ok" });

      const spawnResult = provider.spawnResult();
      const childKey =
        typeof spawnResult?.childSessionKey === "string" ? spawnResult.childSessionKey : "";
      const childSpawnRunId = typeof spawnResult?.runId === "string" ? spawnResult.runId : "";
      expect(childKey).not.toBe("");
      expect(childSpawnRunId).not.toBe("");
      await expect(
        gateway.client.request<AgentResult>(
          "agent.wait",
          {
            runId: childSpawnRunId,
            timeoutMs: 180_000,
          },
          { timeoutMs: 185_000 },
        ),
      ).resolves.toMatchObject({ runId: childSpawnRunId, status: "ok" });

      // Overlap completion registration with an in-flight writer metadata publication for the child.
      let overlappedRegistrations = 0;
      const origRegister = subagentRegistry.registerSubagentRun;
      vi.spyOn(subagentRegistry, "registerSubagentRun").mockImplementation(
        async (params, options) => {
          if (params.childSessionKey !== childKey || params.task !== CHILD_PING) {
            return await origRegister(params, options);
          }
          overlappedRegistrations += 1;
          const child = loadSessionEntry({ agentId: "main", sessionKey: childKey });
          const database = openOpenClawAgentDatabase({ agentId: "main" });
          const { identity } = readOpenClawAgentDatabaseIdentity(database);
          if (!child || typeof identity !== "string") {
            throw new Error("Expected durable SQLite session state for spawned child");
          }
          const publication = retainSessionEntryWorkerPublication({
            agentId: "main",
            storePath: database.path,
            databaseIdentity: identity,
          });
          publication.begin(
            [childKey],
            [],
            [],
            [childKey],
            undefined,
            new Map([
              [
                childKey,
                {
                  ...child,
                  lifecycleRunId: params.runId,
                  activeWriterRunId: "child-writer-handoff",
                  sessionStartedAt: (child.sessionStartedAt ?? 1) + 1,
                  clientCapabilities: ["inline-reply"],
                },
              ],
            ]),
          );
          try {
            return await origRegister(params, options);
          } finally {
            publication.settle(undefined, false);
          }
        },
      );

      const sendTurnId = randomUUID();
      phase = "waiting for inline child reply";
      await expect(
        withTestTimeout(
          gateway.client.request<AgentResult>(
            "agent",
            {
              sessionKey: PARENT_KEY,
              message: PROMPT_SEND,
              deliver: false,
              idempotencyKey: sendTurnId,
            },
            { expectFinal: false, timeoutMs: 60_000 },
          ),
          60_000,
          "send turn admission timed out",
        ),
      ).resolves.toMatchObject({ runId: sendTurnId, status: "accepted" });
      await expect(
        gateway.client.request<AgentResult>(
          "agent.wait",
          {
            runId: sendTurnId,
            timeoutMs: 180_000,
          },
          { timeoutMs: 185_000 },
        ),
      ).resolves.toMatchObject({ runId: sendTurnId, status: "ok" });

      const sendResult = provider.sendResult();
      expect(overlappedRegistrations).toBe(1);
      expect(sendResult, JSON.stringify(sendResult)).toMatchObject({
        status: "ok",
        reply: CHILD_WAITED_REPLY,
        delivery: { status: "skipped" },
      });
      const { sessions } = await gateway.client.request<SessionsListResult>("sessions.list", {
        agentId: "main",
        limit: 50,
      });
      expect(sessions.find((entry) => entry.key === childKey)).toMatchObject({
        spawnedBy: PARENT_KEY,
        parentSessionKey: PARENT_KEY,
      });
      expect(provider.calls.filter((call) => call.kind === "child")).toHaveLength(2);
      expect(provider.calls.filter((call) => call.kind === "parent")).toHaveLength(4);
      expect(
        provider.calls.filter((call) => call.kind === "reply" || call.kind === "announce"),
      ).toHaveLength(0);
    },
  );
});
