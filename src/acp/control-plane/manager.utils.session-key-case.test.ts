import { expect, it } from "vitest";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { acpSessionActorKey, resolveAcpSessionTarget } from "./manager.utils.js";

it.each([
  ["agent:main:signal:group:", ""],
  ["agent:main:matrix:channel:!", ":example.org"],
])("preserves opaque peer case and structural aliases for %s", async (prefix, suffix) => {
  await withOpenClawTestState({ label: "acp-case-sensitive-peers" }, async (state) => {
    const storePath = state.statePath("sessions.sqlite");
    const cfg = {
      agents: { defaults: {} },
      session: { store: storePath },
    } satisfies OpenClawConfig;
    const peers = Array.from(
      { length: 8 },
      (_, mask) =>
        ["a", "b", "c"]
          .map((letter, index) => (mask & (1 << index) ? letter.toUpperCase() : letter))
          .join("") + "123",
    );
    for (const [index, peer] of peers.entries()) {
      await sessionAccessor.replaceSessionEntry(
        { sessionKey: `${prefix}${peer}${suffix}`, storePath },
        { sessionId: `peer-${index}`, updatedAt: 1 },
      );
    }

    const actors = new Set<string>();
    for (const [index, peer] of peers.entries()) {
      const sessionKey = `${prefix}${peer}${suffix}`;
      const actor = acpSessionActorKey({ agentId: "main", sessionKey });
      actors.add(actor);
      for (const requestKey of [sessionKey, `${prefix.toUpperCase()}${peer}${suffix}`]) {
        const target = resolveAcpSessionTarget({ cfg, sessionKey: requestKey });
        expect(target).toEqual({ agentId: "main", sessionKey });
        expect(
          sessionAccessor.loadSessionEntry({ sessionKey: target.sessionKey, storePath })?.sessionId,
        ).toBe(`peer-${index}`);
        expect(acpSessionActorKey({ agentId: "main", sessionKey: requestKey })).toBe(actor);
      }
    }
    expect(actors.size).toBe(8);
  });
});
