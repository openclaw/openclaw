import { setTimeout as sleep } from "node:timers/promises";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveNextcloudTalkAccount } from "./accounts.js";
import { nextcloudTalkApprovalNativeRuntime } from "./approval-handler.runtime.js";
import { createRuntimeEnv } from "./inbound-media.test-fixtures.js";
import { handleNextcloudTalkInbound } from "./inbound.js";
import { withIngressFixture } from "./ingress.test-support.js";
import { signWebhookBody } from "./monitor.test-fixtures.js";
import { startWebhookServer } from "./monitor.test-harness.js";
import { respondOcs, withNextcloudTalkOutboundFixture } from "./outbound-media.test-harness.js";
import { setNextcloudTalkRuntime } from "./runtime.js";
import type { CoreConfig } from "./types.js";
import { createNextcloudTalkWebhookSpool } from "./webhook-spool.js";

const resolveApproval = vi.hoisted(() => vi.fn());

// mock-isolation: Observe approval settlement without a Gateway connection.
vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", () => ({
  resolveApprovalOverGateway: resolveApproval,
}));
vi.mock("../runtime-api.js", async (original) => {
  const actual = await original<typeof import("../runtime-api.js")>();
  return {
    ...actual,
    fetchWithSsrFGuard: (params: Parameters<typeof actual.fetchWithSsrFGuard>[0]) =>
      actual.fetchWithSsrFGuard({
        ...params,
        lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
      }),
  };
});

type SpoolQueue = NonNullable<Parameters<typeof createNextcloudTalkWebhookSpool>[0]["queue"]>;
type SpoolPayload = Parameters<SpoolQueue["enqueue"]>[1];

const PROMPT_ID = "1567";
const HOUR_MS = 60 * 60 * 1000;
const { interactions, presentation, transport } = nextcloudTalkApprovalNativeRuntime;

function reactionBody(
  overrides: { actor?: string; emoji?: string; messageId?: string; room?: string } = {},
) {
  const person = `users/${overrides.actor ?? "alice"}`;
  return {
    type: "Like",
    actor: { type: "Person", id: person, name: "Display Name" },
    object: {
      type: "Note",
      id: overrides.messageId ?? PROMPT_ID,
      name: "message",
      content: JSON.stringify({ message: "prompt", parameters: {} }),
      mediaType: "text/markdown",
    },
    target: { type: "Collection", id: overrides.room ?? "allowed", name: "Approvals" },
    content: overrides.emoji ?? "✅",
  };
}

type ApprovalFixture = {
  bound: unknown;
  sent: string[];
  offered: string[];
  roomLookups: () => number;
  react: (body: object, secret?: string) => Promise<number>;
};

