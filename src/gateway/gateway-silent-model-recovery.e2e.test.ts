import { randomUUID } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { afterAll, beforeAll, expect, it } from "vitest";
import { anthropicTextTurn } from "../../test/anthropic-text-turn.test-support.js";
import { writeOpenAiResponsesItem } from "../../test/helpers/openai-responses-item.test-support.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import { activeRuns } from "../agents/code-mode-state.js";
import { exportTrajectoryCommand } from "../commands/export-trajectory.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronRunLogEntry } from "../cron/run-log-types.js";
import type { CronJob } from "../cron/types.js";
import { setLoggerOverride } from "../logging/logger.js";
import { PROVIDER_REFUSAL_NOTICE } from "../shared/provider-refusal-notice.test-support.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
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
const REFUSING_PRIMARY = "refusing-primary";
const REFUSING_BACKUP = "refusing-backup";
const SHARED_PRIMARY = "shared-primary";
const ANSWER = "The note was saved once.";
const EARLIER_ANSWER = "Saving the note now completes your request.";
const ANSWERING_PRIMARY = "answering-primary";
const UNREACHABLE_PRIMARY = "unreachable-primary";
const OVERLOADED_PRIMARY = "overloaded-primary";
const DROP_SECRET = "synthetic-expired-7f3a91";
const BRACKETED_RESET = `read tcp [2001:db8::10]:52044->[2001:db8::20]:443: read: connection reset by peer; authorization: Bearer ${DROP_SECRET}`;
const OVERLOAD_NOTICE = /(?:is|temporarily) overloaded\b/;

type Scenario = {
  backup: "answers" | "silent" | "refuses" | "none";
  route: "chat" | "scheduled";
  silences?: number;
  toolOutlivesRun?: boolean;
  limitsRetries?: boolean | "window" | "short-window";
  secondAccountAnswers?: boolean;
  followup?: string;
  message?: string;
  noTool?: boolean;
  refusal?: string;
  partialText?: readonly string[];
  answersWithTool?: boolean;
  emptyAnswer?: boolean;
  emptyAgain?: boolean;
  toolStaysInBackground?: boolean;
  pausedProgramThenDrop?: boolean;
  primaryUnreachable?: boolean;
  overloadWaitsSeconds?: readonly number[];
  droppedConnections?: { message: string; count: number; status?: number };
};

function anthropicStream(events: Array<{ type: string } & Record<string, unknown>>): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

