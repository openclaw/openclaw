import path from "node:path";
import { Value } from "typebox/value";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { callGateway as gatewayCall } from "../../gateway/call.js";
import { readSessionRecovery } from "../../gateway/in-process-session-recovery.js";
import { waitForGatewayDispatch } from "../../gateway/server-in-process-dispatch.js";
import { GatewayTransportError } from "../../gateway/transport-error.js";
import { createSessionVisibilityChecker } from "../../plugin-sdk/session-visibility.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { buildAgentPeerSessionKey, resolveThreadSessionKeys } from "../../routing/session-key.js";
import { createReplyTurnParticipants } from "../../sessions/session-controller.tool-authority.js";
import { createSessionConversationTestRegistry } from "../../test-utils/session-conversation-registry.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { finalizeAgentTools } from "../agent-tools.finalize.js";
import type { RequesterOrigin } from "../requester-origin.js";
import { wrapToolWithSessionReadInvocationPolicy } from "../session-read-invocation-policy.js";
import { describeSessionLinkRule } from "../tool-description-presets.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  createSessionsSearchTool,
  SESSIONS_SEARCH_NO_MATCH_WARNING,
} from "./sessions-search-tool.js";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...original,
    createSubsystemLogger: (name: string) => ({
      ...original.createSubsystemLogger(name),
      ...(name === "agents/sessions-search" ? { warn } : {}),
    }),
  };
});

type CallGatewayRequest = Parameters<typeof gatewayCall>[0];
const SESSION_LINK_BASE = "http://127.0.0.1:18789/control";
const SESSION_LINK_RULE = describeSessionLinkRule(SESSION_LINK_BASE);
const MAIN = "agent:main:main";
const WORK = "agent:work:other";
function fixtureConfig(
  visibility: "self" | "agent" | "all",
  agents = ["main"],
  agentToAgent?: boolean,
): OpenClawConfig {
  return {
    tools: {
      sessions: { visibility },
      ...(agentToAgent === undefined ? {} : { agentToAgent: { enabled: agentToAgent } }),
    },
    agents: { entries: Object.fromEntries(agents.map((id) => [id, {}])) },
  };
}
const search = (
  tool: ReturnType<typeof createSessionsSearchTool>,
  params: Record<string, unknown> = {},
) => tool.execute("search", { query: "text", ...params });

function hit(overrides: Record<string, unknown> = {}) {
  return {
    sessionKey: "main",
    sessionId: "session-main",
    messageId: "message-1",
    role: "assistant",
    timestamp: 123,
    snippet: "matching text",
    score: 1,
    ...overrides,
  };
}

function createTool(params: {
  results?: Array<Record<string, unknown>>;
  config?: OpenClawConfig;
  agentId?: string;
  agentSessionKey?: string;
  agentThreadId?: string | number;
  sessionReadScopeKey?: string;
  sessionReadAgentOnly?: boolean;
  sandboxed?: boolean;
  requests?: CallGatewayRequest[];
  sessionLinkBase?: string;
  indexing?: boolean;
  archivedTranscriptsExcluded?: number;
  truncated?: boolean;
}) {
  const config = params.config ?? { tools: { sessions: { visibility: "self" } } };
  return createSessionsSearchTool({
    config: {
      ...config,
      agents: {
        entries: { main: {} },
        ...config.agents,
      },
    },
    agentId: params.agentId,
    agentSessionKey: params.agentSessionKey,
    agentThreadId: params.agentThreadId,
    sessionReadScopeKey: params.sessionReadScopeKey,
    sessionReadAgentOnly: params.sessionReadAgentOnly,
    sandboxed: params.sandboxed,
    sessionLinkBase: params.sessionLinkBase,
    callGateway: async <T = Record<string, unknown>>(request: CallGatewayRequest): Promise<T> => {
      params.requests?.push(request);
      const results = params.results ?? [];
      if (request.method === "sessions.describe") {
        const target = request.params as { key: string; agentId: string };
        const row = results.find(
          (entry) => entry.sessionKey === target.key && entry.agentId === target.agentId,
        );
        return { session: row ? { ...row, key: row.sessionKey } : null } as T;
      }
      const sessionKeys = (request.params as { sessionKeys?: unknown } | undefined)?.sessionKeys;
      return {
        results: results.filter(
          (row) => !Array.isArray(sessionKeys) || sessionKeys.includes(row.sessionKey),
        ),
        ...(params.indexing ? { indexing: true } : {}),
        ...(params.archivedTranscriptsExcluded
          ? { archivedTranscriptsExcluded: params.archivedTranscriptsExcluded }
          : {}),
        ...(params.truncated ? { truncated: true } : {}),
      } as T;
    },
  });
}

