import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestWebInboundMessage } from "../../inbound/test-message.test-helper.js";
import { maybeSendAckReaction } from "./ack-reaction.js";
import { createMonitorContext } from "./monitor.test-support.js";
import { createWebOnMessageHandler } from "./on-message.js";
import { createWhatsAppStatusReactionController } from "./status-reaction.js";

const hoisted = vi.hoisted(() => ({
  sendReactionWhatsApp: vi.fn(
    async (_chat: string, _id: string, _emoji: string, _options: object): Promise<void> => {},
  ),
  resolveGroupActivationFor: vi.fn(async (): Promise<"always" | "mention"> => "always"),
}));

vi.mock("../../send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../send.js")>()),
  sendReactionWhatsApp: hoisted.sendReactionWhatsApp,
}));

vi.mock("./group-activation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./group-activation.js")>()),
  resolveGroupActivationFor: hoisted.resolveGroupActivationFor,
}));

function createConfig(reactionLevel: "off" | "ack" | "minimal" | "extensive"): OpenClawConfig {
  return {
    messages: { ackReaction: "👀", ackReactionScope: "all" },
    channels: { whatsapp: { reactionLevel } },
  };
}

const groupJid = "120363000000000000@g.us";
const senderLid = "277038292303944@lid";
const groupSessionKey = `whatsapp:default:${groupJid}`;

function createGroupMessage() {
  return createTestWebInboundMessage({
    platform: { chatJid: groupJid, sender: { jid: null, lid: senderLid } },
    admission: {
      conversation: { kind: "group", id: groupJid },
      sender: { id: senderLid },
    },
  });
}

const groupReactionCall = (cfg: OpenClawConfig, emoji: string) =>
  [
    groupJid,
    "msg-1",
    emoji,
    { verbose: false, fromMe: false, participant: senderLid, accountId: "default", cfg },
  ] as const;

type AckReactionParams = Parameters<typeof maybeSendAckReaction>[0];

const runAckReaction = (overrides: Partial<AckReactionParams> = {}) =>
  maybeSendAckReaction({
    cfg: createConfig("ack"),
    msg: createTestWebInboundMessage({ platform: { chatJid: "15551234567@s.whatsapp.net" } }),
    agentId: "agent",
    sessionKey: "whatsapp:default:15551234567",
    verbose: false,
    warn: vi.fn(),
    ...overrides,
  });

describe("maybeSendAckReaction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    [undefined, { emoji: "🔥" }, ""],
    [" ", { emoji: "🔥" }, ""],
    [" ", undefined, ""],
    [" ✅ ", { emoji: "🔥" }, "✅"],
  ] as const)(
    "resolves configured emoji %j and identity %j to %j",
    async (configured, identity, expected) => {
      const cfg: OpenClawConfig = {
        messages: { ackReaction: configured, ackReactionScope: "all" },
        agents: { entries: { agent: { identity } } },
      };
      const reaction = await runAckReaction({ cfg });
      if (!expected) {
        expect(reaction).toBeNull();
        expect(hoisted.sendReactionWhatsApp).not.toHaveBeenCalled();
        return;
      }
      await expect(reaction?.ackReactionPromise).resolves.toBe(true);
      expect(hoisted.sendReactionWhatsApp).toHaveBeenCalledWith(
        "15551234567@s.whatsapp.net",
        "msg-1",
        expected,
        { verbose: false, fromMe: false, accountId: "default", cfg },
      );
    },
  );

  it("suppresses ack reactions when reactionLevel is off", async () => {
    expect(await runAckReaction({ cfg: createConfig("off") })).toBeNull();
    expect(hoisted.sendReactionWhatsApp).not.toHaveBeenCalled();
  });

  it("skips an unmentioned inactive group message", async () => {
    const cfg = createConfig("ack");
    cfg.messages!.ackReactionScope = "group-mentions";
    hoisted.resolveGroupActivationFor.mockResolvedValue("mention");
    const ackReaction = await runAckReaction({
      cfg,
      msg: { ...createGroupMessage(), groupMention: { wasMentioned: false, requireMention: true } },
      sessionKey: groupSessionKey,
    });
    expect(ackReaction).toBeNull();
  });

  it("records ack send failures on the handle", async () => {
    const cfg = createConfig("ack");
    const warn = vi.fn();
    hoisted.sendReactionWhatsApp.mockRejectedValueOnce(new Error("session down"));
    const ackReaction = await runAckReaction({ cfg, warn });
    await expect(ackReaction?.ackReactionPromise).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: "session down" }),
      expect.any(String),
    );
  });
  it.each(["ack", "status"] as const)(
    "uses the sender LID for %s reactions and removal",
    async (kind) => {
      const cfg = createConfig("ack");
      cfg.messages!.statusReactions = { enabled: true };
      const params = { cfg, msg: createGroupMessage(), sessionKey: groupSessionKey };
      if (kind === "ack") {
        const reaction = await runAckReaction(params);
        await expect(reaction?.ackReactionPromise).resolves.toBe(true);
        expect(hoisted.sendReactionWhatsApp).toHaveBeenCalledWith(...groupReactionCall(cfg, "👀"));
        await reaction?.remove();
      } else {
        const controller = await createWhatsAppStatusReactionController({
          ...params,
          agentId: "agent",
          verbose: false,
        });
        void controller?.setQueued();
        await vi.waitFor(() => {
          expect(hoisted.sendReactionWhatsApp).toHaveBeenCalledWith(
            ...groupReactionCall(cfg, "👀"),
          );
        });
        await controller?.clear();
      }
      expect(hoisted.sendReactionWhatsApp).toHaveBeenLastCalledWith(...groupReactionCall(cfg, ""));
    },
  );
});

