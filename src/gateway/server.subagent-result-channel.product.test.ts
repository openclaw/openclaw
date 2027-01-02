import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { listSubagentRunsForRequester } from "../agents/subagents/registry/subagent-registry-read.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { dispatchInboundMessage } from "../auto-reply/dispatch.js";
import { createReplyDispatcher } from "../auto-reply/reply/reply-dispatcher.js";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { addTestHook } from "../plugins/hooks.test-helpers.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import {
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  activateTestChannelRegistry,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../test-utils/channel-plugins.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  capturedGatewayContext,
  generatedMediaGateway,
} from "./generated-media-gateway.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

vi.mock("../plugins/prepared-message-tool-catalog.js", async (original) => ({
  ...(await original<typeof import("../plugins/prepared-message-tool-catalog.js")>()),
  getPreparedMessageToolCatalog: () => undefined,
  getPreparedMessageToolCatalogForRegistry: () => undefined,
}));

const task = "Check the nightly build.";
const childResult = "RAW_CHILD_RESULT_7d21";
const parentAnswer = "The nightly build is green.";
const saved = [expect.stringMatching(/nightly build.*finished.*ask/is)];

afterEach(() => resetSubagentRegistryForTests({ persist: false }));

it.for<{
  parent: string;
  answer: string | undefined;
  shown: unknown[];
  messages?: OpenClawConfig["messages"];
  toolsBySender?: NonNullable<OpenClawConfig["tools"]>["toolsBySender"];
  reads?: boolean;
  sends?: { target?: string; message: string }[];
  spawn?: Record<string, unknown>;
  report?: string;
  yields?: boolean;
  live?: number;
  thread?: string;
  movedTo?: string;
}>([
  ...(["automatic", "message_tool"] as const).map((visibleReplies) => ({
    parent: `also writes to another chat with ${visibleReplies} replies`,
    answer: "NO_REPLY",
    shown: ["The build is done.", parentAnswer],
    messages: { visibleReplies },
    sends: [
      { target: "telegram:200", message: "The build is done." },
      { target: "telegram:100", message: parentAnswer },
    ],
  })),
  { parent: "answers in plain text", answer: parentAnswer, shown: [parentAnswer] },
  {
    parent: "answers with the message tool",
    answer: "NO_REPLY",
    shown: [parentAnswer],
    sends: [{ message: parentAnswer }],
  },
  {
    parent: "skips the message tool and answers in plain text",
    answer: parentAnswer,
    shown: [parentAnswer],
    messages: { visibleReplies: "message_tool" },
  },
  {
    parent: "reads the whole of a long report",
    answer: parentAnswer,
    shown: [parentAnswer],
    report: `${"All checks passed. ".repeat(500)}Last line of the report.`,
  },
  { parent: "writes nothing", answer: "", shown: saved },
  { parent: "fails", answer: undefined, shown: saved },
  { parent: "decides to stay silent", answer: "NO_REPLY", shown: [] },
  {
    parent: "reviews privately",
    answer: parentAnswer,
    shown: [],
    spawn: { completionTarget: "parent" },
    live: 0,
  },
  {
    parent: "yielded for a private helper and answers",
    answer: parentAnswer,
    shown: [parentAnswer],
    spawn: { completionTarget: "parent" },
    yields: true,
    live: 1,
  },
  {
    parent: "may not read files for this sender",
    answer: parentAnswer,
    shown: [parentAnswer],
    toolsBySender: { "id:100": { deny: ["read"] } },
    reads: false,
  },
  {
    parent: "may read files only for this sender",
    answer: parentAnswer,
    shown: [parentAnswer],
    toolsBySender: { "id:100": {}, "*": { deny: ["read"] } },
    reads: true,
  },
  {
    parent: "was asked in a thread and answers",
    answer: parentAnswer,
    shown: [parentAnswer],
    thread: "7",
  },
  {
    parent: "was asked in a thread that a plugin moves and answers",
    answer: parentAnswer,
    shown: [parentAnswer],
    thread: "7",
    movedTo: "9",
  },
])(
  "a chat whose agent $parent about a finished subagent",
  { timeout: 180_000 },
  async (
    {
      answer,
      shown,
      toolsBySender,
      reads,
      sends = [],
      spawn,
      messages: messageSettings,
      report = childResult,
      yields = false,
      live,
      thread,
      movedTo,
    },
    { signal },
  ) => {
    await withInvitedGuestGateway(
      signal,
      async ({ sender, events, providerReplies }) => {
        const messages: string[] = [];
        const places: unknown[] = [];
        await activateTestChannelRegistry(
          createTestRegistry([
            {
              pluginId: "telegram",
              source: "test",
              plugin: {
                ...createOutboundTestPlugin({
                  id: "telegram",
                  outbound: {
                    deliveryMode: "direct",
                    sendText: async ({ text, to, threadId }) => {
                      messages.push(text);
                      places.push({ to, threadId: threadId?.toString() });
                      return { channel: "telegram", messageId: `text-${messages.length}` };
                    },
                  },
                }),
                ...(sends.length
                  ? {
                      config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
                      messaging: { targetResolver: { looksLikeId: () => true } },
                      actions: { describeMessageTool: () => ({ actions: ["send" as const] }) },
                    }
                  : {}),
              },
            },
          ]),
        );
        let sequence = 0;
        let resultTurns = 0;
        let didRead: boolean | undefined;
        let didYield = false;
        const parentPaused = Promise.withResolvers<void>();
        providerReplies.reply = (body, response) => {
          const say = (text: string) => {
            const id = `result-channel-${++sequence}`;
            writeOpenAiResponsesText(response, { text, messageId: id, responseId: `${id}-r` });
          };
          if (body.includes("Generate a concise session title")) {
            say("Nightly build");
          } else if (!body.includes("Please start.")) {
            if (yields) {
              void parentPaused.promise.then(() => say(report));
            } else {
              say(report);
            }
          } else if (body.includes(report)) {
            resultTurns += 1;
            if (reads !== undefined && resultTurns === 1) {
              writeToolCall(response, "read", { path: path.resolve("LICENSE") });
              return;
            }
            const send = sends[resultTurns - 1];
            if (send) {
              writeToolCall(response, "message", { action: "send", ...send });
              return;
            }
            didRead = reads === undefined ? undefined : body.includes("MIT License");
            if (answer === undefined) {
              response.writeHead(400, { "content-type": "application/json" });
              response.end(
                JSON.stringify({ error: { message: "Bad input", type: "invalid_request_error" } }),
              );
            } else {
              say(answer);
            }
          } else if (yields && !didYield && body.includes("function_call_output")) {
            didYield = true;
            writeToolCall(response, "sessions_yield", {});
          } else if (body.includes("function_call_output")) {
            say("Started.");
          } else {
            writeToolCall(response, "sessions_spawn", { task, label: "nightly build", ...spawn });
          }
        };
        await sender.request("test-media.context", {}, { signal });
        const registry = getActivePluginRegistry();
        const context = capturedGatewayContext();
        if (!registry || !context) {
          throw new Error("Test Gateway is not ready");
        }
        if (movedTo) {
          addTestHook({
            registry,
            pluginId: "test-media",
            hookName: "subagent_delivery_target",
            handler: async () => ({
              origin: { channel: "telegram", to: "telegram:100", threadId: movedTo },
            }),
          });
        }
        const sessionKey = "agent:main:telegram:direct:100";
        await sender.request("sessions.messages.subscribe", { key: sessionKey }, { signal });
        const replies: string[] = [];
        await withPluginRuntimeGatewayContextResolver(
          context,
          () =>
            withPluginRuntimeRegistryScope(registry, () =>
              dispatchInboundMessage({
                ctx: {
                  Body: "Please start.",
                  RawBody: "Please start.",
                  BodyForAgent: "Please start.",
                  From: "telegram:100",
                  To: "telegram:100",
                  ChatType: "direct",
                  Provider: "telegram",
                  Surface: "telegram",
                  AccountId: "default",
                  MessageThreadId: thread,
                  SenderId: "100",
                  SessionKey: sessionKey,
                  InboundAccessAuthorized: true,
                },
                cfg: getRuntimeConfig(),
                dispatcher: createReplyDispatcher({
                  deliver: async ({ text }) => {
                    replies.push(text ?? "");
                  },
                }),
              }),
            ),
          { inheritRequestScope: false },
        );
        expect(replies).toEqual(
          messageSettings?.visibleReplies === "message_tool" || yields ? [] : ["Started."],
        );
        parentPaused.resolve();
        await vi.waitFor(() => expect(resultTurns).toBeGreaterThan(0), { timeout: 60_000 });
        await vi
          .waitFor(() => expect(messages.length).toBeGreaterThan(shown.length), { timeout: 15_000 })
          .catch(() => undefined);
        expect(messages).toEqual(shown);
        for (const [index, { target }] of sends.entries()) {
          expect(places[index]).toMatchObject({ to: target ?? "telegram:100" });
        }
        if (thread) {
          expect(places).toEqual([{ to: "telegram:100", threadId: movedTo ?? thread }]);
        }
        if (live !== undefined) {
          const answers = events.sender.filter(
            ({ event, payload }) =>
              event === "chat" && JSON.stringify(payload).includes(parentAnswer),
          );
          const finals = answers.filter(({ payload }) =>
            JSON.stringify(payload).includes('"state":"final"'),
          );
          expect(finals).toHaveLength(live);
          expect(answers.length > 0).toBe(live > 0);
        }
        expect(didRead).toBe(reads);
      },
      {
        ...generatedMediaGateway,
        messages: messageSettings,
        tools: {
          ...generatedMediaGateway.tools,
          allow: ["sessions_spawn", "read", "message", ...(yields ? ["sessions_yield"] : [])],
          toolsBySender,
        },
      },
    );
  },
);

