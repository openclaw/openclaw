import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { loadPublishedGatewayReplyDispatchRuntime } from "../agents/prepared-model-runtime.js";
import { hasGlobalHooks } from "../plugins/hook-runner-global.js";
import type { PluginHookHandlerMap } from "../plugins/hook-types.js";
import { addTestHook } from "../plugins/hooks.test-helpers.js";
import { requireActivePluginRegistry } from "../plugins/runtime.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import type { SessionsListResult } from "./session-utils.types.js";

it("rewrites started and cooldown failures from their respective hook scopes", async () => {
  const live: unknown[] = [];
  const fixture = createChatFixture("failure-rewrite", {
    configure: (cfg) => ({
      ...cfg,
      agents: {
        ownership: "explicit",
        entries: { main: {}, other: {} },
        defaults: { ...cfg.agents?.defaults, utilityModel: "" },
      },
    }),
    respond: async (_body, _session, res) => {
      const error = { code: "invalid_api_key", message: "Incorrect API key provided" };
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error }));
      return undefined;
    },
    onEvent: ({ event, payload }) => {
      const chat = asOptionalRecord(payload);
      if (event === "chat" && chat?.state === "error") {
        live.push(chat.errorMessage);
      }
    },
  });
  onTestFinished(() => fixture.close());
  await fixture.start();
  const { client } = fixture;
  const agentId = "other";
  const runtime = await loadPublishedGatewayReplyDispatchRuntime({ agentId });
  assert(runtime);
  const notice = "Please try again later.";
  const handler: PluginHookHandlerMap["reply_payload_sending"] = ({ payload, sessionKey }) =>
    payload.isError && sessionKey !== "agent:other:unchanged"
      ? { payload: { ...payload, text: notice } }
      : undefined;
  const hook = { pluginId: "test", hookName: "reply_payload_sending" as const, handler };
  addTestHook({ registry: runtime.inboundPluginRegistry, ...hook });
  expect(hasGlobalHooks(hook.hookName)).toBe(false);
  for (const stage of ["started", "cooldown", "unchanged"]) {
    if (stage === "cooldown") {
      addTestHook({ registry: requireActivePluginRegistry(), ...hook });
    }
    const sessionKey = "agent:other:" + stage;
    await client.request("sessions.create", { key: sessionKey, agentId });
    const runId = randomUUID();
    await client.request("chat.send", { sessionKey, message: "Hello", idempotencyKey: runId });
    await client.request("agent.wait", { runId, timeoutMs: 30000 }, { timeoutMs: 35000 });
    expect(fixture.errors).toEqual([]);
    expect(fixture.requests).toHaveLength(1);
    const expected = stage === "unchanged" ? expect.stringContaining("mock-openai") : notice;
    await vi.waitFor(() => expect(live).toEqual([expected]));
    live.length = 0;
    type History = { messages: { content: unknown }[] };
    const { messages } = await client.request<History>("chat.history", { sessionKey });
    const notices = messages.filter((message) => message.content === notice);
    expect(notices).toHaveLength(stage === "unchanged" ? 0 : 1);
    const { sessions } = await client.request<SessionsListResult>("sessions.list", {});
    expect(sessions.find((row) => row.key === sessionKey)?.lastRunError).toEqual(expected);
  }
}, 180_000);