describe("joined run reaction", () => {
  type DispatchResult = Awaited<
    ReturnType<
      NonNullable<Parameters<typeof createWebOnMessageHandler>[0]["dispatchReplyFromConfig"]>
    >
  >;

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.sendReactionWhatsApp.mockReset().mockResolvedValue(undefined);
    hoisted.resolveGroupActivationFor.mockReset().mockResolvedValue("always");
  });

  async function receive(
    options: {
      cfg?: OpenClawConfig;
      group?: boolean;
      result?: Partial<DispatchResult>;
    } = {},
  ) {
    const { cfg = {}, group = false, result } = options;
    const dispatch = vi.fn(async (): Promise<DispatchResult> => ({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
      deferredToActiveRun: "steer",
      ...result,
    }));
    await withTempHome(async (home) => {
      const context = createMonitorContext();
      const handler = createWebOnMessageHandler({
        ...context,
        buildContext: buildChannelInboundEventContext,
        dispatchReplyFromConfig: dispatch,
        groupHistoryLimit: 20,
        cfg: {
          session: { store: `${home}/sessions.json` },
          channels: { whatsapp: { groups: { "*": {} } } },
          ...cfg,
          messages: { ackReaction: "👀", ...cfg.messages },
        },
      });
      await handler(
        group
          ? createGroupMessage()
          : createTestWebInboundMessage({ platform: { chatJid: "15551234567@s.whatsapp.net" } }),
      );
      await Promise.all(context.backgroundTasks);
    });
    expect(dispatch).toHaveBeenCalled();
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    return hoisted.sendReactionWhatsApp.mock.calls.map((call) => call[2]);
  }

  it.each([undefined, "group-mentions"] as const)(
    "marks a joined direct message with scope %s",
    async (ackReactionScope) => {
      expect(await receive({ cfg: { messages: { ackReactionScope } } })).toEqual(["👍"]);
      expect(hoisted.sendReactionWhatsApp).toHaveBeenCalledWith(
        "15551234567@s.whatsapp.net",
        "msg-1",
        "👍",
        expect.objectContaining({ fromMe: false, accountId: "default" }),
      );
    },
  );

  it("keeps the acknowledgement on a joined group message", async () => {
    expect(await receive({ group: true })).toEqual(["👀"]);
  });

  it("marks a joined group message when the acknowledgement was refused", async () => {
    hoisted.sendReactionWhatsApp.mockRejectedValueOnce(new Error("session down"));
    expect(await receive({ group: true })).toEqual(["👀", "👍"]);
    expect(hoisted.sendReactionWhatsApp).toHaveBeenLastCalledWith(
      groupJid,
      "msg-1",
      "👍",
      expect.objectContaining({ participant: senderLid }),
    );
  });

  it("keeps the status reaction on a joined group message", async () => {
    const reactions = await receive({
      group: true,
      cfg: { messages: { statusReactions: { enabled: true } } },
    });
    expect(reactions[0]).toBe("👀");
    expect(reactions).not.toContain("👍");
    expect(reactions).not.toContain("❌");
    expect(reactions).not.toContain("");
  });

  it("finishes the turn when the joined reaction fails", async () => {
    hoisted.sendReactionWhatsApp.mockRejectedValueOnce(new Error("session down"));
    expect(await receive()).toEqual(["👍"]);
  });

  it.each<[string, NonNullable<Parameters<typeof receive>[0]>]>([
    ["waits for its own turn", { result: { deferredToActiveRun: "followup" } }],
    ["starts its own run", { result: { deferredToActiveRun: undefined } }],
    ["is denied by send policy", { result: { sendPolicyDenied: true } }],
    [
      "gets replies only through the message tool",
      { result: { sourceReplyDeliveryMode: "message_tool_only" } },
    ],
    ["has no ack emoji", { cfg: { messages: { ackReaction: "" } } }],
    ["has an unset ack emoji", { cfg: { messages: { ackReaction: undefined } } }],
    ["uses scope off", { cfg: { messages: { ackReactionScope: "off" } } }],
    ["uses scope group-all", { cfg: { messages: { ackReactionScope: "group-all" } } }],
    [
      "has account reactions turned off",
      { cfg: { channels: { whatsapp: { accounts: { default: { reactionLevel: "off" } } } } } },
    ],
    [
      "goes to a broadcast",
      {
        cfg: {
          broadcast: { "+15551234567": ["main", "backup"] },
          agents: { entries: { main: {}, backup: {} } },
          bindings: [{ agentId: "main", match: { channel: "whatsapp", accountId: "default" } }],
        },
      },
    ],
  ])("adds no reaction when a direct message %s", async (_case, options) => {
    expect(await receive(options)).toEqual([]);
  });
});
