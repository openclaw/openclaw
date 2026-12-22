import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, beforeAll, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesItem } from "../../test/helpers/openai-responses-item.test-support.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronRunLogEntry } from "../cron/run-log-types.js";
import type { CronJob } from "../cron/types.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { resetGatewayTestState } from "./gateway.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

const PROVIDER_TIMEOUT_SECONDS: number | undefined = 2;
const TURN_TIMEOUT_MS = 90_000;
const GATEWAY_STARTUP_TIMEOUT_MS = 180_000;
const PRIMARY = "silent-primary";
const BACKUP = "steady-backup";
const ANSWER = "The note was saved once.";

type Scenario = {
  backup: "answers" | "silent" | "none";
  route: "chat" | "scheduled";
  toolOutlivesRun?: boolean;
};

beforeAll(async () => {
  await import("./server-start.js");
}, GATEWAY_STARTUP_TIMEOUT_MS);

afterEach(resetGatewayTestState);

async function runSilentTurn(scenario: Scenario, signal: AbortSignal) {
  return await withOpenClawTestState(
    {
      label: "silent-model-recovery",
      env: { ...createAuthorityGatewayTestEnv(), OPENCLAW_SKIP_CRON: undefined },
    },
    async (state) => {
      const effects = path.join(state.workspaceDir, "effects.txt");
      const requests: Array<{ model: string; body: string }> = [];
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
                  arguments: JSON.stringify({
                    command: `echo ran >> ${effects}${scenario.toolOutlivesRun ? "; sleep 60" : ""}`,
                    yieldMs: 60_000,
                  }),
                });
              } else if (model === BACKUP && scenario.backup === "answers") {
                writeOpenAiResponsesText(response, {
                  text: ANSWER,
                  messageId: "answer",
                  responseId: "response-answer",
                });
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
        ...(PROVIDER_TIMEOUT_SECONDS ? { timeoutSeconds: PROVIDER_TIMEOUT_SECONDS } : {}),
      });
      const params = { params: { transport: "sse", openaiWsWarmup: false } } as const;
      const primaryRef = `${PRIMARY}/${PRIMARY}`;
      const backupRef = `${BACKUP}/${BACKUP}`;
      const token = randomUUID();
      const cfg = {
        gateway: { mode: "local", auth: { mode: "token", token } },
        agents: {
          entries: { main: {} },
          defaults: {
            workspace: state.workspaceDir,
            skipBootstrap: true,
            utilityModel: "",
            ...(scenario.toolOutlivesRun ? { timeoutSeconds: 10 } : {}),
            model: {
              primary: primaryRef,
              fallbacks: scenario.backup === "none" ? [] : [backupRef],
            },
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
      const chatEvents: unknown[] = [];
      let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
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
        const { client } = gateway;
        let status: string | undefined;
        let shown: string;
        if (scenario.route === "chat") {
          const sessionKey = `agent:main:silent-model-${randomUUID()}`;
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
          status = completed.status;
          const history = await client.request<{ messages: unknown[] }>("chat.history", {
            sessionKey,
          });
          shown = JSON.stringify([chatEvents, history.messages]);
        } else {
          const job = await client.request<CronJob>("cron.add", {
            name: "silent model",
            agentId: "main",
            enabled: false,
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            delivery: { mode: "none" },
            payload: { kind: "agentTurn", message: "Save the note, then report.", thinking: "off" },
          });
          await client.request("cron.run", { id: job.id, mode: "force" });
          let entry: CronRunLogEntry | undefined;
          await expect
            .poll(
              async () => {
                entry = (
                  await client.request<{ entries: CronRunLogEntry[] }>("cron.runs", {
                    id: job.id,
                    limit: 1,
                  })
                ).entries[0];
                return entry?.status;
              },
              { timeout: TURN_TIMEOUT_MS, interval: 250 },
            )
            .toBeDefined();
          status = entry?.status;
          shown = JSON.stringify(entry);
        }
        const outcome = {
          status,
          shown,
          models: requests.map((request) => request.model),
          lastBody: requests.at(-1)?.body ?? "",
          effects: (await readFile(effects, "utf8")).trim().split("\n"),
        };
        return outcome;
      } finally {
        if (gateway) {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "silent model proof complete" });
        }
        listener.closeAllConnections();
        await releaseListener();
        await claim.release();
      }
    },
  );
}

it.each(["chat", "scheduled"] as const)(
  "finishes a %s turn on the backup when the model goes silent after a tool",
  { timeout: TURN_TIMEOUT_MS + GATEWAY_STARTUP_TIMEOUT_MS },
  async (route) => {
    const outcome = await runSilentTurn(
      { route, backup: "answers" },
      AbortSignal.timeout(TURN_TIMEOUT_MS + GATEWAY_STARTUP_TIMEOUT_MS),
    );
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([PRIMARY, PRIMARY, PRIMARY, BACKUP]);
    expect(outcome.lastBody).toContain("function_call_output");
    expect(outcome.status).toBe("ok");
    expect(outcome.shown).toContain(ANSWER);
  },
);

it.each(["silent", "none"] as const)(
  "stops with one plain sentence when every model stays silent (backup: %s)",
  { timeout: TURN_TIMEOUT_MS + GATEWAY_STARTUP_TIMEOUT_MS },
  async (backup) => {
    const outcome = await runSilentTurn(
      { route: "chat", backup },
      AbortSignal.timeout(TURN_TIMEOUT_MS + GATEWAY_STARTUP_TIMEOUT_MS),
    );
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual(
      backup === "none"
        ? [PRIMARY, PRIMARY, PRIMARY, PRIMARY]
        : [PRIMARY, PRIMARY, PRIMARY, BACKUP, BACKUP, BACKUP],
    );
    expect(outcome.shown).toContain("The AI model stopped responding");
    expect(outcome.shown).not.toMatch(
      /timeoutSeconds|models\.providers|agents\.defaults|--timeout/,
    );
  },
);

it(
  "does not replay or hand off a tool whose outcome is unknown",
  { timeout: TURN_TIMEOUT_MS + GATEWAY_STARTUP_TIMEOUT_MS },
  async () => {
    const outcome = await runSilentTurn(
      { route: "chat", backup: "answers", toolOutlivesRun: true },
      AbortSignal.timeout(TURN_TIMEOUT_MS + GATEWAY_STARTUP_TIMEOUT_MS),
    );
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([PRIMARY]);
  },
);
