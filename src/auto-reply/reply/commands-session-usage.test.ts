import path from "node:path";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  buildTranscriptReplyTextFromInputs,
  selectChatSendFinalReplyInputs,
} from "../../gateway/server-methods/chat-send-command-replies.js";
import { createEmptyCostUsageTotals } from "../../infra/session-cost-usage-totals.js";
import type {
  loadCostUsageSummary,
  loadCostUsageSummaryFromCache,
  CostUsageTotals,
  SessionCostSummary,
} from "../../infra/session-cost-usage.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import { createCommandTurnContext } from "../command-turn-context.js";
import { isActiveRunSafeCommandTurn } from "../commands-registry.js";
import type { ReplyPayload } from "../reply-payload.js";
import { setBlockReplyDelivery } from "./block-reply-delivery.js";
import { buildSessionCommandTestParams } from "./commands-session-params.test-support.js";
import { handleFastCommand, handleUsageCommand } from "./commands-session.js";
import type { HandleCommandsParams } from "./commands-types.js";

const resolveSessionAgentIdMock = vi.hoisted(() => vi.fn(() => "main"));
const loadSessionCostSummaryMock = vi.hoisted(() =>
  vi.fn<() => Promise<SessionCostSummary | null>>(),
);
const loadSingleCostMock = vi.hoisted(() => vi.fn<typeof loadCostUsageSummary>());
const loadCachedCostMock = vi.hoisted(() => vi.fn<typeof loadCostUsageSummaryFromCache>());
type FastModeStateMockResult = {
  mode: boolean | "auto" | undefined;
  enabled: boolean;
  source: "session" | "agent" | "config" | "default";
  fastAutoOnSeconds?: number;
};
const resolveFastModeStateMock = vi.hoisted(() => vi.fn<() => FastModeStateMockResult>());

vi.mock("../../agents/agent-scope.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/agent-scope.js")>(
    "../../agents/agent-scope.js",
  );
  return {
    ...actual,
    resolveSessionAgentId: resolveSessionAgentIdMock,
  };
});

vi.mock(import("../../infra/session-cost-usage.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  loadSessionCostSummary: loadSessionCostSummaryMock,
  loadCostUsageSummary: loadSingleCostMock,
  loadCostUsageSummaryFromCache: loadCachedCostMock,
}));

vi.mock("../../agents/fast-mode.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/fast-mode.js")>(
    "../../agents/fast-mode.js",
  );
  return {
    ...actual,
    resolveFastModeState: resolveFastModeStateMock,
  };
});

function entry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "target-session", updatedAt: Date.now(), ...overrides };
}

function buildUsageParams(
  command = "/usage cost",
  overrides: Partial<Omit<HandleCommandsParams, "command">> = {},
): HandleCommandsParams {
  return buildSessionCommandTestParams(
    {
      commandBodyNormalized: command,
      rawBodyNormalized: command,
      isAuthorizedSender: true,
      senderIsOwner: true,
      senderId: "owner",
      channel: "whatsapp",
      channelId: "whatsapp",
      surface: "whatsapp",
      ownerList: [],
      from: "owner",
      to: "bot",
    },
    {
      cfg: { commands: { text: true }, channels: { whatsapp: { allowFrom: ["*"] } } },
      ctx: { Provider: "whatsapp", Surface: "whatsapp", CommandSource: "text" },
      sessionKey: "agent:target:whatsapp:direct:12345",
      agentId: "target",
      sessionEntry: entry({ sessionId: "session-1" }),
      ...overrides,
    },
  );
}

function fastParams(command = "/fast status", overrides: Partial<HandleCommandsParams> = {}) {
  return buildUsageParams(command, { provider: "openai", model: "gpt-5.4", ...overrides });
}

function setTarget(params: HandleCommandsParams, target: SessionEntry) {
  params.sessionStore = { [params.sessionKey]: target };
}

function buildCostTotals(overrides: Partial<CostUsageTotals> = {}): CostUsageTotals {
  return { ...createEmptyCostUsageTotals(), ...overrides };
}

function expectArgs(mock: { mock: { calls: unknown[][] } }, expected: object) {
  expect(mock).toHaveBeenCalledTimes(1);
  expect(mock.mock.calls[0]?.[0]).toMatchObject(expected);
}

