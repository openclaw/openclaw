import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { text as readText } from "node:stream/consumers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { anthropicTextTurn } from "../../test/anthropic-text-turn.test-support.js";
import { writeOpenAiResponsesItem } from "../../test/helpers/openai-responses-item.test-support.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { modelDefinition } from "../agents/model-auth.fixtures.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetGatewayTestState } from "../gateway/gateway.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "../gateway/test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "../gateway/test-helpers.env.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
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
  let overloadRequested = false;
  let overloadToolCallDelivered = false;
  let overloadToolOutputObserved = false;
  let failureWebhookRequests = 0;
  let providerOrigin = "";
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
        if (request.url === "/cron-failure") {
          failureWebhookRequests++;
          request.resume();
          response.writeHead(204, { Connection: "close" });
          response.end();
          return;
        }
        const requestBody = JSON.parse(await readText(request)) as Record<string, unknown>;
        const turns = readTurns(api, requestBody);
        requests.push(turns);
        if (overloadRequested) {
          if (!overloadToolCallDelivered) {
            overloadToolCallDelivered = true;
            writeOpenAiResponsesItem(response, `resp-tool-${requests.length}`, {
              type: "function_call",
              id: `fc-tool-${requests.length}`,
              call_id: `read-tool-${requests.length}`,
              name: "read",
              arguments: JSON.stringify({
                path: path.join(state.workspaceDir, "cron-overload-tool-proof.txt"),
              }),
            });
            return;
          }
          overloadToolOutputObserved ||= JSON.stringify(requestBody).includes(
            "CRON_TOOL_SUCCESS_MARKER",
          );
          const messageId = `msg-overload-${requests.length}`;
          const text = "server_is_overloaded";
          const item = {
            id: messageId,
            type: "message",
            status: "incomplete",
            role: "assistant",
            content: [{ type: "output_text", text, annotations: [] }],
          };
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "retry-after": "120",
          });
          response.end(
            [
              {
                type: "response.output_item.added",
                output_index: 0,
                item: { ...item, content: [] },
              },
              {
                type: "response.output_text.delta",
                output_index: 0,
                content_index: 0,
                item_id: messageId,
                delta: text,
              },
              {
                type: "response.output_item.done",
                output_index: 0,
                item,
              },
              {
                type: "response.failed",
                response: {
                  id: `resp-overload-${requests.length}`,
                  status: "failed",
                  error: {
                    code: "incomplete-turn",
                    message: "The provider returned an incomplete turn.",
                  },
                  output: [item],
                },
              },
            ]
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join("") + "data: [DONE]\n\n",
          );
          return;
        }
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
    providerOrigin = `http://127.0.0.1:${address.port}`;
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
      cron: {
        enabled: true,
        webhookSsrfPolicy: { allowedHostnames: ["127.0.0.1"] },
      },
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

  it.skipIf(api !== "openai-responses")(
    "recovers after a tool-success overload with a long Retry-After through the real Gateway and agent runner",
    async () => {
      await fs.mkdir(path.join(state.workspaceDir, ".openclaw"), { recursive: true });
      await fs.writeFile(
        path.join(state.workspaceDir, "cron-overload-tool-proof.txt"),
        "CRON_TOOL_SUCCESS_MARKER\n",
      );
      await fs.writeFile(
        path.join(state.workspaceDir, ".openclaw", "settings.json"),
        JSON.stringify({ retry: { provider: { maxRetryDelayMs: 1_000 } } }),
      );
      const ownerSessionKey = `agent:main:overload-owner-${randomUUID()}`;
      await send(ownerSessionKey, "Create an owner conversation for this scheduled job.");
      requests.length = 0;
      failureWebhookRequests = 0;
      overloadToolCallDelivered = false;
      overloadToolOutputObserved = false;
      overloadRequested = true;
      const job = await gateway.client.request<CronJob>("cron.add", {
        name: `overload-recovery-${randomUUID()}`,
        agentId: "main",
        owner: { agentId: "main", sessionKey: ownerSessionKey },
        enabled: true,
        schedule: { kind: "at", at: new Date(Date.now() + 3_000).toISOString() },
        wakeMode: "now",
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "Run the scheduled overload proof." },
        delivery: {
          mode: "none",
          failureDestination: {
            mode: "webhook",
            to: `${providerOrigin}/cron-failure`,
          },
        },
        failureAlert: { after: 1, cooldownMs: 0 },
      });
      try {
        const readLatestRun = async () =>
          await gateway.client.request<{ entries: CronRunLogEntry[] }>("cron.runs", {
            id: job.id,
            limit: 1,
          });
        await expect
          .poll(async () => (await readLatestRun()).entries[0]?.status, { timeout: 30_000 })
          .toBe("error");
        const run = (await readLatestRun()).entries[0];
        expect(run).toMatchObject({ status: "error", errorReason: "overloaded" });
        expect(overloadToolCallDelivered).toBe(true);
        expect(overloadToolOutputObserved).toBe(true);
        const retryDelayMs =
          (run?.nextRunAtMs ?? 0) - ((run?.runAtMs ?? 0) + (run?.durationMs ?? 0));
        expect(retryDelayMs).toBe(30_000);
        expect(run?.failureNotificationDelivery).toBeUndefined();
        expect(requests).toHaveLength(2);
        expect(failureWebhookRequests).toBe(0);
        const listed = await gateway.client.request<{ jobs: CronJob[] }>("cron.list", {
          includeDisabled: true,
        });
        expect(listed.jobs.find(({ id }) => id === job.id)).toMatchObject({
          enabled: true,
          state: { consecutiveErrors: 1, nextRunAtMs: run?.nextRunAtMs },
        });
        const failedJob = listed.jobs.find(({ id }) => id === job.id);
        if (
          process.env.OPENCLAW_CRON_GATEWAY_RECOVERY_PROOF === "1" &&
          process.env.PROOF_SIDE !== "base"
        ) {
          overloadRequested = false;
          await expect
            .poll(
              async () => {
                const entries = (
                  await gateway.client.request<{ entries: CronRunLogEntry[] }>("cron.runs", {
                    id: job.id,
                    limit: 10,
                  })
                ).entries;
                return entries.find(
                  (entry) =>
                    entry.status === "ok" &&
                    typeof entry.runAtMs === "number" &&
                    entry.runAtMs >= (run?.nextRunAtMs ?? Infinity),
                );
              },
              { timeout: 90_000, interval: 250 },
            )
            .toBeDefined();
          const recoveredRuns = (
            await gateway.client.request<{ entries: CronRunLogEntry[] }>("cron.runs", {
              id: job.id,
              limit: 10,
            })
          ).entries;
          const recoveredRun = recoveredRuns.find(
            (entry) =>
              entry.status === "ok" &&
              typeof entry.runAtMs === "number" &&
              entry.runAtMs >= (run?.nextRunAtMs ?? Infinity),
          );
          expect(recoveredRun).toMatchObject({ status: "ok" });
          expect(requests).toHaveLength(3);
          expect(failureWebhookRequests).toBe(0);
          const recoveredJob = (
            await gateway.client.request<{ jobs: CronJob[] }>("cron.list", {
              includeDisabled: true,
            })
          ).jobs.find(({ id }) => id === job.id);
          expect(recoveredJob?.state?.consecutiveErrors ?? 0).toBe(0);
          process.stdout.write(
            `[cron-gateway-recovery-proof] ${JSON.stringify({
              gateway: "isolated",
              runner: "embedded production runner",
              provider: "openai",
              providerRequests: requests.length,
              toolCallDelivered: overloadToolCallDelivered,
              toolOutputObserved: overloadToolOutputObserved,
              status: run?.status,
              errorReason: run?.errorReason,
              retryDelayMs,
              recoveryStatus: recoveredRun?.status,
              recoveredAfterRetryAtMs: run?.nextRunAtMs,
              recoveryRunAtMs: recoveredRun?.runAtMs,
              failedJobEnabled: failedJob?.enabled,
              recoveredConsecutiveErrors: recoveredJob?.state?.consecutiveErrors,
              failureWebhookRequests,
              failureNotificationDelivery: run?.failureNotificationDelivery ?? null,
            })}\n`,
          );
        }
      } finally {
        overloadRequested = false;
      }
    },
    120_000,
  );
});
