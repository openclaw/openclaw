import { EventEmitter } from "node:events";
import "../../../test-utils/prepare-compiled-subprocesses.js";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveStateDir } from "../../../config/paths.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import type { GatewayRequestOptions } from "../../server-methods/types.js";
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
  it("starts unrelated requests while earlier preparations never settle", async () => {
    const held = createDeferredCore();
    // mock-isolation: Hold handler preparation indefinitely, as a projection-blocked read does.
    vi.doMock("./authenticated-request-dispatch.server-methods.runtime.js", () => ({
      handleGatewayRequest: async ({ req, respond }: GatewayRequestOptions) => {
        if (req.id.startsWith("held")) {
          await held.promise;
        }
        respond(true);
      },
    }));
    const { createDispatchTestHarness, createOperatorWsClient, requestFrame } =
      await import("./authenticated-request-dispatch.test-support.js");
    const harness = createDispatchTestHarness();
    const client = createOperatorWsClient();
    const blocked = [
      requestFrame("held-0", "sessions.subscribe", { limit: 100 }),
      requestFrame("held-1", "models.list"),
      requestFrame("held-2", "sessions.messages.subscribe", { key: "main", initialHistory: {} }),
      requestFrame("held-3", "sessions.messages.subscribe", { key: "a", includeApprovals: true }),
      requestFrame("held-4", "sessions.subscribe", { limit: 100 }),
    ].map((frame) => harness.dispatcher.dispatch(frame, client));
    const later = [
      requestFrame("catalog", "models.list"),
      requestFrame("unsubscribe", "sessions.messages.unsubscribe", { key: "main" }),
      requestFrame("send", "chat.send"),
    ].map((frame) => harness.dispatcher.dispatch(frame, client));
    try {
      const responses = Promise.all(
        ["catalog", "unsubscribe", "send"].map((id) => harness.awaitResponseFrame(id)),
      );
      // Prompt starts, not the old 30-second start timeout or a test timeout.
      await expect(
        racePromiseWithAbortSignal(responses, AbortSignal.timeout(2_000)),
      ).resolves.toMatchObject([{ ok: true }, { ok: true }, { ok: true }]);
    } finally {
      held.resolve();
      await Promise.all([...blocked, ...later]);
    }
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
      // Exercise late path selection without opening a store or changing process selectors.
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
        // This admin auxiliary request has no session target or personal-caller policy.
        // Keep the real router/profile fence without loading those unrelated runtimes.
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
