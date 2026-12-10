import {
  createPluginRuntimeMock,
  validateTestChannelConfig,
} from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { WhatsAppConfigSchema } from "../config-api.js";
import { getWhatsAppApprovalApprovers, whatsappApprovalAuth } from "./approval-auth.js";
import {
  resolveVisibleWhatsAppGroupHistory,
  resolveVisibleWhatsAppReplyContext,
} from "./auto-reply/monitor/inbound-context.js";
import { resolveWhatsAppInboundPolicy, resolveWhatsAppIngressAccess } from "./inbound-policy.js";
import { createTestWebInboundMessage } from "./inbound/test-message.test-helper.js";
import { setWhatsAppRuntime } from "./runtime.js";

type Channel = NonNullable<NonNullable<OpenClawConfig["channels"]>["whatsapp"]>;
const group = "120363000001@g.us";
const otherGroup = "120363000002@g.us";
const owner = "+15550001111";
const collaborator = "+15550002222";
const otherMember = "+15550003333";

async function admitted(
  channel: Channel,
  senderId: string,
  conversationId = group,
  accountId = "work",
  isGroup = true,
) {
  const cfg = await validateTestChannelConfig("whatsapp", WhatsAppConfigSchema.parse(channel));
  return await resolveWhatsAppIngressAccess({
    cfg,
    policy: resolveWhatsAppInboundPolicy({ cfg, accountId, selfE164: owner }),
    isGroup,
    conversationId,
    senderId,
    includeCommand: true,
  });
}

