/** System events retain their target and requester across asynchronous admission. */
import "../../test-utils/prepare-compiled-subprocesses.js";
import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SYSTEM_PRESENCE_CLEAR_LAST_INPUT_TAG,
  SYSTEM_PRESENCE_LEGACY_CLEAR_LAST_INPUT_SECONDS,
} from "../../../packages/gateway-protocol/src/schema/system-event.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.sqlite-entry.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import { acquireSessionActorStorage } from "../../config/sessions/session-actor-storage-acquisition.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  enqueueSystemEventWithReceipt,
  peekSystemEventEntries,
  peekSystemEvents,
  resetSystemEventsForTest,
  SystemEventQueueFullError,
} from "../../infra/system-events.js";
import { listSystemPresence } from "../../infra/system-presence.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const mocks = vi.hoisted(() => ({
  captureTarget: vi.fn(),
  enqueueEvent: vi.fn(),
}));

// mock-isolation: Control target-capture gates and receipts without admitting real reply work.
vi.mock("../../auto-reply/reply/session-event-handoff.js", () => ({
  captureSessionEventTargetForHost: mocks.captureTarget,
  enqueueSessionEventForHost: mocks.enqueueEvent,
}));

import { systemHandlers } from "./system.js";

const systemEvent = expectDefined(systemHandlers["system-event"], "system-event handler");
let state: OpenClawTestState;
let mainConfig: OpenClawConfig;

function createRequest(params: Record<string, unknown>, cfg = mainConfig) {
  const respond = vi.fn();
  const publishPresence = vi.fn();
  const options = {
    req: { type: "req", id: "test", method: "system-event" },
    params,
    respond,
    context: { publishPresence, getRuntimeConfig: () => cfg },
  } as unknown as GatewayRequestHandlerOptions;
  return { options, respond, publishPresence };
}

beforeAll(async () => {
  state = await createOpenClawTestState({ label: "system-event-routing", layout: "state-only" });
  mainConfig = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(mainConfig);
  await replaceSessionEntry(
    { agentId: "main", sessionKey: "agent:main:main" },
    { sessionId: "session-main", updatedAt: 1 },
  );
  for (const archivedAt of [0, 1]) {
    await replaceSessionEntry(
      { agentId: "main", sessionKey: `agent:main:archived-${archivedAt}` },
      { sessionId: `session-archived-${archivedAt}`, updatedAt: 1, archivedAt },
    );
  }
});

afterAll(async () => state?.cleanup());

beforeEach(() => {
  resetSystemEventsForTest();
  mocks.captureTarget
    .mockReset()
    .mockImplementation(async (agentId: string, sessionKey: string) => ({
      agentId,
      sessionKey,
      sessionId: "captured-session",
      generation: "captured-generation",
    }));
  mocks.enqueueEvent.mockReset().mockReturnValue({
    id: "event-occurrence",
    cancel: () => false,
    accepted: Promise.resolve({ ok: true }),
    settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
  });
});

afterEach(() => resetSystemEventsForTest());

