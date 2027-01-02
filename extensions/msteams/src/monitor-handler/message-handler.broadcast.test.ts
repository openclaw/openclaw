import type { PreparedInboundReply } from "openclaw/plugin-sdk/channel-inbound";
import { createReplyDispatcher, dispatchInboundMessage } from "openclaw/plugin-sdk/reply-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { legacyConfigRules, normalizeCompatibilityConfig } from "../../config-doctor-api.js";
import type { OpenClawConfig } from "../../runtime-api.js";
// oxfmt-ignore
import "./message-handler-mock-support.test-support.js";
import { createMSTeamsMessageHandler } from "./message-handler.js";
import { createMessageHandlerDeps, createTurnContext } from "./message-handler.test-support.js";

const chatId = "19:Room-A@thread.v2";
function binding(kind: "direct" | "group" | "channel", id: string) {
  return { agentId: "main", match: { channel: "msteams", peer: { kind, id } } };
}

type Turn = { agentId: string | undefined; sessionKey: string | undefined };

const groupChat = { id: chatId, conversationType: "groupChat" };

async function sendMessage(
  broadcast: OpenClawConfig["broadcast"] | undefined,
  conversation: { id: string; conversationType: string },
  accountId?: string,
  groupScope?: "main" | "per-group",
) {
  const cfg: OpenClawConfig = {
    agents: { entries: { main: {}, helper: {} } },
    bindings: [{ agentId: "main", match: { channel: "msteams", accountId } }],
    session: { groupScope },
    channels: {
      msteams: { groupPolicy: "open", dmPolicy: "open", allowFrom: ["*"], requireMention: false },
    },
    ...(broadcast ? { broadcast } : {}),
  };
  const turns: Turn[] = [];
  const runPrepared = vi.fn(async (turn: PreparedInboundReply<unknown>) => {
    const dispatcher = createReplyDispatcher({ deliver: async () => undefined });
    await dispatchInboundMessage({
      ctx: turn.ctxPayload,
      cfg,
      dispatcher,
      dispatchReplyFromConfig: async ({ ctx }) => {
        turns.push({ agentId: ctx.AgentId, sessionKey: ctx.SessionKey });
        return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
      },
    });
    return {
      admission: { kind: "dispatch" as const },
      dispatched: true,
      ctxPayload: turn.ctxPayload,
      routeSessionKey: turn.routeSessionKey,
    };
  });
  const { deps } = createMessageHandlerDeps(cfg, {
    accountId,
    resolveAgentRoute: (params) =>
      resolveAgentRoute({ ...params, cfg } as Parameters<typeof resolveAgentRoute>[0]),
    runPrepared: runPrepared as never,
  });
  const handler = createMSTeamsMessageHandler(deps);
  await handler(
    createTurnContext({
      id: `msg-${turns.length}-${Math.random()}`,
      type: "message",
      text: "hello room",
      from: { id: "user-id", aadObjectId: "user-aad", name: "Test User" },
      recipient: { id: "bot-id", name: "Bot" },
      conversation,
      channelData: {},
      entities: [],
    } as never),
  );
  expect(runPrepared).toHaveBeenCalledTimes(1);
  return { turns, ctx: runPrepared.mock.calls[0]?.[0].ctxPayload };
}