function searchTool(callGateway: typeof gatewayCall) {
  return createSessionsSearchTool({
    config: { tools: { sessions: { visibility: "self" } } },
    agentSessionKey: MAIN,
    callGateway: async <T>(request: CallGatewayRequest): Promise<T> =>
      request.method === "sessions.list"
        ? ({ sessions: [], hasMore: false } as T)
        : request.method === "sessions.describe"
          ? ({ session: null } as T)
          : callGateway<T>(request),
  });
}

async function searchFixture(
  options: Parameters<typeof createTool>[0],
  params: Record<string, unknown> = {},
) {
  const requests: CallGatewayRequest[] = [];
  const tool = createTool({ ...options, requests });
  return { requests, result: await search(tool, params), tool };
}

function expectSearch(requests: CallGatewayRequest[], agentId: string, sessionKeys: string[]) {
  expect(requests).toContainEqual(
    expect.objectContaining({
      method: "sessions.search",
      params: { agentId, query: "text", limit: 25, sessionKeys },
    }),
  );
}

describe("sessions_search tool", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  const topic = "agent:main:telegram:group:-100001:topic:31";
  const sibling = "agent:main:telegram:group:-100001:topic:32";
  const telegram: RequesterOrigin = {
    sessionKey: topic,
    accountId: "default",
    messageProvider: "telegram",
    chatType: "group",
    conversationId: "-100001",
    messageThreadId: 31,
  };
  const direct: RequesterOrigin = {
    ...telegram,
    sessionKey: "agent:main:main:thread:42001:77",
    chatType: "direct",
    conversationId: "42001",
    messageThreadId: 77,
  };
  const slack: RequesterOrigin = {
    sessionKey: "agent:main:slack:channel:c123",
    accountId: "default",
    messageProvider: "slack",
    chatType: "channel",
    conversationId: "C123",
    groupSpace: "T111",
  };
  async function asCaller<T>(
    run: () => Promise<T>,
    requesterOrigin = telegram,
    userTurnEntryId: string | (() => string | undefined) = () => "active-question",
  ) {
    const registry = captureActivePluginRegistrySnapshot();
    try {
      const channels = createSessionConversationTestRegistry();
      for (const { plugin } of channels.channels) {
        if (plugin.id === "slack") {
          plugin.threading = { threadAddressing: "message" };
          plugin.messaging = { ...plugin.messaging, targetIdComparison: "lowercase" };
        } else if (plugin.id === "discord") {
          plugin.threading = {
            isThreadAddressedByTarget: ({ to, threadId }) => to === `channel:${threadId}`,
          };
        } else if (plugin.id === "telegram") {
          plugin.messaging = {
            ...plugin.messaging,
            resolveInboundConversation: ({ conversationId, threadId }) => ({
              parentConversationId: conversationId,
              conversationId: `${conversationId}:topic:${threadId}`,
            }),
          };
        }
      }
      setActivePluginRegistry(channels);
      return await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: requesterOrigin.sessionKey,
          requesterOrigin,
          userTurnEntryId,
        },
        run,
      );
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  }

  it.each([
    [{}, 5],
    [{ limit: 25 }, 5],
    [{ sessionKey: "current", limit: 2 }, 2],
  ] as const)("bounds current recovery at the Gateway with %j", async (input, limit) => {
    const { requests, result, tool } = await asCaller(() =>
      searchFixture(
        {
          config: fixtureConfig("all"),
          agentSessionKey: topic,
          results: [
            hit({ sessionKey: sibling, role: "user" }),
            hit({ sessionKey: topic }),
            ...Array.from({ length: 6 }, (_, n) =>
              hit({ sessionKey: topic, role: "user", messageId: `message-${n}` }),
            ),
          ],
        },
        { recoverCurrent: true, ...input },
      ),
    );
    expect(requests.map(({ method, params }) => ({ method, params }))).toEqual([
      { method: "sessions.search", params: { limit, agentId: "main", sessionKeys: [topic] } },
    ]);
    expect(readSessionRecovery(requests[0]?.params)).toMatchObject({
      query: "text",
      topic: { ...telegram, messageThreadId: "31", currentEntryId: "active-question" },
    });
    expect(result.details).toEqual({
      results: Array.from({ length: limit }, () => ({
        sessionKey: topic,
        timestamp: 123,
        role: "user",
        snippet: "matching text",
        score: 1,
      })),
      truncated: true,
    });
    expect(tool.parameters).toMatchObject({ properties: { recoverCurrent: { type: "boolean" } } });
  });

  it.each([
    {},
    { agentSessionKey: "  " },
    { agentSessionKey: "unknown" },
    { agentSessionKey: topic, sessionReadScopeKey: sibling },
    { agentSessionKey: topic, sessionReadAgentOnly: true },
    { agentSessionKey: topic, agentId: "work" },
  ])("refuses recovery without an eligible current topic: %j", async (options) => {
    const { requests, result } = await asCaller(() =>
      searchFixture({ config: fixtureConfig("all"), ...options }, { recoverCurrent: true }),
    );
    expect(requests).toEqual([]);
    expect(result.details).toMatchObject({ status: "forbidden" });
  });

  it.each(["main", "home"])("keeps shared group routes out of recovery (%s)", async (mainKey) => {
    const route = (peerId: string) =>
      buildAgentPeerSessionKey({
        agentId: "main",
        channel: "telegram",
        peerKind: "group",
        peerId,
        mainKey,
        groupScope: "main",
      });
    const shared = route("-100001:topic:31");
    expect(route("-100001:topic:32")).toBe(shared);
    const requests: CallGatewayRequest[] = [];
    const tool = createTool({
      config: { ...fixtureConfig("all"), session: { groupScope: "main", mainKey } },
      agentSessionKey: shared,
      requests,
      results: [hit({ sessionKey: shared })],
    });
    expect((await search(tool, { recoverCurrent: true })).details).toMatchObject({
      status: "forbidden",
    });
    expect(requests).toEqual([]);
    expect((await search(tool, { sessionKey: "current" })).details).toMatchObject({
      results: [{ messageId: "message-1" }],
    });
    expectSearch(requests, "main", [shared]);
    expect(tool.description).toContain(
      "require an explicit request to search the shared transcript",
    );
    expect(tool.description).toContain(
      'Use sessionKey: "current" for explicit searches of a scoped chat',
    );
  });

  it.each([
    ["main", "default", "t111"],
    ["main", "second", "t222"],
    ["home", "default", "t111"],
  ])(
    "refuses Slack workspace-qualified shared main (%s, %s, %s)",
    async (mainKey, account, team) => {
      const sessionKey = `agent:main:${mainKey}:account:${account}:team:${team}`;
      const requests: CallGatewayRequest[] = [];
      const tool = createTool({
        config: { ...fixtureConfig("all"), session: { mainKey } },
        agentSessionKey: sessionKey,
        requests,
        results: [hit({ sessionKey })],
      });
      await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey,
          requesterOrigin: {
            ...slack,
            sessionKey,
            accountId: account,
            groupSpace: team,
            chatType: "direct",
          },
        },
        async () => {
          expect((await search(tool, { recoverCurrent: true })).details).toMatchObject({
            status: "forbidden",
          });
          expect(requests).toEqual([]);
          expect((await search(tool, { sessionKey: "current" })).details).toMatchObject({
            results: [{ messageId: "message-1" }],
          });
        },
      );
      expectSearch(requests, "main", [sessionKey]);
    },
  );

  it("keeps global-session reads explicit when different conversations share a key", async () => {
    const requests: CallGatewayRequest[] = [];
    const tool = createTool({
      config: { ...fixtureConfig("all"), session: { scope: "global" } },
      agentId: "main",
      agentSessionKey: "global",
      requests,
      results: [hit({ sessionKey: "global" })],
    });
    expect((await search(tool, { recoverCurrent: true })).details).toMatchObject({
      status: "forbidden",
    });
    expect(requests).toEqual([]);
    expect((await search(tool, { sessionKey: "current" })).details).toMatchObject({
      results: [{ messageId: "message-1" }],
    });
    expectSearch(requests, "main", ["global"]);
  });

  it.each([
    {
      messageProvider: "discord",
      conversationId: "4321",
      chatType: "channel" as const,
      messageThreadId: undefined,
    },
    {
      messageProvider: "matrix",
      conversationId: "room",
      chatType: "group" as const,
      messageThreadId: "one",
    },
  ])(
    "verifies the channel peer independently of the active thread for $messageProvider",
    async (facts) => {
      const sessionKey = `agent:main:${facts.messageProvider}:channel:${facts.conversationId}`;
      const origin = { ...facts, sessionKey, accountId: "default" };
      const requests: CallGatewayRequest[] = [];
      const tool = createTool({
        agentSessionKey: sessionKey,
        agentThreadId: facts.messageThreadId,
        requests,
      });
      const run = () => search(tool, { recoverCurrent: true });
      for (const conflict of [{ conversationId: "elsewhere" }, { messageThreadId: "two" }]) {
        expect((await asCaller(run, { ...origin, ...conflict })).details).toMatchObject({
          status: "forbidden",
        });
      }
      expect(requests).toEqual([]);
      expect((await asCaller(run, origin)).details).toMatchObject({ results: [] });
      expect(readSessionRecovery(requests[0]?.params)?.topic).toMatchObject(origin);
    },
  );

  it("refuses a shared channel transcript without independently verified origin", async () => {
    const route = (threadId: string) =>
      resolveThreadSessionKeys({
        baseSessionKey: "agent:main:clickclack:channel:channel:alpha",
        threadId,
        useSuffix: false,
      }).sessionKey;
    const sessionKey = route("one");
    expect(route("two")).toBe(sessionKey);
    const requests: CallGatewayRequest[] = [];
    const tool = createTool({
      agentSessionKey: sessionKey,
      requests,
      results: [hit({ sessionKey })],
    });
    await withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey, requesterOrigin: { sessionKey, messageThreadId: "one" } },
      async () => {
        expect((await search(tool, { recoverCurrent: true })).details).toMatchObject({
          status: "forbidden",
        });
        expect(requests).toEqual([]);
        expect((await search(tool, { sessionKey: "current" })).details).toMatchObject({
          results: [{ messageId: "message-1" }],
        });
      },
    );
    expectSearch(requests, "main", [sessionKey]);
  });

  it("recovers an unthreaded Telegram DM only for the matching account and peer", async () => {
    const sessionKey = buildAgentPeerSessionKey({
      agentId: "main",
      channel: "telegram",
      accountId: "second",
      peerKind: "direct",
      peerId: "42001",
      dmScope: "per-account-channel-peer",
    });
    const origin = { ...direct, sessionKey, accountId: "second", messageThreadId: undefined };
    const requests: CallGatewayRequest[] = [];
    const tool = createTool({ agentSessionKey: sessionKey, requests });
    const run = () => search(tool, { recoverCurrent: true });
    for (const conflict of [
      { accountId: "first" },
      { conversationId: "42002" },
      { messageThreadId: 77 },
    ]) {
      expect((await asCaller(run, { ...origin, ...conflict })).details).toMatchObject({
        status: "forbidden",
      });
    }
    expect(requests).toEqual([]);
    expect((await asCaller(run, origin)).details).toMatchObject({ results: [] });
    expect(readSessionRecovery(requests[0]?.params)?.topic).toMatchObject(origin);
  });

  it.each([
    direct,
    { ...direct, sessionKey: "agent:main:telegram:direct:42001:thread:42001:77" },
    { ...direct, sessionKey: "agent:main:telegram:default:direct:42001:thread:42001:77" },
    { ...slack, messageThreadId: "3.21", sessionKey: slack.sessionKey + ":thread:3.21" },
    {
      ...slack,
      sessionKey: "agent:main:discord:channel:4321",
      messageProvider: "discord",
      conversationId: "4321",
      messageThreadId: "4321",
    },
  ])("accepts only the active thread for $sessionKey", async (origin) => {
    const requests: CallGatewayRequest[] = [];
    const tool = createTool({ agentSessionKey: origin.sessionKey, requests });
    const run = () => search(tool, { recoverCurrent: true });
    for (const conflict of [
      { messageThreadId: "other" },
      { accountId: undefined },
      { conversationId: undefined },
      { messageProvider: undefined },
    ]) {
      expect((await asCaller(run, { ...origin, ...conflict })).details).toMatchObject({
        status: "forbidden",
      });
    }
    expect(requests).toEqual([]);
    expect((await asCaller(run, origin)).details).toMatchObject({ results: [] });
    expect(readSessionRecovery(requests[0]?.params)?.topic).toMatchObject({
      ...origin,
      messageThreadId: String(origin.messageThreadId),
    });
  });

  it.each([
    { ...direct, conversationId: "42002" },
    { ...telegram, messageThreadId: 32 },
    { ...direct, sessionKey: "agent:main:telegram:second:direct:42001:thread:42001:77" },
    { ...direct, messageProvider: "slack" },
    {
      ...slack,
      chatType: "direct" as const,
      sessionKey: "agent:main:slack:direct:team:t111:user:u222",
    },
    { ...slack, messageThreadId: "3.21", conversationId: "C999" },
    {
      ...slack,
      sessionKey: "agent:main:slack:channel:team:t222:channel:c123:thread:3.21",
      messageThreadId: "3.21",
    },
    { ...slack, sessionKey: slack.sessionKey + ":thread:3.21" },
    { ...telegram, messageThreadId: undefined },
  ])("refuses unverified or conflicting routes: %j", async (origin) => {
    const { requests, result } = await asCaller(
      () => searchFixture({ agentSessionKey: origin.sessionKey }, { recoverCurrent: true }),
      origin,
    );
    expect(requests).toEqual([]);
    expect(result.details).toMatchObject({ status: "forbidden" });
  });

  it("refuses a verified topic when the live entry has not been admitted", async () => {
    const { requests, result } = await asCaller(
      () => searchFixture({ agentSessionKey: topic }, { recoverCurrent: true }),
      telegram,
      () => undefined,
    );
    expect(requests).toEqual([]);
    expect(result.details).toMatchObject({ status: "forbidden" });
  });

  it("binds recovery to the selected participant and the active topic together", async () => {
    const operator = (profileId: string) =>
      createTestOperatorAuthority({ profileId, scopes: ["operator.read"] });
    const owner = operator("alice");
    const participants = createReplyTurnParticipants({
      operatorAuthority: owner,
      requesterOrigin: telegram,
    });
    const requests: CallGatewayRequest[] = [];
    const tool = createTool({ agentSessionKey: topic, requests });
    try {
      for (const [profileId, origin] of [
        ["other", { ...telegram, messageThreadId: 32 }],
        ["absent", undefined],
        ["same", telegram],
      ] as const) {
        participants.accept({
          operatorAuthority: operator(profileId),
          requesterOrigin: origin && { ...origin, operatorProfileId: profileId },
        });
      }
      const run = (user: string) =>
        asCaller(() =>
          withGatewayToolCallerIdentity(
            {
              agentId: "main",
              sessionKey: topic,
              operatorAuthority: owner,
              personalToolParticipants: participants,
            },
            () => search(tool, { recoverCurrent: true, user }),
          ),
        );
      for (const user of ["other", "absent"]) {
        expect((await run(user)).details).toMatchObject({ status: "forbidden" });
      }
      expect(requests).toEqual([]);
      expect((await run("same")).details).toMatchObject({ results: [] });
      expect(requests).toHaveLength(1);
    } finally {
      participants.close();
    }
  });

  it("requires an active entry to distinguish a root from a delivery anchor", async () => {
    const { requests, result } = await asCaller(
      () => searchFixture({ agentSessionKey: slack.sessionKey }, { recoverCurrent: true }),
      { ...slack, messageThreadId: "3.21" },
      "",
    );
    expect(requests).toEqual([]);
    expect(result.details).toMatchObject({ status: "forbidden" });
  });

  it.each([undefined, "3.21"])(
    "requires stored root evidence for Slack reply anchors: %s",
    async (messageThreadId) => {
      const { requests } = await asCaller(
        () =>
          searchFixture(
            { agentSessionKey: slack.sessionKey, agentThreadId: messageThreadId },
            { recoverCurrent: true },
          ),
        { ...slack, messageThreadId },
        "current-entry",
      );
      expect(readSessionRecovery(requests[0]?.params)?.topic).toMatchObject({
        ...slack,
        currentEntryId: "current-entry",
        verifyRoot: true,
      });
    },
  );

  it("rejects mismatched caller and inherited restrictions before retrieval", async () => {
    const requests: CallGatewayRequest[] = [];
    const tool = createTool({ agentSessionKey: topic, requests });
    const recover = (source: typeof tool) => search(source, { recoverCurrent: true });
    const denied = { details: { status: "forbidden" } };
    expect(
      await withGatewayToolCallerIdentity({ agentId: "main", sessionKey: sibling }, () =>
        recover(tool),
      ),
    ).toMatchObject(denied);
    for (const policy of [{ sessionReadScopeKey: sibling }, { sessionReadAgentOnly: true }]) {
      expect(
        await asCaller(() => recover(wrapToolWithSessionReadInvocationPolicy(tool, policy))),
      ).toMatchObject(denied);
    }
    expect(requests).toEqual([]);
  });

  it("keeps history anchors only on ordinary searches", async () => {
    const tool = createTool({
      agentSessionKey: topic,
      results: [hit({ sessionKey: topic, role: "user" })],
    });
    const recover = () => search(tool, { recoverCurrent: true });
    expect((await recover()).details).toMatchObject({ status: "forbidden" });
    const scoped = await asCaller(recover);
    expect(scoped.details).toMatchObject({ results: [{ snippet: "matching text" }] });
    expect(scoped.details).not.toHaveProperty("results.0.messageId");
    expect(scoped.details).not.toHaveProperty("results.0.sessionId");
    expect((await search(tool, { sessionKey: "current" })).details).toMatchObject({
      results: [{ sessionId: "session-main", messageId: "message-1" }],
    });
  });

  it("never widens a failed recovery but preserves ordinary broader searches", async () => {
    const requests: CallGatewayRequest[] = [];
    const tool = createTool({
      agentSessionKey: topic,
      config: fixtureConfig("all"),
      requests,
      results: [hit({ sessionKey: sibling, agentId: "main" })],
    });
    await expect(search(tool, { recoverCurrent: true, sessionKey: sibling })).rejects.toThrow(
      /sessionKey/,
    );
    await expect(search(tool, { recoverCurrent: "true" })).rejects.toThrow(/recoverCurrent/);
    expect(requests).toEqual([]);
    expect((await asCaller(() => search(tool, { recoverCurrent: true }))).details).toMatchObject({
      results: [],
    });
    expect(requests).toHaveLength(1);
    for (const params of [{}, { recoverCurrent: false, sessionKey: sibling }]) {
      expect((await search(tool, params)).details).toMatchObject({
        results: [{ sessionKey: sibling }],
      });
    }
    expect(requests[1]?.params).toHaveProperty("recall");
    expectSearch(requests, "main", [sibling]);
  });

  it.each([
    { elapsed: 4999, fails: false },
    { elapsed: 5000, fails: false },
    { elapsed: 6000, fails: true },
  ])(
    "logs one private phase summary after $elapsed ms, fails=$fails",
    async ({ elapsed, fails }) => {
      warn.mockClear();
      let now = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      const failure = new Error("private backend error");
      const tool = createSessionsSearchTool({
        config: fixtureConfig("all"),
        agentSessionKey: MAIN,
        callGateway: async <T>(request: CallGatewayRequest): Promise<T> => {
          if (request.method === "sessions.describe") {
            return { session: null } as T;
          }
          now += elapsed;
          if (fails) {
            throw failure;
          }
          return { results: [hit({ sessionKey: MAIN, snippet: "private text" })] } as T;
        },
      });
      try {
        const pending = tool.execute("private call id", { query: "private query" });
        if (fails) {
          await expect(pending).rejects.toBe(failure);
        } else {
          await expect(pending).resolves.toMatchObject({
            details: { results: [{ snippet: "private text" }] },
          });
        }
        expect(warn.mock.calls).toEqual(
          elapsed < 5000
            ? []
            : [
                [
                  "slow sessions search",
                  {
                    elapsedMs: elapsed,
                    searchMs: elapsed,
                    visibilityMs: 0,
                    admissionMs: 0,
                    workerMs: 0,
                    indexStatusMs: 0,
                  },
                ],
              ],
        );
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(["result", "timeout"] as const)(
    "keeps a slow transcript read alive through its worker budget, ending in %s",
    async (outcome) => {
      vi.useFakeTimers();
      const entered = createDeferred();
      const response = createDeferred<{ results: Array<Record<string, unknown>> }>();
      const tool = searchTool(async <T>(request: CallGatewayRequest): Promise<T> => {
        const pending = waitForGatewayDispatch(
          request.method,
          response.promise,
          request.timeoutMs ?? 10_000,
        );
        entered.resolve();
        return (await pending) as T;
      });
      let settled = false;
      const pending = tool.execute("slow-search", { query: "needle" }).finally(() => {
        settled = true;
      });
      const result = pending.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      try {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(10_001);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(50_000);
        expect(settled).toBe(false);
        if (outcome === "result") {
          response.resolve({
            results: [hit({ sessionKey: MAIN, snippet: "needle found" })],
          });
          expect(await result).toMatchObject({
            value: { details: { results: [{ messageId: "message-1", snippet: "needle found" }] } },
          });
        } else {
          await vi.advanceTimersByTimeAsync(30_000);
          expect(await result).toMatchObject({
            error: {
              message: expect.stringMatching(/Retry sessions_search with a sessionKey/),
              cause: { code: "CLIENT_TIMEOUT", method: "sessions.search", timeoutMs: 90_000 },
            },
          });
        }
      } finally {
        response.resolve({ results: [] });
        await result;
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { kind: "timeout", requestDispatched: true, guidance: true },
    { kind: "timeout", requestDispatched: false, guidance: false },
    { kind: "closed", requestDispatched: true, guidance: false },
    { kind: "authority", requestDispatched: false, guidance: false },
  ] as const)(
    "preserves transport diagnostics for $kind, dispatched=$requestDispatched",
    async ({ kind, requestDispatched, guidance }) => {
      const failure =
        kind === "authority"
          ? new Error("Session search scope changed while reading; retry the request")
          : new GatewayTransportError({
              kind,
              requestDispatched,
              message: "synthetic transport failure",
              connectionDetails: {
                url: "ws://127.0.0.1:40001",
                urlSource: "fixture",
                message: "fixture",
              },
            });
      const tool = searchTool(async () => {
        throw failure;
      });
      const pending = tool.execute("transport-search", { query: "needle" });
      if (guidance) {
        await expect(pending).rejects.toMatchObject({
          message: expect.stringMatching(/Retry sessions_search with a sessionKey/),
          cause: failure,
        });
        const recovery = createSessionsSearchTool({
          agentSessionKey: topic,
          config: fixtureConfig("all"),
          callGateway: async () => {
            throw failure;
          },
        });
        await expect(
          asCaller(() => search(recovery, { recoverCurrent: true })),
        ).rejects.toMatchObject({
          message: expect.stringMatching(/Retry sessions_search with recoverCurrent: true/),
          cause: failure,
        });
      } else {
        await expect(pending).rejects.toBe(failure);
      }
    },
  );

  it("rejects a literal global target owned by another fixed-store agent when agent-to-agent is disabled", async () => {
    const { requests, result } = await searchFixture(
      {
        agentId: "research",
        agentSessionKey: "agent:research:main",
        config: {
          session: { store: "/stores/shared.sqlite" },
          agents: {
            ownership: "explicit",
            defaults: { sessionStore: { agentId: "ops" } },
            entries: { research: {}, ops: {} },
          },
          tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: false } },
        },
        results: [hit({ sessionKey: "global", agentId: "ops" })],
      },
      { sessionKey: "global" },
    );

    expect(result.details).toMatchObject({ status: "forbidden" });
    expect(requests.some((request) => request.method === "sessions.search")).toBe(false);
  });

  it("declares exact success and error result contracts", async () => {
    const tool = createTool({ results: [hit()] });
    const success = await search(tool);
    const linkedSuccess = await createTool({
      results: [hit()],
      sessionLinkBase: SESSION_LINK_BASE,
    }).execute("linked-success-contract", { query: "text" });
    const error = await search(tool, {
      sessionKey: "01234567-89ab-4def-8123-456789abcdef",
    });

    expect(tool.outputSchema).toBeDefined();
    expect(Value.Check(tool.outputSchema!, success.details)).toBe(true);
    expect(success.details).not.toHaveProperty("sessionLinkRule");
    expect(linkedSuccess.details).toHaveProperty("sessionLinkRule", SESSION_LINK_RULE);
    expect(error.details).toMatchObject({ status: "error", error: expect.any(String) });
    expect(Value.Check(tool.outputSchema!, error.details)).toBe(true);
  });

  it("keeps indexing and archive warnings alongside recall guidance for a main alias", async () => {
    const state = { indexing: true, archivedTranscriptsExcluded: 2 };
    const result = await createTool({
      config: fixtureConfig("all"),
      agentSessionKey: "main",
      results: [hit({ sessionKey: MAIN })],
      ...state,
    }).execute("indexing-warning", { query: "text" });

    expect(result.details).toMatchObject({
      indexing: true,
      archivedTranscriptsExcluded: 2,
      warning: expect.stringContaining(
        "Search completeness could not be confirmed; results may be incomplete. Retry sessions_search shortly. Search excludes 2 archived chats. Restore a chat to include it in search.",
      ),
    });
    expect(result.details).toHaveProperty("warning", expect.stringContaining("current session"));
    expect(Value.Check(createTool({}).outputSchema!, result.details)).toBe(true);
  });

  it("warns that deleted-session history is outside search when nothing matches", async () => {
    const empty = await createTool({ results: [] }).execute("empty-warning", { query: "text" });
    const hit1 = await createTool({ results: [hit()] }).execute("hit-no-warning", {
      query: "text",
    });

    expect(empty.details).toMatchObject({
      results: [],
      warning: SESSIONS_SEARCH_NO_MATCH_WARNING,
    });
    expect(hit1.details).not.toHaveProperty("warning");
    expect(Value.Check(createTool({}).outputSchema!, empty.details)).toBe(true);
  });

  it("rejects empty queries and invalid limits", async () => {
    const tool = createTool({});
    expect(Value.Check(tool.parameters, { query: "" })).toBe(false);
    expect(Value.Check(tool.parameters, { query: "loan" })).toBe(true);
    expect(Value.Check(tool.parameters, { query: "  loan  " })).toBe(true);
    expect(tool.parameters).toMatchObject({
      properties: { limit: { description: expect.stringContaining("Maximum search results: 25") } },
    });
    await expect(tool.execute("call-1", { query: "   " })).rejects.toThrow(
      "query must not be empty",
    );
    await expect(tool.execute("call-2", { query: "ok", limit: 26 })).rejects.toThrow(
      "limit must be a positive integer",
    );
    await expect(tool.execute("call-3", { query: "x".repeat(4097) })).rejects.toThrow(
      "query must not exceed 4096 characters",
    );
  });

  it("rejects blank execution with retry guidance after OpenAI schema normalization", async () => {
    const [tool] = finalizeAgentTools({
      tools: [createTool({})],
      modelProvider: "openai",
      hookContext: {},
      wrapBeforeToolCallHook: false,
    });
    assert.ok(tool);
    for (const query of ["", "   "]) {
      await expect(tool.execute!("blank-query", { query })).rejects.toThrow(
        /query must not be empty; retry with non-empty keywords/,
      );
    }
  });

  it("never searches or returns incognito sessions", async () => {
    const incognitoKey = "agent:main:dashboard:incognito-private";
    const { requests, result, tool } = await searchFixture({
      config: { tools: { sessions: { visibility: "all" } } },
      results: [
        hit({ sessionKey: "agent:main:visible", messageId: "visible" }),
        hit({ sessionKey: incognitoKey, messageId: "private" }),
      ],
    });

    const explicit = await search(tool, { sessionKey: incognitoKey });

    expect(result.details).toMatchObject({
      results: [expect.objectContaining({ messageId: "visible" })],
    });
    expect(JSON.stringify(result.details)).not.toContain("private");
    expect(explicit.details).toMatchObject({ status: "forbidden" });
    expect(
      requests
        .filter((request) => request.method === "sessions.search")
        .flatMap((request) => {
          const keys = (request.params as { sessionKeys?: unknown }).sessionKeys;
          return Array.isArray(keys) ? keys : [];
        }),
    ).not.toContain(incognitoKey);
  });

  it("uses the target agent for an explicit cross-agent session", async () => {
    const { requests } = await searchFixture(
      {
        agentId: "main",
        agentSessionKey: MAIN,
        config: fixtureConfig("all", ["main", "work"], true),
        results: [hit({ sessionKey: WORK, agentId: "work" })],
      },
      { sessionKey: WORK },
    );

    expectSearch(requests, "work", [WORK]);
  });

  it("accepts the current-session canonical key without depending on the session inventory", async () => {
    const tool = createSessionsSearchTool({
      config: fixtureConfig("self"),
      callGateway: async <T = Record<string, unknown>>(request: CallGatewayRequest): Promise<T> => {
        if (request.method === "sessions.list") {
          throw new Error("Unrelated session inventory is unavailable");
        }
        if (request.method === "sessions.describe") {
          return { session: null } as T;
        }
        return {
          results: [
            hit({ sessionKey: MAIN, messageId: "canonical-main" }),
            hit({ sessionKey: "agent:work:main", messageId: "wrong-agent" }),
          ],
        } as T;
      },
    });

    const result = await search(tool);

    expect(result.details).toMatchObject({
      results: [expect.objectContaining({ messageId: "canonical-main", sessionKey: "main" })],
    });
    expect(JSON.stringify(result.details)).not.toContain("wrong-agent");
  });

  it("keeps a late matching phrase in the bounded tool excerpt", async () => {
    const snippet = `cafeteria noir; café latte. ${"x".repeat(320)} CAFÉ noir.`;
    const tool = createTool({ results: [hit({ snippet })] });
    const { details } = await search(tool, { query: "cafe-noir" });
    const [result] = (details as { results: { snippet: string }[] }).results;
    expect(result?.snippet).toContain("CAFÉ noir");
    expect(result?.snippet.length).toBeLessThanOrEqual(301);
  });

  it("preserves and truncates snippets, limits rows, and caps bytes", async () => {
    const token = ["sk", "or", "v1", "abcdef0123456789"].join("-");
    const keyShaped = `${["OPENROUTER", "API", "KEY"].join("_")}=${token}`;
    const results = Array.from({ length: 12 }, (_, index) =>
      hit({
        messageId: `message-${index}`,
        snippet: `${keyShaped} ${"x".repeat(400)}`,
      }),
    );
    const tool = createTool({ results });

    const limited = await search(tool, { limit: 2 });
    const details = limited.details as { results: unknown[]; truncated?: boolean };
    expect(details.results).toHaveLength(2);
    expect(details.truncated).toBe(true);
    expect(JSON.stringify(details)).toContain(token);

    const capped = await search(createTool({ results: [hit({ messageId: "x".repeat(40_000) })] }));
    expect(capped.details).toMatchObject({ results: [], truncated: true });

    const backendLimitedResult = await search(createTool({ results: [hit()], truncated: true }), {
      limit: 2,
    });
    expect(backendLimitedResult.details).toMatchObject({ truncated: true });
  });

  it("rejects a scoped grant when the target incarnation changes before search", async () => {
    const requesterSessionKey = "agent:main:clickclack:discussion-race";
    const targetSessionKey = MAIN;
    const expectedSessionId = "old-incarnation";
    const storePath = path.join(tempDirs.make("openclaw-sessions-search-"), "sessions.sqlite");
    replaceSessionEntrySync(
      { storePath, sessionKey: targetSessionKey },
      { sessionId: expectedSessionId, updatedAt: 1 },
    );
    const requests: CallGatewayRequest[] = [];
    const unregister = createSessionVisibilityChecker.registerScopedAccessProvider((request) => {
      if (
        request.requesterSessionKey !== requesterSessionKey ||
        request.targetSessionKey !== targetSessionKey
      ) {
        return undefined;
      }
      replaceSessionEntrySync(
        { storePath, sessionKey: targetSessionKey },
        { sessionId: "replacement-incarnation", updatedAt: 2 },
      );
      return { expectedSessionId };
    });
    try {
      const tool = createSessionsSearchTool({
        agentSessionKey: requesterSessionKey,
        sandboxed: true,
        config: {
          session: { store: storePath },
          tools: { sessions: { visibility: "self" } },
          agents: { defaults: { sandbox: { sessionToolsVisibility: "spawned" } } },
        } as OpenClawConfig,
        callGateway: async <T = Record<string, unknown>>(
          request: CallGatewayRequest,
        ): Promise<T> => {
          requests.push(request);
          return { results: [hit({ sessionKey: targetSessionKey })] } as T;
        },
      });

      await expect(
        tool.execute("scoped-grant-race", { query: "text", sessionKey: targetSessionKey }),
      ).rejects.toThrow(`Session "${targetSessionKey}" changed after access was granted.`);
      expect(requests.some((request) => request.method === "sessions.search")).toBe(false);
    } finally {
      unregister();
    }
  });
});
