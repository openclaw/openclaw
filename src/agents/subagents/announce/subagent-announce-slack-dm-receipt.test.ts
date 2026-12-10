import { buffer } from "node:stream/consumers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../../channels/plugins/types.public.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { withServer } from "../../../plugin-sdk/test-helpers/http-test-server.js";
import { setActivePluginRegistry } from "../../../plugins/runtime.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../../test-utils/channel-plugins.js";
import { deliverSubagentAnnouncement, testing } from "./subagent-announce-delivery.test-support.js";

const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
  pluginId: "slack",
  artifactBasename: "api.ts",
});

const REQUESTER_KEY = "agent:main:slack:direct:u000000001";
const THREAD_TS = "1700000000.000001";
const DEFAULT_ORIGIN = {
  channel: "slack",
  to: "user:U000000001",
  accountId: "default",
  threadId: THREAD_TS,
};
const DM_FINAL_TARGET = {
  provider: "slack",
  to: "D000000001",
  accountId: "default",
  threadId: THREAD_TS,
  sourceReplyFinal: true,
};
const CHANNELS: Record<string, Record<string, unknown>> = {
  D000000001: { id: "D000000001", is_im: true, user: "U000000001" },
  D000000002: { id: "D000000002", is_im: true, user: "U000000002" },
  C000000001: { id: "C000000001", is_channel: true },
};
let caseSeq = 0;

async function runSlackReceiptCase(opts: {
  directOrigin?: { channel: string; to: string; accountId?: string; threadId?: string };
  completionTarget?: "parent";
  didSendViaMessagingTool?: boolean;
  sentTargets: Array<Record<string, unknown>>;
  onConversationsInfo?: (params: {
    channel: string;
    controller: AbortController;
    setAllowed: (v: boolean) => void;
  }) => Promise<void> | void;
  afterDelivery?: () => void;
}) {
  const caseId = ++caseSeq;
  const controller = new AbortController();
  let allowed = true;
  const lookups: string[] = [];
  const storePath = "/synthetic/slack-dm-receipt/sessions.json";
  const cfg: OpenClawConfig = {
    session: { store: storePath },
    channels: {
      slack: {
        enabled: true,
        botToken: `xoxb-default-token-${caseId}`,
        accounts: { work: { enabled: true, botToken: `xoxb-work-token-${caseId}` } },
      },
    },
  };
  const entry: SessionEntry = {
    sessionId: "requester-session-1",
    lifecycleRevision: "rev-1",
    updatedAt: 1,
  };
  const target = captureSessionTarget({
    storeScope: storePath,
    sessionKey: REQUESTER_KEY,
    agentId: "main",
    incarnation: entry.sessionId,
  });
  const send = vi.fn(async () => {
    throw new Error("Unexpected resend");
  });
  testing.setDepsForTest({
    getRuntimeConfig: () => cfg,
    loadRequesterSessionEntry: (key) => ({
      cfg,
      canonicalKey: key,
      agentId: "main",
      storePath,
      entry,
    }),
    getRequesterSessionActivity: () => ({ sessionId: entry.sessionId, isActive: false, target }),
    dispatchGatewayMethodInProcess: vi.fn(async () => ({
      status: "ok",
      inputProcessingCompleted: true,
      result: {
        payloads: [{ text: "NO_REPLY" }],
        meta: { stopReason: "end_turn" },
        didSendViaMessagingTool: opts.didSendViaMessagingTool ?? true,
        messagingToolSentTargets: opts.sentTargets,
      },
    })),
    sendMessage: send,
  });
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "slack", source: "test", plugin: slackPlugin }]),
  );
  let delivery!: Awaited<ReturnType<typeof deliverSubagentAnnouncement>>;
  try {
    await withServer(
      (req, res) => {
        void buffer(req).then(async (raw) => {
          const parsedUrl = new URL(req.url!, "http://fixture.invalid");
          const ch =
            new URLSearchParams(raw.toString("utf8")).get("channel") ??
            parsedUrl.searchParams.get("channel") ??
            "";
          if (parsedUrl.pathname !== "/api/conversations.info") {
            res.writeHead(404);
            res.end();
            return;
          }
          lookups.push(ch);
          await opts.onConversationsInfo?.({
            channel: ch,
            controller,
            setAllowed: (v) => {
              allowed = v;
            },
          });
          const info = CHANNELS[ch];
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify(
              info ? { ok: true, channel: info } : { ok: false, error: "channel_not_found" },
            ),
          );
        });
      },
      async (baseUrl) => {
        vi.stubEnv("SLACK_API_URL", `${baseUrl}/api/`);
        try {
          delivery = await deliverSubagentAnnouncement({
            requesterSessionKey: REQUESTER_KEY,
            requesterAgentId: "main",
            targetRequesterSessionKey: REQUESTER_KEY,
            triggerMessage: "Child finished",
            directOrigin: opts.directOrigin ?? DEFAULT_ORIGIN,
            ...(opts.completionTarget ? { completionTarget: opts.completionTarget } : {}),
            sourceTool: "subagent_announce",
            requesterIsSubagent: false,
            expectsCompletionMessage: true,
            requireVisibleReply: true,
            directIdempotencyKey: "run-slack-dm-receipt",
            isSourceSessionEffectsAllowed: () => allowed,
            signal: controller.signal,
          });
        } finally {
          opts.afterDelivery?.();
        }
      },
    );
    return { delivery, lookups, send };
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    testing.setDepsForTest();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  setActivePluginRegistry(createTestRegistry());
});

