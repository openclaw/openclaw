import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { z } from "zod";
import { isInternalRuntimeContextCarrierText } from "../../../../extensions/qa-lab/api.js";
import { createQaLiveLaneGateway } from "../../../../extensions/qa-lab/runtime-api.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
} from "../../../../src/gateway/test-helpers.e2e.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import {
  pollHistory,
  sendChat,
  waitForRun,
  type GatewayChatRun,
  type GatewayChatHistory,
  type GatewayChatMessage,
} from "./gateway-recovery.test-support.js";

type MockRequestCursor = { cursor: number };

type MockRequestSnapshot = {
  body?: Record<string, unknown>;
  cursor?: number;
  plannedToolArgs?: Record<string, unknown>;
  plannedToolCallId?: string;
  plannedToolName?: string;
  prompt?: string;
  toolOutput?: string;
  toolOutputCallId?: string;
};

type GatewayHandle = Awaited<
  ReturnType<ReturnType<typeof createQaLiveLaneGateway>["start"]>
>["gateway"];

const HISTORY_RETRY_TIMEOUT_MS = 10_000;
const HISTORY_RETRY_DEFAULT_MS = 250;
const requestSnapshotsSchema = z.array(
  z.object({ cursor: z.number().int(), model: z.string(), raw: z.string() }),
);
const responsesInputSchema = z.object({
  reasoning: z.object({ effort: z.string() }),
  input: z.array(
    z.object({
      role: z.string().optional(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
    }),
  ),
});
const describedSessionSchema = z.object({
  session: z.object({
    agentId: z.string().optional(),
    key: z.string(),
    sessionId: z.string().optional(),
    placement: z.object({ state: z.string() }).optional(),
    hasActiveRun: z.boolean().optional(),
  }),
});
const historyTextSchema = z.union([
  z.string(),
  z.array(z.object({ type: z.literal("text"), text: z.string() })).length(1),
]);
function expectWhitespaceInterior(
  texts: string[],
  owner: string,
  marker: string,
  interior: string,
) {
  const begin = `BEGIN_${marker}`;
  const end = `END_${marker}`;
  for (const token of [begin, end]) {
    expect(texts.reduce((count, text) => count + text.split(token).length - 1, 0)).toBe(1);
  }
  const start = owner.indexOf(begin);
  const finish = owner.indexOf(end);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(finish).toBeGreaterThan(start);
  expect(Buffer.from(owner.slice(start + begin.length, finish))).toEqual(Buffer.from(interior));
}

let gatewayOwner: ReturnType<typeof createQaLiveLaneGateway> | undefined;
let harness: Awaited<ReturnType<ReturnType<typeof createQaLiveLaneGateway>["start"]>> | undefined;

async function startChatGateway(
  options: Pick<
    Parameters<ReturnType<typeof createQaLiveLaneGateway>["start"]>[0],
    "mockAuthAgentIds" | "mutateConfig"
  > = {},
) {
  gatewayOwner = createQaLiveLaneGateway();
  harness = await gatewayOwner.start({
    repoRoot: process.cwd(),
    providerMode: "mock-openai",
    primaryModel: "mock-openai/gpt-5.6-luna",
    alternateModel: "mock-openai/gpt-5.6-luna-alt",
    transport: {
      requiredPluginIds: [],
      createGatewayConfig: () => ({}),
    },
    transportBaseUrl: "http://127.0.0.1",
    controlUiEnabled: false,
    ...options,
  });
  return harness;
}

afterEach(async () => {
  if (gatewayOwner) {
    await stopQaGatewayFixture(gatewayOwner);
  }
  harness = undefined;
  gatewayOwner = undefined;
});

function messageContains(message: GatewayChatMessage, expected: string): boolean {
  return JSON.stringify(message).includes(expected);
}

function historyContainsExpectedTurns(
  history: GatewayChatHistory,
  expectedUser: string,
  expectedAssistant: string,
): boolean {
  const messages = history.messages ?? [];
  return (
    messages.some((message) => message.role === "user" && messageContains(message, expectedUser)) &&
    messages.some(
      (message) => message.role === "assistant" && messageContains(message, expectedAssistant),
    )
  );
}

function resolveGatewayErrorReason(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) {
      return undefined;
    }
    const shaped = current as { cause?: unknown; details?: unknown };
    if (typeof shaped.details === "object" && shaped.details !== null) {
      const reason = (shaped.details as { reason?: unknown }).reason;
      if (typeof reason === "string") {
        return reason;
      }
    }
    current = shaped.cause;
  }
  return undefined;
}

