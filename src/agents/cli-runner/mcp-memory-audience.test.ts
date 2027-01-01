import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  activateMcpLoopbackClientGrantCapture,
  mintMcpLoopbackClientGrant,
  resolveMcpLoopbackClientGrant,
  revokeMcpLoopbackClientGrantsForRuntime,
  transferMcpLoopbackClientGrant,
} from "../../gateway/mcp-grant-store.js";
import {
  assertMemoryAudienceCurrent,
  assertMemoryAudienceSession,
} from "../../plugins/memory-audience.js";
import { fakeSessionOwner } from "../../plugins/memory-audience.test-support.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";

// mock-isolation: the fake session owner replaces SQLite generation facts.
vi.mock("../../config/sessions/session-delivery-generation.js", async () => {
  const { fakeSessionGenerationModule } =
    await import("../../plugins/memory-audience.test-support.js");
  return fakeSessionGenerationModule;
});
// mock-isolation: the fake session owner replaces worker-thread session reads.
vi.mock("../../config/sessions/session-entry-read-runtime.js", async () => {
  const { fakeSessionEntryReadModule } =
    await import("../../plugins/memory-audience.test-support.js");
  return fakeSessionEntryReadModule;
});
// mock-isolation: selects the loaded memory provider kind without loading plugins.
vi.mock("../../plugins/memory-state.js", () => ({
  resolveLoadedMemoryProviderKind: () => "native",
}));

import { mainSessionTarget } from "../../../test/helpers/main-session-target.js";
import { mintCliMcpClientGrant } from "./mcp-client-grant.js";
import { resolveCliMcpMemoryAudience } from "./mcp-memory-audience.js";

const STORE_PATH = "/tmp/openclaw-cli-mcp-memory-audience/main.sqlite";

function admittedTurn() {
  const sessionKey = `agent:main:telegram:direct:${randomUUID()}`;
  const entry = {
    sessionId: randomUUID(),
    lifecycleRevision: randomUUID(),
    chatType: "direct" as const,
    updatedAt: 1,
  };
  fakeSessionOwner.rows.set(sessionKey, entry);
  return {
    sessionKey,
    run: {
      config: {},
      sessionId: entry.sessionId,
      senderIsOwner: true,
      sessionEntry: entry,
      sessionTarget: mainSessionTarget(entry.sessionId, sessionKey, STORE_PATH),
    },
    grant: { agentId: "main", sessionKey },
  };
}

describe("resolveCliMcpMemoryAudience", () => {
  beforeEach(() => {
    fakeSessionOwner.reset();
  });

  it("grants an owner's direct CLI turn the owner-private audience until run end", async () => {
    const turn = admittedTurn();

    const resolved = await resolveCliMcpMemoryAudience(turn.run, turn.grant);

    expect(resolved.memoryAudience).toEqual({ kind: "owner-private", agentId: "main" });
    const audience = resolved.memoryAudience!;
    expect(() => assertMemoryAudienceSession(audience, turn.sessionKey)).not.toThrow();
    expect(fakeSessionOwner.activeLeases).toBe(1);
    resolved.release();
    expect(fakeSessionOwner.activeLeases).toBe(0);
    expect(() => assertMemoryAudienceCurrent(audience)).toThrow("released");
  });

  it("resolves nothing without an admitted session row", async () => {
    const turn = admittedTurn();

    const resolved = await resolveCliMcpMemoryAudience(
      { ...turn.run, sessionEntry: undefined },
      turn.grant,
    );

    expect(resolved.memoryAudience).toBeUndefined();
    expect(fakeSessionOwner.activeLeases).toBe(0);
  });

  it("keeps a dispatched private run private without an admitted session row", async () => {
    const turn = admittedTurn();

    const resolved = await resolveCliMcpMemoryAudience(
      { ...turn.run, sessionEntry: undefined, privateSession: true },
      turn.grant,
    );

    expect(resolved.privateSession).toBe(true);
  });

  it("revokes a transferred CLI turn and releases its memory audience exactly once", async () => {
    const turn = admittedTurn();
    const runtimeOwnerToken = `audience-runtime-${randomUUID()}`;
    const admission = prepareSystemAgentRunAdmission({}, "cli-audience-turn", "main", "test");
    const params = {
      context: { sessionKey: turn.sessionKey, senderIsOwner: true },
      runtimeOwnerToken,
      toolPolicyConfig: {},
      admittedRunContext: await admission.admit("plugin-harness"),
    };
    const stable = mintMcpLoopbackClientGrant(params);
    const minted = await mintCliMcpClientGrant(turn.run, "main", params);
    try {
      expect(fakeSessionOwner.activeLeases).toBe(1);
      expect(
        transferMcpLoopbackClientGrant({
          sourceToken: minted.grant.token,
          targetToken: stable.token,
          runtimeOwnerToken,
        }),
      ).toBe(true);
      const capture = { token: stable.token, runtimeOwnerToken, captureKey: "audience-capture" };
      expect(activateMcpLoopbackClientGrantCapture(capture)).toBeTruthy();
      const resolved = resolveMcpLoopbackClientGrant(capture);
      expect(resolved?.memoryAudience).toEqual({ kind: "owner-private", agentId: "main" });
      const audience = resolved!.memoryAudience!;
      await minted.cleanup();
      expect(activateMcpLoopbackClientGrantCapture(capture)).toBe(false);
      expect(resolved?.isCurrent()).toBe(false);
      expect(fakeSessionOwner.activeLeases).toBe(0);
      expect(() => assertMemoryAudienceCurrent(audience)).toThrow("released");
      await minted.cleanup();
      expect(fakeSessionOwner.activeLeases).toBe(0);
    } finally {
      await minted.cleanup();
      revokeMcpLoopbackClientGrantsForRuntime(runtimeOwnerToken);
      admission.close();
    }
  });
});
