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

const REQ = "agent:main:slack:direct:u000000001";
const THREAD = "1700000000.000001";
const STORE = "/synthetic/slack-dm-receipt/sessions.json";
const ENTRY: SessionEntry = { sessionId: "req-1", lifecycleRevision: "rev-1", updatedAt: 1 };
const TARGET = captureSessionTarget({
  storeScope: STORE,
  sessionKey: REQ,
  agentId: "main",
  incarnation: "req-1",
});
const REG = createTestRegistry([{ pluginId: "slack", source: "test", plugin: slackPlugin }]);
const ORIGIN = { channel: "slack", to: "user:U000000001", accountId: "default", threadId: THREAD };
const DM_FINAL = {
  provider: "slack",
  to: "D000000001",
  accountId: "default",
  threadId: THREAD,
  sourceReplyFinal: true,
};
const FINAL_OK = { delivered: true, path: "direct", requesterVisibleFinalDelivered: true };
const CHANNELS: Record<string, Record<string, unknown>> = {
  D000000001: { id: "D000000001", is_im: true, user: "U000000001" },
  D000000002: { id: "D000000002", is_im: true, user: "U000000002" },
  C000000001: { id: "C000000001", is_channel: true },
};
let caseSeq = 0;

async function runCase(opts: {
  directOrigin?: { channel: string; to: string; accountId?: string; threadId?: string };
  completionTarget?: "parent";
  didSend?: boolean;
  sentTargets: Array<Record<string, unknown>>;
  onLookup?: (ch: string, ctrl: AbortController, deny: () => void) => Promise<void> | void;
  afterDelivery?: () => void;
}) {
  const id = ++caseSeq;
  const ctrl = new AbortController();
  let allowed = true;
  const lookups: string[] = [];
  const cfg: OpenClawConfig = {
    session: { store: STORE },
    channels: {
      slack: {
        enabled: true,
        botToken: `xoxb-def-${id}`,
        accounts: { work: { enabled: true, botToken: `xoxb-work-${id}` } },
      },
    },
  };
  const send = vi.fn().mockRejectedValue(new Error("Unexpected resend"));
  testing.setDepsForTest({
    getRuntimeConfig: () => cfg,
    loadRequesterSessionEntry: (canonicalKey) => ({
      cfg,
      canonicalKey,
      agentId: "main",
      storePath: STORE,
      entry: ENTRY,
    }),
    getRequesterSessionActivity: () => ({ sessionId: "req-1", isActive: false, target: TARGET }),
    dispatchGatewayMethodInProcess: vi.fn(async () => ({
      status: "ok",
      inputProcessingCompleted: true,
      result: {
        payloads: [{ text: "NO_REPLY" }],
        meta: { stopReason: "end_turn" },
        didSendViaMessagingTool: opts.didSend ?? true,
        messagingToolSentTargets: opts.sentTargets,
      },
    })),
    sendMessage: send,
  });
  setActivePluginRegistry(REG);
  let delivery!: Awaited<ReturnType<typeof deliverSubagentAnnouncement>>;
  try {
    await withServer(
      (req, res) => {
        void buffer(req).then(async (raw) => {
          const url = new URL(req.url!, "http://fixture.invalid");
          if (url.pathname !== "/api/conversations.info") {
            res.writeHead(404).end();
            return;
          }
          const ch =
            new URLSearchParams(raw.toString("utf8")).get("channel") ??
            url.searchParams.get("channel") ??
            "";
          lookups.push(ch);
          await opts.onLookup?.(ch, ctrl, () => {
            allowed = false;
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
            requesterSessionKey: REQ,
            requesterAgentId: "main",
            targetRequesterSessionKey: REQ,
            triggerMessage: "Child finished",
            directOrigin: opts.directOrigin ?? ORIGIN,
            completionTarget: opts.completionTarget,
            sourceTool: "subagent_announce",
            requesterIsSubagent: false,
            expectsCompletionMessage: true,
            requireVisibleReply: true,
            directIdempotencyKey: "run-slack-dm-receipt",
            isSourceSessionEffectsAllowed: () => allowed,
            signal: ctrl.signal,
          });
        } finally {
          opts.afterDelivery?.();
        }
      },
    );
    return { delivery, lookups, send };
  } finally {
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
  ] as const)("credits verified DM receipt (%s, %s)", async (to, completionTarget) => {
    const { delivery, lookups, send } = await runCase({
      completionTarget,
      sentTargets: [{ ...DM_FINAL, to }],
    });
    expect(delivery).toMatchObject(FINAL_OK);
    expect(lookups).toEqual(["D000000001"]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong recipient", { to: "D000000002" }, undefined, 1],
    ["non-DM channel", { to: "C000000001" }, undefined, 0],
    ["failed lookup", { to: "D999999999" }, undefined, 1],
    ["different account", { accountId: "work" }, undefined, 0],
    ["omitted account", { accountId: undefined }, { ...ORIGIN, accountId: "work" }, 0],
    ["wrong thread", { threadId: "1700000000.000002" }, undefined, 0],
    ["wrong provider", { provider: "discord" }, undefined, 0],
    ["non-final progress", { sourceReplyFinal: false }, undefined, 1],
    ["absent evidence", null, undefined, 0],
  ] as const)("does not credit final for %s", async (_name, patch, directOrigin, n) => {
    const { delivery, lookups, send } = await runCase({
      directOrigin,
      didSend: patch !== null,
      sentTargets: patch ? [{ ...DM_FINAL, ...patch }] : [],
    });
    expect(delivery.requesterVisibleFinalDelivered).toBeUndefined();
    expect(lookups).toHaveLength(n);
    expect(send).not.toHaveBeenCalled();
  });

  it("aborts during lookup and rejects revoked ownership", async () => {
    const stalled = createDeferredCore();
    const aborted = await runCase({
      sentTargets: [DM_FINAL],
      onLookup: async (_ch, ctrl) => {
        ctrl.abort(new Error("cancelled"));
        await stalled.promise;
      },
      afterDelivery: () => stalled.resolve(),
    });
    expect(aborted.delivery).toMatchObject({ delivered: false, path: "none" });
    const revoked = await runCase({ sentTargets: [DM_FINAL], onLookup: (_, __, deny) => deny() });
    expect(revoked.delivery).toMatchObject({
      delivered: false,
      path: "none",
      reason: "source_owner_changed",
    });
  });

  it.each([
    ["canonical user final", "user:U000000001", []],
    ["verified Slack DM final", "D000000001", ["D000000001"]],
  ] as const)(
    "settles on %s without awaiting stalled unrelated lookup",
    async (_, firstTo, exp) => {
      const stalled = createDeferredCore();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const { delivery, lookups, send } = await runCase({
        sentTargets: [
          { ...DM_FINAL, to: firstTo },
          { ...DM_FINAL, to: "D000000002" },
        ],
        onLookup: async (ch, ctrl) => {
          if (ch !== "D000000002") {
            return;
          }
          timer = setTimeout(() => {
            ctrl.abort(new Error("stalled on unrelated lookup"));
            stalled.resolve();
          }, 500);
          await stalled.promise;
        },
        afterDelivery: () => {
          clearTimeout(timer);
          stalled.resolve();
        },
      });
      expect(delivery).toMatchObject(FINAL_OK);
      expect(lookups).toEqual(exp);
      expect(send).not.toHaveBeenCalled();
    },
  );
});