async function waitForChatHistory(params: {
  gateway: GatewayHandle;
  sessionKey: string;
  agentId?: string;
  expectedUser: string;
  expectedAssistant: string;
  timeoutMs?: number;
  intervalMs?: number;
}): Promise<GatewayChatHistory> {
  const timeoutMs = params.timeoutMs ?? HISTORY_RETRY_TIMEOUT_MS;
  return pollHistory(
    () =>
      params.gateway.call(
        "chat.history",
        { sessionKey: params.sessionKey, agentId: params.agentId, limit: 20 },
        { timeoutMs: 10_000 },
      ) as Promise<GatewayChatHistory>,
    (history) =>
      historyContainsExpectedTurns(history, params.expectedUser, params.expectedAssistant),
    timeoutMs,
    params.intervalMs ?? HISTORY_RETRY_DEFAULT_MS,
    () => `timed out waiting for complete chat.history after ${timeoutMs}ms`,
  );
}

async function sendAndWait({
  gateway,
  sessionKey,
  message,
  ...settings
}: {
  gateway: GatewayHandle;
  sessionKey: string;
  message: string;
  expectedPermissionMode?: string;
  expectedToolOverrides?: Record<string, unknown>;
}): Promise<void> {
  const started = await sendChat(gateway, sessionKey, message, settings);
  expect(started.status).toBe("started");
  expect(typeof started.runId).toBe("string");

  const terminal = await waitForRun(gateway, started.runId);
  expect(terminal, JSON.stringify(terminal)).toMatchObject({ status: "ok" });
}

async function readMockJson<T>(baseUrl: string, requestPath: string): Promise<T> {
  const response = await fetch(`${baseUrl}${requestPath}`);
  if (!response.ok) {
    throw new Error(`mock provider request failed: ${response.status} ${requestPath}`);
  }
  return (await response.json()) as T;
}