describe("system-event routing", () => {
  it.each([true, false])(
    "acknowledges a fresh wake only after acceptance succeeds: %s",
    async (ok) => {
      const entered = createDeferredCore();
      const acceptance = createDeferredCore<{ ok: true } | { ok: false; error: string }>();
      mocks.enqueueEvent.mockImplementationOnce(() => {
        entered.resolve(undefined);
        return {
          id: "pending",
          cancel: () => false,
          accepted: acceptance.promise,
          settled: Promise.resolve({
            status: ok ? "completed" : "failed",
            executionStarted: ok,
            delivered: false,
          }),
        };
      });
      const request = createRequest({ text: "Fresh wake.", wake: true });
      const pending = Promise.resolve(systemEvent(request.options));
      const outcome = pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      await entered.promise;
      const responsesBeforeAcceptance = request.respond.mock.calls.length;
      const publicationsBeforeAcceptance = request.publishPresence.mock.calls.length;
      acceptance.resolve(ok ? { ok: true } : { ok: false, error: "target replaced" });
      const result = await outcome;
      expect(responsesBeforeAcceptance).toBe(0);
      expect(publicationsBeforeAcceptance).toBe(0);
      expect(result).toEqual(ok ? undefined : new Error("target replaced"));
      expect(request.respond).toHaveBeenCalledTimes(ok ? 1 : 0);
      expect(request.publishPresence).toHaveBeenCalledTimes(ok ? 1 : 0);
    },
  );

  it("refuses an overflowing passive event without acknowledging or replacing queued work", async () => {
    const sessionKey = "agent:main:main";
    for (let index = 0; index < 20; index++) {
      enqueueSystemEventWithReceipt(`Pending manual event ${index}`, { sessionKey });
    }
    const queued = peekSystemEventEntries(sessionKey);
    const request = createRequest({ text: "Overflowing manual event", sessionKey });

    await expect(systemEvent(request.options)).rejects.toBeInstanceOf(SystemEventQueueFullError);

    expect(request.respond).not.toHaveBeenCalled();
    expect(peekSystemEventEntries(sessionKey)).toEqual(queued);
  });

  it("wakes an unbound memory session and observes its next committed archive", async () => {
    const env = { OPENCLAW_STATE_DIR: "/synthetic/system-event-memory" };
    vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
    const sessionKey = "agent:main:dashboard:incognito-wake";
    const authority = { assertCurrent() {}, authorize() {} };
    const binding = await acquireSessionActorStorage(
      {
        agentId: "main",
        sessionKey,
        env,
        storePath: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env }),
      },
      { authority, lifetime: { assertCurrent() {}, assertReadable() {} }, create: true },
    );
    if (!binding) {
      throw new Error("Memory session fixture was not acquired");
    }
    try {
      expect(
        await binding.actor.storage.mutate(
          {
            type: "session.entry.create",
            input: {
              entry: { sessionId: "memory-wake", updatedAt: 1, incognito: true },
            },
          },
          authority,
        ),
      ).toMatchObject({ kind: "committed" });
      const respond = vi.fn();
      const request = {
        req: { type: "req", id: "test", method: "system-event" },
        params: { text: "Synthetic memory wake", sessionKey, wake: true },
        respond,
        context: {
          publishPresence: vi.fn(),
          getRuntimeConfig: () => mainConfig,
        },
      } as unknown as GatewayRequestHandlerOptions;
      const handler = expectDefined(systemHandlers["system-event"], "system-event handler missing");
      await handler(request);
      expect(respond).toHaveBeenLastCalledWith(true, { ok: true }, undefined);
      expect(mocks.enqueueEvent).toHaveBeenCalledTimes(1);
      expect(
        await binding.actor.storage.mutate(
          {
            type: "session.entry.patch",
            input: {
              operation: { kind: "fields", patch: { archivedAt: 2 } },
            },
          },
          authority,
        ),
      ).toMatchObject({ kind: "committed" });
      await handler(request);
      expect(respond).toHaveBeenLastCalledWith(
        false,
        undefined,
        expect.objectContaining({
          message: `Unknown or archived session "${sessionKey}"`,
        }),
      );
      expect(mocks.enqueueEvent).toHaveBeenCalledTimes(1);
    } finally {
      await binding.actor.release();
      memorySessionActorOwners.reset();
      vi.unstubAllEnvs();
    }
  });

  it("admits one ordinary occurrence for a live requested session without duplicating its queue", async () => {
    const sessionKey = "agent:main:main";
    const text = "OpenClaw updated. Welcome the user back.";
    const request = createRequest({ text, sessionKey, wake: true });

    await systemEvent(request.options);

    expect(mocks.captureTarget).toHaveBeenCalledExactlyOnceWith("main", sessionKey, {
      assertCaptureCurrent: expect.any(Function),
    });
    expect(mocks.enqueueEvent).toHaveBeenCalledExactlyOnceWith(text, {
      source: "session",
      createIfMissing: undefined,
      assertAcceptanceCurrent: expect.any(Function),
      agentId: "main",
      sessionKey,
      expectedTarget: {
        agentId: "main",
        sessionKey,
        sessionId: "captured-session",
        generation: "captured-generation",
      },
    });
    expect(peekSystemEvents(sessionKey)).toEqual([]);
    expect(request.respond).toHaveBeenCalledExactlyOnceWith(true, { ok: true }, undefined);
  });

  it.each([false, true])(
    "routes ambient explicit-owner events to global with wake=%s",
    async (wake) => {
      const request = createRequest(
        { text: "System owner notice.", wake },
        {
          session: { scope: "global" },
          agents: {
            ownership: "explicit",
            defaults: { systemAgent: { agentId: "main" } },
            entries: { main: {}, molty: {} },
          },
        },
      );

      await systemEvent(request.options);

      if (wake) {
        expect(mocks.captureTarget).toHaveBeenCalledExactlyOnceWith("main", "global", {
          assertCaptureCurrent: expect.any(Function),
        });
        expect(mocks.enqueueEvent).toHaveBeenCalledExactlyOnceWith(
          "System owner notice.",
          expect.objectContaining({ agentId: "main", sessionKey: "global", createIfMissing: true }),
        );
        expect(peekSystemEvents("agent:main:global")).toEqual([]);
      } else {
        expect(mocks.captureTarget).not.toHaveBeenCalled();
        expect(mocks.enqueueEvent).not.toHaveBeenCalled();
        expect(peekSystemEvents("agent:main:global")).toEqual(["System owner notice."]);
      }
      expect(peekSystemEvents("agent:main:main")).toEqual([]);
      expect(request.respond).toHaveBeenCalledExactlyOnceWith(true, { ok: true }, undefined);
    },
  );

  it("rejects immediate wakes for unconfigured agents", async () => {
    const request = createRequest({ text: "Wake.", sessionKey: "agent:bogus:main", wake: true });

    await systemEvent(request.options);

    expect(peekSystemEvents("agent:bogus:main")).toEqual([]);
    expect(mocks.captureTarget).not.toHaveBeenCalled();
    expect(mocks.enqueueEvent).not.toHaveBeenCalled();
    expect(request.respond).toHaveBeenCalledExactlyOnceWith(
      false,
      undefined,
      expect.objectContaining({ message: 'Unknown agent id "bogus"' }),
    );
  });

  it.each([undefined, 0, 1])(
    "rejects persisted missing or archived sessions (%s)",
    async (archivedAt) => {
      const sessionKey =
        archivedAt === undefined ? "agent:main:missing" : `agent:main:archived-${archivedAt}`;
      const request = createRequest({ text: "Wake.", sessionKey, wake: true });

      await systemEvent(request.options);

      expect(peekSystemEvents(sessionKey)).toEqual([]);
      expect(mocks.captureTarget).not.toHaveBeenCalled();
      expect(mocks.enqueueEvent).not.toHaveBeenCalled();
      expect(request.publishPresence).not.toHaveBeenCalled();
      expect(request.respond).toHaveBeenCalledExactlyOnceWith(
        false,
        undefined,
        expect.objectContaining({ message: `Unknown or archived session "${sessionKey}"` }),
      );
      const entry = loadSessionEntryReadOnly({ agentId: "main", sessionKey });
      if (archivedAt === undefined) {
        expect(entry).toBeUndefined();
      } else {
        expect(entry).toMatchObject({ sessionId: `session-archived-${archivedAt}`, archivedAt });
      }
    },
  );

  it("rejects wake requests mixed with node presence events before admission", async () => {
    const sessionKey = "agent:main:main";
    const request = createRequest({
      text: "Node: Operator Mac",
      deviceId: "device-1",
      sessionKey,
      wake: true,
    });

    await systemEvent(request.options);

    expect(peekSystemEvents(sessionKey)).toEqual([]);
    expect(mocks.captureTarget).not.toHaveBeenCalled();
    expect(mocks.enqueueEvent).not.toHaveBeenCalled();
    expect(request.publishPresence).not.toHaveBeenCalled();
    expect(request.respond).toHaveBeenCalledExactlyOnceWith(
      false,
      undefined,
      expect.objectContaining({ message: "wake is not supported for node presence events" }),
    );
  });

  it("passes explicit input activity clearing into system presence", async () => {
    const instanceId = `presence-clear-${randomUUID()}`;
    for (const activity of [
      { lastInputSeconds: 5 },
      {
        lastInputSeconds: SYSTEM_PRESENCE_LEGACY_CLEAR_LAST_INPUT_SECONDS,
        tags: [SYSTEM_PRESENCE_CLEAR_LAST_INPUT_TAG],
      },
    ]) {
      await systemEvent(
        createRequest({
          text: "Node: Operator Mac",
          instanceId,
          host: "Operator Mac",
          mode: "ui",
          ...activity,
        }).options,
      );
    }
    const entry = listSystemPresence().find((candidate) => candidate.instanceId === instanceId);
    expect(entry?.lastInputSeconds).toBeUndefined();
  });

  it.each([
    { kind: "macOS beacon", clientId: "openclaw-macos", text: "Node: Operator Mac", own: true },
    {
      kind: "explicit device",
      clientId: "openclaw-macos",
      text: "Node: Other Mac",
      explicit: true,
    },
    { kind: "ordinary event", clientId: "openclaw-macos", text: "Update complete" },
    { kind: "other client", clientId: "cli", text: "Node: Other Mac" },
    {
      kind: "device-less client",
      clientId: "openclaw-macos",
      text: "Node: Operator Mac",
      noDevice: true,
    },
  ] as const)("preserves the intended presence identity for $kind", async (scenario) => {
    const instanceId = `presence-device-${randomUUID()}`;
    const deviceId = `device-${randomUUID()}`;
    const explicitDeviceId = "explicit" in scenario ? `remote-${randomUUID()}` : undefined;
    const request = createRequest({ text: scenario.text, instanceId, deviceId: explicitDeviceId });
    request.options.client = {
      connect: {
        client: { id: scenario.clientId },
        ...("noDevice" in scenario ? {} : { device: { id: deviceId } }),
      },
    } as NonNullable<GatewayRequestHandlerOptions["client"]>;
    await systemEvent(request.options);

    const entry = expectDefined(
      listSystemPresence().find((candidate) => candidate.instanceId === instanceId),
      "system-event presence entry",
    );
    expect(entry.deviceId).toBe(explicitDeviceId ?? ("own" in scenario ? deviceId : undefined));
  });
});
