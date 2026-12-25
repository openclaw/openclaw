import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import { getSessionActorStorageBinding } from "../../config/sessions/session-actor-storage-binding.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { readGatewayAccessRevision } from "../gateway-access-revision.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import {
  acquireIncognitoInput,
  createTestProjection,
} from "../session-row-projection.read-fixture.test-support.js";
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

it.each([
  "keyless",
  "current",
  "closed",
  "closed-before-emit",
  "replacement",
  "reset",
  "failed-reset",
  "failed-replacement",
  "failed-close",
  "failed-owner",
  "updated",
  "foreign",
  "other-projection",
  "coalesced",
])("drains %s changes outside the completed input's session binding", async (kind) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const agentId = "main";
    const sessionKey = "agent:main:dashboard:incognito-test";
    const sessionId = "private-original";
    const local = resolveIncognitoOpenClawAgentSqlitePath({ agentId });
    const path =
      kind === "foreign"
        ? resolveIncognitoOpenClawAgentSqlitePath({
            agentId,
            env: { OPENCLAW_STATE_DIR: state.path("other") },
          })
        : local;
    using cleanup = new DisposableStack();
    const write = (label: string, storePath = path, lifecycleRevision = "before") =>
      replaceSessionEntry(
        { agentId, sessionKey, storePath },
        {
          sessionId,
          label,
          updatedAt: label === "original" ? 1 : 2,
          lifecycleRevision,
          incognito: true,
        },
      );
    cleanup.defer(() => memorySessionActorOwners.closeDatabase({ agentId, path }));
    if (kind === "foreign") {
      cleanup.defer(() => memorySessionActorOwners.closeDatabase({ agentId, path: local }));
      await write("different root", local);
    }
    await write("original");
    using rows = await createTestProjection({ cfg, modelCatalog: [] });
    using replacement =
      kind === "other-projection"
        ? await createTestProjection({ cfg, modelCatalog: [] })
        : undefined;
    let current = rows;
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
      () => current,
    );
    const input = await acquireIncognitoInput(agentId, sessionKey, path);
    const prepare = rows.withPreparedExactRows.bind(rows);
    const intercept = vi
      .spyOn(rows, "withPreparedExactRows")
      .mockImplementationOnce(async (queries, consume, options) => {
        if (kind === "replacement" || kind === "coalesced" || kind === "failed-replacement") {
          input.closeSession();
          await write("replacement");
        } else if (kind === "failed-close") {
          input.closeSession();
        } else if (kind === "reset" || kind === "failed-reset") {
          await write("reset", path, "after");
        } else if (kind === "updated") {
          await write("updated");
        }
        if (kind === "failed-owner") {
          const capture = vi.spyOn(rows, "captureIncognitoEvent").mockImplementationOnce(() => {
            throw new Error("synthetic owner check failure");
          });
          cleanup.defer(() => capture.mockRestore());
        }
        if (kind.startsWith("failed-")) {
          throw new Error("synthetic preparation failure");
        }
        return prepare(queries, consume, options);
      });
    cleanup.defer(() => intercept.mockRestore());
    try {
      if (kind === "closed-before-emit") {
        input.closeSession();
        await write("replacement");
      }
      input.run(() => {
        if (kind === "keyless") {
          emitSessionsChanged(context, { reason: "end" }, { preparedPublication: true });
        } else {
          emitSessionsChanged(context, { reason: "end", sessionKey, agentId, sessionId });
          if (kind === "coalesced") {
            emitSessionsChanged(context, { reason: "reset", sessionKey, agentId, sessionId });
          }
        }
        expect(getSessionActorStorageBinding({ sessionKey })).toBe(input.binding);
      });
    } finally {
      current = replacement ?? rows;
      if (kind === "closed") {
        input.closeSession();
      }
      await input.release();
    }

    await flushPendingSessionsChangedEvents(context);
    if (kind.startsWith("failed-")) {
      expect(intercept).toHaveBeenCalledOnce();
    }
    const stale = kind !== "keyless" && kind !== "current" && kind !== "updated";
    expect(observedBindings).toEqual(kind === "coalesced" ? [undefined, undefined] : [undefined]);
    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "sessions.changed",
      expect.objectContaining({ reason: stale ? "update" : "end" }),
      new Set(["listener"]),
      expect.any(Object),
    );
    for (const [event, payload] of broadcastToConnIds.mock.calls) {
      expect(event).toBe("sessions.changed");
      expect(payload).toMatchObject({ reason: stale ? "update" : "end" });
      if (stale || kind === "keyless") {
        expect(payload).not.toHaveProperty("session");
        expect(payload).not.toHaveProperty("sessionKey");
      } else {
        expect(payload).toMatchObject({
          session: {
            key: sessionKey,
            sessionId,
            label: kind === "updated" ? "updated" : "original",
          },
        });
      }
    }
  });
});
