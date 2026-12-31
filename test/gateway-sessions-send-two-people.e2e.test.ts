import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { openNodeSqliteDatabase } from "../src/infra/node-sqlite.js";
import { readSentTo, sentSessionMessages } from "../ui/src/lib/chat/sent-session-messages.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectProxiedRestartOperator,
  restartResumeEnv,
  restartToolNames,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { readRequestText } from "./helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "./helpers/openai-responses-model-fixture.js";
import {
  isCompletionCheckRequest,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";

const TEXT = "MESSAGE-FROM-BOB";
const SHARED = "agent:main:dashboard:shared";
const BOB_CHAT = "agent:main:dashboard:bob-own";
const ORIGIN = "https://control.restart.example.test";
const SCOPES = ["operator.read", "operator.write"];
const people = { alice: "alice@restart.example.test", bob: "bob@restart.example.test" };
type Person = keyof typeof people;

it.skipIf(process.platform === "win32").for(["unread", "read"] as const)(
  "delivers one person's message to another person's running turn once across a restart: %s",
  { timeout: 400_000 },
  async (variant, { signal }) => {
    let restarted = false;
    let sequence = 0;
    const accepted = createDeferred();
    const requests: { restarted: boolean; copies: number }[] = [];
    const model = await startOpenAiResponsesModelServer({
      modelId: "gpt-5.4",
      bindError: "Expected isolated model",
      onRequest: async (request, response) => {
        const raw = await readRequestText(request);
        const body = JSON.parse(raw) as Record<string, unknown>;
        const ordinal = ++sequence;
        const reply = (text: string) =>
          writeOpenAiResponsesText(response, {
            text,
            messageId: `msg_${ordinal}`,
            responseId: `resp_${ordinal}`,
          });
        const tools = isCompletionCheckRequest(raw) ? [] : restartToolNames(body);
        const call = (name: string, args: object) => {
          const direct = tools.includes(name);
          writeRestartToolCall(
            response,
            "people",
            direct ? name : "dispatch_action",
            direct ? args : { id: name, args },
            ordinal,
          );
        };
        if (!tools.length) {
          reply("Title");
          return;
        }
        if (raw.includes("BOB-TASK")) {
          if (raw.includes("function_call_output")) {
            accepted.resolve();
            reply("Sent.");
          } else {
            call("sessions_send", { sessionKey: SHARED, message: TEXT, timeoutSeconds: 0 });
          }
          return;
        }
        requests.push({ restarted, copies: raw.split(TEXT).length - 1 });
        if (restarted) {
          reply("Done.");
        } else if (variant === "read" && !raw.includes(TEXT)) {
          await accepted.promise;
          call("exec", { command: "printf STEP" });
        }
      },
    });
    const base = restartResumeConfig(buildMockOpenAiResponsesProvider(`${model.baseUrl}/v1`));
    const instance = await createOpenClawTestInstance({
      name: "send-two-people",
      signal,
      gracefulShutdownTimeoutMs: 60_000,
      config: {
        ...base,
        tools: {
          ...base.tools,
          allow: [...(base.tools?.allow ?? []), "sessions_send"],
          sessions: { visibility: "all" },
        },
        gateway: {
          ...base.gateway,
          trustedProxies: ["127.0.0.1", "::1"],
          auth: {
            mode: "trusted-proxy",
            token: undefined,
            trustedProxy: {
              userHeader: "x-forwarded-user",
              requiredHeaders: ["x-forwarded-proto"],
              allowLoopback: true,
              deviceAutoApprove: { enabled: true, scopes: [...SCOPES] },
            },
            identityScopes: { [people.alice]: [...SCOPES], [people.bob]: [...SCOPES] },
          },
          controlUi: { enabled: false, allowedOrigins: [ORIGIN] },
        },
      },
      env: restartResumeEnv,
    });
    const clients = new Map<Person, Awaited<ReturnType<typeof connectProxiedRestartOperator>>>();
    const start = async () => {
      await instance.startGateway();
      for (const name of ["alice", "bob"] as const) {
        clients.set(
          name,
          await connectProxiedRestartOperator(instance, {
            user: people[name],
            origin: ORIGIN,
            scopes: [...SCOPES],
            signal,
          }),
        );
      }
    };
    const close = async () => {
      for (const client of clients.values()) {
        await client.close();
      }
      clients.clear();
    };
    const send = (name: Person, sessionKey: string, message: string) =>
      clients.get(name)!.call("chat.send", {
        sessionKey,
        message,
        idempotencyKey: randomUUID(),
        deliver: false,
      });
    const history = async (name: Person, sessionKey: string) =>
      (await clients.get(name)!.call<{ messages: unknown[] }>("chat.history", { sessionKey }))
        .messages;
    const card = async () => {
      const project = sentSessionMessages(
        (item) => isRecord(item.message) && item.message.role === "user",
      );
      const sent = (await history("bob", BOB_CHAT))
        .flatMap((message, index) => project({ kind: "message", key: String(index), message }))
        .map((item) => readSentTo(item.message))
        .at(-1);
      const { inputReceipts = [] } = await clients
        .get("bob")!
        .call<{ inputReceipts?: { state: string; cancelled?: true }[] }>("sessions.get", {
          key: SHARED,
          limit: 1,
          inputRunIds: [sent?.runId ?? "no-card"],
        });
      return {
        state: sent?.state,
        receipts: inputReceipts.map((receipt) => [receipt.state, receipt.cancelled === true]),
      };
    };
    const origins = () => {
      const database = openNodeSqliteDatabase(
        path.join(instance.state.agentDir("main"), "openclaw-agent.sqlite"),
      );
      try {
        return database
          .prepare(
            "SELECT origin_source_json AS origin FROM session_pending_inputs WHERE message_json LIKE ?",
          )
          .all(`%${TEXT}%`)
          .map((row) => {
            const { origin } = row as { origin: string | null };
            const source = JSON.parse(origin ?? "{}") as { snapshot?: { profileId?: string } };
            return source.snapshot?.profileId;
          });
      } finally {
        database.close();
      }
    };
    try {
      await start();
      const { profile: bob } = await clients
        .get("bob")!
        .call<{ profile: { id: string } }>("users.self", {});
      await clients
        .get("alice")!
        .call("sessions.create", { key: SHARED, agentId: "main", visibility: "shared" });
      await clients.get("bob")!.call("sessions.create", { key: BOB_CHAT, agentId: "main" });
      await send("alice", SHARED, "ALICE-TASK: a long turn.");
      await vi.waitUntil(() => requests.length > 0, { timeout: 60_000 });
      await send("bob", BOB_CHAT, "BOB-TASK: tell the shared chat.");
      await accepted.promise;
      if (variant === "read") {
        await vi.waitUntil(() => requests.some((entry) => entry.copies > 0), { timeout: 60_000 });
      }
      const before = { card: await card(), origins: origins() };
      const child = instance.child;
      assert(child);
      const exited = once(child, "exit");
      expect(child.kill("SIGTERM")).toBe(true);
      await exited;
      await close();
      await instance.stopGateway();
      restarted = true;
      await start();
      await vi.waitUntil(() => requests.some((entry) => entry.restarted && entry.copies > 0), {
        timeout: 90_000,
      });
      if (variant === "unread") {
        expect(before).toEqual({
          card: { state: "queued", receipts: [["pending", false]] },
          origins: [bob.id],
        });
      }
      await vi.waitFor(async () => expect((await card()).receipts).toEqual([["consumed", false]]), {
        timeout: 60_000,
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 10_000);
      });
      const messages = await history("alice", SHARED);
      const copies = messages.filter(
        (message) => isRecord(message) && JSON.stringify(message).includes(TEXT),
      );
      expect(copies, JSON.stringify(messages).slice(0, 4_000)).toHaveLength(1);
      expect(copies[0]).toMatchObject({
        role: "user",
        provenance: { kind: "inter_session", sourceSessionKey: BOB_CHAT },
      });
      expect(Math.max(...requests.map((entry) => entry.copies))).toBe(1);
      expect(JSON.stringify(await history("bob", BOB_CHAT))).not.toContain("did not deliver");
    } catch (error) {
      process.stderr.write(`${JSON.stringify(requests)}\n${instance.logs().slice(-12_000)}\n`);
      throw error;
    } finally {
      await close();
      await instance.cleanup();
      await model.close();
    }
  },
);