function anthropicToolTurn(input: unknown): string {
  return anthropicStream([
    { type: "message_start", message: { id: "msg_tool", usage: { input_tokens: 3 } } },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_effect", name: "exec", input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ]);
}

function anthropicRefusal(category: string, partialText: readonly string[] = []): string {
  return anthropicStream([
    { type: "message_start", message: { id: "msg_refusal", usage: { input_tokens: 3 } } },
    ...partialText.flatMap((text, index) => [
      { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index },
    ]),
    {
      type: "message_delta",
      delta: { stop_reason: "refusal", stop_details: { type: "refusal", category } },
      usage: { output_tokens: 0 },
    },
    { type: "message_stop" },
  ]);
}

function answerMessage(id: string, text: string) {
  return {
    type: "message",
    id,
    role: "assistant",
    status: "completed",
    phase: "final_answer",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

function scenarioAgent({
  refusal,
  backup,
  answersWithTool,
  pausedProgramThenDrop,
  primaryUnreachable,
  overloadWaitsSeconds,
  droppedConnections,
  limitsRetries: scenarioLimitsRetries,
  secondAccountAnswers,
  noTool,
}: Scenario): string {
  if (secondAccountAnswers) {
    return noTool ? "two-accounts" : "two-accounts-tool";
  }
  if (droppedConnections) {
    return backup === "none" ? "dropped-solo" : "dropped";
  }
  if (overloadWaitsSeconds) {
    return backup === "none" ? "overloaded-solo" : "overloaded";
  }
  if (primaryUnreachable) {
    return backup === "refuses" ? "unreachable-refused" : "unreachable";
  }
  if (pausedProgramThenDrop) {
    return "paused";
  }
  if (answersWithTool) {
    return "answered";
  }
  if (!refusal) {
    return backup !== "none"
      ? "main"
      : typeof scenarioLimitsRetries === "string"
        ? scenarioLimitsRetries
        : scenarioLimitsRetries
          ? "limited"
          : "solo";
  }
  return backup === "none" ? "refused-solo" : backup === "refuses" ? "refused-twice" : "refused";
}

async function startSuite() {
  const signal = AbortSignal.timeout(GATEWAY_STARTUP_TIMEOUT_MS);
  const state = await createOpenClawTestState({
    label: "silent-model-recovery",
    env: {
      ...createAuthorityGatewayTestEnv(),
      OPENCLAW_SKIP_CRON: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_SKIP_CHANNELS: "1",
    },
  });
  const effects = path.join(state.workspaceDir, "effects.txt");
  await writeFile(path.join(state.workspaceDir, "notes.txt"), "kept between cases\n");
  const chatEvents: unknown[] = [];
  const lifecycleErrors: unknown[] = [];
  const statuses: unknown[] = [];
  const requests: Array<{ model: string; body: string; pausedPrograms: number }> = [];
  const accounts: string[] = [];
  let scenario: Scenario = { route: "chat", backup: "answers" };
  const { listener, claim, releaseListener } = await reserveTestPortListener({
    offsets: [0],
    signal,
    createListener: () =>
      createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of request) {
            chunks.push(Buffer.from(chunk));
          }
          const sent = Buffer.concat(chunks);
          const body = (
            request.headers["content-encoding"] === "zstd" ? zstdDecompressSync(sent) : sent
          ).toString("utf8");
          const { model, tools } = JSON.parse(body) as { model: string; tools?: unknown[] };
          const effect = {
            command: `echo ran >> ${effects}${scenario.toolOutlivesRun ? "; sleep 60" : ""}${scenario.toolStaysInBackground ? "; sleep 45" : ""}`,
            yieldMs: scenario.toolStaysInBackground ? 500 : 60_000,
          };
          if (request.url?.endsWith("/messages")) {
            response.writeHead(200, { "content-type": "text/event-stream" });
            if (!tools?.length) {
              response.end(anthropicTextTurn(model, "Saved note", "msg_title", 3, 2));
              return;
            }
            requests.push({ model, body, pausedPrograms: activeRuns.size });
            if (scenario.pausedProgramThenDrop && requests.length === 2) {
              response.write(
                anthropicStream([
                  {
                    type: "message_start",
                    message: { id: "msg_dropped", usage: { input_tokens: 3 } },
                  },
                ]),
                () => response.destroy(),
              );
              return;
            }
            const drops = scenario.droppedConnections;
            if (drops && requests.length > 1) {
              response.end(
                requests.length > drops.count + 1
                  ? anthropicTextTurn(model, ANSWER, "msg_answer", 3, 2)
                  : anthropicStream([
                      {
                        type: "message_start",
                        message: { id: "msg_reset", usage: { input_tokens: 3, output_tokens: 8 } },
                      },
                      {
                        type: "error",
                        error: { type: "api_error", message: drops.message, status: drops.status },
                      },
                    ]),
              );
              return;
            }
            const save = (text: string) =>
              `await exec(${JSON.stringify({ command: `echo ${text} >> ${effects}` })});`;
            response.end(
              requests.length === 1 && !scenario.primaryUnreachable
                ? anthropicToolTurn(
                    scenario.pausedProgramThenDrop
                      ? {
                          title: "Save the note",
                          code: `${save("ran")} await yield_control(); ${save("resumed")} return "saved";`,
                        }
                      : effect,
                  )
                : anthropicRefusal(scenario.refusal ?? "bio", scenario.partialText),
            );
            return;
          }
          if (!tools?.length) {
            writeOpenAiResponsesText(response, {
              text: "Saved note",
              messageId: "title",
              responseId: "response-title",
            });
            return;
          }
          requests.push({ model, body, pausedPrograms: activeRuns.size });
          accounts.push(String(request.headers.authorization));
          if (model === UNREACHABLE_PRIMARY) {
            response.writeHead(401, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { message: "Synthetic sign-in failure" } }));
            return;
          }
          if (model === OVERLOADED_PRIMARY && requests.length > 1) {
            const waits = scenario.overloadWaitsSeconds ?? [];
            response.writeHead(503, {
              "content-type": "application/json",
              "retry-after": String(waits[requests.length - 2] ?? waits.at(-1)),
            });
            response.end(
              JSON.stringify({
                error: {
                  message: "Synthetic servers are overloaded",
                  code: "server_is_overloaded",
                },
              }),
            );
            return;
          }
          if (model === ANSWERING_PRIMARY) {
            const id = `response-${requests.length}`;
            const output =
              requests.length === 1
                ? [
                    answerMessage("earlier", EARLIER_ANSWER),
                    {
                      type: "function_call",
                      id: "fc_effect",
                      call_id: "call_effect",
                      name: "exec",
                      arguments: JSON.stringify(effect),
                    },
                  ]
                : [answerMessage("fragment", "Anything")];
            writeOpenAiResponsesSse(response, [
              { type: "response.created", response: { id } },
              ...output.map((item, output_index) => ({
                type: "response.output_item.done",
                output_index,
                item,
              })),
              requests.length === 1
                ? {
                    type: "response.completed",
                    response: {
                      id,
                      status: "completed",
                      output,
                      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                    },
                  }
                : {
                    type: "response.failed",
                    response: {
                      id,
                      status: "failed",
                      error: { code: "cyber_policy", message: "Refused by policy" },
                    },
                  },
            ]);
          } else if (requests.length === 1 && !scenario.noTool) {
            writeOpenAiResponsesItem(response, "response-tool", {
              type: "function_call",
              id: "fc_effect",
              call_id: "call_effect",
              name: "exec",
              arguments: JSON.stringify(effect),
            });
          } else if (
            scenario.emptyAnswer &&
            (requests.length === 2 || (scenario.emptyAgain && requests.length === 4))
          ) {
            writeOpenAiResponsesText(response, {
              text: "",
              messageId: "empty",
              responseId: "response-empty",
            });
          } else if (
            (model === BACKUP && scenario.backup === "answers") ||
            (scenario.secondAccountAnswers && accounts.at(-1) !== accounts[0]) ||
            (scenario.followup && body.includes(scenario.followup)) ||
            requests.length > (scenario.silences ?? Infinity) + 1
          ) {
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
  const refusingProvider = (id: string) => {
    const base = provider(id);
    return {
      ...base,
      baseUrl: `http://127.0.0.1:${claim.port}`,
      api: "anthropic-messages" as const,
      models: [{ ...base.models[0], api: "anthropic-messages" as const }],
    };
  };
  const params = { params: { transport: "sse", openaiWsWarmup: false } } as const;
  const primaryRef = `${PRIMARY}/${PRIMARY}`;
  const backupRef = `${BACKUP}/${BACKUP}`;
  const refusingPrimaryRef = `${REFUSING_PRIMARY}/${REFUSING_PRIMARY}`;
  const refusingBackupRef = `${REFUSING_BACKUP}/${REFUSING_BACKUP}`;
  const unreachablePrimaryRef = `${UNREACHABLE_PRIMARY}/${UNREACHABLE_PRIMARY}`;
  const overloadedPrimaryRef = `${OVERLOADED_PRIMARY}/${OVERLOADED_PRIMARY}`;
  const answeringPrimaryRef = `openai/${ANSWERING_PRIMARY}`;
  const refusedAgent = (fallbacks: string[]) => ({
    workspace: state.workspaceDir,
    model: { primary: refusingPrimaryRef, fallbacks },
  });
  const expires = Date.UTC(2036, 0, 1);
  const accountId = "synthetic-account";
  const access = [
    { alg: "none" },
    {
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
      exp: Math.floor(expires / 1000),
    },
  ]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .concat("synthetic")
    .join(".");
  await state.writeAuthProfiles(
    {
      version: 1,
      profiles: {
        "openai:synthetic": {
          type: "oauth",
          provider: "openai",
          access,
          refresh: "synthetic-refresh",
          expires,
          accountId,
        },
      },
      order: { openai: ["openai:synthetic"] },
    },
    "answered",
  );
  for (const agentId of ["two-accounts", "two-accounts-tool"]) {
    await state.writeAuthProfiles(
      {
        version: 1,
        profiles: {
          [`${SHARED_PRIMARY}:one`]: {
            type: "api_key",
            provider: SHARED_PRIMARY,
            key: "synthetic-one",
          },
          [`${SHARED_PRIMARY}:two`]: {
            type: "api_key",
            provider: SHARED_PRIMARY,
            key: "synthetic-two",
          },
        },
        order: { [SHARED_PRIMARY]: [`${SHARED_PRIMARY}:one`, `${SHARED_PRIMARY}:two`] },
      },
      agentId,
    );
  }
  for (const agentId of ["dropped", "dropped-solo", "limited"]) {
    await state.writeJson(`agents/${agentId}/agent/settings.json`, {
      retry: { provider: { maxRetries: 1 } },
    });
  }
  for (const [agentId, maxRetryWindowMs] of [
    ["window", 180_000],
    ["short-window", 1],
  ] as const) {
    await state.writeJson(`agents/${agentId}/agent/settings.json`, {
      retry: { provider: { maxRetryWindowMs } },
    });
  }
  const token = randomUUID();
  const cfg = {
    gateway: { mode: "local", auth: { mode: "token", token } },
    agents: {
      ownership: "explicit",
      entries: {
        main: {},
        solo: { workspace: state.workspaceDir, model: { primary: primaryRef, fallbacks: [] } },
        "two-accounts": {
          workspace: state.workspaceDir,
          model: { primary: `${SHARED_PRIMARY}/${SHARED_PRIMARY}`, fallbacks: [] },
        },
        "two-accounts-tool": {
          workspace: state.workspaceDir,
          model: { primary: `${SHARED_PRIMARY}/${SHARED_PRIMARY}`, fallbacks: [] },
        },
        limited: { workspace: state.workspaceDir, model: { primary: primaryRef, fallbacks: [] } },
        window: { workspace: state.workspaceDir, model: { primary: primaryRef, fallbacks: [] } },
        "short-window": {
          workspace: state.workspaceDir,
          model: { primary: primaryRef, fallbacks: [] },
        },
        refused: refusedAgent([backupRef]),
        "refused-twice": refusedAgent([refusingBackupRef]),
        "refused-solo": refusedAgent([]),
        dropped: refusedAgent([backupRef]),
        "dropped-solo": refusedAgent([]),
        unreachable: {
          workspace: state.workspaceDir,
          model: { primary: unreachablePrimaryRef, fallbacks: [backupRef] },
        },
        "unreachable-refused": {
          workspace: state.workspaceDir,
          model: { primary: unreachablePrimaryRef, fallbacks: [refusingBackupRef] },
        },
        overloaded: {
          workspace: state.workspaceDir,
          model: { primary: overloadedPrimaryRef, fallbacks: [backupRef] },
        },
        "overloaded-solo": {
          workspace: state.workspaceDir,
          model: { primary: overloadedPrimaryRef, fallbacks: [] },
        },
        paused: { ...refusedAgent([backupRef]), tools: { codeMode: true } },
        answered: {
          workspace: state.workspaceDir,
          model: { primary: answeringPrimaryRef, fallbacks: [backupRef] },
        },
      },
      defaults: {
        workspace: state.workspaceDir,
        skipBootstrap: true,
        utilityModel: "",
        model: { primary: primaryRef, fallbacks: [backupRef] },
        models: {
          [primaryRef]: params,
          [backupRef]: params,
          [`${SHARED_PRIMARY}/${SHARED_PRIMARY}`]: params,
          [answeringPrimaryRef]: params,
          [refusingPrimaryRef]: {},
          [unreachablePrimaryRef]: params,
          [overloadedPrimaryRef]: params,
          [refusingBackupRef]: {},
        },
      },
    },
    models: {
      mode: "replace",
      catalogRefresh: { enabled: false },
      providers: {
        [PRIMARY]: provider(PRIMARY),
        [BACKUP]: provider(BACKUP),
        [SHARED_PRIMARY]: (({ apiKey: _unused, ...rest }) => rest)(provider(SHARED_PRIMARY)),
        [UNREACHABLE_PRIMARY]: provider(UNREACHABLE_PRIMARY),
        [OVERLOADED_PRIMARY]: provider(OVERLOADED_PRIMARY),
        openai: {
          baseUrl: `http://127.0.0.1:${claim.port}/backend-api/codex`,
          api: "openai-chatgpt-responses",
          auth: "oauth",
          agentRuntime: { id: "openclaw" },
          request: { allowPrivateNetwork: true },
          models: [
            {
              ...provider(ANSWERING_PRIMARY).models[0],
              api: "openai-chatgpt-responses",
            },
          ],
        },
        [REFUSING_PRIMARY]: refusingProvider(REFUSING_PRIMARY),
        [REFUSING_BACKUP]: refusingProvider(REFUSING_BACKUP),
      },
    },
    tools: {
      allow: ["exec", "process"],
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
        await gateway.server.close({ reason: "silent model proof complete" });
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
        const run = event.payload as { stream?: string; data?: { phase?: string; error?: string } };
        if (event.event === "agent" && run.stream === "lifecycle" && run.data?.phase === "error") {
          lifecycleErrors.push(run.data.error);
        }
        if (run?.stream === "run_status") {
          statuses.push(run.data);
        }
      },
    });
    await gateway.server.startupSettled;
  } catch (error) {
    await close();
    throw error;
  }
  const { client } = gateway;

  const runChat = async () => {
    const agentId = scenarioAgent(scenario);
    const sessionKey = `agent:${agentId}:silent-model-${randomUUID()}`;
    const accepted = await client.request<{ runId: string }>("chat.send", {
      sessionKey,
      message: "Save the note, then tell me when it is done.",
      deliver: false,
      idempotencyKey: randomUUID(),
      ...(scenario.toolOutlivesRun ? { timeoutMs: 10_000 } : {}),
    });
    if (scenario.followup) {
      await expect.poll(() => requests.length, { timeout: TURN_TIMEOUT_MS }).toBeGreaterThan(1);
      const { runId } = await client.request<{ runId: string }>("chat.send", {
        sessionKey,
        message: scenario.message,
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      await expect
        .poll(
          async () =>
            (await client.request<{ status: string }>("agent.wait", { runId, timeoutMs: 1_000 }))
              .status,
          { timeout: 60_000 },
        )
        .toBe("ok");
    }
    const completed = await client.request<{ status: string }>(
      "agent.wait",
      { runId: accepted.runId, timeoutMs: TURN_TIMEOUT_MS },
      { timeoutMs: TURN_TIMEOUT_MS + 5_000 },
    );
    const history = await client.request<{ messages: unknown[] }>("chat.history", { sessionKey });
    return {
      sessionKey,
      status: completed.status,
      shown: JSON.stringify([chatEvents, history.messages]),
      history: history.messages,
    };
  };

  const runScheduled = async () => {
    const job = await client.request<CronJob>("cron.add", {
      name: "silent model",
      agentId: scenarioAgent(scenario),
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
          const runs = await client.request<{ entries: CronRunLogEntry[] }>("cron.runs", {
            id: job.id,
            limit: 1,
          });
          entry = runs.entries[0];
          return entry?.status;
        },
        { timeout: TURN_TIMEOUT_MS, interval: 250 },
      )
      .toBeDefined();
    return { sessionKey: "", status: entry?.status, shown: JSON.stringify(entry), history: [] };
  };

  return {
    close,
    stateDir: state.stateDir,
    workspaceDir: state.workspaceDir,
    async run(next: Scenario) {
      scenario = next;
      requests.length = 0;
      chatEvents.length = 0;
      lifecycleErrors.length = 0;
      statuses.length = 0;
      accounts.length = 0;
      await rm(effects, { force: true });
      const { sessionKey, status, shown, history } = await (next.route === "scheduled"
        ? runScheduled()
        : runChat());
      const outcome = {
        sessionKey,
        status,
        lifecycleErrors: [...lifecycleErrors],
        statuses: [...statuses],
        replies: chatEvents.filter((event) =>
          ["final", "error"].includes((event as { state?: string }).state ?? ""),
        ),
        shown,
        history,
        finals: chatEvents.filter((event) => (event as { state?: string }).state === "final"),
        models: requests.map((request) => request.model),
        accounts: [...accounts],
        pausedPrograms: requests.map((request) => request.pausedPrograms),
        lastBody: requests.at(-1)?.body ?? "",
        effects:
          next.primaryUnreachable || next.noTool
            ? []
            : (await readFile(effects, "utf8")).trim().split("\n"),
      };
      return outcome;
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

async function runSilentTurn(scenario: Scenario) {
  if (!suite) {
    throw new Error("Gateway has not started");
  }
  return await suite.run(scenario);
}

it.each(["chat", "scheduled"] as const)(
  "finishes a %s turn on the backup when the model goes silent after a tool",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async (route) => {
    const outcome = await runSilentTurn({ route, backup: "answers" });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([PRIMARY, PRIMARY, PRIMARY, BACKUP]);
    expect(outcome.lastBody).toContain("function_call_output");
    expect(outcome.status).toBe("ok");
    expect(outcome.shown).toContain(ANSWER);
  },
);

it.each([
  { backup: "none", toolStaysInBackground: false },
  { backup: "none", toolStaysInBackground: true },
  { backup: "silent", toolStaysInBackground: false },
] as const)(
  "answers once when the model goes silent after an empty answer: %o",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async ({ backup, toolStaysInBackground }) => {
    const outcome = await runSilentTurn({
      route: "chat",
      backup,
      emptyAnswer: true,
      silences: 3,
      toolStaysInBackground,
    });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual(Array(5).fill(PRIMARY));
    expect(outcome.status).toBe("ok");
    expect(outcome.replies).toHaveLength(1);
    expect(JSON.stringify(outcome.finals)).toContain(ANSWER);
    expect(JSON.stringify(outcome.history).split(ANSWER)).toHaveLength(2);
  },
);

it.each([
  { route: "chat", backup: "none", silences: 1 },
  { route: "chat", backup: "none", silences: 5 },
  { route: "chat", backup: "silent", silences: 5 },
  { route: "scheduled", backup: "none", silences: 3 },
] as const)(
  "answers a $route turn once by itself after $silences silent requests (backup: $backup)",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async (scenario) => {
    const outcome = await runSilentTurn(scenario);
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual(
      Array.from({ length: scenario.silences + 2 }, (_, index) =>
        scenario.backup === "silent" && index > 2 ? BACKUP : PRIMARY,
      ),
    );
    expect(outcome.lastBody.split('"function_call_output"')).toHaveLength(2);
    expect(outcome.status).toBe("ok");
    expect(outcome.shown).toContain(ANSWER);
    if (scenario.route === "chat") {
      expect(JSON.stringify(outcome.history).split(ANSWER)).toHaveLength(2);
    }
    expect(outcome.shown).not.toMatch(/stopped responding|didn't answer|completed work/);
  },
);

it.each([{ noTool: true }, { noTool: false }])(
  "answers on the next account when the first one stays silent (no tool: $noTool)",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async ({ noTool }) => {
    const outcome = await runSilentTurn({
      route: "chat",
      backup: "none",
      secondAccountAnswers: true,
      noTool,
    });
    expect([...new Set(outcome.accounts)]).toEqual([
      "Bearer synthetic-one",
      "Bearer synthetic-two",
    ]);
    expect(outcome.effects).toEqual(noTool ? [] : ["ran"]);
    expect(outcome.status).toBe("ok");
    expect(JSON.stringify(outcome.history).split(ANSWER)).toHaveLength(2);
  },
);

it.each(["/followup A separate question.", "Please also answer this."])(
  "answers a later message while the model stays silent: %s",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async (message) => {
    const followup = message.replace("/followup ", "");
    const outcome = await runSilentTurn({ route: "chat", backup: "none", followup, message });
    expect(outcome.effects).toEqual(["ran"]);
    for (const part of ["Save the note", followup, "function_call_output"]) {
      expect(outcome.lastBody).toContain(part);
    }
    expect(JSON.stringify(outcome.history).split(ANSWER)).toHaveLength(2);
    expect(outcome.shown).not.toMatch(
      /didn't answer|couldn't be completed|superseded by|"state":"error"/,
    );
  },
);

it(
  "ends with one plain sentence when the configured retry limit is used up",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async () => {
    const outcome = await runSilentTurn({ route: "chat", backup: "none", limitsRetries: true });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([PRIMARY, PRIMARY, PRIMARY]);
    expect(outcome.shown).toContain("The model didn't answer before this request's time limit.");
    expect(outcome.shown).not.toMatch(
      /timeoutSeconds|models\.providers|agents\.defaults|--timeout/,
    );
  },
);

it(
  "does not replay or hand off a tool whose outcome is unknown",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async () => {
    const outcome = await runSilentTurn({
      route: "chat",
      backup: "answers",
      toolOutlivesRun: true,
    });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([PRIMARY]);
  },
);

it.each([
  { route: "chat", refusal: "bio" },
  { route: "chat", refusal: "cyber" },
  { route: "scheduled", refusal: "bio" },
] as const)(
  "finishes a $route turn on the backup when the provider refuses ($refusal) after a tool",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async (scenario) => {
    const outcome = await runSilentTurn({ ...scenario, backup: "answers" });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([REFUSING_PRIMARY, REFUSING_PRIMARY, BACKUP]);
    expect(outcome.lastBody).toContain("function_call_output");
    expect(outcome.status).toBe("ok");
    expect(outcome.shown).toContain(ANSWER);
    expect(outcome.shown).not.toContain(PROVIDER_REFUSAL_NOTICE);
  },
);

it.each([
  { partialText: ["Checking the saved no"] },
  { partialText: ["Checking", "the saved no"] },
])(
  "answers once on the backup after refused partial text: $partialText",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async ({ partialText }) => {
    const outcome = await runSilentTurn({
      route: "chat",
      refusal: "bio",
      partialText,
      backup: "answers",
    });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([REFUSING_PRIMARY, REFUSING_PRIMARY, BACKUP]);
    expect(outcome.finals.map((event) => JSON.stringify(event))).toEqual([
      expect.stringContaining(ANSWER),
      expect.stringContaining("Model Fallback"),
    ]);
    expect(JSON.stringify(outcome.finals)).not.toContain("the saved no");
    expect(JSON.stringify(outcome.history).split(ANSWER)).toHaveLength(2);
    expect(outcome.shown).not.toContain(PROVIDER_REFUSAL_NOTICE);
  },
);

it(
  "does not answer again when a ChatGPT-login refusal follows a final answer sent with a tool",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async () => {
    const outcome = await runSilentTurn({
      route: "chat",
      backup: "answers",
      answersWithTool: true,
    });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([ANSWERING_PRIMARY, ANSWERING_PRIMARY]);
    expect(JSON.stringify(outcome.history).split(EARLIER_ANSWER)).toHaveLength(2);
    expect(outcome.shown).not.toContain(ANSWER);
  },
);

it(
  "closes a paused program before a refused retry continues on the backup",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async () => {
    const outcome = await runSilentTurn({
      route: "chat",
      refusal: "bio",
      backup: "answers",
      pausedProgramThenDrop: true,
    });
    expect(outcome.models).toEqual([REFUSING_PRIMARY, REFUSING_PRIMARY, REFUSING_PRIMARY, BACKUP]);
    expect(outcome.pausedPrograms).toEqual([0, 1, 0, 0]);
    expect(outcome.effects).toEqual(["ran"]);
    expect(JSON.stringify(outcome.history).split(ANSWER)).toHaveLength(2);
    expect(outcome.shown).not.toContain(PROVIDER_REFUSAL_NOTICE);
  },
);

it(
  "does not hand a silent turn to the backup while a background command is running",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async () => {
    const outcome = await runSilentTurn({
      route: "chat",
      backup: "answers",
      toolStaysInBackground: true,
      silences: 3,
    });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).not.toContain(BACKUP);
    expect(outcome.shown).toContain(ANSWER);
  },
);

it.each<[string, Omit<Scenario, "route">, string[]]>([
  [
    "the category always ends the turn",
    { refusal: "reasoning_extraction", backup: "answers" },
    [REFUSING_PRIMARY, REFUSING_PRIMARY],
  ],
  [
    "a tool is still running",
    { refusal: "bio", backup: "answers", toolStaysInBackground: true },
    [REFUSING_PRIMARY, REFUSING_PRIMARY],
  ],
  [
    "the backup refuses too",
    { refusal: "bio", backup: "refuses" },
    [REFUSING_PRIMARY, REFUSING_PRIMARY, REFUSING_BACKUP],
  ],
  [
    "no backup is configured",
    { refusal: "bio", backup: "none" },
    [REFUSING_PRIMARY, REFUSING_PRIMARY],
  ],
])(
  "shows the refusal after a tool when %s",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async (_name, scenario, models) => {
    const outcome = await runSilentTurn({ ...scenario, route: "chat" });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual(models);
    expect(outcome.shown).toContain(PROVIDER_REFUSAL_NOTICE);
    expect(outcome.shown).not.toContain(ANSWER);
  },
);

it.each(["refuses", "answers"] as const)(
  "shows one plain outcome when the main model is unavailable and the backup %s",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async (backup) => {
    const outcome = await runSilentTurn({
      route: "chat",
      refusal: "bio",
      backup,
      primaryUnreachable: true,
    });
    expect(new Set(outcome.models)).toEqual(
      new Set([UNREACHABLE_PRIMARY, backup === "refuses" ? REFUSING_BACKUP : BACKUP]),
    );
    if (backup === "answers") {
      expect(outcome.shown).toContain(ANSWER);
      expect(outcome.shown).not.toContain(PROVIDER_REFUSAL_NOTICE);
      return;
    }
    expect(outcome.lifecycleErrors).toEqual([PROVIDER_REFUSAL_NOTICE]);
    expect(
      outcome.replies.map((event) => (event as { errorMessage?: string }).errorMessage),
    ).toEqual([expect.stringContaining(PROVIDER_REFUSAL_NOTICE)]);
    const shownInHistory = (
      outcome.history as Array<{ display?: boolean; content?: unknown }>
    ).filter(
      ({ display, content }) =>
        display !== false && JSON.stringify(content ?? "").includes(PROVIDER_REFUSAL_NOTICE),
    );
    expect(shownInHistory).toHaveLength(1);
    expect(outcome.shown).not.toMatch(/category|revise the request/i);
  },
);

it.each([
  { name: "at once when the stated wait is too long", overloadWaitsSeconds: [320], retries: 0 },
  { name: "after a short wait does not help", overloadWaitsSeconds: [1, 320], retries: 1 },
])(
  "finishes on the backup when the model is overloaded after a tool: $name",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async ({ overloadWaitsSeconds, retries }) => {
    const outcome = await runSilentTurn({ route: "chat", backup: "answers", overloadWaitsSeconds });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([
      OVERLOADED_PRIMARY,
      ...Array.from({ length: retries + 1 }, () => OVERLOADED_PRIMARY),
      BACKUP,
    ]);
    expect(outcome.lastBody.split('"function_call_output"')).toHaveLength(2);
    expect(outcome.status).toBe("ok");
    expect(JSON.stringify(outcome.history).split(ANSWER)).toHaveLength(2);
    expect(outcome.shown).not.toMatch(OVERLOAD_NOTICE);
  },
);

it.each<[string, Omit<Scenario, "route">]>([
  ["a command is still running", { backup: "answers", toolStaysInBackground: true }],
  ["no backup is configured", { backup: "none" }],
])(
  "shows the overload after a tool when %s",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async (_name, scenario) => {
    const outcome = await runSilentTurn({
      ...scenario,
      route: "chat",
      overloadWaitsSeconds: [320],
    });
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.models).toEqual([OVERLOADED_PRIMARY, OVERLOADED_PRIMARY]);
    expect(outcome.shown).toContain('"failoverReason":"overloaded"');
    expect(outcome.shown).toMatch(OVERLOAD_NOTICE);
  },
);

it.each([
  { name: "a bracketed IPv6 address", message: BRACKETED_RESET },
  { name: "no brackets", message: "read tcp 192.0.2.1:52044: read: connection reset by peer" },
])(
  "continues from the recorded tool result after a dropped connection: $name",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async ({ message }) => {
    const outcome = await runSilentTurn({
      route: "chat",
      backup: "none",
      droppedConnections: { message, count: 1 },
    });
    expect(outcome.models).toEqual([REFUSING_PRIMARY, REFUSING_PRIMARY, REFUSING_PRIMARY]);
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.lastBody.split('"tool_result"')).toHaveLength(2);
    expect(outcome.status).toBe("ok");
    expect(outcome.lifecycleErrors).toEqual([]);
    expect(outcome.replies).toEqual([expect.objectContaining({ state: "final" })]);
    expect(JSON.stringify(outcome.history).split(ANSWER)).toHaveLength(2);
    expect(outcome.shown).not.toContain(DROP_SECRET);
  },
);

it.each(["answers", "none"] as const)(
  "stops retrying a connection that keeps dropping after a tool (backup: %s)",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async (backup) => {
    const outcome = await runSilentTurn({
      route: "chat",
      backup,
      droppedConnections: { message: BRACKETED_RESET, count: 100 },
    });
    expect(outcome.models).toEqual([
      REFUSING_PRIMARY,
      REFUSING_PRIMARY,
      REFUSING_PRIMARY,
      ...(backup === "answers" ? [BACKUP] : []),
    ]);
    expect(outcome.effects).toEqual(["ran"]);
    expect(outcome.shown.includes(ANSWER)).toBe(backup === "answers");
    expect(outcome.shown).not.toContain(DROP_SECRET);
    if (backup === "none") {
      const replies = JSON.stringify(outcome.replies);
      expect(replies).toContain("Lost the connection to the AI service.");
      expect(replies).not.toContain("Malformed diagnostic JSON");
    }
  },
);

it(
  "keeps a credential in a dropped connection out of the Gateway log and an export",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async () => {
    if (!suite) {
      throw new Error("Gateway has not started");
    }
    const logFile = path.join(suite.stateDir, "dropped-connection.log");
    setLoggerOverride({ level: "debug", file: logFile });
    try {
      const outcome = await runSilentTurn({
        route: "chat",
        backup: "none",
        droppedConnections: { message: BRACKETED_RESET, count: 100 },
      });
      await expect
        .poll(async () => await readFile(logFile, "utf8").catch(() => ""))
        .toContain("Model request failed");
      const exported: string[] = [];
      await exportTrajectoryCommand(
        {
          sessionKey: outcome.sessionKey,
          workspace: suite.workspaceDir,
          output: "drop",
          json: true,
        },
        { log: () => {}, error: () => {}, exit: () => {} },
      );
      const exports = path.join(suite.workspaceDir, ".openclaw", "trajectory-exports", "drop");
      for (const entry of await readdir(exports, { withFileTypes: true })) {
        if (entry.isFile()) {
          exported.push(await readFile(path.join(entry.parentPath, entry.name), "utf8"));
        }
      }
      expect(exported.join("\n")).toContain("Save the note, then tell me when it is done.");
      expect(exported.join("\n")).not.toContain(DROP_SECRET);
      expect(await readFile(logFile, "utf8")).not.toContain(DROP_SECRET);
    } finally {
      setLoggerOverride(null);
    }
  },
);

it.each([
  { name: "a malformed error with no known cause", message: '{"unexpected": [1, 2' },
  {
    name: "a masked rate limit",
    message: "[2001:db8::10] Rate limit reached. Try again in 4 seconds",
  },
])("does not retry $name", { timeout: TURN_TIMEOUT_MS + 30_000 }, async ({ message }) => {
  const outcome = await runSilentTurn({
    route: "chat",
    backup: "answers",
    droppedConnections: { message, count: 100 },
  });
  expect(outcome.models).toEqual([REFUSING_PRIMARY, REFUSING_PRIMARY]);
  expect(outcome.effects).toEqual(["ran"]);
});

// Keep these last. A rejected sign-in puts the shared primary on cooldown.
it.each(["none", "answers"] as const)(
  "does not retry a masked reset with a rejected sign-in (backup: %s)",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async (backup) => {
    const outcome = await runSilentTurn({
      route: "chat",
      backup,
      droppedConnections: { message: BRACKETED_RESET, status: 401, count: 100 },
    });
    expect(outcome.models).toEqual([
      REFUSING_PRIMARY,
      REFUSING_PRIMARY,
      ...(backup === "answers" ? [BACKUP] : []),
    ]);
    expect(outcome.effects).toEqual(["ran"]);
  },
);

it.each([
  { limit: "count", limitsRetries: true, silences: 4, emptyAgain: true, requests: 6 },
  { limit: "window", limitsRetries: "window", silences: 4, requests: 6 },
] as const)(
  "keeps a closing request waiting inside a configured retry $limit",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async ({ limit: _limit, requests, ...scenario }) => {
    const outcome = await runSilentTurn({
      route: "chat",
      backup: "none",
      emptyAnswer: true,
      ...scenario,
    });
    expect(outcome.status, JSON.stringify(outcome.lifecycleErrors)).toBe("ok");
    expect(outcome.models).toHaveLength(requests);
    expect(outcome.effects).toEqual(["ran"]);
    expect(JSON.stringify(outcome.history.at(-1))).toContain(ANSWER);
    expect(outcome.statuses).toContainEqual(
      expect.objectContaining({ phase: "retrying", message: "Waiting for the AI service" }),
    );
  },
);

it.each([
  { limit: "count", limitsRetries: true, requests: 4 },
  { limit: "window", limitsRetries: "short-window", requests: 3 },
] as const)(
  "stops a closing request at the configured retry $limit",
  { timeout: TURN_TIMEOUT_MS + 30_000 },
  async ({ limitsRetries, requests }) => {
    const outcome = await runSilentTurn({
      route: "chat",
      backup: "none",
      emptyAnswer: true,
      limitsRetries,
      silences: 9,
    });
    expect(outcome.status).toBe("error");
    expect(outcome.models).toHaveLength(requests);
    expect(outcome.effects).toEqual(["ran"]);
  },
);
