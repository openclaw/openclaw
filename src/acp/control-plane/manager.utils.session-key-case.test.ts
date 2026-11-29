import { expect, it } from "vitest";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { acpSessionActorKey, resolveAcpSessionTarget } from "./manager.utils.js";

it.each([
  ["agent:main:signal:group:AbC123", "agent:main:signal:group:abc123"],
  [
    "agent:main:matrix:channel:!AbC123:example.org",
    "agent:main:matrix:channel:!abc123:example.org",
  ],
])("keeps case-distinct ACP peers %s and %s on their own sessions", async (upper, lower) => {
  await withOpenClawTestState({ label: "acp-case-sensitive-peers" }, async (state) => {
    const storePath = state.statePath("sessions.sqlite");
    const cfg = {
      agents: { defaults: {} },
      session: { store: storePath },
    } satisfies OpenClawConfig;
    for (const [sessionKey, sessionId] of [
      [upper, "upper-session"],
      [lower, "lower-session"],
    ] as const) {
      await sessionAccessor.replaceSessionEntry(
        { sessionKey, storePath },
        { sessionId, updatedAt: Date.now() },
      );
    }

    const a = resolveAcpSessionTarget({ cfg, sessionKey: upper });
    const b = resolveAcpSessionTarget({ cfg, sessionKey: lower });

    expect([a.sessionKey, b.sessionKey]).toEqual([upper, lower]);
    expect(acpSessionActorKey(a)).not.toBe(acpSessionActorKey(b));
    // The mixed-case target names its own persisted row, not its lowercase neighbor's.
    expect(
      sessionAccessor.loadSessionEntry({ sessionKey: a.sessionKey, storePath })?.sessionId,
    ).toBe("upper-session");
  });
});
