import { describe, expect, it } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import type { BoundParticipationCeiling } from "../agents/participation-ceiling.js";
import {
  decodeQueuedOperatorRecoverySource,
  normalizeGatewayOperatorRecoverySnapshot,
} from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";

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
describe("shared operator recovery dialect", () => {
  it("round trips released ordinary bytes and preserves their exact size boundary", () => {
    expect(JSON.stringify(normalizeGatewayOperatorRecoverySnapshot(ordinary))).toBe(
      JSON.stringify(ordinary),
    );
    const queued = { kind: "gateway", snapshot: ordinary };
    expect(JSON.stringify(decodeQueuedOperatorRecoverySource(queued))).toBe(JSON.stringify(queued));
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

  it("decodes snapshots that recorded requesterBound and drops the key", () => {
    const bound = { ...ordinary, requesterBound: true };
    expect(normalizeGatewayOperatorRecoverySnapshot(bound)).toEqual(ordinary);
    expect(decodeQueuedOperatorRecoverySource({ kind: "gateway", snapshot: bound })).toEqual({
      kind: "gateway",
      snapshot: ordinary,
    });
    expect(
      normalizeGatewayOperatorRecoverySnapshot({ ...ordinary, requesterBound: false }),
    ).toBeUndefined();
  });

  it("keeps a restricted sender's ceiling through a stored queued source", () => {
    const queued = { kind: "gateway", snapshot: ordinary, permissionCeiling: "read-only" };
    const reloaded: unknown = structuredClone(queued);
    expect(decodeQueuedOperatorRecoverySource(reloaded)).toEqual(queued);
    expect(decodeQueuedOperatorRecoverySource({ kind: "unavailable" })).toEqual({
      kind: "unavailable",
    });
  });

  it("retains bound invitation evidence in a queued source", () => {
    const snapshot = participant();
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

  it("marks unavailable or oversized participant evidence as unavailable", () => {
    for (const recoverySnapshot of [undefined, ordinary]) {
      const authority = createTestOperatorAuthority({
        canonicalIdentity: null,
        profileId: "operator",
        scopes: ["operator.admin"],
        recoverySnapshot,
        participationCeiling: { ...ceiling, tools: ["x".repeat(65_536)] },
      });
      expect(captureQueuedOperatorRecoverySource(authority)).toMatchObject({ kind: "unavailable" });
    }
  });
});
