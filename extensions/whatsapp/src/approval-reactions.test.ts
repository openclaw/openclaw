import { proto, type WAMessage } from "baileys";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { approvalButtonId } from "./approval-buttons.js";
import {
  maybeResolveWhatsAppApprovalReaction,
  registerWhatsAppApprovalReactionTarget,
  resolveWhatsAppApprovalReactionTargetWithPersistence,
} from "./approval-reactions.js";
import * as whatsappRuntime from "./runtime.js";
import { resolveEquivalentWhatsAppDirectChatJids, resolveJidToE164 } from "./targets-runtime.js";

type LidLookup = NonNullable<
  NonNullable<Parameters<typeof resolveEquivalentWhatsAppDirectChatJids>[1]>["lidLookup"]
>;

const reactionStores = await vi.hoisted(async () =>
  (await import("./approval-reactions.test-support.js")).createWhatsAppReactionStores(),
);
// mock-isolation: Preserve real exports while collecting only this suite's reaction stores.
vi.mock("openclaw/plugin-sdk/approval-reaction-runtime", reactionStores.mockRuntime);

const resolverMocks = vi.hoisted(() => ({
  resolveWhatsAppApproval: vi.fn(),
  isApprovalNotFoundError: vi.fn(() => false),
}));

vi.mock("openclaw/plugin-sdk/approval-gateway-runtime", () => ({
  resolveApprovalOverGateway: resolverMocks.resolveWhatsAppApproval,
}));
vi.mock("openclaw/plugin-sdk/error-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/error-runtime")>(
    "openclaw/plugin-sdk/error-runtime",
  );
  return {
    ...actual,
    isApprovalNotFoundError: resolverMocks.isApprovalNotFoundError,
  };
});

function approvalConfig(allowFrom: string[]) {
  return {
    channels: {
      whatsapp: {
        allowFrom,
      },
    },
  };
}

async function registerExecApprovalTarget(params: {
  remoteJid: string;
  approvalId?: string;
  buttonToken?: string;
  allowedDecisions?: Parameters<
    typeof registerWhatsAppApprovalReactionTarget
  >[0]["allowedDecisions"];
}): Promise<void> {
  await registerWhatsAppApprovalReactionTarget({
    accountId: "default",
    remoteJid: params.remoteJid,
    messageId: "approval-message",
    approvalId: params.approvalId ?? "exec-direct",
    approvalKind: "exec",
    buttonToken: params.buttonToken,
    allowedDecisions: params.allowedDecisions ?? ["allow-once", "deny"],
  });
}

function buildReactionMessage(params: {
  remoteJid: string;
  reactionRemoteJid?: string;
  participant?: string;
  fromMe?: boolean;
  reactionFromMe?: boolean;
}) {
  return {
    key: {
      id: "reaction-message",
      remoteJid: params.remoteJid,
      ...(params?.participant ? { participant: params.participant } : {}),
      fromMe: params.fromMe ?? false,
    },
    message: {
      reactionMessage: {
        text: "👍",
        key: {
          remoteJid: params.reactionRemoteJid ?? params.remoteJid,
          id: "approval-message",
          ...(params.reactionFromMe === undefined ? {} : { fromMe: params.reactionFromMe }),
        },
      },
    },
  } as never;
}