it.for([
  { turn: "was still reading it", cutOff: childResult, shown: 0 },
  { turn: "came after the one that read it", cutOff: "Keep working.", shown: 1 },
])(
  "a private result is read once when a restart cuts off a turn that $turn",
  { timeout: 180_000 },
  async ({ cutOff, shown }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const { key } = await fixture.sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", label: "Nightly build" },
          { signal },
        );
        const target = { agentId: "main", sessionKey: key };
        const interrupted = createDeferred();
        const resumed: string[] = [];
        let restarted = false;
        let sequence = 0;
        fixture.providerReplies.reply = (body, response) => {
          const say = (text: string) => {
            const id = `restart-${++sequence}`;
            writeOpenAiResponsesText(response, { text, messageId: id, responseId: `${id}-r` });
          };
          if (body.includes("Generate a concise session title")) {
            say("Nightly build");
          } else if (!body.includes("Please start.")) {
            say(childResult);
          } else if (restarted) {
            resumed.push(body);
            say(body.includes("Anything else?") ? "No." : parentAnswer);
          } else if (body.includes(cutOff)) {
            interrupted.resolve();
          } else if (body.includes(childResult)) {
            say("Reviewed.");
          } else if (body.includes("function_call_output")) {
            say("Started.");
          } else {
            writeToolCall(response, "sessions_spawn", {
              task,
              label: "nightly build",
              completionTarget: "parent",
            });
          }
        };
        const send = (message: string) =>
          fixture.sender.request(
            "chat.send",
            { ...target, message, idempotencyKey: message },
            { signal },
          );
        const delivered = () =>
          vi.waitFor(
            () => expect(listSubagentRunsForRequester(key)[0]?.delivery?.status).toBe("delivered"),
            { timeout: 60_000 },
          );
        await send("Please start.");
        if (cutOff !== childResult) {
          await delivered();
          await send(cutOff);
        }
        await withinTest(interrupted.promise, signal);
        await fixture.restart(async () => {
          restarted = true;
          await resetSubagentRegistryForTests({ persist: false });
        });
        await vi.waitFor(() => expect(resumed).toHaveLength(1), { timeout: 60_000 });
        await delivered();
        await sleep(5_000, undefined, { signal });
        const { messages } = await fixture.sender.request<{ messages: unknown[] }>(
          "chat.history",
          target,
          { signal },
        );
        expect(JSON.stringify(messages).split(parentAnswer)).toHaveLength(shown + 1);
        await send("Anything else?");
        await vi.waitFor(() => expect(resumed).toHaveLength(2), { timeout: 60_000 });
        for (const body of resumed) {
          expect(body.split(childResult)).toHaveLength(2);
          expect(body.split("The Gateway restarted while you were working.")).toHaveLength(2);
        }
      },
      {
        ...generatedMediaGateway,
        tools: { ...generatedMediaGateway.tools, allow: ["sessions_spawn"] },
      },
    );
  },
);