async function withApprovalPrompt(
  run: (fixture: ApprovalFixture) => Promise<void>,
  historyEntry: Record<string, unknown> = {},
  options: {
    emptyHistoryReads?: number;
    reactBeforeBinding?: object;
    rejectOffers?: boolean;
    decisions?: readonly ("allow-once" | "allow-always" | "deny")[];
  } = {},
) {
  await withNextcloudTalkOutboundFixture(async (talk) => {
    await withIngressFixture("nextcloud-approval-", async ({ stateDir, spools }) => {
      const base = (talk.ctx.cfg as CoreConfig).channels!["nextcloud-talk"]!.accounts!.work!;
      const config: CoreConfig = {
        approvals: { exec: { enabled: true, mode: "session" } },
        channels: {
          "nextcloud-talk": {
            accounts: {
              work: {
                ...base,
                allowFrom: ["alice", "bots/bot-synthetic"],
                groupPolicy: "allowlist",
                groupAllowFrom: ["alice", "bob", "bots/bot-synthetic"],
                rooms: { allowed: {}, other: {} },
              },
            },
          },
        },
      };
      const cfg = config as OpenClawConfig;
      const sent: string[] = [];
      const offered: string[] = [];
      let referenceId: string | undefined;
      let historyReads = 0;
      let roomLookups = 0;
      talk.respond = ({ url, body }, response) => {
        if (url.pathname.endsWith("/bot/allowed/message")) {
          const message = JSON.parse(body.toString()) as { message: string; referenceId?: string };
          sent.push(message.message);
          referenceId ??= message.referenceId;
          response.writeHead(201, { "content-type": "application/json" });
          response.end(JSON.stringify({ ocs: { data: null } }));
          return true;
        }
        if (url.pathname.endsWith(`/bot/allowed/reaction/${PROMPT_ID}`)) {
          offered.push((JSON.parse(body.toString()) as { reaction: string }).reaction);
          response.writeHead(options.rejectOffers ? 400 : 201, {
            "content-type": "application/json",
          });
          response.end(JSON.stringify({ ocs: { data: null } }));
          return true;
        }
        if (url.pathname.endsWith("/chat/allowed")) {
          historyReads += 1;
          const entries =
            historyReads <= (options.emptyHistoryReads ?? 0)
              ? []
              : [
                  {
                    id: Number(PROMPT_ID),
                    token: "allowed",
                    actorType: "bots",
                    actorId: "bot-synthetic",
                    referenceId,
                    ...historyEntry,
                  },
                ];
          const early = options.reactBeforeBinding;
          if (early && historyReads === 1) {
            // Hold the lookup until the ingress drain has claimed the early reaction.
            void post(early)
              .then(() => sleep(1_000))
              .then(() => respondOcs(response, entries));
          } else {
            respondOcs(response, entries);
          }
          return true;
        }
        if (url.pathname.includes("/room/")) {
          roomLookups += 1;
        }
        return false;
      };

      const request = {
        id: "exec-1",
        request: { command: "echo hi" },
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + HOUR_MS,
      };
      const view = {
        approvalKind: "exec",
        approvalId: request.id,
        phase: "pending",
        title: "Exec approval",
        commandText: "echo hi",
        metadata: [],
        expiresAtMs: request.expiresAtMs,
        actions: (options.decisions ?? (["allow-once", "allow-always", "deny"] as const)).map(
          (decision) => ({
            kind: "decision",
            decision,
            label: decision,
            style: "primary",
            command: `/approve ${request.id} ${decision}`,
          }),
        ),
      };
      const context = { cfg, accountId: "work", context: {}, request, approvalKind: "exec", view };
      const pendingPayload = await presentation.buildPendingPayload({
        ...context,
        nowMs: Date.now(),
      } as never);
      const account = resolveNextcloudTalkAccount({ cfg: config, accountId: "work" });
      const runtime = createRuntimeEnv();
      const spool = createNextcloudTalkWebhookSpool({
        accountId: account.accountId,
        queue: createChannelIngressQueueForTests<SpoolPayload>({
          channelId: "nextcloud-talk",
          accountId: account.accountId,
          stateDir,
        }),
        legacyReplayStore: null,
        runtime,
        deliver: (message, lifecycle) =>
          handleNextcloudTalkInbound({
            message,
            account,
            config,
            runtime,
            turnAdoptionLifecycle: lifecycle,
          }),
      });
      spools.push(spool);
      const webhook = await startWebhookServer({
        path: "/nextcloud-approval",
        accountId: account.accountId,
        onWebhook: spool.receive,
      });
      const post = (body: object, secret?: string): Promise<Response> =>
        fetch(webhook.webhookUrl, {
          method: "POST",
          ...signWebhookBody(JSON.stringify(body), secret),
        });
      try {
        const plannedTarget = { surface: "origin", target: { to: "nextcloud-talk:allowed" } };
        const prepared = await transport.prepareTarget({
          ...context,
          plannedTarget,
          pendingPayload,
        } as never);
        const entry = await transport.deliverPending({
          ...context,
          plannedTarget,
          preparedTarget: prepared!.target,
          pendingPayload,
        } as never);
        const bound = await interactions!.bindPending!({
          ...context,
          entry,
          pendingPayload,
        } as never);
        await spool.waitForIdle();
        await run({
          bound,
          sent,
          offered,
          roomLookups: () => roomLookups,
          react: async (body, secret) => {
            const response = await post(body, secret);
            await spool.waitForIdle();
            return response.status;
          },
        });
      } finally {
        await webhook.stop();
      }
    });
  });
}

beforeEach(() => {
  setNextcloudTalkRuntime(createPluginRuntimeMock());
  resolveApproval.mockReset().mockResolvedValue({
    applied: true,
    approval: { status: "allowed", decision: "allow-once" },
  });
});
afterEach(() => vi.restoreAllMocks());

it.each([
  ["✅", "allow-once", "❌"],
  ["♾️", "allow-always", "❌"],
  ["♾", "allow-always", "❌"],
  ["❌", "deny", "✅"],
])("settles the bound approval once when %s means %s", async (emoji, decision, opposite) => {
  await withApprovalPrompt(async ({ bound, sent, react }) => {
    expect(bound).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("/approve exec-1");
    expect(sent[0]).toContain("✅ to allow once, ♾️ to always allow, ❌ to deny");

    expect(await react(reactionBody({ emoji }))).toBe(200);
    await react(reactionBody({ emoji }));
    await react(reactionBody({ emoji: opposite }));

    expect(resolveApproval).toHaveBeenCalledOnce();
    expect(resolveApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalId: "exec-1",
        approvalKind: "exec",
        decision,
        channel: "nextcloud-talk",
        accountId: "work",
        senderId: "users/alice",
      }),
    );
  });
});

