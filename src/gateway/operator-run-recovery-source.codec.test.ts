import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { captureScheduledOperatorSource } from "../agents/operator-run-recovery-source.js";
import type { BoundParticipationCeiling } from "../agents/participation-ceiling.js";
import { createTestCronOperatorSource } from "../cron/execution-context.test-support.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import {
  decodeGatewayOperatorRecoverySource,
  decodeQueuedOperatorRecoverySource,
  normalizeGatewayOperatorRecoverySnapshot,
} from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { withChannelRequesterFacts } from "./session-restart-requester-source.js";

const ordinary = {
  profileId: "operator",
  scopes: ["operator.admin"],
  assignedRole: null,
  githubLogin: null,
  grant: null,
  aliasBindingIds: [],
  authPolicy: {
    generation: "" as const,
    grantGeneration: "generation",
    role: "operator" as const,
    authMethod: "token" as const,
  },
  controlUiAdmin: true,
  localOperator: true,
  sourceIngress: "control-ui" as const,
};
const ceiling: BoundParticipationCeiling = {
  kind: "send",
  profileId: "operator",
  sessionKey: "agent:main:invited",
  tools: ["read", "automations"],
  permission: "workspace",
  toolConstraints: [["read", "auto*"]],
  source: {
    agentId: "main",
    sessionId: "invited-session",
    lifecycleRevision: null,
    creatorProfileId: "creator",
    root: "/invited",
  },
};
const participant = () => ({
  ...ordinary,
  version: 2 as const,
  participationCeiling: structuredClone(ceiling),
});
const source = (snapshot: unknown) => ({
  version: 1,
  agentId: "main",
  sessionKey: "agent:main:invited",
  sourceRunId: "run",
  snapshot,
});