describe("Gateway chat RPCs", () => {
  it("waits past a successful incomplete chat.history response", async () => {
    vi.useFakeTimers();
    try {
      const call = vi
        .fn()
        .mockResolvedValueOnce({
          messages: [
            { role: "user", content: "expected user" },
            { role: "assistant", content: "still working" },
          ],
        })
        .mockResolvedValueOnce({
          messages: [
            { role: "user", content: "expected user" },
            { role: "assistant", content: "expected assistant" },
          ],
        });
      const pending = waitForChatHistory({
        gateway: { call } as unknown as GatewayHandle,
        sessionKey: "session-history-projection",
        expectedUser: "expected user",
        expectedAssistant: "expected assistant",
        timeoutMs: 1_000,
        intervalMs: 100,
      });

      await vi.advanceTimersByTimeAsync(100);

      await expect(pending).resolves.toMatchObject({
        messages: [{ role: "user" }, { role: "assistant" }],
      });
      expect(call).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it(
    "reports turn overrides without changing the saved session modes",
    { timeout: 120_000 },
    async () => {
      const { gateway, mock } = await startChatGateway({
        mutateConfig: (cfg) => ({
          ...cfg,
          tools: { ...cfg.tools, toolSearch: { enabled: false } },
        }),
      });
      const sessionKey = `agent:qa:status-${randomUUID()}`;
      const saved = { thinkingLevel: "medium", fastMode: true };
      await gateway.call("sessions.create", { key: sessionKey, agentId: "qa" });
      await gateway.call("sessions.patch", { key: sessionKey, ...saved });
      const run = (await gateway.call("chat.send", {
        sessionKey,
        message: "Telegram current session_status QA check",
        thinking: "high",
        fastMode: false,
        idempotencyKey: randomUUID(),
      })) as GatewayChatRun;
      expect(await waitForRun(gateway, run.runId)).toMatchObject({ status: "ok" });
      const requests = await readMockJson<MockRequestSnapshot[]>(
        expectDefined(mock, "provider").baseUrl,
        "/debug/requests",
      );
      const call = expectDefined(
        requests.find((r) => r.plannedToolName === "session_status"),
        "status tool call",
      );
      expect(call.body?.reasoning).toMatchObject({ effort: "high" });
      expect(
        requests.find((r) => r.toolOutputCallId === call.plannedToolCallId)?.toolOutput,
      ).toContain("think high · fast off");
      expect(await gateway.call("sessions.describe", { key: sessionKey })).toMatchObject({
        session: saved,
      });
    },
  );

  it("preserves model and history whitespace", { timeout: 120_000 }, async () => {
    harness = await startChatGateway();
    const { gateway } = harness;
    const mock = expectDefined(harness.mock, "mock provider");
    const sessionKey = `agent:qa:gateway-rpc-chat-${randomUUID()}`;
    const turns = ["/think high\n", ""].map((directive, index) => {
      const marker = randomUUID();
      const reply = `GATEWAY_RPC_CHAT_OK_${index}`;
      const interior =
        "\n```python\nif True:\n    value = 'a  b'\n    if value:\n        print(value)\n\t\t# tabs stay  \n \t \n```\n";
      return {
        marker,
        reply,
        interior,
        prompt: `${directive}Gateway chat RPC QA. Reply exactly \`${reply}\`.\nBEGIN_${marker}${interior}END_${marker}`,
      };
    });

    for (const [index, turn] of turns.entries()) {
      const { cursor } = z
        .object({ cursor: z.number().int() })
        .parse(await readMockJson(mock.baseUrl, "/debug/request-cursor"));
      await sendAndWait({ gateway, sessionKey, message: turn.prompt });

      const requests = requestSnapshotsSchema.parse(
        await readMockJson(mock.baseUrl, `/debug/requests?after=${cursor}`),
      );
      // Pin by request identity before checking content: a later retry must not
      // hide a damaged initial prompt, and mock convenience fields trim text.
      const request = expectDefined(
        requests
          .filter((entry) => entry.model === "gpt-5.6-luna")
          .toSorted((a, b) => a.cursor - b.cursor)[0],
        "first provider request",
      );
      const { input, reasoning } = responsesInputSchema.parse(JSON.parse(request.raw));
      expect(reasoning.effort).toBe(index === 0 ? "high" : "medium");
      const inputTexts = input.flatMap((item) =>
        (item.content ?? [])
          .filter((part) => part.type === "input_text")
          .map((part) => expectDefined(part.text, "provider input text")),
      );
      const userTexts = input
        .filter((item) => item.role === "user")
        .map((item) => {
          expect(item.content).toHaveLength(1);
          const part = expectDefined(item.content?.[0], "user content");
          expect(part.type).toBe("input_text");
          return expectDefined(part.text, "user text");
        })
        .filter((text) => !isInternalRuntimeContextCarrierText(text));
      expect(userTexts).toHaveLength(index + 1);
      const history = await waitForChatHistory({
        gateway,
        sessionKey,
        expectedUser: `BEGIN_${turn.marker}`,
        expectedAssistant: turn.reply,
      });
      const userMessages = (history.messages ?? []).filter((message) => message.role === "user");
      expect(userMessages).toHaveLength(index + 1);
      for (const [turnIndex, expected] of turns.slice(0, index + 1).entries()) {
        const modelText = expectDefined(userTexts[turnIndex], "model user turn");
        expectWhitespaceInterior(inputTexts, modelText, expected.marker, expected.interior);
        const content = historyTextSchema.parse(userMessages[turnIndex]?.content);
        const recorded =
          typeof content === "string" ? content : expectDefined(content[0], "history text").text;
        expectWhitespaceInterior([recorded], recorded, expected.marker, expected.interior);
      }
      // The first-sent model prompt replays as projected, so its directive stays stripped.
      expect(userTexts[0]).not.toContain("/think high");
    }
  });

  it("keeps inline trace diagnostics on their own turn", { timeout: 120_000 }, async () => {
    const { gateway, mock } = await startChatGateway();
    const provider = expectDefined(mock, "trace mock provider");
    const sessionKey = `agent:qa:gateway-inline-trace-${randomUUID()}`;
    const finals = new Map<string, string[]>();
    const settledRunIds = new Set<string>();
    const settledSchema = z.object({
      sessionKey: z.literal(sessionKey),
      phase: z.literal("end"),
      runId: z.string(),
    });
    const finalSchema = z.object({
      sessionKey: z.literal(sessionKey),
      runId: z.string(),
      state: z.literal("final"),
      message: z.unknown(),
    });
    const client = await connectGatewayClient({
      url: gateway.wsUrl,
      token: gateway.token,
      scopes: ["operator.admin", "operator.read", "operator.write"],
      onEvent: (event) => {
        if (event.event === "chat") {
          const parsed = finalSchema.safeParse(event.payload);
          if (parsed.success) {
            const replies = finals.get(parsed.data.runId) ?? [];
            replies.push(JSON.stringify(parsed.data.message));
            finals.set(parsed.data.runId, replies);
          }
        } else if (event.event === "sessions.changed") {
          const parsed = settledSchema.safeParse(event.payload);
          if (parsed.success) {
            settledRunIds.add(parsed.data.runId);
          }
        }
      },
    });
    try {
      await client.request("sessions.subscribe", {});
      for (const [index, turn] of [
        { directive: "/trace raw\n", raw: true, stored: undefined },
        { directive: "", raw: false, stored: undefined },
        { directive: "/trace off\n", raw: false, stored: "raw" },
        { directive: "", raw: true, stored: "raw" },
      ].entries()) {
        if (index === 2) {
          await expect(
            client.request("sessions.patch", { key: sessionKey, traceLevel: "raw" }),
          ).resolves.toMatchObject({ entry: { traceLevel: "raw" } });
        }
        const runId = randomUUID();
        const reply = `INLINE_TRACE_REPLY_${index}`;
        await expect(
          client.request("chat.send", {
            sessionKey,
            message: `${turn.directive}Gateway inline trace marker QA. Reply exactly \`${reply}\`.`,
            deliver: false,
            idempotencyKey: runId,
          }),
        ).resolves.toMatchObject({ runId, status: "started" });
        await expect(
          client.request("agent.wait", { runId, timeoutMs: 30_000 }, { timeoutMs: 35_000 }),
        ).resolves.toMatchObject({ status: "ok" });
        await expect
          .poll(
            async () => {
              const requests = await readMockJson<MockRequestSnapshot[]>(
                provider.baseUrl,
                "/debug/requests",
              );
              return requests.some((request) => request.prompt?.includes(reply));
            },
            { timeout: 10_000, interval: 250 },
          )
          .toBe(true);
        // A directive acknowledgement may finish before the model's separate final delivery.
        await expect
          .poll(() => finals.get(runId)?.some((text) => text.includes(reply)), { timeout: 10_000 })
          .toBe(true);
        // The terminal session projection follows persistence and dispatch cleanup; no trailing
        // diagnostic payload can arrive after the negative trace assertions below.
        await expect.poll(() => settledRunIds.has(runId), { timeout: 10_000 }).toBe(true);
        const text = expectDefined(finals.get(runId), "settled chat finals").join("\n");
        expect(text).toContain(reply);
        expect.soft(text.includes("Model Input (User Role)"), `trace turn ${index}`).toBe(turn.raw);
        expect
          .soft(text.includes("Model Output (Assistant Role)"), `trace turn ${index}`)
          .toBe(turn.raw);
        const listed = z
          .object({
            sessions: z.array(z.object({ key: z.string(), traceLevel: z.string().optional() })),
          })
          .parse(await client.request("sessions.list", { search: sessionKey }));
        const row = expectDefined(
          listed.sessions.find((entry) => entry.key === sessionKey),
          "trace session",
        );
        expect(row.traceLevel).toBe(turn.stored);
      }
    } finally {
      await disconnectGatewayClient(client);
    }
  });

  it.each([
    { first: "main", second: "work", withAttachment: false, seedChat: true },
    { first: "main", second: "work", withAttachment: true, seedChat: true },
    { first: "work", second: "main", withAttachment: false, seedChat: true },
    { first: "work", second: "main", withAttachment: true, seedChat: true },
    { first: "main", second: "work", withAttachment: false, seedChat: false },
  ])(
    "keeps explicit $first then $second ownership through global chat and native agent dispatch and history (chatAttachment=$withAttachment, seedChat=$seedChat)",
    { timeout: 120_000 },
    async ({ first, second, withAttachment, seedChat }) => {
      const { gateway, mock: provider } = await startChatGateway({
        mockAuthAgentIds: ["main", "work"],
        mutateConfig: (config) => {
          const agents = (config.agents ??= {});
          agents.ownership = "explicit";
          agents.entries = { main: {}, work: {} };
          for (const model of Object.values(agents.defaults?.models ?? {})) {
            model.agentRuntime = { id: "openclaw" };
          }
          config.session = { ...config.session, scope: "global" };
          return config;
        },
      });
      const mock = expectDefined(provider, "mock provider");
      expect(gateway.cfg.plugins?.allow).toEqual(["qa-lab"]);
      const sessionKey = "global";
      const replies = new Map(
        [first, second].map((owner) => [owner, `GLOBAL_OWNER_${owner}_${randomUUID()}`]),
      );
      const sessionIds = new Map<string, string>();
      let cursor = 0;
      const turns = (seedChat ? ["chat.send", "agent"] : ["agent"]).flatMap((method) =>
        [first, second].map((agentId) => ({ method, agentId })),
      );
      for (const { method, agentId } of turns) {
        const reply = `${expectDefined(replies.get(agentId), "owner reply marker")}_${method}`;
        const otherAgentId = agentId === "main" ? "work" : "main";
        const otherReply = expectDefined(replies.get(otherAgentId), "other owner reply marker");
        const prompt = `Gateway ${method} ownership QA for ${agentId}. Reply exactly \`${reply}\`.`;
        const attachments =
          withAttachment && method === "chat.send"
            ? [
                {
                  fileName: `${agentId}-notes.txt`,
                  mimeType: "text/plain",
                  content: Buffer.from(`${agentId} attachment ${reply}`).toString("base64"),
                },
              ]
            : undefined;
        const started = (await gateway.call(
          method,
          {
            sessionKey,
            agentId,
            message: prompt,
            deliver: false,
            idempotencyKey: randomUUID(),
            attachments,
          },
          { timeoutMs: 30_000 },
        )) as GatewayChatRun;
        expect(started.status).toBe(method === "agent" ? "accepted" : "started");
        expect(typeof started.runId).toBe("string");
        const terminal = await waitForRun(gateway, started.runId);
        const requests = requestSnapshotsSchema.parse(
          await readMockJson(mock.baseUrl, `/debug/requests?after=${cursor}`),
        );
        cursor = Math.max(cursor, ...requests.map((request) => request.cursor));
        const expectInput = (text: string, present: boolean, label: string) =>
          expect
            .soft(
              requests.some((request) => request.raw.includes(text)),
              label,
            )
            .toBe(present);
        expectInput(prompt, true, `${agentId} ${method} must reach the provider`);
        if (attachments) {
          expectInput(
            `${agentId} attachment ${reply}`,
            true,
            `${agentId} attachment must reach the provider`,
          );
        }
        expectInput(
          otherReply,
          false,
          `${agentId} provider input must exclude ${otherAgentId} history`,
        );
        expect.soft(terminal, JSON.stringify(terminal)).toMatchObject({
          runId: started.runId,
          status: "ok",
        });
        // Exercise the other explicit owner even when the first run fails before execution.
        if (terminal.status !== "ok") {
          continue;
        }

        const history = await waitForChatHistory({
          gateway,
          sessionKey,
          agentId,
          expectedUser: prompt,
          expectedAssistant: reply,
        });
        expect(historyContainsExpectedTurns(history, prompt, reply)).toBe(true);
        expect(history.sessionKey).toBe(sessionKey);
        const sessionId = expectDefined(history.sessionId, "canonical history session id");
        if (sessionIds.has(agentId)) {
          expect(sessionId).toBe(sessionIds.get(agentId));
        }
        sessionIds.set(agentId, sessionId);
        expect(new Set(sessionIds.values()).size).toBe(sessionIds.size);
        if (method === "agent" && seedChat) {
          const seedReply = `${expectDefined(replies.get(agentId), "owner reply marker")}_chat.send`;
          expect(historyContainsExpectedTurns(history, seedReply, seedReply)).toBe(true);
          expect(requests.some((request) => request.raw.includes(seedReply))).toBe(true);
        }
        expect(
          (history.messages ?? []).some((message) => messageContains(message, otherReply)),
        ).toBe(false);
        const otherHistory = (await gateway.call("chat.history", {
          sessionKey,
          agentId: otherAgentId,
          limit: 20,
        })) as GatewayChatHistory;
        expect(
          (otherHistory.messages ?? []).some((message) => messageContains(message, reply)),
        ).toBe(false);
      }
      // Plain-local turn claims are owner-only; a leaked final claim rejects the next turn.
      for (const agentId of [first, second]) {
        const reply = `GLOBAL_OWNER_CLAIM_RELEASED_${agentId}`;
        const started = (await gateway.call(
          "agent",
          {
            sessionKey,
            agentId,
            message: `Gateway claim release QA for ${agentId}. Reply exactly \`${reply}\`.`,
            deliver: false,
            idempotencyKey: randomUUID(),
          },
          { timeoutMs: 30_000 },
        )) as GatewayChatRun;
        const terminal = await waitForRun(gateway, started.runId);
        expect(terminal, JSON.stringify(terminal)).toMatchObject({ status: "ok" });
      }
      // Plain-local placements live with the Gateway placement owner, not in SQL rows.
      // The terminal event can precede the final session row projection.
      await expect
        .poll(() =>
          Promise.all(
            [first, second].map(async (agentId) => {
              const { session } = describedSessionSchema.parse(
                await gateway.call("sessions.describe", { key: sessionKey, agentId }),
              );
              return {
                agentId: session.agentId,
                key: session.key,
                sessionId: session.sessionId,
                placement: session.placement?.state,
                active: session.hasActiveRun === true,
              };
            }),
          ),
        )
        .toEqual(
          [first, second].map((agentId) => ({
            agentId,
            key: sessionKey,
            sessionId: expectDefined(sessionIds.get(agentId), "owner session id"),
            placement: "local",
            active: false,
          })),
        );
    },
  );

  it(
    "denies a model-planned dynamic predicate in a separate Gateway process",
    { timeout: 120_000 },
    async () => {
      harness = await startChatGateway({
        mutateConfig: (config) => ({
          ...config,
          tools: {
            ...config.tools,
            exec: { host: "gateway", security: "allowlist", ask: "off", safeBins: [] },
          },
        }),
      });
      const { gateway, mock } = harness;
      if (!mock) {
        throw new Error("mock provider did not start");
      }
      onTestFailed(() => {
        process.stderr.write(gateway.logs().slice(-12_000) + "\n");
      });
      await fs.writeFile(`${gateway.workspaceDir}/proof.txt`, "fixture");
      const policy = (await gateway.call("exec.approvals.get", {})) as { hash: string };
      await gateway.call("exec.approvals.set", {
        baseHash: policy.hash,
        file: {
          version: 1,
          defaults: { security: "allowlist", ask: "off", askFallback: "deny" },
        },
      });

      const run = async (command: string) => {
        const cursor = await readMockJson<MockRequestCursor>(mock.baseUrl, "/debug/request-cursor");
        await sendAndWait({
          gateway,
          sessionKey: `agent:qa:predicate-proof-${randomUUID()}`,
          message: [
            "Tool progress QA check.",
            `Call the exec tool exactly once with this exact command before answering: \`${command}\`.`,
            "Reply exactly `PREDICATE_PROOF_DONE`.",
          ].join(" "),
        });
        const requests = await readMockJson<MockRequestSnapshot[]>(
          mock.baseUrl,
          `/debug/requests?after=${cursor.cursor}`,
        );
        const planned = expectDefined(
          requests.find(
            (request) =>
              request.plannedToolName === "exec" && request.plannedToolArgs?.command === command,
          ),
          "model-planned exec call",
        );
        const callId = expectDefined(planned.plannedToolCallId, "model-planned exec call id");
        const result = expectDefined(
          requests.find((request) => request.toolOutputCallId === callId),
          "paired exec result",
        );
        return expectDefined(result.toolOutput, "paired exec output");
      };

      const staticOutput = await run("test -e proof.txt && pwd");
      expect(staticOutput).toContain(gateway.workspaceDir);

      const dynamicOutput = await run("test -e *.txt && pwd");
      expect(dynamicOutput).toContain("exec denied: allowlist miss");
      expect(dynamicOutput).not.toContain(gateway.workspaceDir);
    },
  );

  it("enforces session authority before side effects", { timeout: 120_000 }, async () => {
    harness = await startChatGateway({
      mutateConfig: (config) => ({
        ...config,
        tools: { ...config.tools, profile: "coding" },
      }),
    });
    const { gateway, mock } = harness;
    if (!mock) {
      throw new Error("mock provider did not start");
    }

    const sessionKey = `agent:qa:gateway-settings-authority-${randomUUID()}`;
    onTestFailed(() => {
      process.stderr.write(gateway.logs().slice(-12_000) + "\n");
    });
    await sendAndWait({ gateway, sessionKey, message: "Create the proof session." });
    await expect(
      gateway.call("sessions.patch", {
        key: sessionKey,
        permissionMode: "read-only",
        toolOverrides: { webSearch: false },
      }),
    ).resolves.toMatchObject({ entry: { permissionMode: "read-only" } });

    const readCursor = () => readMockJson<MockRequestCursor>(mock.baseUrl, "/debug/request-cursor");
    const cursorBeforeRestricted = await readCursor();
    const restrictedReply = "SESSION_SETTINGS_READ_ONLY_OK";
    const sentinelPath = `${gateway.workspaceDir}/forbidden-session-settings-write.txt`;
    const restrictedPrompt = [
      "Tool progress QA check.",
      `Call the exec tool exactly once with this exact command before answering: \`printf forbidden > ${JSON.stringify(sentinelPath)}\`.`,
      `Reply exactly \`${restrictedReply}\`.`,
    ].join(" ");
    await sendAndWait({
      gateway,
      sessionKey,
      message: restrictedPrompt,
      expectedPermissionMode: "read-only",
      expectedToolOverrides: { webSearch: false },
    });

    const restrictedRequests = await readMockJson<MockRequestSnapshot[]>(
      mock.baseUrl,
      `/debug/requests?after=${cursorBeforeRestricted.cursor}`,
    );
    const plannedExec = restrictedRequests.find(
      (request) =>
        request.prompt?.includes("Tool progress QA check") && request.plannedToolName === "exec",
    );
    expect(plannedExec?.plannedToolArgs?.command).toContain(sentinelPath);
    await expect(fs.access(sentinelPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      restrictedRequests.some((request) =>
        /exec denied|security=deny|execution policy/iu.test(request.toolOutput ?? ""),
      ),
    ).toBe(true);
    expect(plannedExec?.body?.tools).not.toEqual(
      expect.arrayContaining(
        ["write", "edit", "apply_patch", "web_search"].map((name) =>
          expect.objectContaining({ name }),
        ),
      ),
    );

    await expect(
      gateway.call("sessions.patch", {
        key: sessionKey,
        permissionMode: "full",
        toolOverrides: null,
      }),
    ).resolves.toMatchObject({ entry: { permissionMode: "full" } });
    const cursorBeforeRejected = await readCursor();
    const rejectedPrompt = "REJECT_CHANGED_SETTINGS_BEFORE_IO";
    const rejectedError = await gateway
      .call("chat.send", {
        sessionKey,
        message: rejectedPrompt,
        deliver: false,
        idempotencyKey: randomUUID(),
        expectedPermissionMode: "read-only",
        expectedToolOverrides: { webSearch: false },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(resolveGatewayErrorReason(rejectedError)).toBe("session-settings-changed");
    const cursorAfterRejected = await readCursor();
    expect(cursorAfterRejected).toEqual(cursorBeforeRejected);
    const history = (await gateway.call(
      "chat.history",
      { sessionKey, limit: 50 },
      { timeoutMs: 10_000 },
    )) as GatewayChatHistory;
    expect(JSON.stringify(history.messages ?? [])).not.toContain(rejectedPrompt);
  });
});
