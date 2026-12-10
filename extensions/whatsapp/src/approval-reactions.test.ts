import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
// Whatsapp tests cover approval reactions plugin behavior.
import { beforeEach, describe, expect, it, vi } from "vitest";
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

  it("registers reaction state when only allow-always is available", async () => {
    expect(
      await registerWhatsAppApprovalReactionTarget({
        accountId: "default",
        remoteJid: "15551230000@s.whatsapp.net",
        messageId: "msg-allow-always",
        approvalId: "exec-allow-always",
        approvalKind: "exec",
        allowedDecisions: ["allow-always"],
      }),
    ).toEqual({
      approvalId: "exec-allow-always",
      approvalKind: "exec",
      allowedDecisions: ["allow-always"],
    });
    await expect(
      resolveWhatsAppApprovalReactionTargetWithPersistence({
        accountId: "default",
        remoteJid: "15551230000@s.whatsapp.net",
        messageId: "msg-allow-always",
        reactionKey: "♾",
      }),
    ).resolves.toEqual({
      approvalId: "exec-allow-always",
      approvalKind: "exec",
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
          // Runtime callers must not register missing or unsupported kinds.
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

  it("rejects persisted targets containing an invalid approval decision", async () => {
    const runtime = vi.spyOn(whatsappRuntime, "getOptionalWhatsAppRuntime").mockReturnValue({
      state: {
        openKeyedStoreV2: () => ({
          register: async () => {},
          lookup: async () => ({
            version: 1,
            target: {
              approvalId: "exec-corrupt",
              approvalKind: "exec",
              allowedDecisions: ["allow-once", "invalid"],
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

  it.each([
    {
      name: "scoped collaborator is not promoted",
      allowFrom: ["+15551230000"],
      scoped: ["+15551230001"],
      policy: "open",
      allowed: false,
    },
    {
      name: "explicit approver and scoped exception",
      allowFrom: ["+15551230000", "+15551230001"],
      scoped: ["+15551230001"],
      policy: "allowlist",
      allowed: true,
    },
    {
      name: "explicit approver excluded by scope",
      allowFrom: ["+15551230001"],
      scoped: ["+15551230000"],
      policy: "open",
      allowed: false,
    },
    {
      name: "empty scope excludes wildcard approvers",
      allowFrom: ["*"],
      scoped: [],
      policy: "open",
      allowed: false,
    },
    {
      name: "disabled defeats scoped wildcard",
      allowFrom: ["*"],
      scoped: ["*"],
      policy: "disabled",
      allowed: false,
    },
    {
      name: "intentional approval wildcard remains",
      allowFrom: ["*"],
      scoped: ["+15551230001"],
      policy: "allowlist",
      allowed: true,
    },
  ] as const)("settles scoped group approvals only when authorized: $name", async (scenario) => {
    const remoteJid = "120363401234567890@g.us";
    await registerExecApprovalTarget({ remoteJid });
    const cfg = {
      channels: {
        whatsapp: {
          allowFrom: [...scenario.allowFrom],
          groupAllowFrom: ["+15551230000"],
          groupPolicy: scenario.policy,
          groups: { [remoteJid]: { allowFrom: [...scenario.scoped] } },
        },
      },
    };
    await expect(
      maybeResolveWhatsAppApprovalReaction({
        cfg,
        accountId: "default",
        msg: buildReactionMessage({ remoteJid, participant: "15551230001@s.whatsapp.net" }),
        resolveInboundJid: resolveJidToE164,
      }),
    ).resolves.toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).toHaveBeenCalledTimes(scenario.allowed ? 1 : 0);
    const retained = await resolveWhatsAppApprovalReactionTargetWithPersistence({
      accountId: "default",
      remoteJid,
      messageId: "approval-message",
      reactionKey: "👍",
    });
    expect(retained === null).toBe(scenario.allowed);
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
  ])("resolves direct approval reactions across PN/LID target drift: $name", async (testCase) => {
    await registerExecApprovalTarget({ remoteJid: testCase.storedRemoteJid });
    const lidLookup: LidLookup = {
      getLIDForPN: vi.fn().mockResolvedValue(testCase.lidForPn ?? null),
      getPNForLID: vi.fn().mockResolvedValue(testCase.pnForLid ?? null),
    };

    const handled = await maybeResolveWhatsAppApprovalReaction({
      cfg: approvalConfig([testCase.actorId]),
      accountId: "default",
      msg: buildReactionMessage({
        remoteJid: testCase.eventRemoteJid,
        reactionRemoteJid: testCase.reactionRemoteJid,
      }),
      resolveInboundJid: async (jid) => (jid === testCase.eventRemoteJid ? testCase.actorId : null),
      resolveReactionTargetJids: async (jid) =>
        resolveEquivalentWhatsAppDirectChatJids(jid, { lidLookup }),
    });

    expect(handled).toBe(true);
    expect(resolverMocks.resolveWhatsAppApproval).toHaveBeenCalledWith({
      cfg: approvalConfig([testCase.actorId]),
      approvalId: "exec-direct",
      approvalKind: "exec",
      decision: "allow-once",
      channel: "whatsapp",
      accountId: "default",
      senderId: testCase.actorId,
      conversationId: testCase.storedRemoteJid,
    });
  });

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