describe("Slack DM conversation-to-user final receipt equivalence", () => {
  it.each([
    ["D000000001", undefined],
    ["channel:d000000001", undefined],
    ["D000000001", "parent"],
  ] as const)(
    "credits verified Slack DM final receipt (%s, completionTarget=%s) without resending",
    async (to, completionTarget) => {
      const { delivery, lookups, send } = await runSlackReceiptCase({
        completionTarget,
        sentTargets: [{ ...DM_FINAL_TARGET, to }],
      });
      expect(delivery).toMatchObject({
        delivered: true,
        path: "direct",
        requesterVisibleFinalDelivered: true,
      });
      expect(lookups).toEqual(["D000000001"]);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["wrong recipient", { to: "D000000002" }, undefined, 1],
    ["non-DM channel", { to: "C000000001" }, undefined, 0],
    ["failed lookup", { to: "D999999999" }, undefined, 1],
    ["different account", { accountId: "work" }, undefined, 0],
    [
      "omitted account under non-default expected account",
      { accountId: undefined },
      { ...DEFAULT_ORIGIN, accountId: "work" },
      0,
    ],
    ["wrong thread", { threadId: "1700000000.000002" }, undefined, 0],
    ["wrong provider", { provider: "discord" }, undefined, 0],
    ["non-final progress marker", { sourceReplyFinal: false }, undefined, 1],
  ] as const)(
    "does not credit requesterVisibleFinalDelivered for %s",
    async (_name, patch, directOrigin, expectedLookups) => {
      const { delivery, lookups, send } = await runSlackReceiptCase({
        directOrigin,
        sentTargets: [{ ...DM_FINAL_TARGET, ...patch }],
      });
      expect(delivery.requesterVisibleFinalDelivered).toBeUndefined();
      expect(lookups).toHaveLength(expectedLookups);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("does not credit absent delivery evidence", async () => {
    const { delivery, lookups } = await runSlackReceiptCase({
      didSendViaMessagingTool: false,
      sentTargets: [],
    });
    expect(delivery.requesterVisibleFinalDelivered).toBeUndefined();
    expect(lookups).toEqual([]);
  });

  it("aborts cleanly during recipient lookup and rejects revoked requester ownership", async () => {
    const releaseStalled = createDeferredCore();
    const aborted = await runSlackReceiptCase({
      sentTargets: [DM_FINAL_TARGET],
      onConversationsInfo: async ({ controller }) => {
        controller.abort(new Error("cancelled by operator"));
        await releaseStalled.promise;
      },
      afterDelivery: () => releaseStalled.resolve(),
    });
    expect(aborted.delivery).toMatchObject({ delivered: false, path: "none" });
    const revoked = await runSlackReceiptCase({
      sentTargets: [DM_FINAL_TARGET],
      onConversationsInfo: ({ setAllowed }) => setAllowed(false),
    });
    expect(revoked.delivery).toMatchObject({
      delivered: false,
      path: "none",
      reason: "source_owner_changed",
    });
  });
});