it.each([
  ["a room member who is not an approver", reactionBody({ actor: "bob" })],
  ["a sender outside the room policy", reactionBody({ actor: "mallory" })],
  ["another room", reactionBody({ room: "other" })],
  ["another message", reactionBody({ messageId: "1568" })],
  ["an unrelated emoji", reactionBody({ emoji: "👍" })],
  [
    "the bot's own reaction",
    { ...reactionBody(), actor: { type: "Person", id: "bots/bot-synthetic", name: "OpenClaw" } },
  ],
  [
    "a removed reaction",
    { ...reactionBody(), type: "Undo", content: undefined, object: reactionBody() },
  ],
])("does not settle for %s and keeps the prompt usable", async (_name, body) => {
  await withApprovalPrompt(async ({ react }) => {
    await react(body);
    expect(resolveApproval).not.toHaveBeenCalled();
    await react(reactionBody());
    expect(resolveApproval).toHaveBeenCalledOnce();
  });
});

it("rejects a reaction with an invalid webhook signature", async () => {
  await withApprovalPrompt(async ({ react }) => {
    expect(await react(reactionBody(), "wrong-secret")).toBe(401);
    expect(resolveApproval).not.toHaveBeenCalled();
  });
});

it("ignores a reaction after the approval expires", async () => {
  await withApprovalPrompt(async ({ bound, react }) => {
    expect(bound).toBe(true);
    const expired = Date.now() + 2 * HOUR_MS;
    vi.spyOn(Date, "now").mockImplementation(() => expired);
    expect(await react(reactionBody())).toBe(200);
    expect(resolveApproval).not.toHaveBeenCalled();
  });
});

it.each([
  ["a user copied the reference", { actorType: "users", actorId: "mallory" }],
  ["no message has the reference", { referenceId: "unrelated" }],
])("falls back to /approve when %s", async (_name, historyEntry) => {
  await withApprovalPrompt(async ({ bound, sent, react }) => {
    expect(bound).toBeNull();
    expect(sent.at(-1)).toContain("Use the /approve command");
    await react(reactionBody());
    expect(resolveApproval).not.toHaveBeenCalled();
  }, historyEntry);
});

it("settles a reaction that arrives before the prompt is bound", async () => {
  await withApprovalPrompt(
    async ({ bound }) => {
      expect(bound).toBe(true);
      expect(resolveApproval).toHaveBeenCalledOnce();
    },
    {},
    { reactBeforeBinding: reactionBody() },
  );
});

it("finds a prompt that is not yet visible in the room history", async () => {
  await withApprovalPrompt(
    async ({ bound, sent, react }) => {
      expect(bound).toBe(true);
      expect(sent).toHaveLength(1);
      await react(reactionBody());
      expect(resolveApproval).toHaveBeenCalledOnce();
    },
    {},
    { emptyHistoryReads: 1 },
  );
});

it("offers every allowed reaction on the prompt without settling it", async () => {
  await withApprovalPrompt(async ({ offered, react }) => {
    expect(offered).toEqual(["✅", "♾️", "❌"]);
    expect(resolveApproval).not.toHaveBeenCalled();
    await react(reactionBody());
    expect(resolveApproval).toHaveBeenCalledOnce();
  });
});

it("neither offers nor accepts always-allow when the approval forbids it", async () => {
  await withApprovalPrompt(
    async ({ sent, offered, react }) => {
      expect(sent[0]).toContain("✅ to allow once, ❌ to deny");
      expect(offered).toEqual(["✅", "❌"]);
      await react(reactionBody({ emoji: "♾️" }));
      expect(resolveApproval).not.toHaveBeenCalled();
      await react(reactionBody());
      expect(resolveApproval).toHaveBeenCalledOnce();
    },
    {},
    { decisions: ["allow-once", "deny"] },
  );
});

it("keeps the prompt usable when Talk rejects the offered reactions", async () => {
  await withApprovalPrompt(
    async ({ bound, sent, offered, react }) => {
      expect(bound).toBe(true);
      expect(sent).toHaveLength(1);
      expect(offered).toEqual(["✅", "♾️", "❌"]);
      await react(reactionBody());
      expect(resolveApproval).toHaveBeenCalledOnce();
    },
    {},
    { rejectOffers: true },
  );
});

it("ignores a reaction without a room", async () => {
  await withApprovalPrompt(async ({ react }) => {
    expect(await react({ ...reactionBody(), target: undefined })).toBe(200);
    expect(resolveApproval).not.toHaveBeenCalled();
  });
});

it("does not look up the room for a reaction to an ordinary message", async () => {
  await withApprovalPrompt(async ({ react, roomLookups }) => {
    const before = roomLookups();
    expect(await react(reactionBody({ messageId: "1568" }))).toBe(200);
    expect(roomLookups()).toBe(before);
  });
});
