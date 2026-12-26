import { EventEmitter } from "node:events";
import "../../../test-utils/prepare-compiled-subprocesses.js";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveStateDir } from "../../../config/paths.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import type { GatewayRequestOptions } from "../../server-methods/types.js";
import type { SessionRowProjection } from "../../session-row-projection.js";
import { dispatchProfile } from "../client-fixtures.test-support.js";
import { createRequestGate } from "./authenticated-request-dispatch.fixtures.test-support.js";

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.doUnmock("./authenticated-request-dispatch.server-methods.runtime.js");
  vi.doUnmock("./request-start.js");
  vi.doUnmock("../../session-sharing.js");
  vi.doUnmock("../../session-sharing-authorization-async.js");
  vi.doUnmock("../../session-sharing-target-input.js");
  vi.doUnmock("../../server-methods/gateway-personal-caller.js");
  vi.resetModules();
});

function mockDispatchStage(
  stage: string,
  hold: () => Promise<void>,
  handler: (options: GatewayRequestOptions) => Promise<void>,
) {
  // mock-isolation: Hold dispatch entry so the test can revoke authority before the handler runs.
  vi.doMock("./authenticated-request-dispatch.server-methods.runtime.js", async () => {
    if (stage === "lazy import") {
      await hold();
    }
    const { handleGatewayRequest } =
      stage === "profile authorization"
        ? await vi.importActual<typeof import("../../server-methods.js")>("../../server-methods.js")
        : { handleGatewayRequest: handler };
    return { handleGatewayRequest };
  });
  if (stage === "start scheduler") {
    vi.doMock("./request-start.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./request-start.js")>()),
      scheduleGatewayRequestStart: hold,
    }));
  }
}

