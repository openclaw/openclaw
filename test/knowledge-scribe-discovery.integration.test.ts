import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createToolResultsFixture,
  setupPrompt,
  scribeSetup,
} from "../extensions/knowledge/test-api.js";
import { prepareCatalogExecutor } from "../src/agents/embedded-agent-runner/run/attempt-stream-prepare.test-support.js";
import { buildEmbeddedRunPayloads } from "../src/agents/embedded-agent-runner/run/payloads.js";
import type { EmbeddedRunCompletionCheck } from "../src/agents/embedded-agent-runner/run/terminal-retry-state.js";
import { clearTestEmbeddedRun } from "../src/agents/embedded-agent-runner/runs.test-support.js";
import { createConversationScribeToolBindings } from "../src/agents/knowledge-conversation-scribe.js";
import { resolveSessionReadInvocationPolicy } from "../src/agents/session-read-invocation-policy.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../src/agents/sessions/agent-session-loop-correctness.test-support.js";
import * as gateway from "../src/agents/tools/in-process-gateway.js";
import { createSessionsListTool } from "../src/agents/tools/sessions-list-tool.js";
import type { SessionEntry } from "../src/config/sessions.js";
import { listSessionFixture } from "../src/gateway/session-list.test-support.js";
import { createReplyOperation } from "../src/sessions/session-controller.js";

registerAgentSessionLoopTestLifecycle();
const register = createToolResultsFixture();
const sessionKey = "agent:main:dashboard:scribe-test";
const dashboard = "agent:main:dashboard:prior";
const dm = "agent:main:telegram:direct:10001";
const other = "agent:other:telegram:direct:10002";
const profileId = "profile-ada";
const actor = { type: "human", source: "profile", id: profileId } as const;
const linked = {
  createdActor: actor,
  owner: { actor },
  participants: [{ identity: { type: "profile" as const, id: profileId } }],
};
const done = "Scribe status: done — 0 learned, 0 skipped, 0 claims and 0 pages written.";
const stopped = "Scribe status: failed — stopped at the discovery check.";
const involving = { relationship: "involving" };
const prompt = setupPrompt(
  scribeSetup("conversations", "once", { scope: "active", since: "30d" }, "UTC"),
);