describe("Teams group chat broadcast routing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["default", "per-group", "agent:main:msteams:group:19:room-a@thread.v2", ""],
    [
      "support",
      "per-group",
      "agent:main:msteams:group:19:room-a@thread.v2",
      ":thread:msteams-account-support",
    ],
    ["default", "main", "agent:main:main", ""],
  ] as const)(
    "keeps the %s %s route across broadcast changes",
    async (account, scope, key, suffix) => {
      const send = (broadcast?: OpenClawConfig["broadcast"]) =>
        sendMessage(broadcast, groupChat, account, scope);
      const ordinary = await send();
      expect(ordinary.turns).toEqual([{ agentId: "main", sessionKey: key }]);
      expect(ordinary.ctx?.ConversationRoutePeerId).toBe(chatId);
      const fanOut = await send({ [`msteams:${chatId}`]: ["helper", "main"] });
      expect(
        fanOut.turns.toSorted((a, b) => (a.agentId ?? "").localeCompare(b.agentId ?? "")),
      ).toEqual([
        {
          agentId: "helper",
          sessionKey: `agent:helper:msteams:group:${chatId.toLowerCase()}${suffix}`,
        },
        ...ordinary.turns,
      ]);
      expect((await send()).turns).toEqual(ordinary.turns);
    },
  );

  it("keeps fanning out after Doctor migrates a legacy conversation-prefixed key", async () => {
    const legacy = { [`msteams:conversation:${chatId}`]: ["main", "helper"] };
    const canonical = ["main"];
    const migrated = normalizeCompatibilityConfig({
      cfg: {
        bindings: [binding("group", chatId)],
        broadcast: { ...legacy, "msteams:19:other@thread.v2": canonical },
      },
    });
    expect(migrated.changes).toEqual([
      `Moved broadcast."msteams:conversation:${chatId}" → broadcast."msteams:${chatId}".`,
    ]);
    expect(migrated.config.broadcast).toEqual({
      [`msteams:${chatId}`]: ["main", "helper"],
      "msteams:19:other@thread.v2": canonical,
    });
    expect(legacyConfigRules.some((rule) => rule.match?.(migrated.config.broadcast, {}))).toBe(
      false,
    );

    const run = await sendMessage(migrated.config.broadcast, groupChat);
    expect(
      run.turns.map((turn) => turn.sessionKey).toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
    ).toEqual([
      `agent:helper:msteams:group:${chatId.toLowerCase()}`,
      `agent:main:msteams:group:${chatId.toLowerCase()}`,
    ]);
  });

  it.each([
    ["identical", ["main"]],
    ["differing", ["helper"]],
  ] as const)(
    "resolves %s legacy/canonical participants without a repair warning",
    (kind, legacy) => {
      const broadcast = {
        [`msteams:conversation:${chatId}`]: [...legacy],
        [`msteams:${chatId}`]: ["main"],
      };
      const cfg = { bindings: [binding("group", chatId)], broadcast };
      expect(legacyConfigRules.some((rule) => rule.match?.(broadcast, cfg))).toBe(true);
      const migrated = normalizeCompatibilityConfig({ cfg });
      expect(migrated.changes).toEqual([
        expect.stringContaining(`kept existing broadcast."msteams:${chatId}"`),
      ]);
      expect(migrated.changes[0]?.includes("differ")).toBe(kind === "differing");
      expect(migrated.warnings ?? []).toEqual([]);
      expect(migrated.config.broadcast).toEqual({ [`msteams:${chatId}`]: ["main"] });
      expect(legacyConfigRules.some((rule) => rule.match?.(migrated.config.broadcast, {}))).toBe(
        false,
      );
      expect(normalizeCompatibilityConfig({ cfg: migrated.config }).changes).toEqual([]);
    },
  );

  it.each([
    [chatId, "personal"],
    ["19:Room-B@thread.tacv2", "channel"],
    ["19:Room-C@thread.skype", "channel"],
  ])("keeps ambiguous %s reachable for groupChat and %s", async (id, conversationType) => {
    const legacy = `msteams:conversation:${id}`;
    const bare = `msteams:${id}`;
    const broadcast = { [legacy]: ["main", "helper"] };
    const migrated = normalizeCompatibilityConfig({ cfg: { broadcast } });
    expect(migrated.config.broadcast).toEqual({ ...broadcast, [bare]: ["main", "helper"] });
    expect(normalizeCompatibilityConfig({ cfg: migrated.config }).changes).toEqual([]);
    expect(legacyConfigRules.some((rule) => rule.match?.(migrated.config.broadcast, {}))).toBe(
      false,
    );
    const group = { id, conversationType: "groupChat" };
    const run = await sendMessage(migrated.config.broadcast, group);
    expect(run.turns.map((turn) => turn.agentId)).toContain("helper");
    const both = normalizeCompatibilityConfig({
      cfg: { broadcast: { ...broadcast, [bare]: ["helper"] } },
    });
    const preferred = await sendMessage(both.config.broadcast, group);
    expect(preferred.turns.map((turn) => turn.agentId)).toEqual(["helper"]);
    const fallback = await sendMessage(both.config.broadcast, { id, conversationType });
    expect(
      fallback.turns.map((turn) => turn.agentId ?? "").toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["helper", "main"]);
  });

  it("leaves bound DM and channel broadcast keys for their existing runtime lookup", async () => {
    const broadcast = {
      "msteams:conversation:a:bot-framework-dm": ["main", "helper"],
      "msteams:conversation:19:channel@thread.tacv2": ["main"],
    };
    const cfg: OpenClawConfig = {
      broadcast,
      bindings: [
        binding("direct", "a:bot-framework-dm"),
        binding("channel", "19:channel@thread.tacv2"),
      ],
    };
    expect(legacyConfigRules.some((rule) => rule.match?.(broadcast, cfg))).toBe(false);
    const migrated = normalizeCompatibilityConfig({ cfg });
    expect(migrated.changes).toEqual([]);
    expect(migrated.config.broadcast).toEqual(broadcast);

    const dm = await sendMessage(broadcast, {
      id: "a:bot-framework-dm",
      conversationType: "personal",
    });
    expect(
      dm.turns.map((turn) => turn.agentId ?? "").toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["helper", "main"]);
  });
});
