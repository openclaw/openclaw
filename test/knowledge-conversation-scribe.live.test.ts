import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { setupPrompt, scribeSetup, setupIdempotencyKey } from "../extensions/knowledge/test-api.js";
import { isLiveTestEnabled } from "../src/agents/live-test-config.js";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "./helpers/fixture-receipts.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { awaitGateBeforeSettlement, withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const model = process.env.OPENCLAW_LIVE_KNOWLEDGE_SCRIBE_MODEL;

it.skipIf(!isLiveTestEnabled() || !model)(
  "learns from the remaining conversation when a listed session disappears",
  { timeout: 360_000 },
  async ({ signal }) => {
    const instance = await createOpenClawTestInstance({
      name: "knowledge-scribe-missing-history",
      signal,
      env: {
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
        OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
      },
    });
    const receipts = await openFixtureReceiptChannel();
    const readable = "agent:main:harbor-clock";
    const missing = "agent:main:disappearing";
    await runQaGatewayFixture(
      async () => {
        const hook = instance.state.path("history-barrier.mjs");
        const runIdPrefix = "knowledge:scribe:conversations:";
        await fs.writeFile(
          hook,
          `${fixtureReceiptClientSource(receipts.endpoint)}
export default { id: "history-barrier", register(api) {
  const key = ${JSON.stringify(missing)};
  api.on("after_tool_call", e => {
    if (!e.runId?.startsWith(${JSON.stringify(runIdPrefix)}) || !["sessions_list", "sessions_history"].includes(e.toolName)) return;
    const result = e.result?.details ?? JSON.parse(e.result.content[0].text);
    if (e.toolName === "sessions_list" && result.sessions?.some(row => row.key === key)) {
      sendReceipt(key, "listed");
    }
    if (e.toolName === "sessions_history" && e.params.sessionKey === key) sendReceipt(key, result.error ?? "readable");
  });
  api.on("before_tool_call", async e => { if (e.toolName === "sessions_history") await awaitRelease(key, "deleted"); });
} };`,
        );
        await instance.state.writeConfig({
          gateway: {
            mode: "local",
            port: instance.port,
            auth: { mode: "token", token: instance.gatewayToken },
          },
          models: {
            providers: {
              openai: {
                api: "openai-responses",
                baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
                apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
                models: [],
              },
            },
          },
          agents: {
            defaults: {
              workspace: instance.state.workspaceDir,
              model: { primary: model },
              models: { [model!]: { agentRuntime: { id: "openclaw" } } },
            },
          },
          plugins: {
            slots: { memory: "knowledge" },
            load: { paths: [hook] },
            entries: {
              "history-barrier": { enabled: true, hooks: { allowConversationAccess: true } },
            },
          },
          tools: {
            codeMode: false,
            toolSearch: {
              mode: "tools",
              exclude: ["sessions_list", "sessions_history", "knowledge_status"].map((name) => ({
                name,
              })),
            },
          },
        });
        await instance.startGateway();
        async function rpc<T>(method: string, params: object, timeout = 30000): Promise<T> {
          const response = await instance.cli(
            [
              "gateway",
              "call",
              method,
              "--json",
              "--timeout",
              String(timeout),
              "--params",
              JSON.stringify(params),
            ],
            { timeoutMs: timeout + 5000 },
          );
          expect(response.code, response.stderr).toBe(0);
          return JSON.parse(response.stdout);
        }
        for (const [key, message] of [
          [
            readable,
            "The Harbor Clock team chose cobalt glass because it stays legible underwater.",
          ],
          [missing, "This conversation is temporary."],
        ]) {
          await rpc("sessions.create", { key, agentId: "main" });
          await rpc("chat.inject", { sessionKey: key, message });
        }
        const { key: sessionKey } = await rpc<{ key: string }>("sessions.create", {
          agentId: "main",
          displayName: "Scribe · Learn from conversations",
          surface: "plugin-dock",
        });
        const {
          result: { grants },
        } = await rpc<{ result: { grants: { revision: string } } }>("plugins.sessionAction", {
          pluginId: "knowledge",
          actionId: "stores_snapshot",
          payload: {},
        });
        expect(
          await rpc("plugins.sessionAction", {
            pluginId: "knowledge",
            actionId: "stores_grant",
            payload: { expectedRevision: grants.revision, sessionKey, access: "read-write" },
          }),
        ).toMatchObject({ ok: true, result: { outcome: "applied" } });
        const { runId } = await rpc<{ runId: string }>("chat.send", {
          agentId: "main",
          sessionKey,
          message: setupPrompt(
            scribeSetup("conversations", "once", { scope: "active", since: "30d" }, "UTC"),
          ),
          idempotencyKey: setupIdempotencyKey("conversations", sessionKey, randomUUID()),
        });
        const done = rpc("agent.wait", { runId, timeoutMs: 180000 }, 190000);
        await withinTest(
          awaitGateBeforeSettlement(
            receipts.waitFor(missing, "listed"),
            done,
            "Scribe finished before listing the fixture",
          ),
          signal,
        );
        try {
          expect(await rpc("sessions.delete", { key: missing })).toMatchObject({ deleted: true });
        } finally {
          receipts.release(missing, "deleted");
        }
        await withinTest(
          awaitGateBeforeSettlement(
            receipts.waitFor(missing, "No session found: " + missing),
            done,
            "Scribe did not read the vanished conversation",
          ),
          signal,
        );
        expect(await done).toMatchObject({ status: "ok" });
        const lookup = await rpc<{ result: { hits: { record: { id: string } }[] } }>(
          "plugins.sessionAction",
          {
            pluginId: "knowledge",
            actionId: "lookup",
            payload: { query: "Knowledge scribe checkpoint · Learn from conversations" },
            agentId: "main",
          },
        );
        const [hit] = lookup.result.hits;
        if (!hit) {
          throw new Error("Scribe did not create its checkpoint");
        }
        expect(lookup.result.hits).toHaveLength(1);
        const checkpoint = await rpc<{ result: { record: { body: string } } }>(
          "plugins.sessionAction",
          {
            pluginId: "knowledge",
            actionId: "record_detail",
            payload: { id: hit.record.id },
            agentId: "main",
          },
        );
        expect(checkpoint.result.record.body).toContain(readable);
        expect(checkpoint.result.record.body).not.toContain(missing);
        const transcript = await rpc<{
          messages: { role: string; content: { text?: string }[] }[];
        }>("chat.history", { sessionKey, limit: 5 });
        const answer = transcript.messages.findLast((message) => message.role === "assistant");
        expect(answer?.content.map((block) => block.text).join(" ")).toMatch(
          /Scribe status:\s*done/i,
        );
      },
      () => receipts.close(),
      () => instance.cleanup(),
    );
  },
);