describe("shared operator recovery dialect", () => {
  it("round trips released ordinary bytes and preserves their exact size boundary", () => {
    expect(JSON.stringify(normalizeGatewayOperatorRecoverySnapshot(ordinary))).toBe(
      JSON.stringify(ordinary),
    );
    const queued = { kind: "gateway", snapshot: ordinary };
    expect(JSON.stringify(decodeQueuedOperatorRecoverySource(queued))).toBe(JSON.stringify(queued));
    expect(JSON.stringify(decodeGatewayOperatorRecoverySource(source(ordinary)))).toBe(
      JSON.stringify(source(ordinary)),
    );
    const exact = {
      ...ordinary,
      aliasBindingIds: Array.from({ length: 16 }, () => "x".repeat(4000)),
    };
    const remaining = 65_536 - Buffer.byteLength(JSON.stringify(exact)) - 3;
    exact.aliasBindingIds.push("y".repeat(remaining));
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(65_536);
    expect(normalizeGatewayOperatorRecoverySnapshot(exact)).toEqual(exact);
    exact.aliasBindingIds[16] += "x";
    expect(normalizeGatewayOperatorRecoverySnapshot(exact)).toBeUndefined();
  });

  it("keeps a channel requester at its size bound when their facts are added", () => {
    const exact = Array.from({ length: 16 }, () => "x".repeat(4000));
    const requester = {
      kind: "channel",
      snapshot: {
        reference: { version: 1, id: "123e4567-e89b-42d3-a456-426614174000" },
        profileId: "person",
        scopes: ["operator.write"],
        modelPolicy: {
          models: [],
          allowed: { exact, wildcards: [] },
          denied: { exact: [], wildcards: [] },
        },
      },
    };
    const facts = { senderAliases: ["uuid:1"], conversationId: "2222" };
    exact.push("y".repeat(65_536 - Buffer.byteLength(JSON.stringify(requester)) - 3));
    expect(Buffer.byteLength(JSON.stringify(requester))).toBe(65_536);
    expect(decodeQueuedOperatorRecoverySource({ ...requester, ...facts })).toEqual({
      ...requester,
      ...facts,
    });
    exact[16] += "y";
    expect(() => decodeQueuedOperatorRecoverySource(requester)).toThrow("storage bound");
    const owner = {
      kind: "channel-owner",
      sender: { channelId: "telegram", accountId: "default", senderId: "2222" },
    };
    expect(() =>
      decodeQueuedOperatorRecoverySource({ ...owner, senderAliases: ["x".repeat(65_536)] }),
    ).toThrow("storage bound");
  });

  it("decodes snapshots that recorded requesterBound and drops the key", () => {
    const bound = { ...ordinary, requesterBound: true };
    expect(normalizeGatewayOperatorRecoverySnapshot(bound)).toEqual(ordinary);
    expect(decodeQueuedOperatorRecoverySource({ kind: "gateway", snapshot: bound })).toEqual({
      kind: "gateway",
      snapshot: ordinary,
    });
    expect(decodeGatewayOperatorRecoverySource(source(bound))).toEqual(source(ordinary));
    expect(
      normalizeGatewayOperatorRecoverySnapshot({ ...ordinary, requesterBound: false }),
    ).toBeUndefined();
  });

  it("keeps the released cron source fixture byte-identical without an invitation", () => {
    const released = {
      executionRevision: "exec-1",
      source: {
        version: 1,
        agentId: "main",
        sessionKey: "agent:main:ordinary-baseline",
        sessionId: "parent-session",
        lifecycleRevision: "rev-1",
        sourceRunId: "source-run",
        snapshot: {
          profileId: "profile-1",
          scopes: ["operator.admin"],
          assignedRole: null,
          githubLogin: null,
          grant: null,
          aliasBindingIds: [],
          authPolicy: {
            generation: "",
            grantGeneration: "grant-gen",
            role: "operator",
            authMethod: "device-token",
          },
          device: {
            deviceId: "device-1",
            key: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          },
          controlUiAdmin: true,
          localOperator: false,
          sourceIngress: "control-ui",
        },
      },
    };
    const current = createTestCronOperatorSource("agent:main:ordinary-baseline");
    expect(JSON.stringify(current)).toBe(JSON.stringify(released));
    expect(JSON.stringify(decodeGatewayOperatorRecoverySource(released.source))).toBe(
      JSON.stringify(released.source),
    );
    expect(
      decodeQueuedOperatorRecoverySource({ kind: "gateway", snapshot: released.source.snapshot }),
    ).toEqual({ kind: "gateway", snapshot: released.source.snapshot });
  });

  it("keeps a restricted sender's ceiling through a stored queued source", () => {
    const queued = { kind: "gateway", snapshot: ordinary, permissionCeiling: "read-only" };
    const reloaded: unknown = structuredClone(queued);
    expect(decodeQueuedOperatorRecoverySource(reloaded)).toEqual(queued);
    expect(decodeQueuedOperatorRecoverySource({ kind: "unavailable" })).toEqual({
      kind: "unavailable",
    });
  });

  it("retains bound invitation evidence in both durable carriers", () => {
    const snapshot = participant();
    const stored = JSON.stringify(source(snapshot));
    const reloaded: unknown = JSON.parse(stored);
    expect(decodeGatewayOperatorRecoverySource(reloaded)).toEqual(source(snapshot));
    expect(decodeQueuedOperatorRecoverySource({ kind: "gateway", snapshot })).toEqual({
      kind: "gateway",
      snapshot,
    });
  });

  it.each([
    { ...ordinary, version: 2 },
    { ...participant(), version: 3 },
    { ...participant(), profileId: "someone-else" },
    { ...participant(), participationCeiling: { ...ceiling, source: undefined } },
    { ...participant(), participationCeiling: { ...ceiling, permission: undefined } },
    { ...participant(), participationCeiling: { ...ceiling, tools: undefined } },
    {
      ...participant(),
      participationCeiling: {
        ...ceiling,
        source: { ...ceiling.source, lifecycleRevision: undefined },
      },
    },
    {
      ...participant(),
      participationCeiling: {
        ...ceiling,
        execPolicy: { security: "full", ask: "off", denyMisses: false },
      },
    },
    {
      ...participant(),
      participationCeiling: { ...ceiling, tools: Array.from({ length: 257 }, () => "read") },
    },
    { ...participant(), extra: true },
  ])("refuses malformed participant evidence %#", (snapshot) => {
    expect(() => decodeQueuedOperatorRecoverySource({ kind: "gateway", snapshot })).toThrow();
  });

  it("keeps the requester and chat when its aliases are too large", () => {
    const sender = { channelId: "signal", accountId: "default", senderId: "+15551234567" };
    const saved = withChannelRequesterFacts(
      { kind: "channel-owner", sender },
      {
        sessionKey: "agent:main:main",
        chatType: "direct",
        conversationId: "+15551234567",
        senderAliases: ["x".repeat(65_536)],
      },
    );
    expect(saved).toEqual({
      kind: "channel-owner",
      sender,
      conversationId: "+15551234567",
      unsavedFacts: ["senderAliases"],
    });
  });

  it("still names what an earlier restart could not save", () => {
    const sender = { channelId: "signal", accountId: "default", senderId: "+15551234567" };
    expect(
      withChannelRequesterFacts(
        { kind: "channel-owner", sender },
        {
          sessionKey: "agent:main:main",
          conversationId: "+15551234567",
          chatType: "direct",
          unknownPolicyFacts: ["senderAliases", "replyChat"],
        },
      ),
    ).toEqual({
      kind: "channel-owner",
      sender,
      conversationId: "+15551234567",
      unsavedFacts: ["senderAliases"],
    });
  });

  it.each([
    {
      name: "keeps a group's ids when aliases are too large",
      groupId: "902",
      senderAliases: ["x".repeat(65_536)],
      facts: {
        groupId: "902",
        groupParentId: "901",
        groupSpace: "900",
        unsavedFacts: ["senderAliases"],
      },
      missing: "its sender's other addresses",
    },
    {
      name: "drops a group id that is too large and says so",
      groupId: "9".repeat(5_000),
      senderAliases: ["uuid:1"],
      facts: { unsavedFacts: ["senderAliases", "chat"] },
      missing: "its sender's other addresses and its chat's ids",
    },
  ])("$name", async ({ groupId, senderAliases, facts, missing }) => {
    const capture = createDiagnosticLogRecordCapture();
    setLoggerOverride({
      level: "warn",
      consoleLevel: "silent",
      file: path.join(resolvePreferredOpenClawTmpDir(), `restart-facts-${process.pid}.log`),
    });
    try {
      const sender = { channelId: "discord", accountId: "default", senderId: "2222" };
      const saved = withChannelRequesterFacts(
        { kind: "channel-owner", sender },
        {
          sessionKey: "agent:main:main",
          messageProvider: "discord",
          chatType: "channel",
          groupId,
          groupParentId: "901",
          groupSpace: "900",
          groupChannel: "#ops",
          senderAliases,
        },
      );
      expect(saved).toEqual({ kind: "channel-owner", sender, ...facts });
      await capture.flush();
      expect(capture.records.map((record) => record.message)).toContain(
        `saved an interrupted turn without ${missing}: they are too large`,
      );
    } finally {
      capture.cleanup();
      setLoggerOverride(null);
      resetLogger();
    }
  });

  it("never saves a space's display name", () => {
    const sender = { channelId: "googlechat", accountId: "default", senderId: "users/1" };
    expect(
      withChannelRequesterFacts(
        { kind: "channel-owner", sender },
        {
          sessionKey: "agent:main:main",
          messageProvider: "googlechat",
          chatType: "channel",
          groupId: "spaces/1",
          groupSpace: "Launch plans",
        },
      ),
    ).toEqual({ kind: "channel-owner", sender, groupId: "spaces/1" });
  });

  it.each([{}, { senderAliases: ["uuid:1"] }, { conversationId: "2222" }])(
    "still loads a channel requester saved before group ids %#",
    (facts) => {
      const saved = {
        kind: "channel-owner",
        sender: { channelId: "telegram", accountId: "default", senderId: "2222" },
        ...facts,
      };
      expect(decodeQueuedOperatorRecoverySource(saved)).toEqual(saved);
    },
  );

  it("refuses an agent mismatch without retargeting the invitation", () => {
    expect(() =>
      decodeGatewayOperatorRecoverySource({ ...source(participant()), agentId: "other" }),
    ).toThrow();
  });

  it("never downgrades unavailable or oversized participant scheduling to source-less work", () => {
    for (const recoverySnapshot of [undefined, ordinary]) {
      const authority = createTestOperatorAuthority({
        canonicalIdentity: null,
        profileId: "operator",
        scopes: ["operator.admin"],
        recoverySnapshot,
        participationCeiling: { ...ceiling, tools: ["x".repeat(65_536)] },
      });
      expect(captureQueuedOperatorRecoverySource(authority)).toMatchObject({ kind: "unavailable" });
      expect(() =>
        captureScheduledOperatorSource({ authority, agentId: "main", sourceRunId: "run" }),
      ).toThrow(/retained/);
    }
    const authority = createTestOperatorAuthority({
      canonicalIdentity: null,
      profileId: "operator",
      scopes: ["operator.admin"],
    });
    expect(
      captureScheduledOperatorSource({ authority, agentId: "main", sourceRunId: "run" }),
    ).toBeUndefined();
  });
});