describe("WhatsApp approval reactions", () => {
  beforeEach(() => {
    whatsappRuntime.setWhatsAppRuntime(createPluginRuntimeMock());
    reactionStores.forEach((store) => store.clearForTest());
    resolverMocks.resolveWhatsAppApproval.mockReset();
    resolverMocks.resolveWhatsAppApproval.mockResolvedValue({
      applied: true,
      approval: { status: "allowed", decision: "allow-once" },
    });
    resolverMocks.isApprovalNotFoundError.mockReset();
    resolverMocks.isApprovalNotFoundError.mockReturnValue(false);
  });

  it("binds concurrent native taps to their own prompts and consumes replays", async () => {
    const remoteJid = "15551230000@s.whatsapp.net";
    for (const key of ["a", "b"]) {
      await registerWhatsAppApprovalReactionTarget({
        accountId: "default",
        remoteJid,
        messageId: key,
        approvalId: `exec-${key}`,
        approvalKind: "exec",
        allowedDecisions: key === "a" ? ["allow-once", "allow-always"] : ["deny"],
        buttonToken: key,
      });
    }
    const tap = (message: proto.IMessage, accountId = "default", from = remoteJid) =>
      maybeResolveWhatsAppApprovalReaction({
        cfg: approvalConfig(["+15551230000"]),
        accountId,
        msg: proto.WebMessageInfo.fromObject({
          key: { remoteJid: from, participant: remoteJid, fromMe: false },
          message,
        }) as WAMessage,
        resolveInboundJid: resolveJidToE164,
      });
    const reply = (token: string, stanzaId?: string, isForwarded = false) => ({
      templateButtonReplyMessage: {
        selectedId: approvalButtonId(token, "allow-once"),
        selectedDisplayText: "Deny",
        contextInfo: { stanzaId, isForwarded },
      },
    });
    await expect(tap({ conversation: "Allow once" })).resolves.toBe(false);
    await expect(tap({ conversation: approvalButtonId("a", "allow-once") })).resolves.toBe(false);
    await expect(tap(reply("a"))).resolves.toBe(true);
    await expect(tap(reply("a", "b"))).resolves.toBe(true);
    await expect(tap(reply("a", "a", true))).resolves.toBe(true);
    const wrap = (message: proto.IMessage) => ({
      ephemeralMessage: { message: { viewOnceMessageV2: { message } } },
    });
    await expect(tap(wrap(reply("a", "a", true)))).resolves.toBe(true);
    await expect(tap(wrap({ editedMessage: { message: reply("a", "a") } }))).resolves.toBe(true);
    await expect(
      tap(wrap({ ...reply("a", "a"), reactionMessage: { text: "deny" } })),
    ).resolves.toBe(true);
    await expect(
      tap(wrap({ ...reply("a", "a"), buttonsResponseMessage: { selectedButtonId: "other" } })),
    ).resolves.toBe(true);
    await expect(
      tap({
        extendedTextMessage: { text: "quote", contextInfo: { quotedMessage: reply("a", "a") } },
      }),
    ).resolves.toBe(false);
    await expect(tap(reply("a", "a"), "other")).resolves.toBe(true);
    await expect(tap(reply("a", "a"), "default", "12345@g.us")).resolves.toBe(true);
    await expect(tap(reply("a", "a"), "default", "15551239999@s.whatsapp.net")).resolves.toBe(true);
    await tap({ reactionMessage: { key: { remoteJid, id: "a" }, text: "♾️" } });
    await expect(
      tap({
        buttonsResponseMessage: {
          selectedButtonId: "oc:exec:a:allow-always",
          contextInfo: { stanzaId: "a" },
        },
      }),
    ).resolves.toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();

    const deny = {
      interactiveResponseMessage: {
        nativeFlowResponseMessage: {
          name: "quick_reply",
          paramsJson: JSON.stringify({ id: approvalButtonId("b", "deny") }),
        },
        contextInfo: { stanzaId: "b" },
      },
    };
    await expect(tap(wrap(reply("b", "b")))).resolves.toBe(true);
    await expect(
      tap(wrap({ templateButtonReplyMessage: { selectedId: "other" }, ...deny })),
    ).resolves.toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
    await expect(tap(wrap(deny))).resolves.toBe(true);
    await expect(tap(reply("a", "a"))).resolves.toBe(true);
    await expect(tap(wrap(deny))).resolves.toBe(true);
    await expect(tap(reply("a", "a"))).resolves.toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).toHaveBeenCalledTimes(2);
    expect(resolverMocks.resolveWhatsAppApproval).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ approvalId: "exec-b", decision: "deny", senderId: "+15551230000" }),
    );
    expect(resolverMocks.resolveWhatsAppApproval).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ approvalId: "exec-a", decision: "allow-once" }),
    );
  });

  it("applies the approver check to button replies, not the supplied participant", async () => {
    const remoteJid = "15551230001@s.whatsapp.net";
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      await registerWhatsAppApprovalReactionTarget({
        accountId: "default",
        remoteJid,
        messageId: "prompt",
        approvalId: "exec-1",
        approvalKind: "exec",
        allowedDecisions: ["allow-once"],
        buttonToken: "secret",
        ttlMs: 100,
      });
      const msg = proto.WebMessageInfo.fromObject({
        key: { remoteJid, participant: "15551230000@s.whatsapp.net", fromMe: false },
        message: {
          buttonsResponseMessage: {
            selectedButtonId: approvalButtonId("secret", "allow-once"),
            contextInfo: { stanzaId: "prompt" },
          },
        },
      }) as WAMessage;
      const tap = (allowFrom: string[]) =>
        maybeResolveWhatsAppApprovalReaction({
          accountId: "default",
          cfg: approvalConfig(allowFrom),
          msg,
          resolveInboundJid: resolveJidToE164,
        });
      await expect(tap(["+15551230000"])).resolves.toBe(true);
      await expect(tap([])).resolves.toBe(true);
      now.mockReturnValue(100);
      await expect(tap(["+15551230001"])).resolves.toBe(true);
      expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("allows a permanent reaction only for plugin prompts, not exec prompts", async () => {
    const target = { accountId: "default", remoteJid: "15551230000@s.whatsapp.net" };
    for (const approvalKind of ["exec", "plugin"] as const) {
      await registerWhatsAppApprovalReactionTarget({
        ...target,
        messageId: approvalKind,
        approvalId: "request",
        approvalKind,
        allowedDecisions: ["allow-always"],
      });
    }
    const react = (messageId: string) =>
      resolveWhatsAppApprovalReactionTargetWithPersistence({
        ...target,
        messageId,
        reactionKey: "♾",
      });
    await expect(react("exec")).resolves.toBeNull();
    await expect(react("plugin")).resolves.toEqual({
      approvalId: "request",
      approvalKind: "plugin",
      decision: "allow-always",
    });
  });

  it.each([undefined, "invalid"] as const)(
    "rejects reaction targets without a valid explicit approval kind: %s",
    async (approvalKind) => {
      expect(
        await registerWhatsAppApprovalReactionTarget({
          accountId: "default",
          remoteJid: "15551230000@s.whatsapp.net",
          messageId: "msg-invalid-kind",
          approvalId: "exec-invalid-kind",
          approvalKind: approvalKind as unknown as "exec",
          allowedDecisions: ["allow-once"],
        }),
      ).toBeNull();
    },
  );

  it("resolves a registered reaction target", async () => {
    await registerWhatsAppApprovalReactionTarget({
      accountId: "default",
      remoteJid: "15551230000@s.whatsapp.net",
      messageId: "msg-1",
      approvalId: "exec-1",
      approvalKind: "exec",
      allowedDecisions: ["allow-once", "deny"],
    });

    await expect(
      resolveWhatsAppApprovalReactionTargetWithPersistence({
        accountId: "default",
        remoteJid: "15551230000@s.whatsapp.net",
        messageId: "msg-1",
        reactionKey: "👎",
      }),
    ).resolves.toEqual({
      approvalId: "exec-1",
      approvalKind: "exec",
      decision: "deny",
    });
  });

  it("rejects invalid decisions and permanent grants on persisted exec targets", async () => {
    const allowedDecisions = ["allow-once", "invalid"];
    const runtime = vi.spyOn(whatsappRuntime, "getOptionalWhatsAppRuntime").mockReturnValue({
      state: {
        openKeyedStoreV2: () => ({
          register: async () => {},
          lookup: async () => ({
            version: 1,
            target: {
              approvalId: "stored-exec",
              approvalKind: "exec",
              allowedDecisions,
            },
          }),
          delete: async () => false,
        }),
      },
    } as never);
    try {
      reactionStores.forEach((store) => store.clearForTest());
      await expect(
        resolveWhatsAppApprovalReactionTargetWithPersistence({
          accountId: "default",
          remoteJid: "15551230000@s.whatsapp.net",
          messageId: "corrupt-message",
          reactionKey: "👍",
        }),
      ).resolves.toBeNull();
      allowedDecisions[1] = "allow-always";
      const stored = {
        accountId: "default",
        remoteJid: "15551230000@s.whatsapp.net",
        messageId: "old-prompt",
      };
      await expect(
        resolveWhatsAppApprovalReactionTargetWithPersistence({ ...stored, reactionKey: "♾️" }),
      ).resolves.toBeNull();
      await expect(
        resolveWhatsAppApprovalReactionTargetWithPersistence({ ...stored, reactionKey: "👍" }),
      ).resolves.toMatchObject({ decision: "allow-once" });
    } finally {
      reactionStores.forEach((store) => store.clearForTest());
      runtime.mockRestore();
    }
  });

  it.each(["plugin", "system-agent"] as const)(
    "authorizes %s group reactions using the participant, not the group chat",
    async (approvalKind) => {
      await registerWhatsAppApprovalReactionTarget({
        accountId: "default",
        remoteJid: "120363401234567890@g.us",
        messageId: "approval-message",
        approvalId: "plugin:abc",
        approvalKind,
        allowedDecisions:
          approvalKind === "plugin"
            ? ["allow-once", "allow-always", "deny"]
            : ["allow-once", "deny"],
      });

      const cfg = approvalConfig(["+15551230000"]);
      const logVerboseMessage = vi.fn();
      const react = (participant: string) =>
        maybeResolveWhatsAppApprovalReaction({
          cfg,
          accountId: "default",
          msg: buildReactionMessage({
            remoteJid: "120363401234567890@g.us",
            participant,
          }),
          resolveInboundJid: resolveJidToE164,
          logVerboseMessage,
        });

      await expect(react("15551230001@s.whatsapp.net")).resolves.toBe(true);
      expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
      expect(logVerboseMessage).toHaveBeenCalledWith(
        "whatsapp: approval reaction denied id=plugin:abc sender=+15551230001",
      );

      await expect(react("15551230000@s.whatsapp.net")).resolves.toBe(true);
      expect(resolverMocks.resolveWhatsAppApproval).toHaveBeenCalledExactlyOnceWith({
        cfg,
        approvalId: "plugin:abc",
        approvalKind,
        decision: "allow-once",
        channel: "whatsapp",
        accountId: "default",
        senderId: "+15551230000",
        conversationId: "120363401234567890@g.us",
      });
    },
  );

  it.each([
    { name: "DM wildcard", allowFrom: ["*"], groupPolicy: "allowlist", allowed: false },
    {
      name: "mixed approvers",
      allowFrom: ["*", "+15551230000"],
      groupPolicy: "allowlist",
      allowed: false,
    },
    { name: "open group", allowFrom: ["*"], groupPolicy: "open", allowed: true },
  ] as const)("applies group sender policy with $name", async (testCase) => {
    const remoteJid = "120363401234567890@g.us";
    await registerExecApprovalTarget({ remoteJid });
    const cfg = {
      channels: {
        whatsapp: {
          allowFrom: [...testCase.allowFrom],
          groupPolicy: testCase.groupPolicy,
          groupAllowFrom: ["+15551230000"],
        },
      },
    };
    const react = (sender: string) =>
      maybeResolveWhatsAppApprovalReaction({
        cfg,
        accountId: "default",
        msg: buildReactionMessage({ remoteJid, participant: `${sender}@s.whatsapp.net` }),
        resolveInboundJid: resolveJidToE164,
      });
    await expect(react("15551230001")).resolves.toBe(true);
    if (!testCase.allowed) {
      expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
      await expect(
        resolveWhatsAppApprovalReactionTargetWithPersistence({
          accountId: "default",
          remoteJid,
          messageId: "approval-message",
          reactionKey: "👍",
        }),
      ).resolves.not.toBeNull();
      await expect(react("15551230000")).resolves.toBe(true);
    }
    expect(resolverMocks.resolveWhatsAppApproval).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        conversationId: remoteJid,
        senderId: testCase.allowed ? "+15551230001" : "+15551230000",
        decision: "allow-once",
      }),
    );
  });

  it("consumes a losing reaction binding and reports the canonical first answer", async () => {
    await registerExecApprovalTarget({
      remoteJid: "15551230000@s.whatsapp.net",
      approvalId: "plugin:looks-plugin-but-is-exec",
    });
    resolverMocks.resolveWhatsAppApproval.mockResolvedValueOnce({
      applied: false,
      approval: { status: "denied", decision: "deny" },
    });
    const logVerboseMessage = vi.fn();

    await expect(
      maybeResolveWhatsAppApprovalReaction({
        cfg: approvalConfig(["+15551230000"]),
        accountId: "default",
        msg: buildReactionMessage({ remoteJid: "15551230000@s.whatsapp.net" }),
        resolveInboundJid: async () => "+15551230000",
        logVerboseMessage,
      }),
    ).resolves.toBe(true);

    expect(logVerboseMessage).toHaveBeenCalledWith(
      "whatsapp: approval reaction already resolved id=plugin:looks-plugin-but-is-exec sender=+15551230000 status=denied decision=deny",
    );
    expect(
      logVerboseMessage.mock.calls.some(([message]) =>
        String(message).includes("decision=allow-once"),
      ),
    ).toBe(false);
    await expect(
      resolveWhatsAppApprovalReactionTargetWithPersistence({
        accountId: "default",
        remoteJid: "15551230000@s.whatsapp.net",
        messageId: "approval-message",
        reactionKey: "👍",
      }),
    ).resolves.toBeNull();
  });

  it("authorizes direct self-chat reactions from the account owner", async () => {
    await registerExecApprovalTarget({
      remoteJid: "276853659042038@lid",
      approvalId: "exec-self",
      allowedDecisions: ["allow-once", "allow-always", "deny"],
    });

    const handled = await maybeResolveWhatsAppApprovalReaction({
      cfg: approvalConfig(["+15551230001"]),
      accountId: "default",
      msg: buildReactionMessage({
        remoteJid: "276853659042038@lid",
        fromMe: true,
        reactionFromMe: true,
      }),
      selfLid: "276853659042038@lid",
      resolveInboundJid: async (jid) => (jid === "276853659042038@lid" ? "+15551230001" : null),
    });

    expect(handled).toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).toHaveBeenCalledWith({
      cfg: approvalConfig(["+15551230001"]),
      approvalId: "exec-self",
      approvalKind: "exec",
      decision: "allow-once",
      channel: "whatsapp",
      accountId: "default",
      senderId: "+15551230001",
      conversationId: "276853659042038@lid",
    });
  });

  it.each([
    {
      name: "stored PN target from outer chat JID",
      storedRemoteJid: "15551230001@s.whatsapp.net",
      eventRemoteJid: "15551230001@s.whatsapp.net",
      reactionRemoteJid: "276853659042038@lid",
      actorId: "+15551230001",
    },
    {
      name: "stored LID target from PN event",
      storedRemoteJid: "276853659042038@lid",
      eventRemoteJid: "15551230001@s.whatsapp.net",
      actorId: "+15551230001",
      lidForPn: "276853659042038@lid",
    },
    {
      name: "stored PN target from LID event",
      storedRemoteJid: "15551230001@s.whatsapp.net",
      eventRemoteJid: "276853659042038@lid",
      actorId: "+15551230001",
      pnForLid: "15551230001:0@s.whatsapp.net",
    },
    {
      name: "stored PN target from device-qualified PN event",
      storedRemoteJid: "15551230001@s.whatsapp.net",
      eventRemoteJid: "15551230001:0@s.whatsapp.net",
      actorId: "+15551230001",
    },
    {
      name: "stored LID target from device-qualified LID event",
      storedRemoteJid: "276853659042038@lid",
      eventRemoteJid: "276853659042038:1@lid",
      actorId: "+15551230001",
    },
    {
      name: "hosted phone with a device suffix",
      storedRemoteJid: "15551230001@hosted",
      eventRemoteJid: "15551230001:3@hosted",
      actorId: "+15551230001",
    },
    {
      name: "hosted LID with a device suffix",
      storedRemoteJid: "276853659042038@hosted.lid",
      eventRemoteJid: "276853659042038:3@hosted.lid",
      actorId: "+15551230001",
    },
  ])(
    "resolves authorized reactions and taps across direct chat aliases: $name",
    async (testCase) => {
      const lidLookup: LidLookup = {
        getLIDForPN: vi.fn().mockResolvedValue(testCase.lidForPn ?? null),
        getPNForLID: vi.fn().mockResolvedValue(testCase.pnForLid ?? null),
      };

      const reaction = buildReactionMessage({
        remoteJid: testCase.eventRemoteJid,
        reactionRemoteJid: testCase.reactionRemoteJid,
      });
      const tap = proto.WebMessageInfo.fromObject({
        key: { remoteJid: testCase.eventRemoteJid, fromMe: false },
        message: {
          templateButtonReplyMessage: {
            selectedId: approvalButtonId("card", "deny"),
            contextInfo: { stanzaId: "approval-message" },
          },
        },
      }) as WAMessage;
      for (const [msg, decision] of [
        [reaction, "allow-once"],
        [tap, "deny"],
      ] as const) {
        await registerExecApprovalTarget({
          remoteJid: testCase.storedRemoteJid,
          buttonToken: "card",
        });
        const resolve = (approver: string) =>
          maybeResolveWhatsAppApprovalReaction({
            cfg: approvalConfig([approver]),
            accountId: "default",
            msg,
            resolveInboundJid: async (jid) =>
              jid === testCase.eventRemoteJid ? testCase.actorId : null,
            resolveReactionTargetJids: (jid) =>
              resolveEquivalentWhatsAppDirectChatJids(jid, { lidLookup }),
          });
        resolverMocks.resolveWhatsAppApproval.mockClear();
        await expect(resolve("+15551230002")).resolves.toBe(true);
        expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
        await expect(resolve(testCase.actorId)).resolves.toBe(true);
        expect(resolverMocks.resolveWhatsAppApproval).toHaveBeenCalledExactlyOnceWith({
          cfg: approvalConfig([testCase.actorId]),
          approvalId: "exec-direct",
          approvalKind: "exec",
          decision,
          channel: "whatsapp",
          accountId: "default",
          senderId: testCase.actorId,
          conversationId: testCase.storedRemoteJid,
        });
      }
    },
  );

  it.each(["15551230000@s.whatsapp.net", "120363401234567891@g.us"])(
    "does not settle a group reaction against a different chat: %s",
    async (reactionRemoteJid) => {
      await registerExecApprovalTarget({ remoteJid: reactionRemoteJid });
      const handled = await maybeResolveWhatsAppApprovalReaction({
        cfg: approvalConfig(["*"]),
        accountId: "default",
        msg: buildReactionMessage({
          remoteJid: "120363401234567890@g.us",
          reactionRemoteJid,
          participant: "15551230000@s.whatsapp.net",
        }),
        resolveInboundJid: resolveJidToE164,
      });
      expect(handled).toBe(false);
      expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
    },
  );

  it("does not use a group reaction actor as a direct-chat target candidate", async () => {
    await registerExecApprovalTarget({ remoteJid: "15551230000@s.whatsapp.net" });
    const lidLookup: LidLookup = {
      getLIDForPN: vi.fn().mockResolvedValue("15551230000@s.whatsapp.net"),
      getPNForLID: vi.fn().mockResolvedValue("15551230000@s.whatsapp.net"),
    };

    const handled = await maybeResolveWhatsAppApprovalReaction({
      cfg: approvalConfig(["+15551230000"]),
      accountId: "default",
      msg: buildReactionMessage({
        remoteJid: "120363401234567890@g.us",
        participant: "15551230000@s.whatsapp.net",
      }),
      resolveInboundJid: async () => "+15551230000",
      resolveReactionTargetJids: async (jid) =>
        resolveEquivalentWhatsAppDirectChatJids(jid, { lidLookup }),
    });

    expect(handled).toBe(false);
    expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
  });

  it("unregisters the matched target candidate when an approval expired", async () => {
    await registerExecApprovalTarget({
      remoteJid: "15551230000@s.whatsapp.net",
      approvalId: "exec-expired",
    });
    resolverMocks.resolveWhatsAppApproval.mockRejectedValueOnce(
      new Error("unknown or expired approval id"),
    );
    resolverMocks.isApprovalNotFoundError.mockReturnValue(true);

    const handled = await maybeResolveWhatsAppApprovalReaction({
      cfg: approvalConfig(["+15551230000"]),
      accountId: "default",
      msg: buildReactionMessage({ remoteJid: "276853659042038@lid" }),
      resolveInboundJid: async () => "+15551230000",
      resolveReactionTargetJids: async (jid) =>
        resolveEquivalentWhatsAppDirectChatJids(jid, {
          lidLookup: { getPNForLID: vi.fn().mockResolvedValue("15551230000@s.whatsapp.net") },
        }),
    });

    expect(handled).toBe(true);
    await expect(
      resolveWhatsAppApprovalReactionTargetWithPersistence({
        accountId: "default",
        remoteJid: "15551230000@s.whatsapp.net",
        messageId: "approval-message",
        reactionKey: "👍",
      }),
    ).resolves.toBeNull();
  });

  it("retains the target and propagates transient failures for durable replay", async () => {
    await registerExecApprovalTarget({ remoteJid: "15551230000@s.whatsapp.net" });
    const gatewayError = new Error("Gateway 503 Service Unavailable");
    resolverMocks.resolveWhatsAppApproval.mockRejectedValueOnce(gatewayError);
    const reaction = {
      cfg: approvalConfig(["+15551230000"]),
      accountId: "default",
      msg: buildReactionMessage({ remoteJid: "15551230000@s.whatsapp.net" }),
      resolveInboundJid: async () => "+15551230000",
    };

    await expect(maybeResolveWhatsAppApprovalReaction(reaction)).rejects.toBe(gatewayError);
    await expect(maybeResolveWhatsAppApprovalReaction(reaction)).resolves.toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).toHaveBeenCalledTimes(2);
    expect(resolverMocks.resolveWhatsAppApproval.mock.calls[1]).toEqual(
      resolverMocks.resolveWhatsAppApproval.mock.calls[0],
    );
    await expect(maybeResolveWhatsAppApprovalReaction(reaction)).resolves.toBe(false);
  });

  it("does not attribute a peer DM fromMe reaction to the peer", async () => {
    await registerExecApprovalTarget({
      remoteJid: "15551230000@s.whatsapp.net",
      approvalId: "exec-peer",
    });

    const handled = await maybeResolveWhatsAppApprovalReaction({
      cfg: approvalConfig(["+15551230000"]),
      accountId: "default",
      msg: buildReactionMessage({
        remoteJid: "15551230000@s.whatsapp.net",
        fromMe: true,
        reactionFromMe: true,
      }),
      selfLid: "276853659042038@lid",
      resolveInboundJid: async (jid) => {
        if (jid === "15551230000@s.whatsapp.net") {
          return "+15551230000";
        }
        if (jid === "276853659042038@lid") {
          return "+15551230001";
        }
        return null;
      },
    });

    expect(handled).toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
  });

  it("fails closed when a group reaction is missing actor identity", async () => {
    await registerExecApprovalTarget({
      remoteJid: "120363401234567890@g.us",
      approvalId: "exec-1",
      allowedDecisions: ["allow-once"],
    });

    const handled = await maybeResolveWhatsAppApprovalReaction({
      cfg: approvalConfig(["+15551230000"]),
      accountId: "default",
      msg: buildReactionMessage({ remoteJid: "120363401234567890@g.us" }),
      resolveInboundJid: async () => null,
    });

    expect(handled).toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
  });

  it("requires explicit approvers for direct approval reactions", async () => {
    await registerExecApprovalTarget({
      remoteJid: "15551230000@s.whatsapp.net",
      approvalId: "exec-1",
      allowedDecisions: ["allow-once"],
    });

    const handled = await maybeResolveWhatsAppApprovalReaction({
      cfg: {
        channels: {
          whatsapp: {},
        },
      },
      accountId: "default",
      msg: buildReactionMessage({ remoteJid: "15551230000@s.whatsapp.net" }),
      resolveInboundJid: async () => "+15551230000",
    });

    expect(handled).toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
  });

  it("requires explicit approvers for group approval reactions", async () => {
    await registerExecApprovalTarget({
      remoteJid: "120363401234567890@g.us",
      approvalId: "exec-1",
      allowedDecisions: ["allow-once"],
    });

    const handled = await maybeResolveWhatsAppApprovalReaction({
      cfg: {
        channels: {
          whatsapp: {},
        },
      },
      accountId: "default",
      msg: buildReactionMessage({
        remoteJid: "120363401234567890@g.us",
        participant: "15551230000@s.whatsapp.net",
      }),
      resolveInboundJid: async () => "+15551230000",
    });

    expect(handled).toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).not.toHaveBeenCalled();
  });
});