describe("WhatsApp group-scoped sender policy", () => {
  beforeEach(() => setWhatsAppRuntime(createPluginRuntimeMock()));

  it.each<{
    name: string;
    channel: Channel;
    allowed: string[];
  }>([
    {
      name: "exact replaces wildcard and account",
      channel: {
        groups: { "*": { allowFrom: [otherMember] }, [group]: { allowFrom: [collaborator] } },
      },
      allowed: [collaborator],
    },
    {
      name: "exact omission inherits wildcard",
      channel: {
        groups: { "*": { allowFrom: [otherMember] }, [group]: { requireMention: false } },
      },
      allowed: [otherMember],
    },
    {
      name: "empty exact replaces wildcard",
      channel: { groups: { "*": { allowFrom: ["*"] }, [group]: { allowFrom: [] } } },
      allowed: [],
    },
    {
      name: "empty wildcard replaces account",
      channel: { groups: { "*": { allowFrom: [] }, [group]: {} } },
      allowed: [],
    },
    {
      name: "normalized-empty list denies",
      channel: { groupPolicy: "open", groups: { [group]: { allowFrom: ["", " ", "letters"] } } },
      allowed: [],
    },
    {
      name: "scoped list restricts open",
      channel: { groupPolicy: "open", groups: { [group]: { allowFrom: [collaborator] } } },
      allowed: [collaborator],
    },
    {
      name: "disabled wins over scoped wildcard",
      channel: { groupPolicy: "disabled", groups: { [group]: { allowFrom: ["*"] } } },
      allowed: [],
    },
    {
      name: "explicit sender wildcard admits everyone",
      channel: { groups: { [group]: { allowFrom: ["*"] } } },
      allowed: [owner, collaborator, otherMember],
    },
    {
      name: "absent scope preserves account list",
      channel: { groups: { [group]: {} } },
      allowed: [owner],
    },
    {
      name: "empty account list still falls back",
      channel: { groupAllowFrom: [], groups: { [group]: {} } },
      allowed: [owner],
    },
    {
      name: "open without scoped list remains open",
      channel: { groupPolicy: "open", groups: { [group]: {} } },
      allowed: [owner, collaborator, otherMember],
    },
  ])("$name", async ({ channel, allowed }) => {
    const config: Channel = {
      allowFrom: [owner],
      groupAllowFrom: [owner],
      groupPolicy: "allowlist",
      ...channel,
    };
    const actual: string[] = [];
    for (const sender of [owner, collaborator, otherMember]) {
      const access = await admitted(config, sender);
      if (access.senderAccess.allowed) {
        actual.push(sender);
      }
      if (!access.senderAccess.allowed) {
        expect(access.commandAccess.authorized).toBe(false);
      }
    }
    expect(actual).toEqual(allowed);
  });

  it("resolves named, default and root maps wholesale, including empty maps", async () => {
    const channel: Channel = {
      allowFrom: [owner],
      groups: { [group]: { allowFrom: [owner] } },
      accounts: {
        default: { groups: { [group]: { allowFrom: [collaborator] }, [otherGroup]: {} } },
        work: {},
        private: { groups: { [group]: { allowFrom: [otherMember] } } },
        empty: { groups: {} },
      },
    };
    expect((await admitted(channel, collaborator)).senderAccess.allowed).toBe(true);
    expect((await admitted(channel, owner)).senderAccess.allowed).toBe(false);
    expect((await admitted(channel, collaborator, group, "default")).senderAccess.allowed).toBe(
      true,
    );
    expect((await admitted(channel, collaborator, group, "private")).senderAccess.allowed).toBe(
      false,
    );
    expect((await admitted(channel, otherMember, group, "private")).senderAccess.allowed).toBe(
      true,
    );
    expect((await admitted(channel, collaborator, group, "empty")).senderAccess.allowed).toBe(
      false,
    );
    const policy = resolveWhatsAppInboundPolicy({
      cfg: { channels: { whatsapp: channel } },
      accountId: "private",
    });
    expect(policy.account.groups).toEqual({ [group]: { allowFrom: [otherMember] } });
    expect(policy.resolveConversationGroupPolicy(otherGroup).allowed).toBe(false);
    channel.accounts!.default!.groups = { [group]: { allowFrom: [owner] } };
    expect((await admitted(channel, collaborator)).senderAccess.allowed).toBe(false);
    expect((await admitted(channel, otherMember, group, "private")).senderAccess.allowed).toBe(
      true,
    );
    delete channel.accounts!.default!.groups;
    expect((await admitted(channel, owner)).senderAccess.allowed).toBe(true);
  });

  it("keeps unrelated groups, DMs, and approval owners unchanged", async () => {
    const channel: Channel = {
      dmPolicy: "allowlist",
      allowFrom: [owner],
      groups: { "*": {}, [group]: { allowFrom: [collaborator] } },
    };
    expect((await admitted(channel, collaborator)).senderAccess.allowed).toBe(true);
    expect((await admitted(channel, collaborator, otherGroup)).senderAccess.allowed).toBe(false);
    expect(
      (await admitted(channel, collaborator, collaborator, "work", false)).senderAccess.allowed,
    ).toBe(false);
    expect(
      getWhatsAppApprovalApprovers({ cfg: { channels: { whatsapp: channel } }, accountId: "work" }),
    ).toEqual([owner]);
  });

  it.each([false, true])(
    "rejects nested reference identities only in scoped ingress and approvals: %s",
    async (scoped) => {
      const channel: Channel = {
        allowFrom: [collaborator],
        groupPolicy: "allowlist",
        groupAllowFrom: ["accessGroup:team"],
        ...(scoped ? { groups: { [group]: { allowFrom: ["accessGroup:team"] } } } : {}),
      };
      const cfg = await validateTestChannelConfig("whatsapp", WhatsAppConfigSchema.parse(channel));
      cfg.accessGroups = {
        team: { type: "message.senders", members: { whatsapp: ["accessGroup:15550002222"] } },
        "15550002222": { type: "message.senders", members: { whatsapp: [otherMember] } },
      };
      const access = await resolveWhatsAppIngressAccess({
        cfg,
        policy: resolveWhatsAppInboundPolicy({ cfg, accountId: "work", selfE164: owner }),
        isGroup: true,
        conversationId: group,
        senderId: collaborator,
        includeCommand: true,
      });
      expect(access.senderAccess.allowed).toBe(!scoped);
      const approval = await whatsappApprovalAuth.authorizeActorActionAsync({
        cfg,
        accountId: "work",
        senderId: collaborator,
        conversationId: group,
        action: "approve",
        approvalKind: "exec",
      });
      expect(approval.authorized).toBe(!scoped);
    },
  );

  it.each<{
    name: string;
    accessGroups: OpenClawConfig["accessGroups"];
  }>([
    { name: "missing group", accessGroups: {} },
    {
      name: "unsupported runtime group",
      accessGroups: {
        team: {
          type: "discord.channelAudience",
          guildId: "fixture-guild",
          channelId: "fixture-channel",
        },
      },
    },
    {
      name: "nested numeric reference",
      accessGroups: {
        team: { type: "message.senders", members: { whatsapp: ["accessGroup:15550002222"] } },
        "15550002222": { type: "message.senders", members: { whatsapp: [otherMember] } },
      },
    },
  ])("does not manufacture scoped context members from $name", ({ accessGroups }) => {
    const policy = resolveWhatsAppInboundPolicy({
      cfg: {
        accessGroups,
        channels: {
          whatsapp: {
            allowFrom: [owner],
            groupPolicy: "open",
            groups: { [group]: { allowFrom: ["accessGroup:team"] } },
          },
        },
      },
    }).resolveConversationGroupSenderPolicy(group);
    const history = [owner, collaborator, otherMember].map((sender) => ({
      sender,
      senderJid: `${sender.slice(1)}@s.whatsapp.net`,
      body: sender,
    }));
    expect(
      resolveVisibleWhatsAppGroupHistory({
        history,
        mode: "allowlist",
        groupPolicy: policy.groupPolicy,
        hasScopedAllowFrom: policy.hasScopedAllowFrom,
        groupAllowFrom: policy.contextAllowFrom,
      }),
    ).toEqual([]);
  });

  it.each([false, true])("preserves legacy context phone matching unless scoped: %s", (scoped) => {
    const shortPhone = "+551187654321";
    const longPhone = "+5511987654321";
    const policy = resolveWhatsAppInboundPolicy({
      cfg: {
        channels: {
          whatsapp: {
            groupPolicy: "allowlist",
            groupAllowFrom: [longPhone],
            ...(scoped ? { groups: { [group]: { allowFrom: [longPhone] } } } : {}),
          },
        },
      },
    }).resolveConversationGroupSenderPolicy(group);
    const options = {
      mode: "allowlist" as const,
      groupPolicy: policy.groupPolicy,
      hasScopedAllowFrom: policy.hasScopedAllowFrom,
      groupAllowFrom: policy.contextAllowFrom,
    };
    const history = [
      { sender: "Member", senderJid: `${shortPhone.slice(1)}@s.whatsapp.net`, body: "history" },
    ];
    expect(
      resolveVisibleWhatsAppGroupHistory({ ...options, history }).map(({ entry }) => entry.body),
    ).toEqual(scoped ? ["history"] : []);
    const msg = createTestWebInboundMessage({
      admission: { conversation: { kind: "group", id: group } },
      quote: { body: "quote", sender: { e164: shortPhone } },
    });
    expect(resolveVisibleWhatsAppReplyContext({ ...options, msg })?.body).toBe(
      scoped ? "quote" : undefined,
    );
  });

  it.each([
    { entry: " * ", sender: collaborator },
    { entry: "+55 11 98765-4321", sender: "+551187654321" },
    { entry: "+55 11 8765-4321", sender: "+5511987654321" },
  ])("uses ingress-equivalent context matching: $entry", ({ entry, sender }) => {
    const policy = resolveWhatsAppInboundPolicy({
      cfg: {
        channels: {
          whatsapp: {
            groupPolicy: "open",
            groups: { [group]: { allowFrom: [entry] } },
          },
        },
      },
    }).resolveConversationGroupSenderPolicy(group);
    const history = [
      { sender: "Member", senderJid: `${sender.slice(1)}@s.whatsapp.net`, body: "kept" },
    ];
    expect(
      resolveVisibleWhatsAppGroupHistory({
        history,
        mode: "allowlist",
        groupPolicy: policy.groupPolicy,
        hasScopedAllowFrom: policy.hasScopedAllowFrom,
        groupAllowFrom: policy.contextAllowFrom,
      }).map(({ entry: row }) => row.body),
    ).toEqual(["kept"]);
  });

  it.each([
    { entry: "+1 (555) 000-2222", sender: collaborator },
    { entry: "+55 11 98765-4321", sender: "+551187654321" },
  ])("uses authenticated normalized phone identity: $entry", async ({ entry, sender }) => {
    expect(
      (await admitted({ groups: { [group]: { allowFrom: [entry] } } }, sender)).senderAccess
        .allowed,
    ).toBe(true);
  });
});
