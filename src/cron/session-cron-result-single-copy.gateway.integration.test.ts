import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { text as readText } from "node:stream/consumers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { anthropicTextTurn } from "../../test/anthropic-text-turn.test-support.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { testing as cliBackends } from "../agents/cli-backends.test-support.js";
import { claudeStreamEvent, claudeTextDelta } from "../agents/cli-output.test-helpers.js";
import { modelDefinition } from "../agents/model-auth.fixtures.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetGatewayTestState } from "../gateway/gateway.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "../gateway/test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "../gateway/test-helpers.env.js";
import type { CliBackendExecuteV2 } from "../plugins/cli-backend.types.js";
import {
  createOpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import type { CronRunLogEntry } from "./run-log-types.js";
import type { CronJob, CronJobCreate } from "./types.js";

type Api = "openai-responses" | "anthropic-messages";
type Turn = { role: string; text: string };

const REPLY = "SCHEDULED_REPLY_42";
const HOOK_TOKEN = "synthetic-cron-single-copy-hook-token";

function readTurns(api: Api, body: Record<string, unknown>): Turn[] {
  const items = (api === "openai-responses" ? body.input : body.messages) as unknown[];
  return items.flatMap((item) => {
    const record = item as { role?: string; content?: unknown };
    if (!record.role) {
      return [];
    }
    const content = Array.isArray(record.content)
      ? (record.content as { text?: string }[]).map((block) => block.text ?? "").join("")
      : typeof record.content === "string"
        ? record.content
        : "";
    return [{ role: record.role, text: content }];
  });
}

function replyFor(turns: Turn[]): string {
  const current = turns.slice(turns.findLastIndex((turn) => turn.role === "assistant") + 1);
  return current.some((turn) => turn.text.includes("SCHEDULED_TICK")) ? REPLY : "OK";
}

describe.each<Api>(["openai-responses", "anthropic-messages"])("%s", (api) => {
  const requests: Turn[][] = [];
  let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
  let endpoint: ReturnType<typeof createServer>;
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>>;

  beforeAll(async () => {
    state = await createOpenClawTestState({
      label: `cron-single-copy-${api}`,
      env: { ...createAuthorityGatewayTestEnv(), OPENCLAW_SKIP_CRON: undefined },
    });
    endpoint = createServer((request: IncomingMessage, response: ServerResponse) => {
      void (async () => {
        const turns = readTurns(api, JSON.parse(await readText(request)));
        requests.push(turns);
        const text = replyFor(turns);
        if (api === "openai-responses") {
          writeOpenAiResponsesText(response, {
            text,
            messageId: `msg-${requests.length}`,
            responseId: `resp-${requests.length}`,
          });
        } else {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(anthropicTextTurn("fixture", text, `msg-${requests.length}`, 100, 5));
        }
      })().catch((error: unknown) => response.destroy(error as Error));
    });
    await once(endpoint.listen(0, "127.0.0.1"), "listening");
    const address = endpoint.address();
    if (!address || typeof address === "string") {
      throw new Error("Provider fixture did not bind a TCP port");
    }
    const token = "synthetic-cron-single-copy-token";
    const modelRef = "fixture/fixture";
    const cfg = {
      gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
      hooks: {
        enabled: true,
        token: HOOK_TOKEN,
        allowRequestSessionKey: true,
        allowedSessionKeyPrefixes: ["hook:"],
      },
      agents: {
        entries: { main: {} },
        defaults: {
          workspace: state.workspaceDir,
          skipBootstrap: true,
          model: { primary: modelRef, fallbacks: [] },
          models: {
            [modelRef]: {
              agentRuntime: { id: "openclaw" },
              params: { transport: "sse", openaiWsWarmup: false },
            },
          },
          compaction: { memoryFlush: { enabled: false } },
        },
      },
      models: {
        mode: "replace",
        catalogRefresh: { enabled: false },
        providers: {
          fixture: {
            api,
            baseUrl: `http://127.0.0.1:${address.port}${api === "openai-responses" ? "/v1" : ""}`,
            apiKey: "synthetic-provider-key",
            request: { allowPrivateNetwork: true },
            models: [modelDefinition("fixture", { api, reasoning: false, maxTokens: 256 })],
          },
        },
      },
      tools: { allow: ["read"], codeMode: false, toolSearch: false },
      plugins: { enabled: false, slots: { memory: "none" } },
      cron: { enabled: false },
      update: { checkOnStart: false },
    } satisfies OpenClawConfig;
    gateway = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
    });
    await gateway.server.startupSettled;
  }, 180_000);

  afterAll(async () => {
    try {
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "cron single copy proof complete" });
      }
    } finally {
      endpoint.closeAllConnections();
      await new Promise<void>((resolve) => {
        endpoint.close(() => resolve());
      });
      await state.cleanup();
      resetGatewayTestState();
    }
  }, 60_000);

  async function send(sessionKey: string, message: string) {
    const before = requests.length;
    const started = await gateway.client.request<{ runId: string }>("chat.send", {
      sessionKey,
      message,
      idempotencyKey: randomUUID(),
      deliver: false,
    });
    await expect(
      gateway.client.request("agent.wait", { runId: started.runId, timeoutMs: 30_000 }),
    ).resolves.toMatchObject({ status: "ok" });
    return requests.slice(before);
  }

  async function runCron(job: Partial<CronJobCreate>) {
    const created = await gateway.client.request<CronJob>("cron.add", {
      name: `single-copy-${randomUUID()}`,
      agentId: "main",
      enabled: false,
      schedule: { kind: "every", everyMs: 3_600_000 },
      wakeMode: "now",
      ...job,
    });
    await gateway.client.request("cron.run", { id: created.id, mode: "force" });
    await expect
      .poll(
        async () =>
          (
            await gateway.client.request<{ entries: CronRunLogEntry[] }>("cron.runs", {
              id: created.id,
              limit: 1,
            })
          ).entries[0]?.status,
        { timeout: 30_000 },
      )
      .toBe("ok");
  }

  async function observe(sessionKey: string) {
    await send(sessionKey, "First follow-up.");
    const next = await send(sessionKey, "Second follow-up.");
    const history = await gateway.client.request<{ messages: Record<string, unknown>[] }>(
      "chat.history",
      { sessionKey, limit: 100 },
    );
    const shown = history.messages.filter(
      (message) =>
        message.role === "assistant" &&
        message.display !== false &&
        JSON.stringify(message.content).includes(REPLY),
    );
    return {
      modelCopies: next.at(-1)?.reduce((sum, turn) => sum + turn.text.split(REPLY).length - 1, 0),
      displayRows: shown.length,
    };
  }

  const payload = { kind: "agentTurn" as const, message: "SCHEDULED_TICK. Reply with the marker." };

  it("session-target cron reply reaches the next request once and shows once", async () => {
    const sessionKey = `agent:main:target-${randomUUID()}`;
    await send(sessionKey, "Hello.");
    await runCron({ sessionTarget: `session:${sessionKey}`, payload, delivery: { mode: "none" } });
    await expect(observe(sessionKey)).resolves.toEqual({ modelCopies: 1, displayRows: 1 });
  }, 60_000);

  it("named-session cron created from a chat announces its result in that chat", async () => {
    const creator = `agent:main:dashboard:${randomUUID()}`;
    await send(creator, "Hello.");
    await runCron({
      sessionTarget: `session:agent:main:named-${randomUUID()}`,
      sessionKey: creator,
      payload,
      delivery: { mode: "announce" },
    });
    await expect(observe(creator)).resolves.toEqual({ modelCopies: 1, displayRows: 1 });
  }, 60_000);

  it("keeps one visible reply per persistent hook turn with delivery disabled", async () => {
    const key = `hook:single-copy-${randomUUID()}`;
    for (let turn = 0; turn < 3; turn++) {
      const response = await fetch(`http://127.0.0.1:${gateway.port}/hooks/agent`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${HOOK_TOKEN}`,
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        },
        body: JSON.stringify({
          message: `SCHEDULED_TICK ${turn}. Reply with the marker.`,
          sessionKey: key,
          sessionMode: "persistent",
          deliver: false,
          waitForCompletion: true,
        }),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        completion: { status: "ok", replyDisposition: "visible", deliveryAttempted: false },
      });
      const prompt = requests.at(-1)?.find((item) => item.text.includes(`SCHEDULED_TICK ${turn}`));
      expect(prompt?.text).toContain("Your final reply appears in this conversation.");
    }
    await expect(observe(`agent:main:${key}`)).resolves.toEqual({
      modelCopies: 3,
      displayRows: 3,
    });
  }, 60_000);

  it("main-session systemEvent cron reply reaches the next request once", async () => {
    const sessionKey = "agent:main:main";
    await send(sessionKey, "Hello.");
    await runCron({
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "SCHEDULED_TICK. Reply with the marker." },
    });
    await expect(observe(sessionKey)).resolves.toEqual({ modelCopies: 1, displayRows: 1 });
  }, 60_000);

  it("isolated cron leaves an unrelated chat unchanged", async () => {
    const sessionKey = `agent:main:bystander-${randomUUID()}`;
    await send(sessionKey, "Hello.");
    await runCron({ sessionTarget: "isolated", payload, delivery: { mode: "none" } });
    await expect(observe(sessionKey)).resolves.toEqual({ modelCopies: 0, displayRows: 0 });
  }, 60_000);

  it("isolated cron created from a chat keeps its result placement there", async () => {
    const sessionKey = `agent:main:creator-${randomUUID()}`;
    await send(sessionKey, "Hello.");
    await runCron({ sessionTarget: "isolated", sessionKey, payload });
    await expect(observe(sessionKey)).resolves.toEqual({ modelCopies: 1, displayRows: 1 });
    expect(requests.at(-1)?.filter((turn) => turn.text.includes(REPLY))).toEqual([
      {
        role: "user",
        text: expect.stringContaining("[OpenClaw background result]"),
      },
    ]);
  }, 60_000);
});

describe("claude-cli live scheduled completion handoff", () => {
  afterEach(() => {
    cliBackends.resetDepsForTest();
    return resetGatewayTestState();
  });

  it("keeps the streamed reply visible through final until cron-current-completion takes over", async () => {
    await withOpenClawTestState(
      {
        label: "cron-cli-handoff",
        env: { ...createAuthorityGatewayTestEnv(), OPENCLAW_SKIP_CRON: undefined },
      },
      async (state) => {
        const sessionKey = `agent:main:cron-cli-${randomUUID()}`;
        const model = "anthropic/claude-sonnet-4-6";
        const token = "synthetic-cron-cli-handoff-token";
        const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
        const gateway = await startGatewayWithClient({
          token,
          scopes: ["operator.admin"],
          configPath: state.configPath,
          onEvent: ({ event, payload }) => {
            if (
              (event === "chat" || event === "session.message") &&
              payload &&
              typeof payload === "object"
            ) {
              events.push({ event, payload: payload as Record<string, unknown> });
            }
          },
          cfg: {
            gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
            diagnostics: { enabled: false },
            agents: {
              entries: { main: {} },
              defaults: {
                workspace: state.workspaceDir,
                skipBootstrap: true,
                model,
                models: { [model]: { agentRuntime: { id: "claude-cli" } } },
              },
            },
            plugins: { enabled: false, slots: { memory: "none" } },
            cron: { enabled: false },
            update: { checkOnStart: false },
          },
        });
        try {
          await gateway.server.startupSettled;
          let turn = 0;
          const execute: CliBackendExecuteV2 = async function* () {
            turn += 1;
            if (turn === 1) {
              yield claudeStreamEvent({
                type: "message_start",
                message: { id: "msg-1", usage: { input_tokens: 10, output_tokens: 1 } },
              });
              yield claudeTextDelta("Hello.");
              yield {
                type: "assistant",
                message: {
                  id: "msg-1",
                  role: "assistant",
                  content: [{ type: "text", text: "Hello." }],
                  usage: { input_tokens: 10, output_tokens: 5 },
                },
              };
              yield {
                type: "result",
                subtype: "success",
                result: "Hello.",
                usage: { input_tokens: 10, output_tokens: 5 },
              };
              return;
            }
            if (turn === 2) {
              // Simulate a tool-using same-chat scheduled run followed by a long final answer.
              yield claudeStreamEvent({
                type: "message_start",
                message: { id: "msg-2-tool", usage: { input_tokens: 10, output_tokens: 1 } },
              });
              yield claudeTextDelta("Checking scheduled status...");
              yield {
                type: "assistant",
                message: {
                  id: "msg-2-tool",
                  role: "assistant",
                  stop_reason: "tool_use",
                  content: [
                    { type: "text", text: "Checking scheduled status..." },
                    { type: "tool_use", id: "read-1", name: "Read", input: {} },
                  ],
                  usage: { input_tokens: 10, output_tokens: 5 },
                },
              };
              yield {
                type: "user",
                message: {
                  role: "user",
                  content: [{ type: "tool_result", tool_use_id: "read-1", content: "ok" }],
                },
              };
              const longReply = `${REPLY}\n\n${"Scheduled line detail. ".repeat(40)}`;
              yield claudeStreamEvent({
                type: "message_start",
                message: { id: "msg-2-final", usage: { input_tokens: 15, output_tokens: 1 } },
              });
              yield claudeTextDelta(longReply);
              yield {
                type: "assistant",
                message: {
                  id: "msg-2-final",
                  role: "assistant",
                  stop_reason: "end_turn",
                  content: [{ type: "text", text: longReply }],
                  usage: { input_tokens: 15, output_tokens: 40 },
                },
              };
              yield {
                type: "result",
                subtype: "success",
                result: longReply,
                usage: { input_tokens: 15, output_tokens: 40 },
              };
              return;
            }
            const detachedText = "DETACHED_ISOLATED_REPLY_77";
            yield claudeStreamEvent({
              type: "message_start",
              message: { id: `msg-${turn}`, usage: { input_tokens: 10, output_tokens: 1 } },
            });
            yield claudeTextDelta(detachedText);
            yield {
              type: "assistant",
              message: {
                id: `msg-${turn}`,
                role: "assistant",
                content: [{ type: "text", text: detachedText }],
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            };
            yield {
              type: "result",
              subtype: "success",
              result: detachedText,
              usage: { input_tokens: 10, output_tokens: 5 },
            };
          };
          cliBackends.setDepsForTest({
            resolvePluginSetupCliBackend: () => undefined,
            resolveRuntimeCliBackends: () => [
              {
                id: "claude-cli",
                modelProvider: "anthropic",
                pluginId: "anthropic",
                config: {
                  command: process.execPath,
                  output: "jsonl",
                  jsonlDialect: "claude-stream-json",
                },
                prepareExecution: () => ({ executeV2: execute, toolAvailabilityEnforced: true }),
                toolAvailabilityEnforcement: "prepare-execution",
              },
            ],
          });

          const started = await gateway.client.request<{ runId: string }>("chat.send", {
            sessionKey,
            message: "Hello.",
            idempotencyKey: randomUUID(),
            deliver: false,
          });
          await expect(
            gateway.client.request("agent.wait", { runId: started.runId, timeoutMs: 30_000 }),
          ).resolves.toMatchObject({ status: "ok" });
          await gateway.client.request("sessions.messages.subscribe", { key: sessionKey });

          const beforeCron = events.length;
          const created = await gateway.client.request<CronJob>("cron.add", {
            name: `cli-handoff-${randomUUID()}`,
            agentId: "main",
            enabled: false,
            schedule: { kind: "every", everyMs: 3_600_000 },
            wakeMode: "now",
            sessionTarget: `session:${sessionKey}`,
            payload: { kind: "agentTurn", message: "SCHEDULED_TICK. Reply with the marker." },
            delivery: { mode: "none" },
          });
          await gateway.client.request("cron.run", { id: created.id, mode: "force" });
          await expect
            .poll(
              async () =>
                (
                  await gateway.client.request<{ entries: CronRunLogEntry[] }>("cron.runs", {
                    id: created.id,
                    limit: 1,
                  })
                ).entries[0]?.status,
              { timeout: 30_000 },
            )
            .toBe("ok");

          const cronEvents = events
            .slice(beforeCron)
            .filter(({ payload }) => payload.sessionKey === sessionKey);
          const finalDeltaIndex = cronEvents.findIndex(
            ({ event, payload }) =>
              event === "chat" &&
              payload.state === "delta" &&
              JSON.stringify(payload.message ?? "").includes(REPLY),
          );
          expect(finalDeltaIndex).toBeGreaterThanOrEqual(0);
          expect(
            cronEvents
              .slice(finalDeltaIndex + 1)
              .filter(
                ({ event, payload }) =>
                  event === "chat" &&
                  payload.state === "delta" &&
                  payload.replace === true &&
                  payload.deltaText === "",
              ),
          ).toEqual([]);

          const finalEvent = cronEvents.findLast(
            ({ event, payload }) => event === "chat" && payload.state === "final",
          );
          const finalRunId =
            typeof finalEvent?.payload.runId === "string" ? finalEvent.payload.runId : "";
          expect(finalRunId).not.toBe("");
          const finalMessage = finalEvent?.payload.message as Record<string, unknown> | undefined;
          expect(finalMessage).toMatchObject({
            __openclaw: {
              runId: finalRunId,
              idempotencyKey: `cron-current-completion:${finalRunId}`,
            },
          });
          const visibleContent =
            (finalMessage?.openclawDisplayContent as unknown[] | undefined) ??
            (finalMessage?.content as unknown[] | undefined);
          expect(JSON.stringify(visibleContent)).toContain(REPLY);
          expect(JSON.stringify(visibleContent)).not.toContain("Checking scheduled status...");

          const history = await gateway.client.request<{ messages: Record<string, unknown>[] }>(
            "chat.history",
            { sessionKey, limit: 100 },
          );
          const shown = history.messages.filter(
            (message) =>
              message.role === "assistant" &&
              message.display !== false &&
              JSON.stringify(message.content).includes(REPLY),
          );
          expect(shown).toHaveLength(1);
          expect(shown[0]).toMatchObject({
            __openclaw: { idempotencyKey: `cron-current-completion:${finalRunId}` },
          });

          // Detached isolated agentTurn with delivery=none must not stamp cron-current-completion.
          const beforeIsolated = events.length;
          const isolated = await gateway.client.request<CronJob>("cron.add", {
            name: `cli-isolated-${randomUUID()}`,
            agentId: "main",
            enabled: false,
            schedule: { kind: "every", everyMs: 3_600_000 },
            wakeMode: "now",
            sessionTarget: "isolated",
            payload: { kind: "agentTurn", message: "DETACHED_TICK." },
            delivery: { mode: "none" },
          });
          await gateway.client.request("cron.run", { id: isolated.id, mode: "force" });
          await expect
            .poll(
              async () =>
                (
                  await gateway.client.request<{ entries: CronRunLogEntry[] }>("cron.runs", {
                    id: isolated.id,
                    limit: 1,
                  })
                ).entries[0]?.status,
              { timeout: 30_000 },
            )
            .toBe("ok");
          const isolatedFinals = events
            .slice(beforeIsolated)
            .filter(
              ({ event, payload }) =>
                event === "chat" &&
                payload.state === "final" &&
                typeof payload.sessionKey === "string" &&
                payload.sessionKey.includes(`cron:${isolated.id}`),
            );
          for (const { payload } of isolatedFinals) {
            const msg = payload.message as { __openclaw?: { idempotencyKey?: string } } | undefined;
            expect(msg?.["__openclaw"]?.idempotencyKey ?? "").not.toMatch(
              /^cron-current-completion:/u,
            );
          }
        } finally {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "cron cli handoff proof complete" });
        }
      },
    );
  }, 120_000);
});
