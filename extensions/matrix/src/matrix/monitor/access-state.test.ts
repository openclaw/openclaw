import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setMatrixRuntime } from "../../runtime.js";
import {
  resolveMatrixMonitorAccessState,
  resolveMatrixMonitorCommandAccess,
} from "./access-state.js";

beforeEach(() => setMatrixRuntime(createPluginRuntimeMock()));
const alice = "@alice:example.org";
const adminsCfg = {
  accessGroups: {
    admins: { type: "message.senders", members: { matrix: [alice] } },
  },
} satisfies Pick<OpenClawConfig, "accessGroups">;
type AccessInput = Partial<Parameters<typeof resolveMatrixMonitorAccessState>[0]>;

function resolveAccess(overrides: AccessInput) {
  return resolveMatrixMonitorAccessState({
    allowFrom: [],
    readStoreAllowFrom: async () => [],
    groupAllowFrom: [],
    roomUsers: [],
    senderId: alice,
    isRoom: true,
    ...overrides,
  });
}

async function expectBlockedCommand(state: Awaited<ReturnType<typeof resolveAccess>>) {
  const access = await resolveMatrixMonitorCommandAccess(state, {
    allowTextCommands: true,
    hasControlCommand: true,
  });
  expect(access).toMatchObject({ authorized: false, shouldBlockControlCommand: true });
}