describe("handleUsageCommand", () => {
  const report = { updatedAt: 0, days: 30, daily: [] };
  const initial = {
    ...report,
    totals: buildCostTotals({ totalCost: 1 }),
    cacheStatus: { status: "refreshing", cachedFiles: 1, pendingFiles: 0, staleFiles: 0 } as const,
  };
  const progress = { ...initial, totals: buildCostTotals({ totalCost: 3 }) };
  const complete = {
    ...progress,
    cacheStatus: { status: "fresh", cachedFiles: 2, pendingFiles: 0, staleFiles: 0 } as const,
  };
  const archiveGap = {
    ...progress,
    cacheStatus: {
      status: "partial",
      cachedFiles: 2,
      pendingFiles: 1,
      staleFiles: 0,
      partial: { reason: "aggregate-boundary", message: "Archived detail unavailable" },
    } as const,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resolveSessionAgentIdMock.mockReturnValue("target");
    loadSessionCostSummaryMock.mockResolvedValue(
      buildCostTotals({ totalCost: 1.23, totalTokens: 100 }),
    );
    loadSingleCostMock.mockResolvedValue({
      ...report,
      totals: buildCostTotals({ totalCost: 4.56 }),
    });
    loadCachedCostMock.mockReset().mockResolvedValue(initial);
  });

  it.each(["no callback", "cancelled block"] as const)(
    "refreshes the selected agent before its only cost reply (%s)",
    async (delivery) => {
      const onBlockReply =
        delivery === "cancelled block"
          ? () => setBlockReplyDelivery(Promise.resolve({ outcome: "cancelled" }))
          : undefined;
      const result = await handleUsageCommand(
        buildUsageParams(undefined, { opts: { onBlockReply } }),
        true,
      );

      expect(result?.shouldContinue).toBe(false);
      expectArgs(loadSessionCostSummaryMock, {
        agentId: "target",
        sessionId: "session-1",
      });
      expect(result?.reply?.text).toContain("Last 30d $4.56");
      expect(loadSingleCostMock).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "target" }),
      );
    },
  );

  it("lets cost lookups release reply order while footer changes keep their place", () => {
    const canRunAlongside = (body: string) =>
      isActiveRunSafeCommandTurn({
        cfg: {},
        commandTurn: createCommandTurnContext("text", { authorized: true, body }),
      });
    expect(canRunAlongside("/usage cost")).toBe(true);
    expect(canRunAlongside("/usage full")).toBe(false);
  });

  it("returns a final partial total when archived detail is unavailable", async () => {
    loadCachedCostMock.mockResolvedValueOnce(archiveGap);
    const opts = { onBlockReply: () => assert.fail("Unexpected provisional reply") };
    const answer = await handleUsageCommand(buildUsageParams(undefined, { opts }), true);
    expect(answer?.reply?.text).toContain("Last 30d $3.00");
  });

  it.each([
    { outcome: "fresh", reads: [complete], finalStatus: "fresh" },
    { outcome: "recovered", reads: [null, complete], finalStatus: "fresh" },
    { outcome: "remaining archive gap", reads: [archiveGap], finalStatus: "partial" },
    { outcome: "failure after progress", reads: [progress, null], finalStatus: "refreshing" },
    { outcome: "failed", reads: [null, null], finalStatus: null },
    { outcome: "unchanged", reads: [initial, initial], finalStatus: null },
  ])(
    "shows partial costs while the refresh runs and handles a $outcome reread",
    async ({ reads, finalStatus }) => {
      vi.useFakeTimers();
      try {
        loadCachedCostMock.mockResolvedValueOnce(initial);
        for (const read of reads) {
          if (read) {
            loadCachedCostMock.mockResolvedValueOnce(read);
          } else {
            loadCachedCostMock.mockRejectedValueOnce(new Error("refresh unavailable"));
          }
        }
        const onBlockReply = vi.fn<(payload: ReplyPayload) => void>();
        const answer = handleUsageCommand(
          buildUsageParams(undefined, { opts: { onBlockReply } }),
          true,
        );
        await vi.waitFor(() =>
          expect(onBlockReply).toHaveBeenCalledWith(
            expect.objectContaining({ text: expect.stringContaining("Last 30d $1.00") }),
          ),
        );
        await vi.runAllTimersAsync();
        const correction = (await answer)?.reply;
        expect(loadCachedCostMock).toHaveBeenCalledTimes(1 + reads.length);
        if (finalStatus) {
          const partial = onBlockReply.mock.lastCall?.[0];
          assert(partial?.text && correction?.text, "The reread must return the published total");
          const savedText = (final: ReplyPayload) =>
            buildTranscriptReplyTextFromInputs(
              selectChatSendFinalReplyInputs({
                deliveredReplies: [
                  { kind: "block", input: { kind: "raw", payload: partial } },
                  { kind: "final", input: { kind: "raw", payload: final } },
                ],
                foldCommandBlocks: true,
                suppressReplies: false,
              }),
            );
          expect(correction.text).toContain("Last 30d $3.00");
          if (finalStatus !== "fresh") {
            expect(correction.text).toContain(`Usage totals may be incomplete (${finalStatus})`);
          }
          expect(savedText(correction)).toBe(correction.text);
          expect(savedText({ text: correction.text })).toContain(partial.text);
        } else {
          expect(correction).toBeUndefined();
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps the current agent for an unqualified global session key", async () => {
    const params = buildUsageParams(undefined, { agentId: "other", sessionKey: "global" });

    await handleUsageCommand(params, true);

    expectArgs(loadSessionCostSummaryMock, {
      agentId: "other",
      sessionTarget: { agentId: "other", sessionKey: "global" },
    });
    expect(resolveSessionAgentIdMock).not.toHaveBeenCalled();
  });

  it("prefers the target session entry from sessionStore for /usage cost", async () => {
    const params = buildUsageParams(undefined, {
      storePath: "/tmp/custom-session-store.sqlite",
      sessionEntry: entry({ sessionId: "wrapper-session" }),
    });
    setTarget(params, entry());

    await handleUsageCommand(params, true);

    expectArgs(loadSessionCostSummaryMock, {
      sessionId: "target-session",
      sessionTarget: {
        agentId: "target",
        sessionId: "target-session",
        sessionKey: params.sessionKey,
        storePath: params.storePath,
      },
    });
  });

  it.each<
    [
      name: string,
      command: string,
      targetUsage: "off" | undefined,
      configDefault: "tokens" | undefined,
      expectedUsage: "full" | "tokens" | undefined,
      text: string,
    ]
  >([
    ["config default toggle", "/usage", undefined, "tokens", "full", "full"],
    ["reset override", "/usage reset", "off", undefined, undefined, "reset to default"],
    ["explicit off beats default", "/usage", "off", "tokens", "tokens", "tokens"],
  ])("%s", async (_name, command, targetUsage, configDefault, expectedUsage, text) => {
    const params = buildUsageParams(command);
    if (configDefault) {
      params.cfg = { ...params.cfg, messages: { responseUsage: configDefault } };
    }
    setTarget(params, entry({ responseUsage: targetUsage }));
    expect(await handleUsageCommand(params, true)).toMatchObject({
      shouldContinue: false,
      reply: { text: `⚙️ Usage footer: ${text}.` },
    });
    expect(params.sessionStore?.[params.sessionKey]?.responseUsage).toBe(expectedUsage);
  });
});

