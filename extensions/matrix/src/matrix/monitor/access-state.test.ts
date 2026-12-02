// Matrix tests cover access state plugin behavior.
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { beforeEach, describe, expect, it } from "vitest";
import { setMatrixRuntime } from "../../runtime.js";
import {
  resolveMatrixMonitorAccessState,
  resolveMatrixMonitorCommandAccess,
} from "./access-state.js";

beforeEach(() => {
  setMatrixRuntime(createPluginRuntimeMock());
});

async function expectCommandAccess(
  state: Parameters<typeof resolveMatrixMonitorCommandAccess>[0],
  params: Parameters<typeof resolveMatrixMonitorCommandAccess>[1],
  expected: { authorized: boolean; shouldBlockControlCommand: boolean },
): Promise<void> {
  const access = await resolveMatrixMonitorCommandAccess(state, params);

  expect(access.authorized).toBe(expected.authorized);
  expect(access.shouldBlockControlCommand).toBe(expected.shouldBlockControlCommand);
}

const alice = "@alice:example.org";
const resolveAccess = (overrides: Partial<Parameters<typeof resolveMatrixMonitorAccessState>[0]>) =>
  resolveMatrixMonitorAccessState({
    allowFrom: [],
    storeAllowFrom: [],
    groupAllowFrom: [],
    roomUsers: [],
    senderId: alice,
    isRoom: true,
    ...overrides,
  });

describe("resolveMatrixMonitorAccessState", () => {
  it("normalizes group allowlists and uses shared ingress matching", async () => {
    const state = await resolveMatrixMonitorAccessState({
      allowFrom: ["matrix:@Alice:Example.org"],
      storeAllowFrom: ["user:@bob:example.org"],
      groupAllowFrom: ["@Carol:Example.org"],
      roomUsers: ["user:@Dana:Example.org"],
      senderId: "@Dana:Example.org",
      isRoom: true,
      groupPolicy: "allowlist",
    });

    expect(state.effectiveGroupAllowFrom).toEqual(["@Carol:Example.org"]);
    expect(state.effectiveRoomUsers).toEqual(["user:@Dana:Example.org"]);
    expect(state.messageIngress.ingress.decision).toBe("allow");
  });

  it.each([
    { isRoom: false, allowFrom: ["@\u212A:example.org"], groupAllowFrom: [] },
    { isRoom: true, allowFrom: [], groupAllowFrom: ["@\u212A:example.org"] },
  ])("rejects case-folding collisions at ingress and command gates", async (params) => {
    const state = await resolveMatrixMonitorAccessState({
      ...params,
      storeAllowFrom: [],
      roomUsers: [],
      senderId: "@k:example.org",
      dmPolicy: "allowlist",
      groupPolicy: "allowlist",
    });

    expect(state.messageIngress.ingress.decision).toBe("block");
    await expectCommandAccess(
      state,
      {
        useAccessGroups: true,
        allowTextCommands: true,
        hasControlCommand: true,
      },
      { authorized: false, shouldBlockControlCommand: true },
    );
  });

  it("does not let DM pairing-store entries authorize room control commands", async () => {
    const state = await resolveMatrixMonitorAccessState({
      allowFrom: [],
      storeAllowFrom: ["@attacker:example.org"],
      groupAllowFrom: [],
      roomUsers: [],
      senderId: "@attacker:example.org",
      isRoom: true,
    });

    await expectCommandAccess(
      state,
      {
        useAccessGroups: true,
        allowTextCommands: true,
        hasControlCommand: true,
      },
      { authorized: false, shouldBlockControlCommand: true },
    );
  });

  it("does not let pairing-store entries authorize open DMs without wildcard", async () => {
    const state = await resolveMatrixMonitorAccessState({
      allowFrom: [],
      storeAllowFrom: ["@alice:example.org"],
      dmPolicy: "open",
      groupAllowFrom: [],
      roomUsers: [],
      senderId: "@alice:example.org",
      isRoom: false,
    });

    expect(state.messageIngress.senderAccess.effectiveAllowFrom).toEqual([]);
    expect(state.messageIngress.senderAccess.decision).toBe("block");
    expect(state.messageIngress.ingress.reasonCode).toBe("dm_policy_not_allowlisted");
  });

  it("does not let configured DM allowFrom authorize room control commands", async () => {
    const state = await resolveMatrixMonitorAccessState({
      allowFrom: ["@owner:example.org"],
      storeAllowFrom: [],
      groupAllowFrom: ["@admin:example.org"],
      roomUsers: [],
      senderId: "@owner:example.org",
      isRoom: true,
    });

    await expectCommandAccess(
      state,
      {
        useAccessGroups: true,
        allowTextCommands: true,
        hasControlCommand: true,
      },
      { authorized: false, shouldBlockControlCommand: true },
    );
  });

  it("treats unresolved configured room allowlists as configured but nonmatching", async () => {
    const groupState = await resolveMatrixMonitorAccessState({
      allowFrom: [],
      storeAllowFrom: [],
      groupAllowFrom: ["Alice"],
      roomUsers: [],
      senderId: "@alice:example.org",
      isRoom: true,
      groupPolicy: "allowlist",
    });
    const roomState = await resolveMatrixMonitorAccessState({
      allowFrom: [],
      storeAllowFrom: [],
      groupAllowFrom: [],
      roomUsers: ["Dana"],
      senderId: "@dana:example.org",
      isRoom: true,
      groupPolicy: "open",
    });

    expect(groupState.effectiveGroupAllowFrom).toEqual(["alice"]);
    expect(groupState.messageIngress.ingress.decision).toBe("block");
    expect(groupState.messageIngress.ingress.reasonCode).toBe("group_policy_not_allowlisted");
    expect(roomState.effectiveRoomUsers).toEqual(["dana"]);
    expect(roomState.messageIngress.ingress.decision).toBe("block");
    expect(roomState.messageIngress.ingress.reasonCode).toBe("group_policy_not_allowlisted");
    await expectCommandAccess(
      groupState,
      {
        useAccessGroups: true,
        allowTextCommands: true,
        hasControlCommand: true,
      },
      { authorized: false, shouldBlockControlCommand: true },
    );
    await expectCommandAccess(
      roomState,
      {
        useAccessGroups: true,
        allowTextCommands: true,
        hasControlCommand: true,
      },
      { authorized: false, shouldBlockControlCommand: true },
    );
  });

  it("fails closed when group policy is allowlist with an empty sender allowlist", async () => {
    // The advisory configuration: operator lists rooms, sets allowlist, names no senders.
    const state = await resolveAccess({ groupPolicy: "allowlist", groupAllowFrom: [] });

    expect(state.messageIngress.ingress).toMatchObject({
      decision: "block",
      reasonCode: "group_policy_empty_allowlist",
    });
    await expectCommandAccess(
      state,
      { useAccessGroups: true, allowTextCommands: true, hasControlCommand: true },
      { authorized: false, shouldBlockControlCommand: true },
    );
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
    const state = await resolveMatrixMonitorAccessState({
      allowFrom: [],
      storeAllowFrom: [],
      groupAllowFrom: ["@carol:example.org"],
      roomUsers: ["@dana:example.org"],
      senderId: "@dana:example.org",
      isRoom: false,
    });

    expect(state.messageIngress.senderAccess.decision).toBe("pairing");
    await expectCommandAccess(
      state,
      {
        useAccessGroups: true,
        allowTextCommands: true,
        hasControlCommand: true,
      },
      { authorized: false, shouldBlockControlCommand: true },
    );
  });
});
