import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseTelegramTargetForTest } from "../../../test/helpers/infra/telegram-targets.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveMessageChannelSelection as selectConfiguredMessageChannel } from "../../infra/outbound/channel-selection.js";
import {
  createTargetsTestRegistry,
  forumMessagingForTest,
  telegramMessagingForTest,
} from "../../infra/outbound/targets.test-helpers.js";
import { buildChannelOutboundSessionRoute } from "../../plugin-sdk/core.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOutboundTestPlugin } from "../../test-utils/channel-plugins.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { resolveCronFailureAlertSessionRoute } from "../service/notification-intents.js";

const { extractDeliveryInfoMock, sessionEntries } = vi.hoisted(() => ({
  extractDeliveryInfoMock: vi.fn(),
  sessionEntries: new Map<string, SessionEntry>(),
}));

vi.mock("../../config/sessions/delivery-info.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/delivery-info.js")>()),
  extractDeliveryInfo: extractDeliveryInfoMock,
  extractDeliveryInfoBatch: (requests: Array<{ sessionKey?: string }>) =>
    requests.map(({ sessionKey }) =>
      sessionKey ? extractDeliveryInfoMock() : { deliveryContext: undefined, threadId: undefined },
    ),
}));

// mock-isolation: exercise delivery routing with controlled session entries, without worker I/O.
vi.mock("../../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntriesFromStoreInWorker: async ({ sessionKeys }: { sessionKeys: string[] }) => ({
    entries: sessionKeys.flatMap((sessionKey) => {
      const entry = sessionEntries.get(sessionKey);
      return entry ? [{ sessionKey, entry }] : [];
    }),
  }),
}));

vi.mock("../../infra/outbound/channel-selection.runtime.js", () => ({
  resolveMessageChannelSelection: vi
    .fn()
    .mockResolvedValue({ channel: "alpha", configured: ["alpha"] }),
}));

// mock-isolation: Resolve delivery targets from scenario fixtures, not host channel state.
vi.mock("../../infra/outbound/targets.runtime.js", () => ({ resolveOutboundTarget: vi.fn() }));
const mockedModuleIds = [
  "../../config/sessions/delivery-info.js",
  "../../config/sessions/session-entry-read-runtime.js",
  "../../infra/outbound/channel-selection.runtime.js",
  "../../infra/outbound/targets.runtime.js",
];

import { resolveMessageChannelSelection } from "../../infra/outbound/channel-selection.runtime.js";
import { resolveOutboundTarget } from "../../infra/outbound/targets.runtime.js";
import { resolveDeliveryTarget } from "./delivery-target.js";

afterAll(() => {
  for (const id of mockedModuleIds) {
    vi.doUnmock(id);
  }
  vi.resetModules();
});

function createStubOutbound(label: string, checkAllowlist = false): ChannelOutboundAdapter {
  return {
    deliveryMode: "gateway",
    resolveTarget: ({ to, allowFrom }) => {
      const trimmed = typeof to === "string" ? to.trim() : "";
      if (!trimmed) {
        return { ok: false, error: new Error(`${label} requires target`) };
      }
      if (checkAllowlist && allowFrom && allowFrom.length > 0 && !allowFrom.includes(trimmed)) {
        return { ok: false, error: new Error(`${label} target blocked`) };
      }
      return { ok: true, to: trimmed };
    },
  };
}

const normalizeTelegramTargetForDeliveryTest = (raw: string): string | undefined => {
  const target = parseTelegramTargetForTest(raw);
  if (!target.chatId) {
    return undefined;
  }
  const normalizedTo = target.chatId.toLowerCase();
  return target.messageThreadId == null
    ? `telegram:${normalizedTo}`
    : `telegram:${normalizedTo}:topic:${target.messageThreadId}`;
};

const telegramMessaging = {
  ...telegramMessagingForTest,
  normalizeTarget: normalizeTelegramTargetForDeliveryTest,
};

