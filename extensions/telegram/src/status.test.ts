import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { buildComputedAccountStatusSnapshot } from "openclaw/plugin-sdk/status-helpers";
import { describe, expect, it, vi } from "vitest";
import type { TelegramChatDetails, TelegramGetChat } from "./bot/types.js";
import { collectTelegramStatusIssues } from "./status-issues.js";
import {
  resolveTelegramAllowedReactions,
  resolveTelegramReactionVariant,
} from "./status-reaction-variants.js";
import { createTelegramStatusPublisher } from "./transport-status.js";

function collectIssues(overrides: Partial<ChannelAccountSnapshot>) {
  return collectTelegramStatusIssues([
    { accountId: "main", enabled: true, configured: true, ...overrides },
  ]);
}

describe("collectTelegramStatusIssues", () => {
  const runtime = (mode: string, lastError: string) => ({
    running: true,
    mode,
    connected: false,
    lastStartAt: Date.now() - 121_000,
    lastError,
  });
  it.each<[string, Partial<ChannelAccountSnapshot>, string, RegExp | RegExp[], string?]>([
    [
      "configuration risks",
      {
        allowUnmentionedGroups: true,
        audit: { hasWildcardUnmentionedGroups: true, unresolvedGroups: 2 },
      },
      "config",
      [/privacy mode/, /uses "\*"/, /unresolvedGroups=2/],
    ],
    [
      "unreachable",
      {
        audit: {
          groups: [
            {
              chatId: "-100123",
              ok: false,
              status: "left",
              error: "403",
              matchKey: "alerts",
              matchSource: "channels.telegram.groups",
            },
          ],
        },
      },
      "runtime",
      /Group -100123 not reachable.*alerts.*channels\.telegram\.groups/,
    ],
    [
      "polling",
      runtime("polling", "network timeout"),
      "runtime",
      /has not completed a successful getUpdates call.*network timeout/,
      "channels status --probe",
    ],
    [
      "polling after an earlier success",
      { ...runtime("polling", "Bad Gateway"), lastConnectedAt: Date.now() - 120_000 },
      "runtime",
      /getUpdates has not recovered.*Bad Gateway/,
      "channels status --probe",
    ],
    [
      "spool",
      runtime("polling", "Telegram isolated polling spool handler timed out"),
      "runtime",
      /spool backlog is stalled.*Telegram isolated polling spool handler timed out/,
    ],
    [
      "webhook",
      runtime("webhook", "fetch failed"),
      "runtime",
      /setWebhook has not completed.*fetch failed/,
      "webhook URL",
    ],
  ])("reports %s", (name, snapshot, kind, message, fix) => {
    const issues = collectIssues(snapshot);
    expect(issues).toEqual(
      (message instanceof RegExp ? [message] : message).map((pattern) =>
        expect.objectContaining({
          channel: "telegram",
          accountId: "main",
          kind,
          message: expect.stringMatching(pattern),
        }),
      ),
    );
    if (fix) {
      expect(issues[0]?.fix).toContain(fix);
    }
    if (name === "spool") {
      expect(issues[0]?.message).not.toContain("has not completed a successful getUpdates call");
    }
  });

  const probe = (canReadAllGroupMessages: boolean | null, ok = true) => ({
    ok,
    bot: { canReadAllGroupMessages },
  });
  const privacyOn = /but Telegram privacy mode is on for this bot/;
  const privacyUnknown = /could not check whether Telegram privacy mode is on/;
  it.each<[string, Partial<ChannelAccountSnapshot>, RegExp | undefined]>([
    ["requireMention=false, privacy off", { probe: probe(true) }, undefined],
    ["requireMention=false, privacy on", { probe: probe(false) }, privacyOn],
    [
      "requireMention=true, privacy off",
      { allowUnmentionedGroups: false, probe: probe(true) },
      undefined,
    ],
    [
      "requireMention=true, privacy on",
      { allowUnmentionedGroups: false, probe: probe(false) },
      undefined,
    ],
    ["privacy missing from the probe", { probe: probe(null) }, privacyUnknown],
    ["a failed probe", { probe: probe(false, false) }, privacyUnknown],
    ["no probe", {}, privacyUnknown],
  ])("gives the right privacy guidance for %s", (_name, snapshot, expected) => {
    const messages = collectIssues({ allowUnmentionedGroups: true, ...snapshot })
      .map((issue) => issue.message)
      .filter((message) => message.includes("privacy mode"));
    expect(messages).toEqual(expected ? [expect.stringMatching(expected)] : []);
  });

  it("checks privacy mode per account", () => {
    const issues = collectTelegramStatusIssues([
      {
        accountId: "open",
        enabled: true,
        configured: true,
        allowUnmentionedGroups: true,
        probe: { ok: true, bot: { canReadAllGroupMessages: true } },
      },
      {
        accountId: "private",
        enabled: true,
        configured: true,
        allowUnmentionedGroups: true,
        probe: { ok: true, bot: { canReadAllGroupMessages: false } },
      },
    ]);
    expect(issues.map((issue) => issue.accountId)).toEqual(["private"]);
  });

  it.each([
    [0, 600_000, false],
    [119_999, 600_000, false],
    [120_000, 600_000, true],
    [-1, 600_000, true],
    [30_000, 270_000, true],
    [30_000, 45_000, true, true],
  ] as const)(
    "checks recovery poll status at %i ms with a %i ms allowance",
    (offset, timeout, warn, inGraceAtExpiry?: boolean) => {
      const at = 200_000;
      using now = vi.spyOn(Date, "now").mockReturnValue(at + 300_000);
      const startedAt = at + offset;
      const polling = {
        running: true,
        mode: "polling",
        connected: false,
        lifecycle: "recovering",
        lastStartAt: 1_000,
        lastConnectedAt: at - 1,
        lastDisconnect: { at },
        activeTransportRequest: { startedAt, deadlineAt: startedAt + timeout },
      } as const;
      expect(collectIssues(polling)).toHaveLength(warn ? 1 : 0);
      now.mockReturnValue(startedAt + timeout);
      if (inGraceAtExpiry) {
        expect(collectIssues(polling)).toEqual([]);
        now.mockReturnValue(at + 120_000);
        expect(collectIssues(polling)).toHaveLength(1);
        setRuntimeConfigSnapshot({
          timeouts: { "gateway.channel-health.channel-reconnect-grace": 60_000 },
        });
        now.mockReturnValue(startedAt + timeout);
        try {
          expect(collectIssues(polling)).toHaveLength(1);
        } finally {
          clearRuntimeConfigSnapshot();
        }
        return;
      }
      expect(collectIssues(polling)).toHaveLength(1);
    },
  );

  it.each([
    [undefined, 120_000],
    [0, 120_000],
    [-1, 120_000],
    [5_000, 5_000],
    [240_000, 240_000],
  ] as const)("uses reconnect grace %s on projected polling status", (configured, grace) => {
    const at = 600_000;
    using clock = vi.spyOn(Date, "now");
    setRuntimeConfigSnapshot({
      timeouts:
        configured === undefined
          ? {}
          : { "gateway.channel-health.channel-reconnect-grace": configured },
    });
    try {
      const issues = (now: number, startedAt?: number) => {
        clock.mockReturnValue(now);
        const account: ChannelAccountSnapshot = {
          accountId: "main",
          running: true,
          connected: false,
          lifecycle: "recovering",
          lastStartAt: at - 1_000,
          lastConnectedAt: at - 100,
          lastDisconnect: { at },
          ...(startedAt !== undefined
            ? { activeTransportRequest: { startedAt, deadlineAt: startedAt + 600_000 } }
            : {}),
        };
        return collectTelegramStatusIssues([
          buildComputedAccountStatusSnapshot(
            { accountId: "main", enabled: true, configured: true, runtime: account },
            { mode: "polling" },
          ),
        ]);
      };
      const end = at + grace;
      expect(issues(end - 1)).toEqual([]);
      expect(issues(end)).toHaveLength(1);
      expect(issues(end + 599_998, end - 1)).toEqual([]);
      expect(issues(end + 599_999, end - 1)).toHaveLength(1);
      expect(issues(end + 1, end)).toHaveLength(1);
    } finally {
      clearRuntimeConfigSnapshot();
    }
  });

  it.each([
    [null, 1],
    [999, 1],
    [1_500, 0],
  ] as const)(
    "uses polling startup until a current connection is established: %s",
    (lastConnectedAt, warnings) => {
      using clock = vi.spyOn(Date, "now");
      setRuntimeConfigSnapshot({
        timeouts: { "gateway.channel-health.channel-reconnect-grace": 240_000 },
      });
      try {
        const snapshot = buildComputedAccountStatusSnapshot(
          {
            accountId: "main",
            enabled: true,
            configured: true,
            runtime: {
              running: true,
              connected: false,
              lifecycle: "recovering",
              lastConnectedAt,
              lastStartAt: 1_000,
              lastDisconnect: { at: 2_000 },
            },
          },
          { mode: "polling" },
        );
        clock.mockReturnValue(120_999);
        expect(collectTelegramStatusIssues([snapshot])).toEqual([]);
        clock.mockReturnValue(121_999);
        expect(collectTelegramStatusIssues([snapshot])).toEqual([]);
        clock.mockReturnValue(122_000);
        expect(collectTelegramStatusIssues([snapshot])).toHaveLength(warnings);
      } finally {
        clearRuntimeConfigSnapshot();
      }
    },
  );

  it("retains the first failed poll's recovery window without renewing it on another retry", () => {
    const start = 1_000_000;
    using clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const account: ChannelAccountSnapshot = {
      accountId: "main",
      running: true,
      enabled: true,
      configured: true,
      lifecycle: "starting",
      lastStartAt: start,
    };
    const status = createTelegramStatusPublisher("polling", (patch) =>
      Object.assign(account, patch),
    );
    status.noteStart();
    clock.mockReturnValue(start + 110_000);
    status.noteError("connection reset", "recovering");
    clock.mockReturnValue(start + 122_000);
    status.notePollRequest({ startedAt: Date.now(), deadlineAt: start + 250_000 });
    clock.mockReturnValue(start + 130_000);
    expect(collectTelegramStatusIssues([account])).toEqual([]);
    clock.mockReturnValue(start + 229_999);
    status.noteRecovery();
    expect(collectTelegramStatusIssues([account])).toEqual([]);
    clock.mockReturnValue(start + 230_000);
    status.notePollRequest({ startedAt: Date.now(), deadlineAt: start + 350_000 });
    expect(collectTelegramStatusIssues([account])).toHaveLength(1);
  });

  it("warns about a stale poll when its own request expires or belongs to a prior start", () => {
    const startedAt = 1_000;
    const deadlineAt = startedAt + 45 * 60_000;
    using now = vi.spyOn(Date, "now").mockReturnValue(deadlineAt - 1);
    const polling = {
      mode: "polling",
      running: true,
      connected: true,
      lastStartAt: startedAt,
      lastTransportActivityAt: startedAt,
      activeTransportRequest: { startedAt, deadlineAt },
    };
    expect(collectIssues(polling)).toEqual([]);
    expect(collectIssues({ ...polling, lastStartAt: startedAt + 1 })[0]?.message).toContain(
      "polling transport is stale",
    );
    now.mockReturnValue(deadlineAt);
    expect(collectIssues(polling)[0]?.message).toContain("polling transport is stale");
  });

  it.each([
    ["polling", 3_600_000, 1_860_000, true],
    ["polling", 60_000, 7_200_000, false],
    ["webhook", 3_600_000, undefined, false],
  ] as const)(
    "checks connected %s lifecycle age %s / activity age %s",
    (mode, age, activityAge, stale) => {
      const now = Date.now();
      const issues = collectIssues({
        running: true,
        mode,
        connected: true,
        lastStartAt: now - age,
        ...(activityAge === undefined ? {} : { lastTransportActivityAt: now - activityAge }),
      });
      if (stale) {
        expect(issues).toMatchObject([{ channel: "telegram", accountId: "main", kind: "runtime" }]);
        expect(issues[0]?.message).toContain("polling transport is stale");
      } else {
        expect(issues).toStrictEqual([]);
      }
    },
  );
});

