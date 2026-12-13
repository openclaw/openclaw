import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { expect, test } from "vitest";
import {
  extractCurrentRuntimeContextTexts,
  isInternalRuntimeContextCarrierText,
  startQaMockOpenAiServer,
  type MockOpenAiRequestSnapshot,
} from "../extensions/qa-lab/api.js";
import { listConversations } from "../src/config/sessions/conversation-registry.js";
import type { GatewaySessionRow } from "../src/gateway/session-utils.types.js";
import { connectGatewayClient, disconnectGatewayClient } from "../src/gateway/test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import {
  closeHttpServer,
  connectProofClient,
  listenLoopback,
  readRequestText,
  respondJson,
} from "./helpers/gateway-integration-fixtures.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";

function historyWindow(raw: string): string {
  const body = JSON.parse(raw) as {
    input: Array<{ role?: string; content?: string | Array<{ text?: string }> }>;
  };
  // Earlier runtime snapshots stay in history. Check the transcript window and
  // this turn's context without treating superseded snapshots as fresh history.
  return JSON.stringify({
    ...body,
    input: body.input.filter((item) => {
      if (item.role !== "user") {
        return true;
      }
      const text =
        typeof item.content === "string"
          ? item.content
          : (item.content?.map((part) => part.text ?? "").join("\n") ?? "");
      return !isInternalRuntimeContextCarrierText(text);
    }),
    currentRuntimeContext: extractCurrentRuntimeContextTexts(body.input),
  });
}

function expectHistory(
  text: string | undefined,
  included: number[],
  excluded: number[],
  suffix = "",
) {
  for (const turn of included) {
    expect(text).toContain(`HISTORY_TURN_${turn}${suffix}`);
  }
  for (const turn of excluded) {
    expect(text).not.toContain(`HISTORY_TURN_${turn}${suffix}`);
  }
}

