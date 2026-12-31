import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { dispatchInboundMessage } from "../auto-reply/dispatch.js";
import { createReplyDispatcher } from "../auto-reply/reply/reply-dispatcher.js";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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
  spawn?: Record<string, unknown>;
  report?: string;
  yields?: boolean;
  live?: number;
}>([
  { parent: "answers in plain text", answer: parentAnswer, shown: [parentAnswer] },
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
])(
  "a chat whose agent $parent about a finished subagent",
  { timeout: 180_000 },
  async (
    {
      answer,
      shown,
      toolsBySender,
      reads,
      spawn,
      messages: messageSettings,
      report = childResult,
      yields = false,
      live,
    },
    { signal },
  ) => {
    await withInvitedGuestGateway(
      signal,
      async ({ sender, events, providerReplies }) => {
        const messages: string[] = [];
        await activateTestChannelRegistry(
          createTestRegistry([
            {
              pluginId: "telegram",
              source: "test",
              plugin: createOutboundTestPlugin({
                id: "telegram",
                outbound: {
                  deliveryMode: "direct",
                  sendText: async ({ text }) => {
                    messages.push(text);
                    return { channel: "telegram", messageId: `text-${messages.length}` };
                  },
                },
              }),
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
        expect(replies).toEqual(messageSettings || yields ? [] : ["Started."]);
        parentPaused.resolve();
        await vi.waitFor(() => expect(resultTurns).toBeGreaterThan(0), { timeout: 60_000 });
        await vi
          .waitFor(() => expect(messages.length).toBeGreaterThan(shown.length), { timeout: 15_000 })
          .catch(() => undefined);
        expect(messages).toEqual(shown);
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