describe("authenticated request completion", { concurrent: false }, () => {
  it("holds reconnect capacity through handler settlement (throw)", async () => {
    const held = createDeferredCore();
    const full = createDeferredCore();
    const starts: string[] = [];
    // mock-isolation: Control handler settlement to measure reconnect capacity ownership.
    vi.doMock("./authenticated-request-dispatch.server-methods.runtime.js", () => ({
      handleGatewayRequest: async ({ req, respond }: GatewayRequestOptions) => {
        starts.push(req.id);
        respond(true);
        if (starts.length === 4) {
          void nextTurn().then(full.resolve);
        }
        await held.promise;
        throw new Error("synthetic preparation failure");
      },
    }));
    const { createDispatchTestHarness, createOperatorWsClient, requestFrame } =
      await import("./authenticated-request-dispatch.test-support.js");
    const harness = createDispatchTestHarness();
    const client = createOperatorWsClient();
    const calls = Array.from({ length: 8 }, (_, index) =>
      harness.dispatcher.dispatch(
        requestFrame(String(index), "sessions.subscribe", { limit: 100 }),
        client,
      ),
    );
    try {
      await full.promise;
      expect(starts).toEqual(["0", "1", "2", "3"]);
    } finally {
      held.resolve();
      await Promise.all(calls);
    }
    expect(starts).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
  });

  it("answers a never-published projection with a startup refusal the client retries", async () => {
    const { sessionProjectionNotReady } = await import("../../session-projection-work.js");
    // mock-isolation: The handler fails as a cold session projection read does.
    vi.doMock("./authenticated-request-dispatch.server-methods.runtime.js", () => ({
      handleGatewayRequest: async () => {
        throw sessionProjectionNotReady();
      },
    }));
    const { isRetryableGatewayStartupUnavailableError } =
      await import("../../../../packages/gateway-protocol/src/startup-unavailable.js");
    const { createDispatchTestHarness, createOperatorWsClient, requestFrame } =
      await import("./authenticated-request-dispatch.test-support.js");
    const harness = createDispatchTestHarness();
    await harness.dispatcher.dispatch(
      requestFrame("cold", "sessions.list"),
      createOperatorWsClient(),
    );
    const { error } = await harness.awaitResponseFrame("cold");
    expect(isRetryableGatewayStartupUnavailableError(error)).toBe(true);
    expect(error?.details).toMatchObject({ method: "sessions.list" });
  });

  it("answers a full worker queue retryably without worker internals", async () => {
    const { WorkerTaskError } = await import("../../../infra/worker-task-pool.js");
    // mock-isolation: The handler fails as a request refused by a full worker queue does.
    vi.doMock("./authenticated-request-dispatch.server-methods.runtime.js", () => ({
      handleGatewayRequest: async () => {
        throw new WorkerTaskError("worker task capacity reached [task=t pool]", "overloaded");
      },
    }));
    const { createDispatchTestHarness, createOperatorWsClient, requestFrame } =
      await import("./authenticated-request-dispatch.test-support.js");
    const harness = createDispatchTestHarness();
    await harness.dispatcher.dispatch(
      requestFrame("busy", "sessions.create"),
      createOperatorWsClient(),
    );
    const { error } = await harness.awaitResponseFrame("busy");
    expect(error).toMatchObject({
      code: "UNAVAILABLE",
      retryable: true,
      details: { method: "sessions.create" },
    });
    expect(error?.message).not.toContain("worker task");
  });

  it.each([true, false])(
    "answers a GitHub read refused before its handler with retryable %s",
    async (retryable) => {
      const { SessionMutationFactsUnavailableError } =
        await import("../../session-sharing-incognito.js");
      const { SessionSharingAuthorityUnknownError } =
        await import("../../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js");
      // mock-isolation: Session authorization fails before the GitHub handler starts.
      vi.doMock("./authenticated-request-dispatch.server-methods.runtime.js", () => ({
        handleGatewayRequest: async () => {
          throw new SessionMutationFactsUnavailableError(
            retryable ? undefined : { cause: new SessionSharingAuthorityUnknownError() },
          );
        },
      }));
      const { createDispatchTestHarness, createOperatorWsClient, requestFrame } =
        await import("./authenticated-request-dispatch.test-support.js");
      const harness = createDispatchTestHarness();
      await harness.dispatcher.dispatch(
        requestFrame("facts", "sessions.github.options", { sessionKey: "agent:main:main" }),
        createOperatorWsClient(),
      );
      const { error } = await harness.awaitResponseFrame("facts");
      expect(error).toMatchObject({ code: "UNAVAILABLE", retryable });
    },
  );

  it("frees preparation starts held on a never-published projection at the cold deadline", async () => {
    let now = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { listProjectedSessions } = await import("../../session-utils-list.js");
    const entered = createDeferredCore();
    let reads = 0;
    const projection = {
      withSelectionPreparation: (run: () => Promise<unknown>) => run(),
      prepareSelection: () => {
        if (++reads === 4) {
          entered.resolve();
        }
        return new Promise<never>(() => {});
      },
      needsSelectionPreparation: () => true,
      membershipPublished: false,
      dirtyRowCount: 0,
      materializedCount: 0,
    } as unknown as SessionRowProjection;
    // mock-isolation: Snapshot subscriptions read the never-publishing projection.
    vi.doMock("./authenticated-request-dispatch.server-methods.runtime.js", () => ({
      handleGatewayRequest: async ({ req, respond }: GatewayRequestOptions) => {
        if (req.method === "sessions.subscribe") {
          await listProjectedSessions({ projection, opts: {} });
        }
        respond(true);
      },
    }));
    const { isRetryableGatewayStartupUnavailableError } =
      await import("../../../../packages/gateway-protocol/src/startup-unavailable.js");
    const { createDispatchTestHarness, createOperatorWsClient, requestFrame } =
      await import("./authenticated-request-dispatch.test-support.js");
    const harness = createDispatchTestHarness();
    const client = createOperatorWsClient();
    const heldIds = ["held-0", "held-1", "held-2", "held-3"];
    try {
      for (const id of heldIds) {
        void harness.dispatcher.dispatch(
          requestFrame(id, "sessions.subscribe", { limit: 100 }),
          client,
        );
      }
      void harness.dispatcher.dispatch(requestFrame("catalog", "models.list"), client);
      const held = Promise.all(heldIds.map((id) => harness.awaitResponseFrame(id)));
      const catalog = harness.awaitResponseFrame("catalog");
      await entered.promise;
      now += 10_000;
      await vi.advanceTimersByTimeAsync(10_000);
      now += 30_000;
      await vi.advanceTimersByTimeAsync(30_000);
      const next = await catalog;
      expect(next.error).toBeUndefined();
      expect(next.ok).toBe(true);
      for (const { error } of await held) {
        expect(isRetryableGatewayStartupUnavailableError(error)).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.for(["lazy import", "start scheduler"] as const)(
    "rejects access revoked during %s before entering the handler",
    async (stage, { signal }) => {
      const gate = createRequestGate(signal);
      const grant = new AbortController();
      const handleGatewayRequest = vi.fn(async () => {});
      mockDispatchStage(stage, gate.wait, handleGatewayRequest);
      const { createDispatchTestHarness, createOperatorWsClient, requestFrame } =
        await import("./authenticated-request-dispatch.test-support.js");
      const harness = createDispatchTestHarness();
      const client = createOperatorWsClient({ socket: new EventEmitter() });
      client.internal = {
        operatorAccessAuthority: {
          signal: grant.signal,
          assertCurrent: () => grant.signal.throwIfAborted(),
        },
      };
      const dispatch = harness.dispatcher.dispatch(
        requestFrame("revoked", "test.lifetime"),
        client,
      );
      await gate.during(dispatch, () => {
        grant.abort(new Error("Access ended"));
      });
      expect(handleGatewayRequest).not.toHaveBeenCalled();
      expect([...harness.clients.authorityClients]).toEqual([]);
    },
  );

  it.for([
    "lazy import",
    "start scheduler",
    "profile authorization",
    "handler after response",
  ] as const)(
    "joins %s before its caller can restore state selection",
    async (stage, { signal }) => {
      const gate = createRequestGate(signal);
      const finished = createDeferredCore();
      const initialRoot = path.join(os.tmpdir(), "dispatch-lifetime", "fixture");
      const restoredRoot = path.join(os.tmpdir(), "dispatch-lifetime", "restored");
      const selection = { OPENCLAW_STATE_DIR: initialRoot };
      let selectedRoot: string | undefined;
      let dispatched = false;
      const handleGatewayRequest = async (options: GatewayRequestOptions) => {
        try {
          options.respond(true, { accepted: true });
          if (stage === "handler after response") {
            await gate.wait();
          }
          selectedRoot = resolveStateDir(selection);
        } finally {
          finished.resolve();
        }
      };
      mockDispatchStage(stage, gate.wait, handleGatewayRequest);
      if (stage === "profile authorization") {
        vi.doMock("../../session-sharing.js", async () => {
          const { SessionMutationAuthorizationChangedError } =
            await import("../../session-mutation-authorization-error.js");
          return {
            SessionMutationAuthorizationChangedError,
            resolveSessionMutationAuthorization: () => ({ error: null }),
          };
        });
        // mock-isolation: This admin auxiliary request has no session target or sharing storage.
        vi.doMock("../../session-sharing-authorization-async.js", () => ({
          resolveSessionMutationAuthorizationAsync: async () => ({ error: null }),
        }));
        vi.doMock("../../session-sharing-target-input.js", () => ({
          resolveDirectIncognitoTargets: () => [],
          resolveDirectSessionTargets: () => [],
        }));
        vi.doMock("../../server-methods/gateway-personal-caller.js", () => ({
          isSyntheticGatewayCaller: () => false,
        }));
      }
      const { createDispatchTestHarness, createOperatorWsClient, requestFrame } =
        await import("./authenticated-request-dispatch.test-support.js");
      const harness = createDispatchTestHarness({
        extraHandlers: { "test.lifetime": handleGatewayRequest },
        buildRequestContext: () => ({ getRuntimeConfig: () => ({}) }),
      });
      const client = createOperatorWsClient({ socket: new EventEmitter() });
      if (stage === "profile authorization") {
        client.authenticatedGitHubIdentitySync = async () => {
          await gate.wait();
          client.authenticatedUserProfile = dispatchProfile("lifetime-profile", {
            displayName: "Lifetime fixture",
            avatarRevision: "lifetime-avatar",
          });
          return { profileId: "lifetime-profile", updatedAt: 1 };
        };
      }
      const dispatch = harness.dispatcher
        .dispatch(requestFrame("held", "test.lifetime"), client)
        .then(() => {
          dispatched = true;
          selection.OPENCLAW_STATE_DIR = restoredRoot;
        });
      await gate.during(
        dispatch,
        async () => {
          await nextTurn();
          expect.soft(dispatched, `${stage} is still executing`).toBe(false);
          expect([...harness.clients.authorityClients]).toEqual([client]);
        },
        Promise.all([finished.promise, dispatch]),
      );
      expect(selectedRoot).toBe(initialRoot);
      expect(dispatched).toBe(true);
      expect([...harness.clients.authorityClients]).toEqual([]);
    },
  );
});