function plugin(
  id: string,
  options: Partial<Parameters<typeof createOutboundTestPlugin>[0]> = {},
  overrides: Partial<ReturnType<typeof createOutboundTestPlugin>> = {},
) {
  const label = id.charAt(0).toUpperCase() + id.slice(1);
  return {
    ...createOutboundTestPlugin({ id, outbound: createStubOutbound(label), ...options }),
    ...overrides,
  };
}

beforeEach(() => {
  resetPluginRuntimeStateForTest();
  extractDeliveryInfoMock.mockReset();
  extractDeliveryInfoMock.mockReturnValue({ deliveryContext: undefined, threadId: undefined });
  vi.mocked(resolveOutboundTarget).mockReset();
  sessionEntries.clear();
  setPlugins(
    plugin("forum", { messaging: forumMessagingForTest }),
    plugin("telegram", { messaging: telegramMessaging }),
    {
      ...createOutboundTestPlugin({ id: "alpha", outbound: createStubOutbound("Alpha", true) }),
      config: {
        listAccountIds: () => [],
        resolveAccount: () => ({}),
        resolveAllowFrom: ({ cfg }: { cfg: OpenClawConfig }) =>
          (cfg.channels?.alpha as { allowFrom?: string[] } | undefined)?.allowFrom,
      },
    },
  );
});

afterEach(() => resetPluginRuntimeStateForTest());

function makeCfg(overrides?: Partial<OpenClawConfig>): OpenClawConfig {
  return { bindings: [], channels: {}, session: { store: "/tmp/test-store.json" }, ...overrides };
}

function setPlugins(...plugins: ReturnType<typeof createOutboundTestPlugin>[]) {
  setActivePluginRegistry(createTargetsTestRegistry(plugins));
}

function resolveTarget(
  target: Parameters<typeof resolveDeliveryTarget>[2],
  cfg = makeCfg(),
  options?: Parameters<typeof resolveDeliveryTarget>[3],
) {
  return resolveDeliveryTarget(cfg, AGENT_ID, target, options);
}

function expectTargetError(
  result: Awaited<ReturnType<typeof resolveDeliveryTarget>>,
  text: string,
) {
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(text) } });
}

const AGENT_ID = "agent-b";
const DEFAULT_TARGET = { channel: "forum" as const, to: "room:default" };

function setSessionEntry(sessionKey: string, context: DeliveryContext) {
  sessionEntries.set(sessionKey, {
    sessionId: "session",
    updatedAt: 1000,
    delivery: normalizeSessionDeliveryState({ context }),
  });
}

function setLastSessionEntry(context: DeliveryContext) {
  setSessionEntry(`agent:${AGENT_ID}:main`, context);
}

