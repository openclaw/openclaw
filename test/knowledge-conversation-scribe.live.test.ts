import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { expect, it } from "vitest";
import { setupPrompt, scribeSetup, setupIdempotencyKey } from "../extensions/knowledge/test-api.js";
import { GATEWAY_CLIENT_IDS } from "../packages/gateway-protocol/src/client-info.js";
import { isLiveTestEnabled } from "../src/agents/live-test-config.js";
import type { AgentWaitResult } from "../src/agents/run-wait.types.js";
import type { GatewayClient } from "../src/gateway/client.js";
import { loadOrCreateDeviceIdentity } from "../src/infra/device-identity.js";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "./helpers/fixture-receipts.js";
import { acquireGatewayTestClient } from "./helpers/gateway-client.js";
import { storeLiveApiKeyProfile } from "./helpers/live-api-key-profile.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const model = process.env.OPENCLAW_LIVE_KNOWLEDGE_SCRIBE_MODEL;

it.skipIf(!isLiveTestEnabled() || !model)(
  "learns from the remaining conversation when a listed session disappears",
  { timeout: 900_000 },
  async ({ signal }) => {
    const instance = await createOpenClawTestInstance({
      name: "knowledge-scribe-missing-history",
      signal,
      env: {
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_SKIP_CRON: "0",
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
        OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
      },
    });
    let ui: GatewayClient | undefined;
    const receipts = await openFixtureReceiptChannel();
    const readable = "agent:main:harbor-clock";
    const trace = instance.state.path("scribe-reads.jsonl");
    const inventoryTrace = instance.state.path("scribe-inventory.jsonl");
    await runQaGatewayFixture(
      async () => {
        const hook = instance.state.path("history-barrier.mjs");
        const runIdPrefix = "knowledge:scribe:conversations:";
        await fs.writeFile(
          hook,
          `${fixtureReceiptClientSource(receipts.endpoint)}
import { appendFileSync } from "node:fs";
export default { id: "history-barrier", register(api) {
  api.on("after_tool_call", e => {
    if (!e.runId?.startsWith(${JSON.stringify(runIdPrefix)}) || !["sessions_list", "sessions_history"].includes(e.toolName)) return;
    const result = e.result?.details ?? JSON.parse(e.result.content[0].text);
    if (e.toolName === "sessions_list") {
      appendFileSync(${JSON.stringify(inventoryTrace)}, JSON.stringify({ listed: result.sessions?.length, activeOnly: e.params.activeOnly, archived: e.params.archived, visibility: result.visibility?.mode }) + "\\n");
      for (const row of result.sessions ?? []) sendReceipt(row.key, "listed");
    } else {
      appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ key: e.params.sessionKey, error: result.error, messages: result.messages?.length }) + "\\n");
    }
  });
  api.on("before_tool_call", async e => {
    if (e.runId?.startsWith(${JSON.stringify(runIdPrefix)}) && e.toolName === "sessions_history") await awaitRelease("race", "deleted");
  });
} };`,
        );
        await instance.state.writeConfig({
          gateway: {
            mode: "local",
            port: instance.port,
            auth: { mode: "token", token: instance.gatewayToken },
          },
          models: {
            providers: model?.startsWith("ollama/")
              ? { ollama: { api: "ollama", baseUrl: "http://127.0.0.1:11434", models: [] } }
              : {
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
              timeoutSeconds: 600,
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
          if (response.code !== 0) {
            const error = (response.stderr.trim() || response.stdout.trim())
              .replaceAll(instance.gatewayToken, "<test-token>")
              .replaceAll(process.env.OPENAI_API_KEY || "<unset>", "<provider-key>");
            throw new Error(`${method} failed: ${error.slice(0, 2_000)}`);
          }
          return JSON.parse(response.stdout);
        }
        await rpc("sessions.create", { key: readable, agentId: "main" });
        await rpc("chat.inject", {
          sessionKey: readable,
          message: "The Harbor Clock team chose cobalt glass because it stays legible underwater.",
        });
        const local = model!.startsWith("ollama/");
        const profileId = await storeLiveApiKeyProfile(instance, {
          agentId: "main",
          provider: local ? "ollama" : "openai",
          apiKey: local ? "ollama-local" : process.env.OPENAI_API_KEY,
        });
        const job = await rpc<{ id: string }>("cron.add", {
          agentId: "main",
          name: "Temporary history source",
          enabled: false,
          schedule: { kind: "every", everyMs: 86_400_000 },
          sessionTarget: "isolated",
          wakeMode: "next-heartbeat",
          payload: {
            kind: "agentTurn",
            model: `${model}@${profileId}`,
            message: "Reply only OK.",
            toolsAllow: [],
          },
          delivery: { mode: "none" },
        });
        const missing = `agent:main:cron:${job.id}`;
        expect(
          await rpc("cron.run", { id: job.id, mode: "force", waitTimeoutMs: 90_000 }, 100_000),
        ).toMatchObject({ run: { status: "ok", completionStatus: "succeeded" } });
        const inventory = await rpc<{ sessions: { key: string }[] }>("sessions.list", {
          agentId: "main",
          limit: 100,
        });
        expect(inventory.sessions.map(({ key }) => key)).toEqual(
          expect.arrayContaining([missing, readable]),
        );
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
        // Only the operator Control UI can start a bound Scribe; a CLI send is ordinary chat.
        const build: { buildId?: string } = JSON.parse(
          await fs.readFile("dist/build-info.json", "utf8"),
        );
        if (!build.buildId || build.buildId === "dev") {
          throw new Error("Knowledge Scribe live proof requires a built checkout");
        }
        ui = await acquireGatewayTestClient(
          {
            url: instance.url,
            origin: `http://127.0.0.1:${instance.port}`,
            token: instance.gatewayToken,
            deviceIdentity: loadOrCreateDeviceIdentity({
              path: instance.state.path("scribe-ui", "client", "credentials.sqlite"),
            }),
            clientName: GATEWAY_CLIENT_IDS.CONTROL_UI,
            clientBuildId: build.buildId,
            mode: "webchat",
            scopes: ["operator.admin", "operator.read", "operator.write"],
          },
          {
            signal,
            timeoutMs: 30_000,
            timeoutMessage: "Scribe Control UI did not connect",
            closeMessage: "Scribe Control UI disconnected during connect",
          },
        );
        const { runId } = await ui.request<{ runId: string }>("chat.send", {
          toolBindings: { knowledge_scribe: "conversations" },
          agentId: "main",
          sessionKey,
          message: setupPrompt(
            scribeSetup("conversations", "once", { scope: "active", since: "30d" }, "UTC"),
          ),
          idempotencyKey: setupIdempotencyKey("conversations", sessionKey, randomUUID()),
        });
        const done = rpc<AgentWaitResult>("agent.wait", { runId, timeoutMs: 600_000 }, 610_000);
        const first = await withinTest(
          Promise.race([receipts.waitFor(missing, "listed").then(() => "listed" as const), done]),
          signal,
        );
        if (first !== "listed") {
          const history = await rpc<{
            messages: {
              role: string;
              toolName?: string;
              content?: { type?: string; text?: string; name?: string }[];
            }[];
          }>("chat.history", { sessionKey, limit: 30 });
          const last = history.messages.findLast((message) => message.role === "assistant");
          const reply =
            first.terminalReply?.disposition === "visible"
              ? first.terminalReply.text
              : Array.isArray(last?.content)
                ? last.content
                    .filter((block) => block.type === "text")
                    .map((block) => block.text)
                    .join(" ")
                : undefined;
          const tools = history.messages.flatMap((message) =>
            message.toolName
              ? [message.toolName]
              : Array.isArray(message.content)
                ? message.content.flatMap((block) => block.name ?? [])
                : [],
          );
          const diagnostic = JSON.stringify({
            wait: first.status,
            reason: first.error ?? first.stopReason,
            inventory: await fs
              .readFile(inventoryTrace, "utf8")
              .catch(() => "no inventory receipt"),
            reply,
            tools,
          })
            .replaceAll(instance.gatewayToken, "<test-token>")
            .replaceAll(process.env.OPENAI_API_KEY || "<unset>", "<provider-key>");
          throw new Error(
            `No listed cron source before agent.wait returned: ${diagnostic.slice(0, 1800)}`,
          );
        }
        try {
          expect(await rpc("cron.remove", { id: job.id })).toMatchObject({ removed: true });
        } finally {
          receipts.release("race", "deleted");
        }
        expect(await done).toMatchObject({ status: "ok" });
        const reads = (await fs.readFile(trace, "utf8"))
          .trim()
          .split("\n")
          .map((line): { key: string; error?: string; messages?: number } => JSON.parse(line));
        const claims = await rpc<{ result: { total: number; records: { text: string }[] } }>(
          "plugins.sessionAction",
          {
            pluginId: "knowledge",
            actionId: "records",
            payload: { kind: "claim" },
            agentId: "main",
          },
        );
        const transcript = await rpc<{
          messages: { role: string; content: { text?: string }[] }[];
        }>("chat.history", { sessionKey, limit: 5 });
        const answer = transcript.messages.findLast((message) => message.role === "assistant");
        const final = answer?.content.map((block) => block.text).join(" ");
        expect(reads.filter(({ key }) => key === missing)).toEqual([
          { key: missing, error: `No session found: ${missing}` },
        ]);
        expect(reads.some(({ key }) => key === sessionKey)).toBe(false);
        expect(
          reads
            .slice(reads.findIndex(({ key }) => key === missing) + 1)
            .some(({ key, messages }) => key === readable && (messages ?? 0) > 0),
        ).toBe(true);
        expect(claims.result.total, `Scribe reported: ${final}`).toBe(1);
        expect(claims.result.records[0]?.text).toMatch(/cobalt glass/i);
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
        expect(checkpoint.result.record.body).not.toContain(sessionKey);
        expect(final).toMatch(/Scribe status:\s*done/i);
      },
      () => ui?.stopAndWait(),
      () => receipts.close(),
      () => instance.cleanup(),
    );
  },
);
