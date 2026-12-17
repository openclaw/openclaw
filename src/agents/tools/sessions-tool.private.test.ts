import { expect, it, vi } from "vitest";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSessionsTool } from "./sessions-tool.js";

async function seed(sessionKey: string, privateSession: boolean, spawnedBy?: string) {
  await upsertSessionEntryCore(
    {
      agentId: "main",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      sessionKey,
    },
    {
      sessionId: sessionKey.replaceAll(":", "-"),
      updatedAt: 1,
      ...(privateSession ? { privateSession: true } : {}),
      ...(spawnedBy ? { spawnedBy, parentSessionKey: spawnedBy } : {}),
    },
  );
}

function toolFor(agentSessionKey: string) {
  const callGateway = vi.fn(async () => ({ ok: true }));
  const tool = createSessionsTool({
    agentSessionKey,
    config: { tools: { sessions: { visibility: "all" } } },
    callGateway: callGateway as never,
  });
  return { tool, callGateway };
}

function gatewayMethods(callGateway: ReturnType<typeof vi.fn>) {
  return callGateway.mock.calls.map(([request]) => (request as { method: string }).method);
}

it.each(["reset", "delete"] as const)(
  "refuses to %s a private session from an unrelated session",
  async (action) => {
    await withOpenClawTestState({ label: `private-sessions-${action}` }, async () => {
      const target = "agent:main:private:sealed";
      await seed(target, true);
      await seed("agent:main:main", false);
      const { tool, callGateway } = toolFor("agent:main:main");

      await expect(
        tool.execute(`${action}-private`, {
          action,
          sessionKey: target,
          expectedSessionId: target.replaceAll(":", "-"),
        }),
      ).rejects.toThrow("Session not visible from session tools");
      expect(gatewayMethods(callGateway)).not.toContain(`sessions.${action}`);
    });
  },
);

it("refuses to patch a private session's spawned child from an unrelated session", async () => {
  await withOpenClawTestState({ label: "private-sessions-patch-child" }, async () => {
    const parent = "agent:main:private:sealed";
    const child = "agent:main:subagent:sealed-child";
    await seed(parent, true);
    await seed(child, true, parent);
    const { tool, callGateway } = toolFor("agent:main:main");

    await expect(
      tool.execute("patch-private-child", { action: "patch", sessionKey: child, label: "seen" }),
    ).rejects.toThrow("Session not visible from session tools");
    expect(gatewayMethods(callGateway)).not.toContain("sessions.patch");
  });
});

it("lets a private session reset its own spawned child", async () => {
  await withOpenClawTestState({ label: "private-sessions-own-child" }, async () => {
    const parent = "agent:main:private:sealed";
    const child = "agent:main:subagent:sealed-child";
    await seed(parent, true);
    await seed(child, true, parent);
    const { tool, callGateway } = toolFor(parent);

    await tool.execute("reset-own-child", { action: "reset", sessionKey: child });
    expect(callGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "sessions.reset",
        params: expect.objectContaining({ key: child }),
      }),
    );
  });
});