describe("resolveDeliveryTarget", () => {
  it("keeps Telegram's distinct topic peer when the directory identifies a group", async () => {
    const lookup = vi.fn(async () => ({
      kind: "group" as const,
      source: "directory" as const,
      to: "support",
    }));
    setPlugins(
      plugin("telegram", {
        messaging: {
          ...telegramMessaging,
          targetResolver: { looksLikeId: () => true, resolveTarget: lookup },
        },
      }),
    );
    setLastSessionEntry({ channel: "telegram", to: "support", threadId: 41 });
    const result = await resolveTarget({ channel: "telegram", to: "support" });
    expect(result).toMatchObject({
      ok: true,
      to: "support",
      threadId: undefined,
      sessionRoute: { peer: { kind: "group", id: "support" } },
    });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it.each([
    [undefined, 0, true, 0, 2],
    ["room:default", undefined, true, undefined, 1],
    ["room:default", 0, false, undefined, 1],
    ["room:default", 0, true, 0, 3],
    ["room:other", 0, true, undefined, 2],
  ] as const)(
    "resolves historical routes only for explicit thread inheritance (%s, %s, %s)",
    async (to, threadId, inheritSessionThread, expectedThread, routeCalls) => {
      const resolveRoute = vi.fn(forumMessagingForTest.resolveOutboundSessionRoute!);
      setPlugins(
        plugin("forum", {
          messaging: { ...forumMessagingForTest, resolveOutboundSessionRoute: resolveRoute },
        }),
      );
      const sessionKey = `agent:${AGENT_ID}:source`;
      setSessionEntry(sessionKey, { channel: "forum", to: "room:default", threadId });
      const result = await resolveTarget({ channel: "forum", to, sessionKey }, makeCfg(), {
        dryRun: true,
        inheritSessionThread,
      });
      expect(result).toMatchObject({
        ok: true,
        to: to ?? "room:default",
        threadId: expectedThread,
        sessionRoute: { to: to ?? "room:default" },
      });
      expect(result.ok && result.sessionRoute?.threadId).toBe(expectedThread);
      expect(resolveRoute).toHaveBeenCalledTimes(routeCalls);
    },
  );

  it.each([
    ["shared recipient", undefined, "alpha", "wrong room"],
    ["missing target", undefined, "alpha", "requires target"],
    ["empty recipient", "telegram:", "telegram", "Target is required"],
    ["ambiguous channel", undefined, undefined, "Channel is required"],
  ] as const)("rejects %s", async (scenario, to, channel, message) => {
    if (scenario === "shared recipient") {
      setLastSessionEntry({ channel: "alpha", to: "room-allowed" });
    } else if (scenario === "ambiguous channel") {
      vi.mocked(resolveMessageChannelSelection).mockRejectedValueOnce(
        new Error("Channel is required when multiple channels are configured: alpha, forum"),
      );
    }
    const result = await resolveTarget({ channel: "last", to });
    expect(result).toMatchObject({ channel, to: undefined });
    expectTargetError(result, message);
  });

  it("applies allowFrom rerouting to dry-run delivery previews", async () => {
    setLastSessionEntry({ channel: "alpha", to: "room-denied" });

    const cfg = makeCfg({ channels: { alpha: { allowFrom: ["room-allowed"] } } });
    const result = await resolveTarget({ channel: "last" }, cfg, { dryRun: true });

    expect(result).toMatchObject({ ok: true, channel: "alpha", to: "room-allowed" });
  });

  it("retains native allowFrom recovery for current alerts without a captured source", async () => {
    const sessionKey = `agent:${AGENT_ID}:conversation`;
    setSessionEntry(sessionKey, { channel: "alpha", to: "room-denied" });
    const alert = { channel: "last" } as const;
    const job = makeCronJob({ agentId: AGENT_ID, sessionTarget: "current", sessionKey });
    const session = resolveCronFailureAlertSessionRoute(job, AGENT_ID, alert);
    const cfg = makeCfg({ channels: { alpha: { allowFrom: ["room-allowed"] } } });
    expect(
      await resolveTarget(
        { ...alert, sessionKey: session.sessionKey, sessionTarget: "current" },
        cfg,
        { boundConversationKey: session.conversationKey },
      ),
    ).toMatchObject({ ok: true, to: "room-allowed" });
  });

  it.each(["reject", "replace"] as const)(
    "keeps a bound alert owed when its channel tries to %s the remembered recipient",
    async (policy) => {
      if (policy === "replace") {
        const channel = plugin("alpha");
        setPlugins({
          ...channel,
          config: { ...channel.config, resolveAllowFrom: () => ["room-allowed"] },
          outbound: {
            ...createStubOutbound("Alpha"),
            resolveTarget: ({ to, mode }) =>
              to
                ? { ok: true, to: mode === "implicit" ? "room-allowed" : to.trim() }
                : { ok: false, error: new Error("missing test target") },
          },
        });
      }
      const sessionKey = `agent:${AGENT_ID}:conversation`;
      setSessionEntry(sessionKey, { channel: "alpha", to: "room-denied" });
      const cfg = makeCfg({ channels: { alpha: { allowFrom: ["room-allowed"] } } });
      expect(
        await resolveTarget({ channel: "last", sessionKey }, cfg, {
          boundConversationKey: sessionKey,
        }),
      ).toMatchObject({
        ok: false,
        channel: "alpha",
      });
    },
  );

  it("never selects even one otherwise usable channel for a bound alert", async () => {
    vi.mocked(resolveMessageChannelSelection).mockClear();
    const sessionKey = `agent:${AGENT_ID}:conversation`;
    const resolved = await resolveTarget({ channel: "last", sessionKey }, makeCfg(), {
      boundConversationKey: sessionKey,
    });
    expect(resolved).toMatchObject({ ok: false, channel: undefined });
    expect(resolveMessageChannelSelection).not.toHaveBeenCalled();
  });

  it("reads the remembered recipient from a job's named global conversation", async () => {
    setSessionEntry("global", { channel: "alpha", to: "room-global" });
    const resolved = await resolveTarget(
      { channel: "last", sessionKey: "global" },
      makeCfg({ session: { store: "/tmp/test-store.json", scope: "global" } }),
      { boundConversationKey: "global" },
    );
    expect(resolved).toMatchObject({ ok: true, channel: "alpha", to: "room-global" });
  });

  const accountCases = [
    { input: undefined, explicit: undefined },
    { input: " \t ", explicit: undefined },
    { input: " job-account ", explicit: "job-account" },
  ].flatMap(({ input, explicit }) =>
    [false, true].flatMap((remembered) =>
      [false, true].flatMap((bound) =>
        [
          { mode: "callback", defaultAccount: "channel-default" },
          { mode: "listed", defaultAccount: "listed-account" },
          { mode: "implicit", defaultAccount: undefined },
        ].map(({ mode, defaultAccount }) => ({
          input,
          explicit,
          remembered,
          bound,
          mode,
          defaultAccount,
        })),
      ),
    ),
  );

  it.each(accountCases)(
    "selects account $input, remembered=$remembered, bound=$bound, default=$mode",
    async ({ input, explicit, remembered, bound, mode, defaultAccount }) => {
      const resolveOutbound = vi.fn(createStubOutbound("Forum").resolveTarget!);
      const resolveRoute = vi.fn(forumMessagingForTest.resolveOutboundSessionRoute!);
      setPlugins(
        plugin(
          "forum",
          {
            outbound: { deliveryMode: "gateway", resolveTarget: resolveOutbound },
            messaging: { ...forumMessagingForTest, resolveOutboundSessionRoute: resolveRoute },
          },
          {
            config: {
              listAccountIds: () => [
                mode === "implicit" ? "default" : "listed-account",
                "channel-default",
                "job-account",
                "session-account",
                "bound-account",
              ],
              resolveAccount: () => ({}),
              ...(mode === "callback" ? { defaultAccountId: () => "channel-default" } : {}),
            },
          },
        ),
      );
      if (remembered) {
        setLastSessionEntry({
          channel: "forum",
          to: "room:other-conversation",
          accountId: "session-account",
        });
      }
      const cfg = makeCfg({
        bindings: bound
          ? [{ agentId: AGENT_ID, match: { channel: "forum", accountId: "bound-account" } }]
          : [],
      });
      const expected =
        explicit ??
        (remembered ? "session-account" : undefined) ??
        (bound ? "bound-account" : undefined) ??
        defaultAccount;
      const result = await resolveTarget(
        { channel: "forum", to: "room:ops", accountId: input },
        cfg,
      );

      expect(result).toMatchObject({
        ok: true,
        mode: "explicit",
        channel: "forum",
        to: "room:ops",
      });
      expect(result.accountId).toBe(expected);
      expect(resolveOutbound).toHaveBeenCalled();
      expect(resolveRoute).toHaveBeenCalled();
      for (const [params] of [...resolveOutbound.mock.calls, ...resolveRoute.mock.calls]) {
        expect(params.accountId).toBe(expected);
      }
    },
  );

  it.each(["directory", "normalizer"])(
    "surfaces %s errors without resolving raw names",
    async (stage) => {
      const message =
        stage === "directory" ? "directory auth failed" : "target normalizer exploded";
      const fail = () => {
        throw new Error(message);
      };
      const fixture =
        stage === "directory"
          ? plugin(
              "alpha",
              { messaging: { targetPrefixes: ["alpha"] }, capabilities: { chatTypes: ["group"] } },
              { directory: { listGroups: async () => fail() } },
            )
          : plugin("alpha", { outbound: { deliveryMode: "gateway", resolveTarget: fail } });
      setPlugins(fixture);
      expectTargetError(
        await resolveTarget({
          channel: "alpha",
          to: stage === "directory" ? "ops" : "room:default",
        }),
        stage === "directory" ? message : `Invalid delivery target: ${message}`,
      );
    },
  );

  it("resolves cron reserved explicit targets through directory entries", async () => {
    setPlugins(
      plugin(
        "telegram",
        {
          capabilities: { chatTypes: ["group"] },
          messaging: {
            ...telegramMessaging,
            targetResolver: { reservedLiterals: ["current"], hint: "<chatId>" },
          },
        },
        {
          directory: {
            listGroups: async () => [{ kind: "group", id: "-1002458651455", name: "current" }],
          },
        },
      ),
    );

    const result = await resolveTarget({ channel: "telegram", to: "current" });

    expect(result).toMatchObject({
      ok: true,
      to: "-1002458651455",
      threadId: undefined,
      lookedUp: true,
    });
    expect(await resolveTarget({ channel: "telegram", to: "123456" })).not.toHaveProperty(
      "lookedUp",
    );
  });

  it("ignores stale previous-route parse failures for explicit cron targets", async () => {
    setLastSessionEntry({ channel: "alpha", to: "bad:stored:target", threadId: "old-thread" });
    setPlugins(
      plugin("alpha", {
        messaging: {
          targetPrefixes: ["alpha"],
          resolveOutboundSessionRoute: ({ cfg, agentId, accountId, target }) => {
            if (target === "bad:stored:target") {
              throw new Error("stale route parse failed");
            }
            const stripped = target.replace(/^alpha:/i, "");
            return buildChannelOutboundSessionRoute({
              cfg,
              agentId,
              channel: "alpha",
              accountId,
              peer: { kind: "group", id: stripped },
              chatType: "group",
              from: `alpha:group:${stripped}`,
              to: stripped,
            });
          },
        },
      }),
    );

    const result = await resolveTarget({ channel: "alpha", to: "alpha:room-a" });

    expect(result).toMatchObject({ ok: true, to: "room-a", threadId: undefined });
  });

  it("falls back to the runtime target resolver when the channel plugin is not already loaded", async () => {
    setPlugins(plugin("alpha"));
    vi.mocked(resolveOutboundTarget).mockResolvedValueOnce({ ok: true, to: "room:default" });

    expect(await resolveTarget(DEFAULT_TARGET)).toMatchObject({
      ok: true,
      channel: "forum",
      to: "room:default",
      mode: "explicit",
    });
  });

  it("returns an unresolved target when the shared prefix guard rejects the explicit target", async () => {
    const resolveOutbound = vi.fn(() => ({ ok: true as const, to: "telegram:1234567890" }));
    setPlugins(
      plugin("alpha", { outbound: { deliveryMode: "gateway", resolveTarget: resolveOutbound } }),
      plugin("telegram", { messaging: telegramMessagingForTest }),
    );

    const result = await resolveTarget({ channel: "alpha", to: "telegram:1234567890" });

    expectTargetError(result, "belongs to telegram, not alpha");
    expect(resolveOutbound).not.toHaveBeenCalled();
  });

  it.each([
    ["room:other", "thread-1", undefined],
    ["room:default", "thread-2", "thread-2"],
  ])(
    "carries the previous thread only for the same recipient (%s)",
    async (to, threadId, expected) => {
      setLastSessionEntry({ channel: "forum", to, threadId });
      expect((await resolveTarget(DEFAULT_TARGET)).threadId).toBe(expected);
    },
  );

  it("does not carry a Telegram topic threadId to a bare explicit group target", async () => {
    setLastSessionEntry({ channel: "telegram", to: "-100200300:topic:77", threadId: "77" });
    const result = await resolveTarget({ channel: "telegram", to: "-100200300" });
    expect(result).toMatchObject({ ok: true, to: "-100200300", threadId: undefined });
  });

  it("prefers stored deliveryContext lookup over exact session-store entries", async () => {
    extractDeliveryInfoMock.mockReturnValueOnce({
      deliveryContext: {
        channel: "alpha",
        to: "RoomMixedCase",
        accountId: "primary",
        threadId: "thread-old-stored",
      },
      threadId: "thread-stored",
    });
    setSessionEntry("agent:test:thread:42", {
      channel: "alpha",
      to: "room-lowercase",
      threadId: "thread-old",
    });

    const result = await resolveTarget({
      channel: "last",
      sessionKey: "agent:test:thread:42",
    });

    expect(result).toMatchObject({
      ok: true,
      channel: "alpha",
      to: "RoomMixedCase",
      accountId: "primary",
      threadId: "thread-stored",
    });
  });

  it("resolves plugin default targets through the modern target route", async () => {
    setPlugins(
      plugin(
        "telegram",
        { messaging: telegramMessaging },
        {
          config: {
            listAccountIds: () => [],
            resolveAccount: () => ({}),
            resolveDefaultTo: () => "-100200300:77",
          },
        },
      ),
    );

    const result = await resolveTarget({ channel: "telegram", to: undefined });

    expect(result).toMatchObject({ ok: true, to: "-100200300", threadId: 77 });
  });

  it("keeps explicit delivery threadId when stripping telegram :topic: targets", async () => {
    const result = await resolveTarget({
      channel: "telegram",
      to: "63448508:topic:1008013",
      threadId: "42",
    });

    expect(result).toMatchObject({ ok: true, to: "63448508", threadId: "42" });
  });

  it.each([
    { channel: "last", expected: "missing" },
    { channel: "last", explicitTo: "   ", expected: "missing" },
    { channel: "last", explicitTo: true, expected: "@alpha" },
    { channel: "alpha", expected: "@alpha" },
    { channel: "last", explicitTo: true, noSource: true, expected: "missing" },
    { channel: "last", storedTo: "@denied-room", denied: true, expected: "@operator" },
    { channel: "last", explicitTo: "@denied-room", denied: true, expected: "denied" },
  ])(
    "keeps cron namespace and native target intent ($channel, $expected)",
    async ({ channel, explicitTo, noSource, storedTo, denied, expected }) => {
      const normalizeTarget = vi.fn((raw: string) => (raw.startsWith("@") ? raw : `@${raw}`));
      const resolveNative = vi.fn(({ to, allowFrom }: { to?: string; allowFrom?: string[] }) =>
        denied && to === "@denied-room" && allowFrom?.includes("operator")
          ? { ok: false as const, error: new Error("cron target denied") }
          : { ok: true as const, to: to ?? "" },
      );
      const listGroups = vi.fn(async () => [
        { kind: "group" as const, id: "real-room", name: "alpha" },
      ]);
      setPlugins(
        plugin(
          "alpha",
          {
            outbound: { deliveryMode: "gateway", resolveTarget: resolveNative },
            messaging: { normalizeTarget, targetResolver: { looksLikeId: () => true } },
          },
          {
            config: {
              listAccountIds: () => ["default"],
              resolveAccount: () => ({}),
              isConfigured: () => true,
              resolveAllowFrom: () => ["operator"],
            },
            directory: { listGroups },
          },
        ),
      );
      const sessionKey = `agent:${AGENT_ID}:namespace`;
      if (noSource) {
        vi.mocked(resolveMessageChannelSelection).mockImplementationOnce(
          selectConfiguredMessageChannel,
        );
      } else {
        setSessionEntry(sessionKey, { channel: "alpha", to: storedTo ?? "alpha" });
      }
      const result = await resolveTarget(
        {
          channel,
          sessionKey,
          ...(explicitTo ? { to: typeof explicitTo === "string" ? explicitTo : "alpha" } : {}),
        },
        makeCfg({ channels: { alpha: {} } }),
      );
      if (expected === "missing") {
        expect(result).toMatchObject({
          ok: false,
          to: undefined,
          error: { reasonCode: "message_target_missing" },
        });
        expect(normalizeTarget).not.toHaveBeenCalled();
        expect(resolveNative).not.toHaveBeenCalled();
      } else if (expected === "denied") {
        expectTargetError(result, "cron target denied");
      } else {
        expect(result).toMatchObject({ ok: true, to: expected });
      }
      expect(listGroups).not.toHaveBeenCalled();
    },
  );
});