describe("resolveMatrixMonitorAccessState", () => {
  it("keeps the initial pairing approval when binding the same message", async () => {
    const state = await resolveAccess({
      isRoom: false,
      readStoreAllowFrom: vi
        .fn(async () => [alice])
        .mockResolvedValueOnce([alice])
        .mockRejectedValue(new Error("approval list unavailable")),
    });

    expect(state.messageIngress.ingress.decision).toBe("allow");
    await expect(
      state.resolveMessageIngress({
        agentId: "main",
        sessionKey: "agent:main:matrix:direct:alice",
        nativeChannelId: "matrix-dm",
        messageId: "$message",
        inboundEventKind: "user_request",
      }),
    ).resolves.toMatchObject({
      ingress: { admission: "dispatch", decision: "allow" },
    });
  });

  it("normalizes group allowlists and uses shared ingress matching", async () => {
    const state = await resolveAccess({
      groupAllowFrom: ["@Carol:Example.org"],
      roomUsers: ["user:@Dana:Example.org"],
      senderId: "@Dana:Example.org",
      groupPolicy: "allowlist",
    });

    expect(state.messageIngress.ingress.decision).toBe("allow");
  });

  const identityCases = (
    [
      ["@Alice:example.org", "@alice:example.org"],
      ["@alice:Example.org", "@alice:example.org"],
      ["@\u212A:example.org", "@k:example.org"],
      ["@\u0130:example.org", "@i\u0307:example.org"],
    ] as const
  ).flatMap(([allowedId, collisionId]) =>
    ["", "MATRIX:", "USER:"].flatMap((prefix) =>
      (["allowFrom", "groupAllowFrom", "roomUsers"] as const).map((source) => ({
        allowedId,
        collisionId,
        prefix,
        source,
      })),
    ),
  );

  it.each(identityCases)(
    "preserves exact $source identity $prefix$allowedId against $collisionId",
    async ({ allowedId, collisionId, prefix, source }) => {
      for (const [senderId, authorized] of [
        [allowedId, true],
        [collisionId, false],
      ] as const) {
        const state = await resolveAccess({
          [source]: [`${prefix}${allowedId}`],
          senderId,
          isRoom: source !== "allowFrom",
          dmPolicy: "allowlist",
          groupPolicy: "allowlist",
        });
        expect(state.messageIngress.ingress.decision).toBe(authorized ? "allow" : "block");
        const command = await resolveMatrixMonitorCommandAccess(state, {
          allowTextCommands: true,
          hasControlCommand: true,
        });
        expect(command).toMatchObject({
          authorized,
          shouldBlockControlCommand: !authorized,
        });
      }
    },
  );

  it("does not let pairing-store entries authorize open DMs without wildcard", async () => {
    const state = await resolveAccess({
      readStoreAllowFrom: async () => [alice],
      dmPolicy: "open",
      isRoom: false,
    });

    expect(state.messageIngress).toMatchObject({
      senderAccess: { effectiveAllowFrom: [], decision: "block" },
      ingress: { reasonCode: "dm_policy_not_allowlisted" },
    });
  });

  it.each<[string, AccessInput]>([
    ["group", { groupAllowFrom: ["Alice"], groupPolicy: "allowlist" }],
    ["room users", { roomUsers: ["Alice"], groupPolicy: "open" }],
  ])("denies ingress and commands for unresolved %s", async (_source, entries) => {
    const state = await resolveAccess(entries);
    expect(state.messageIngress.ingress).toMatchObject({
      decision: "block",
      reasonCode: "group_policy_not_allowlisted",
    });
    await expectBlockedCommand(state);
  });

  it("fails closed when group policy is allowlist with an empty sender allowlist", async () => {
    const state = await resolveAccess({ groupPolicy: "allowlist", groupAllowFrom: [] });

    expect(state.messageIngress.ingress).toMatchObject({
      decision: "block",
      reasonCode: "group_policy_empty_allowlist",
    });
    await expectBlockedCommand(state);
  });

  it("fails closed for allowlist entries that normalize away at runtime", async () => {
    const state = await resolveAccess({ groupPolicy: "allowlist", groupAllowFrom: [""] });

    expect(state.messageIngress.ingress).toMatchObject({
      decision: "block",
      reasonCode: "group_policy_empty_allowlist",
    });
  });

  it("keeps per-room users authoritative over the empty global sender list", async () => {
    const state = await resolveAccess({
      groupPolicy: "allowlist",
      groupAllowFrom: [],
      roomUsers: [alice],
      senderId: alice,
    });

    expect(state.messageIngress.ingress.decision).toBe("allow");
  });

  it("keeps a non-empty groupAllowFrom working under allowlist", async () => {
    const state = await resolveAccess({
      groupPolicy: "allowlist",
      groupAllowFrom: [alice],
      senderId: alice,
    });

    expect(state.messageIngress.ingress.reasonCode).not.toBe("group_policy_empty_allowlist");
    expect(state.messageIngress.ingress.decision).toBe("allow");
  });

  it("keeps room-user allowlists out of dm traffic", async () => {
    const state = await resolveAccess({
      groupAllowFrom: ["@carol:example.org"],
      roomUsers: ["@dana:example.org"],
      senderId: "@dana:example.org",
      isRoom: false,
    });

    expect(state.messageIngress.senderAccess.decision).toBe("pairing");
    await expectBlockedCommand(state);
  });

  it.each([
    {
      name: "an access-group member",
      senderId: alice,
      allowFrom: ["accessGroup:admins"],
      expected: "allow",
    },
    {
      name: "a stranger",
      senderId: "@mallory:example.org",
      allowFrom: ["accessGroup:admins"],
      expected: "block",
    },
    {
      name: "a missing group",
      senderId: alice,
      allowFrom: ["accessGroup:missing"],
      expected: "block",
    },
  ])("resolves $name in direct messages", async ({ senderId, allowFrom, expected }) => {
    const state = await resolveAccess({
      cfg: adminsCfg,
      allowFrom,
      dmPolicy: "allowlist",
      senderId,
      isRoom: false,
    });

    expect(state.messageIngress.ingress.decision).toBe(expected);
    if (expected === "block") {
      await expectBlockedCommand(state);
    }
  });

  it("resolves an access-group member in room allowlists", async () => {
    const state = await resolveAccess({
      cfg: adminsCfg,
      groupAllowFrom: ["accessGroup:admins"],
      groupPolicy: "allowlist",
      senderId: alice,
      isRoom: true,
    });

    expect(state.messageIngress.ingress.decision).toBe("allow");
  });

  it("authorizes room commands for an access-group member", async () => {
    const state = await resolveAccess({
      cfg: adminsCfg,
      groupAllowFrom: ["accessGroup:admins"],
      groupPolicy: "allowlist",
      senderId: alice,
      isRoom: true,
    });

    await expect(
      resolveMatrixMonitorCommandAccess(state, {
        allowTextCommands: true,
        hasControlCommand: true,
      }),
    ).resolves.toMatchObject({ authorized: true });
  });
});
