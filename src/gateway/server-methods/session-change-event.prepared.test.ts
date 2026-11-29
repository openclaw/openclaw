import { afterEach, expect, it, vi } from "vitest";
import {
  getSessionActorStorageBinding,
  runWithSessionActorStorage,
} from "../../config/sessions/session-actor-storage-binding.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { readGatewayAccessRevision } from "../gateway-access-revision.js";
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

it("drains detached session change publications outside the emitter's session actor binding", async () => {
  const observedBindings: unknown[] = [];
  const context = {
    getRuntimeConfig: () => ({}),
    getSessionEventSubscriberConnIds: () => new Set(["listener"]),
    broadcastToConnIds: vi.fn(() => {
      observedBindings.push(getSessionActorStorageBinding({}));
    }),
  } satisfies Parameters<typeof emitSessionsChanged>[0];

  runWithSessionActorStorage(
    {
      actor: {
        target: { database: { kind: "memory" } },
        storage: {},
      } as never,
      agentId: "main",
      path: "/tmp/incognito/openclaw-agent.sqlite",
      authority: {
        assertCurrent: () => {
          throw new Error("agent input admission no longer owns this run");
        },
      },
    },
    () => {
      emitSessionsChanged(context, { reason: "end" }, { preparedPublication: true });
    },
  );

  await flushPendingSessionsChangedEvents(context);
  expect(context.broadcastToConnIds).toHaveBeenCalledTimes(1);
  expect(observedBindings).toEqual([undefined]);
});