describe("handleFastCommand", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveSessionAgentIdMock.mockReturnValue("target");
    resolveFastModeStateMock.mockReturnValue({
      mode: true,
      enabled: true,
      source: "agent",
    });
  });

  it("uses the canonical target session agent for /fast status", async () => {
    const params = fastParams();

    const result = await handleFastCommand(params, true);

    expect(result?.shouldContinue).toBe(false);
    expectArgs(resolveFastModeStateMock, {
      agentId: "target",
      provider: "openai",
      model: "gpt-5.4",
    });
    expect(result?.reply?.text).toContain("Current fast mode: on");
  });

  it("prefers the target session entry from sessionStore for /fast status", async () => {
    const params = fastParams(undefined, {
      sessionEntry: entry({ sessionId: "wrapper-session", fastMode: false }),
    });
    setTarget(params, entry({ fastMode: true }));

    await handleFastCommand(params, true);

    expectArgs(resolveFastModeStateMock, {
      sessionEntry: { sessionId: "target-session", fastMode: true },
    });
  });

  it.each(["/fast ultrafast", "/fast ultra", "/fast ULTRA"])(
    "keeps the %s reply without a target entry",
    async (command) => {
      const params = fastParams(command, { sessionEntry: undefined });

      expect(await handleFastCommand(params, true)).toEqual({
        shouldContinue: false,
        reply: { text: "⚙️ Ultrafast mode enabled." },
      });
      expect(params.sessionStore).toBeUndefined();
      expect(resolveFastModeStateMock).not.toHaveBeenCalled();
    },
  );

  it.each(["/fast invalid", "/fast ultr", "/fast ultra-fast"])(
    "rejects invalid %s without mutating the target",
    async (command) => {
      const target = entry({ updatedAt: 1, fastMode: true });
      const params = fastParams(command, { sessionEntry: target });
      setTarget(params, target);

      expect(await handleFastCommand(params, true)).toEqual({
        shouldContinue: false,
        reply: { text: "⚙️ Usage: /fast status|auto|on|off|ultrafast|default" },
      });
      expect(target).toEqual({ sessionId: "target-session", updatedAt: 1, fastMode: true });
      expect(resolveFastModeStateMock).not.toHaveBeenCalled();
    },
  );

  it("reports a /fast default persistence conflict", async () => {
    await withTempDir("openclaw-fast-conflict-", async (dir) => {
      const target = entry({ sessionId: "missing-session", updatedAt: 1, fastMode: true });
      const params = fastParams("/fast default", {
        storePath: path.join(dir, "sessions.json"),
        sessionEntry: target,
        initialSessionEntry: { ...target },
      });
      setTarget(params, target);

      expect(await handleFastCommand(params, true)).toEqual({
        shouldContinue: false,
        reply: {
          text: "⚠️ Session changed before this setting could be saved. Retry the command.",
        },
      });
      expect(
        loadSessionEntry({ storePath: params.storePath, sessionKey: params.sessionKey }),
      ).toBeUndefined();
    });
  });
});