describe("resolveTelegramAllowedReactions", () => {
  const allowed = (chat: TelegramChatDetails, getChat?: TelegramGetChat) =>
    resolveTelegramAllowedReactions({ chat, chatId: 1, getChat });
  const emoji = (value: "👍" | "🔥" | "❤") => ({ type: "emoji" as const, emoji: value });
  const custom = (value: string) => ({ type: "custom_emoji" as const, custom_emoji_id: value });
  const reactions = (available_reactions: TelegramChatDetails["available_reactions"]) => ({
    available_reactions,
  });
  it.each<[string, TelegramChatDetails, unknown, TelegramGetChat?]>([
    ["missing metadata", { id: 1 }, null],
    [
      "standard/custom but not paid",
      reactions([
        emoji("👍"),
        custom("❤️"),
        { type: "emoji", emoji: "❤️" } as never,
        { type: "paid" },
      ]),
      [emoji("👍"), custom("❤️"), emoji("❤")],
    ],
    ["malformed payload", { available_reactions: emoji("👍") } as never, []],
    ["getChat fallback", { id: 1 }, [emoji("👍")], async () => reactions([emoji("👍")])],
  ])("resolves allowed reactions from %s", async (_name, chat, expected, getChat) => {
    await expect(allowed(chat, getChat)).resolves.toEqual(expected);
  });
});

describe("resolveTelegramReactionVariant", () => {
  it("returns undefined when no candidate is chat-allowed", () => {
    expect(
      resolveTelegramReactionVariant({
        requestedEmoji: "👨‍💻",
        variantsByRequestedEmoji: new Map([["👨‍💻", ["👨‍💻", "⚡"]]]),
        allowedEmojiReactions: new Set(["🎉"]),
      }),
    ).toBeUndefined();
  });
});