async function replay(
  filter: Record<string, unknown>,
  source: "unlinked" | "linked" | "empty" | "cron" | "mixed" = "unlinked",
) {
  const f = await register();
  const completionCheck: EmbeddedRunCompletionCheck = { unfinishedPlan: false };
  const toolBindings = {
    knowledge_scribe: "conversations",
    ...createConversationScribeToolBindings(() => completionCheck.conversationScribe),
  };

  const config = {
    agents: { entries: { main: {}, other: {} } },
    tools: { sessions: { visibility: "agent" as const } },
  };
  const updatedAt = Date.now() - 60000;
  const telegram = { updatedAt, lastChannel: "telegram", chatType: "direct" as const };
  const store: Record<string, SessionEntry> = {
    [sessionKey]: { sessionId: "scribe", updatedAt, ...linked },
    [other]: { sessionId: "foreign", ...telegram, ...linked },
  };
  if (source === "cron") {
    store["agent:main:cron:sample"] = { sessionId: "scheduled", updatedAt };
  } else if (source !== "empty") {
    store[dm] = { sessionId: "telegram", ...telegram, ...(source === "linked" ? linked : {}) };
  }
  if (source === "mixed") {
    store[dashboard] = { sessionId: "dashboard", updatedAt, ...linked };
    f.context.toolBindings = { knowledge_scribe: "conversations" };
    expect(
      await f.tool("knowledge_finish_conversation", {
        sessionKey: dashboard,
        through: updatedAt,
        lessons: [],
      }),
    ).toMatchObject({ state: "published" });
  }
  f.context.toolBindings = toolBindings;
  const request = vi
    .spyOn(gateway, "callAgentToolGatewayRequest")
    .mockImplementation(async ({ method, params }) => {
      if (method !== "sessions.list") {
        throw new Error(method);
      }
      return listSessionFixture({
        cfg: config,
        storePath: "",
        store,
        opts: params ?? {},
        ownerFirstActorId: profileId,
      });
    });
  onTestFinished(() => {
    request.mockRestore();
  });
  const { sessionReadAgentOnly } = resolveSessionReadInvocationPolicy({
    agentSessionKey: sessionKey,
    toolBindings,
  });
  const list = createSessionsListTool({
    config,
    agentSessionKey: sessionKey,
    requesterProfileId: profileId,
    sessionReadAgentOnly,
    excludeSessionKey: sessionReadAgentOnly ? sessionKey : undefined,
  });
  const plan = expectDefined(
    f.registeredTools().find((t) => t.name === "knowledge_plan_conversations"),
    "plan",
  );
  const { session } = await createTestSession({ customTools: [list, plan] });
  const replyOperation = createReplyOperation({
    sessionId: "session-output-schema",
    sessionKey,
    resetTriggered: false,
  });
  const Inventory = Type.Object({
    sessions: Type.Array(Type.Object({ key: Type.String(), updatedAt: Type.Number() })),
    hasMore: Type.Boolean(),
    visibility: Type.Optional(Type.Object({ warning: Type.String() })),
  });
  let inventory: Static<typeof Inventory> | undefined;
  let planned: unknown;
  const prepared = prepareCatalogExecutor({
    activeSession: session,
    sessionKey,
    replyOperation,
    attempt: {
      runId: "knowledge:scribe:conversations:" + sessionKey + ":attempt",
      prompt,
      completionCheck,
      toolBindings,
      onAgentToolResult(event) {
        const details = asOptionalRecord(event.result)?.details;
        if (event.toolName === "sessions_list" && Check(Inventory, details)) {
          inventory = details;
        }
        if (event.toolName === "knowledge_plan_conversations") {
          planned = details;
        }
      },
    },
  });
  onTestFinished(() => {
    prepared.subscription.unsubscribe();
    clearTestEmbeddedRun("session-output-schema", prepared.queueHandle, sessionKey);
    replyOperation.complete();
  });
  function call(name: string, args: Record<string, unknown>) {
    return [{ type: "toolCall" as const, id: name, name, arguments: args }];
  }
  let turns = 0;
  streamMocks.streamSimple.mockImplementation((model) => {
    turns++;
    const answer =
      turns === 1
        ? call("sessions_list", {
            agentId: "main",
            archived: false,
            activeMinutes: 43200,
            excludeSubagents: true,
            ...filter,
          })
        : turns === 2
          ? call("knowledge_plan_conversations", {
              sources:
                inventory?.sessions.map((row) => ({
                  sessionKey: row.key,
                  updatedAt: row.updatedAt,
                })) ?? [],
            })
          : turns === 3
            ? done
            : stopped;
    return createAssistantResultStream(
      createAssistant(model, answer, typeof answer === "string" ? "stop" : "toolUse"),
    );
  });
  await session.prompt(prompt);
  const { subscription } = prepared;
  await subscription.waitForPendingEvents();
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ params: expect.objectContaining({ agentId: "main" }) }),
  );
  expect(completionCheck.conversationScribe).toBeDefined();
  expect(inventory).toMatchObject({ hasMore: false });
  const keys = expectDefined(inventory, "list").sessions.map((row) => row.key);
  expect(keys).not.toContain(other);
  expect(keys).not.toContain(sessionKey);
  expect(planned).toEqual({
    pending: keys.filter((k) => k !== dashboard),
    covered: source === "mixed" ? [expect.objectContaining({ sessionKey: dashboard })] : [],
  });
  expect(inventory?.visibility?.warning).toBe(
    "This run can list only its own agent's sessions. Other configured limits still apply.",
  );
  const assistant = subscription.getCurrentAttemptAssistant();
  const replies = buildEmbeddedRunPayloads({
    assistantTexts: subscription.assistantTexts,
    answerSegments: subscription.answerSegments,
    lastAssistant: assistant,
    currentAssistant: assistant ?? null,
    sessionKey,
  }).map((r) => r.text);
  return { keys, planned, replies, turns, warning: inventory?.visibility?.warning };
}

it.each([
  { filter: {}, source: "unlinked" as const },
  { filter: involving, source: "linked" as const },
  { filter: { activeOnly: true }, source: "unlinked" as const },
  { filter: {}, source: "linked" as const },
])("requires the listed Telegram source before done: %j", async ({ filter, source }) => {
  expect(await replay(filter, source)).toMatchObject({ keys: [dm], turns: 4, replies: [stopped] });
});
it("accepts a genuinely empty selection", async () => {
  expect(await replay({}, "empty")).toMatchObject({ keys: [], turns: 3, replies: [done] });
});
it("characterizes an ordinary cron source separately", async () => {
  expect(await replay({}, "cron")).toMatchObject({
    keys: ["agent:main:cron:sample"],
    turns: 4,
    replies: [stopped],
  });
});
it("blocks done when the dashboard is covered but Telegram is still pending", async () => {
  const result = await replay({}, "mixed");
  expect(result.keys.toSorted()).toEqual([dashboard, dm]);
  expect(result.replies).toEqual([stopped]);
});
it("does not accept a covered dashboard as proof of complete discovery", async () => {
  const result = await replay(involving, "mixed");
  expect(result).not.toMatchObject({ keys: [dashboard], replies: [done] });
});
it.each([involving, { ownerId: profileId }, { creatorId: profileId }])(
  "cannot silently finish after narrowing unlinked Telegram discovery: %j",
  async (filter) => {
    const result = await replay(filter);
    expect(result).not.toMatchObject({
      keys: [],
      planned: { pending: [], covered: [] },
      turns: 3,
      replies: [done],
    });
  },
);