async function runAccountHistoryProof() {
  const model = await startQaMockOpenAiServer({ modelRefs: ["history-proof/history-proof"] });
  const replies: string[] = [];
  let poll: ServerResponse | undefined;
  const respond = (response: ServerResponse, result: unknown) =>
    respondJson(response, { ok: true, result });
  const transport = createServer((request, response) => {
    void (async () => {
      const method = request.url?.split("/").at(-1);
      if (method === "getUpdates") {
        poll = response;
        response.on("close", () => {
          if (poll === response) {
            poll = undefined;
          }
        });
        return;
      }
      if (method === "getMe") {
        respond(response, {
          id: 424242,
          is_bot: true,
          first_name: "History",
          username: "history_proof_bot",
        });
        return;
      }
      const raw = await readRequestText(request);
      const body = raw ? (JSON.parse(raw) as { text?: string; chat_id?: number }) : {};
      if (method === "sendMessage") {
        replies.push(body.text ?? "");
        respond(response, {
          message_id: replies.length + 100,
          date: Math.floor(Date.now() / 1000),
          chat: { id: body.chat_id, type: "private" },
          text: body.text,
        });
        return;
      }
      respond(response, true);
    })().catch((error: unknown) => {
      response.writeHead(500).end(String(error));
    });
  });
  const transportUrl = await listenLoopback(transport);
  const { config: provider } = buildMockOpenAiResponsesProvider(
    `${model.baseUrl}/v1`,
    "history-proof",
  );
  provider.apiKey = "test-token-placeholder";
  provider.models[0].name = "History proof";
  provider.request = { allowPrivateNetwork: true };
  const instance = await createOpenClawTestInstance({
    name: "account-history",
    config: {
      plugins: { slots: { memory: "none" } },
      agents: {
        defaults: {
          model: { primary: "history-proof/history-proof" },
          models: {
            "history-proof/history-proof": {
              agentRuntime: { id: "openclaw" },
            },
          },
          skipBootstrap: true,
          skills: [],
          compaction: {
            keepRecentTokens: 1,
            memoryFlush: { enabled: false },
          },
        },
      },
      tools: { profile: "minimal" },
      messages: { visibleReplies: "automatic" },
      session: {
        dmScope: "per-channel-peer",
        identityLinks: { "direct:peer": ["telegram:123"] },
      },
      channels: {
        telegram: {
          enabled: true,
          defaultAccount: "direct",
          apiRoot: transportUrl,
          dmHistoryLimit: 20,
          commands: { native: false, nativeSkills: false },
          streaming: { mode: "off" },
          accounts: {
            direct: {
              botToken: "424242:TEST_TOKEN_PLACEHOLDER_FOR_LOCAL_GATEWAY",
              dmPolicy: "allowlist",
              allowFrom: ["123"],
              dmHistoryLimit: 10,
              // Telegram's channel context uses the native ID; the embedded
              // transcript historically uses the linked session peer.
              dms: {
                "123": { historyLimit: 2 },
                "direct:peer": { historyLimit: 2 },
                peer: { historyLimit: 6 },
              },
            },
          },
        },
      },
      models: {
        mode: "replace",
        providers: { "history-proof": provider },
      },
    },
    env: {
      OPENCLAW_SKIP_CHANNELS: undefined,
      OPENCLAW_SKIP_PROVIDERS: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      TELEGRAM_BOT_TOKEN: undefined,
    },
  });
  let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
  try {
    await instance.startGateway();
    const gateway = await connectProofClient(instance, {
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
    });
    client = gateway;
    const key = "agent:main:telegram:direct:direct:peer";
    const sendTurn = async (turn: number) => {
      await expect.poll(() => Boolean(poll), { timeout: 30000 }).toBe(true);
      const currentPoll = poll!;
      poll = undefined;
      respond(currentPoll, [
        {
          update_id: turn,
          message: {
            message_id: turn,
            date: Math.floor(Date.now() / 1000),
            from: { id: 123, is_bot: false, first_name: "Fixture" },
            chat: { id: 123, type: "private", first_name: "Fixture" },
            text: `HISTORY_TURN_${turn}. Reply exactly: ACK_${turn}`,
          },
        },
      ]);
      await expect
        .poll(() => replies.some((reply) => reply.includes(`ACK_${turn}`)), { timeout: 30000 })
        .toBe(true);
      // Telegram receives the ACK before delivery cleanup releases the session.
      await expect
        .poll(
          async () =>
            (
              await gateway.request<{ session: GatewaySessionRow | null }>("sessions.describe", {
                key,
              })
            ).session,
          { timeout: 30000 },
        )
        .toMatchObject({ hasActiveRun: false, status: "done" });
    };
    for (let turn = 1; turn <= 6; turn++) {
      await sendTurn(turn);
    }
    const requests = async () =>
      (await fetch(`${model.baseUrl}/debug/requests`).then((response) =>
        response.json(),
      )) as MockOpenAiRequestSnapshot[];
    const latestPrompt = async () =>
      (await requests()).findLast((request) => request.requestKind === "agent-initial")!;
    expectHistory(historyWindow((await latestPrompt()).raw), [6], [1, 2]);
    const listed = await client.request<{ sessions: Array<{ key: string; sessionId: string }> }>(
      "sessions.list",
      { limit: 20 },
    );
    const session = listed.sessions.find((entry) => entry.key === key);
    expect(session).toBeDefined();
    const conversation = (
      await listConversations({
        agentId: "main",
        storePath: path.join(instance.state.agentDir("main"), "openclaw-agent.sqlite"),
      })
    ).find(
      (entry) =>
        entry.sessionKey === key &&
        entry.sessionId === session!.sessionId &&
        entry.role === "primary",
    );
    expect(conversation).toMatchObject({
      accountId: "direct",
      kind: "direct",
      routeContext: { peerId: "123" },
    });
    const compacted = await client.request<{
      ok: boolean;
      compacted: boolean;
      result?: { summary?: string };
    }>("sessions.compact", { key }, { timeoutMs: 60000 });
    expect(compacted).toMatchObject({ ok: true, compacted: true });
    const summary = (await requests()).filter(
      (request) => request.requestKind === "compaction-summary",
    );
    expect(summary.length).toBeGreaterThan(0);
    const summaryInput = summary.map((request) => request.allInputText).join("\n");
    // Compaction preserves older durable context, rather than treating a prompt
    // window as deletion. Its saved summary survives subsequent history cuts.
    expectHistory(summaryInput, [5, 1, 4], []);
    expect(compacted.result?.summary).toBeTruthy();
    for (let turn = 7; turn <= 12; turn++) {
      await sendTurn(turn);
    }
    const afterCompaction = await latestPrompt();
    expect(afterCompaction.allInputText).toContain(compacted.result!.summary);
    expectHistory(afterCompaction.allInputText, [12], []);
    expectHistory(historyWindow(afterCompaction.raw), [], [7, 8], ".");
  } catch (error) {
    throw new Error(`${String(error)}\n${instance.logs()}`, { cause: error });
  } finally {
    if (client) {
      await disconnectGatewayClient(client);
    }
    await instance.cleanup();
    await model.stop();
    await closeHttpServer(transport);
  }
}

test(
  "routes account-scoped history through Gateway prompts and checkpoint compaction",
  runAccountHistoryProof,
  180000,
);
