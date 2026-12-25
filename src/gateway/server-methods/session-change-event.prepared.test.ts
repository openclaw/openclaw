import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import {
  getSessionActorStorageBinding,
  runWithSessionActorStorage,
} from "../../config/sessions/session-actor-storage-binding.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { readGatewayAccessRevision } from "../gateway-access-revision.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createTestProjection } from "../session-row-projection.read-fixture.test-support.js";
import { emitSessionsChanged, flushPendingSessionsChangedEvents } from "./session-change-event.js";

afterEach(async () => {
  await flushPendingSessionsChangedEvents();
});

it.each([
  { preparedPublication: true, factCount: 0 },
  { preparedPublication: false, factCount: 3 },
])(
  "coalesces keyless refreshes with preparedPublication=$preparedPublication",
  async ({ preparedPublication, factCount }) => {
    const context = {
      getRuntimeConfig: () => ({}),
      getSessionEventSubscriberConnIds: () => new Set(["listener"]),
      broadcastToConnIds: vi.fn(),
    } satisfies Parameters<typeof emitSessionsChanged>[0];
    const facts = vi.fn();
    const unsubscribe = sessionChanges.subscribeFacts(facts);
    const accessRevision = readGatewayAccessRevision();
    try {
      for (let index = 0; index < 3; index += 1) {
        emitSessionsChanged(context, { reason: "delete" }, { preparedPublication });
      }
      expect(context.broadcastToConnIds.mock.calls.length).toBeLessThan(3);
      expect(facts).toHaveBeenCalledTimes(factCount);
      expect(readGatewayAccessRevision()).toBe(accessRevision + 3);

      await flushPendingSessionsChangedEvents(context);
      expect(context.broadcastToConnIds).toHaveBeenCalledTimes(2);
      expect(context.broadcastToConnIds).toHaveBeenLastCalledWith(
        "sessions.changed",
        expect.objectContaining({ reason: "delete" }),
        new Set(["listener"]),
        expect.any(Object),
      );
    } finally {
      unsubscribe();
    }
  },
);

it.each(["keyless", "current", "closed"])(
  "drains %s changes outside the completed input's session binding",
  async (kind) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const agentId = "main";
      const sessionKey = "agent:main:dashboard:incognito-test";
      const sessionId = "private-original";
      const path = resolveIncognitoOpenClawAgentSqlitePath({ agentId });
      using cleanup = new DisposableStack();
      cleanup.defer(() => memorySessionActorOwners.closeDatabase({ agentId, path }));
      await replaceSessionEntry(
        { agentId, sessionKey, storePath: path },
        { sessionId, updatedAt: 1, incognito: true },
      );
      using rows = await createTestProjection({ cfg, modelCatalog: [] });
      const observedBindings: unknown[] = [];
      const broadcastToConnIds = vi.fn((_event: string, _payload: unknown) => {
        observedBindings.push(getSessionActorStorageBinding({}));
      });
      const context = bindSessionRowProjection(
        {
          getRuntimeConfig: () => cfg,
          getSessionEventSubscriberConnIds: () => new Set(["listener"]),
          broadcastToConnIds,
        },
        () => rows,
      );
      const owner = memorySessionActorOwners.read({ agentId, path })!;
      const actor = (await owner.acquireExisting(sessionKey, {
        assertCurrent() {},
        assertReadable() {},
      }))!;
      let retired = false;
      const authority = {
        assertCurrent() {
          if (retired) {
            throw new Error("agent input admission no longer owns this run");
          }
        },
        authorize() {},
      };
      const binding = { actor, agentId, path, authority };
      try {
        runWithSessionActorStorage(binding, () => {
          if (kind === "keyless") {
            emitSessionsChanged(context, { reason: "end" }, { preparedPublication: true });
          } else {
            emitSessionsChanged(context, { reason: "end", sessionKey, agentId, sessionId });
          }
          expect(getSessionActorStorageBinding({ sessionKey })).toBe(binding);
        });
      } finally {
        // Retire the input before the queued publication gets its first microtask.
        retired = true;
        if (kind === "closed") {
          owner.closeSession(sessionKey);
        }
        await actor.release();
      }

      await flushPendingSessionsChangedEvents(context);
      expect(observedBindings).toEqual([undefined]);
      expect(broadcastToConnIds).toHaveBeenCalledWith(
        "sessions.changed",
        expect.objectContaining({ reason: "end" }),
        new Set(["listener"]),
        expect.any(Object),
      );
      const payload = broadcastToConnIds.mock.calls[0]?.[1];
      if (kind === "current") {
        expect(payload).toMatchObject({ session: { key: sessionKey, sessionId } });
      } else {
        expect(payload).not.toHaveProperty("session");
      }
    });
  },
);
