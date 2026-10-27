import { expectDefined } from "@openclaw/normalization-core/expect";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../../config/config.js";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import * as agentPreflight from "../../../gateway/agent-turn/agent-request-preflight.js";
import { createInternalAgentTurnFacade } from "../../../gateway/agent-turn/internal-facade.js";
import { WRITE_SCOPE } from "../../../gateway/method-scopes.js";
import { createGatewayMethodRegistry } from "../../../gateway/methods/registry.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandlers,
} from "../../../gateway/server-methods/types.js";
import {
  captureOperatorToolGatewayContinuationContext,
  dispatchGatewayMethodInProcess,
} from "../../../gateway/server-plugin-in-process-dispatch.js";
import { createContext as createGatewayContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { roleClient } from "../../../gateway/session-sharing.test-utils.js";
import {
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { trackAsyncWork } from "../../../shared/async-work-scope.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import {
  clearActiveEmbeddedRun,
  setActiveEmbeddedRun,
  type EmbeddedAgentQueueHandle,
} from "../../embedded-agent-runner/runs.js";
import { createEmbeddedRunHandle } from "../../embedded-agent-runner/runs.test-support.js";
import {
  expectDeliveryPath,
  mockCallArg,
  taskCompletionEvents,
} from "../../subagent-test-fixtures.test-helpers.js";
import { maybeSteerSubagentAnnounce } from "./subagent-announce-active-wake.js";
import { deliverSubagentAnnouncement } from "./subagent-announce-delivery.js";
import { sendSubagentAnnounceDirectly } from "./subagent-announce-direct-delivery.js";
import { runSubagentAnnounceDispatch } from "./subagent-announce-dispatch.js";
import {
  setSubagentAnnounceDeliveryDepsForTest,
  type SubagentAnnounceDeliveryTestDeps,
} from "./subagent-announce-overrides.test-support.js";

function createContext(handlers: GatewayRequestHandlers): GatewayRequestContext {
  const context = {
    trackExecution: trackAsyncWork,
    deps: {},
    getRuntimeConfig: () => ({}),
    getGatewayMethodRegistry: () => createRegistry(handlers),
    logGateway: {
      warn: vi.fn(),
      error: vi.fn(),
    },
    chatAbortControllers: new Map(),
    chatQueuedTurns: new Map(),
    dedupe: new Map(),
  } as unknown as GatewayRequestContext;
  context.createAgentTurnFacade = (principal) =>
    createInternalAgentTurnFacade({
      ...principal,
      getContext: () => context,
      getMethodRegistry: () => createRegistry(handlers),
    });
  return context;
}

function createRegistry(handlers: GatewayRequestHandlers) {
  return createGatewayMethodRegistry(
    Object.entries(handlers).map(([name, handler]) => ({
      name,
      handler,
      owner: { kind: "core" as const, area: "test" },
      scope: WRITE_SCOPE,
    })),
  );
}

describe("subagent announce Gateway instance dispatch", () => {
  it.each(["own", "foreign"] as const)(
    "delivers a public child completion with retained session scope only to an %s requester",
    async (owner) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const cfg = {
          session: { store: state.path("sessions.sqlite") },
          gateway: {
            roles: {
              default: "view",
              definitions: {
                view: {
                  agents: "*",
                  scopes: ["operator.sessions.write"],
                  sessions: { others: "write" },
                },
              },
            },
          },
        } satisfies OpenClawConfig;
        setRuntimeConfigSnapshot(cfg);
        const client = roleClient("view", "completion-owner");
        client.connect.scopes = ["operator.sessions.write"];
        const sessionKey = "agent:main:dashboard:completion-owner";
        const sessionId = "selected-parent";
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey, storePath: cfg.session.store },
          {
            sessionId,
            updatedAt: 1,
            createdActor: {
              type: "human",
              source: "profile",
              id:
                owner === "own"
                  ? expectDefined(client.authenticatedUserProfile, "requester profile").profileId
                  : "another-owner",
            },
          },
        );
        // mock-isolation: Stop after real Gateway admission; model execution is outside this contract.
        const consumed = vi
          .spyOn(agentPreflight, "prepareAgentRequestPreflight")
          .mockImplementation(async ({ client: principal, request, io }) => {
            expect(principal?.connect.scopes).toEqual(["operator.sessions.write"]);
            expect(request.expectedExistingSessionId).toBe(sessionId);
            io.emitAcceptance([
              true,
              { status: "ok", result: { payloads: [{ text: "Child reviewed." }] } },
              undefined,
            ]);
            return undefined;
          });
        onTestFinished(() => consumed.mockRestore());
        const context = createGatewayContext([], () => cfg);
        const resolveGatewayContext = () => context;
        context.resolveGatewayContext = resolveGatewayContext;
        const retained = expectDefined(
          await withPluginRuntimeGatewayRequestScope(
            { client, context, resolveGatewayContext, isWebchatConnect: () => false },
            () => captureOperatorToolGatewayContinuationContext(),
          ),
          "retained requester authority",
        );
        try {
          const result = await retained.run(() =>
            sendSubagentAnnounceDirectly({
              requesterSessionKey: "agent:main:subagent:gone-requester",
              requesterAgentId: "main",
              targetRequesterSessionKey: sessionKey,
              completionRequesterSessionId: "gone-requester-session",
              sourceSessionKey: "agent:main:subagent:completed-child",
              sourceTool: "subagent_announce",
              triggerMessage: "Review the completed child.",
              expectsCompletionMessage: true,
              requesterIsSubagent: false,
              directIdempotencyKey: "public-completion-session-scope",
              resolveGatewayContext,
            }),
          );
          if (owner === "own") {
            expect(result).toMatchObject({ delivered: true, path: "direct" });
            expect(consumed).toHaveBeenCalledOnce();
          } else {
            expect(result.delivered).toBe(false);
            expect(result.error).toContain("Session-scoped writes require your own session");
            expect(consumed).not.toHaveBeenCalled();
          }
          expect(retained.operatorAuthority?.scopes).toEqual(["operator.sessions.write"]);
        } finally {
          retained?.release();
        }
      });
    },
  );
  it("delivers through a lifecycle-fenced instance resolver scope", async () => {
    const context = createContext({
      agent: ({ respond }) => respond(true, { raw: true }),
    });
    const idempotencyKey = "scoped-subagent-announce";
    context.dedupe.set(`agent:${idempotencyKey}`, {
      ts: Date.now(),
      ok: true,
      payload: { runId: "scoped-announce-run", status: "ok", summary: "delivered" },
    });

    await expect(
      withPluginRuntimeGatewayContextResolver(
        () => context,
        () =>
          dispatchGatewayMethodInProcess(
            "agent",
            {
              message: "Process one completed child result.",
              idempotencyKey,
            },
            {
              expectFinal: true,
              forceSyntheticClient: true,
            },
          ),
      ),
    ).resolves.toEqual({
      runId: "scoped-announce-run",
      status: "ok",
      summary: "delivered",
    });
  });
  it("rejects a nested-wake owner retired after selection before either Gateway dispatches", async () => {
    const retiredAgent = vi.fn(({ respond }) => respond(true, { raw: true }));
    const retiredContext = createContext({ agent: retiredAgent });
    const replacementAgent = vi.fn(({ respond }) => respond(true, { raw: true }));
    const replacementContext = createContext({ agent: replacementAgent });
    const resolveGatewayContext = vi
      .fn<() => GatewayRequestContext | undefined>()
      .mockReturnValueOnce(retiredContext)
      .mockReturnValue(undefined);

    await withPluginRuntimeGatewayContextResolver(
      () => replacementContext,
      async () => {
        await expect(
          dispatchGatewayMethodInProcess(
            "agent",
            {
              message: "Continue after nested descendants settle.",
              idempotencyKey: "retired-nested-wake",
            },
            {
              forceSyntheticClient: true,
              resolveGatewayContext,
            },
          ),
        ).rejects.toThrow("current gateway instance binding");
      },
    );
    expect(resolveGatewayContext).toHaveBeenCalledTimes(2);
    expect(retiredAgent).not.toHaveBeenCalled();
    expect(replacementAgent).not.toHaveBeenCalled();
  });
});

describe("subagent announce active requester admission", () => {
  const requesterSessionKey = "agent:main:announce-requester";
  const sessionId = "announce-requester";
  const steerMessage = "Child task finished.";

  it("keeps the remaining wake budget after compaction and delivery-mode mismatch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    onTestFinished(() => {
      setSubagentAnnounceDeliveryDepsForTest();
      vi.useRealTimers();
    });
    const callGateway = vi.fn(async () => {
      throw new Error("Active requester completion must not dispatch another Gateway turn");
    });
    let attempt = 0;
    const queueEmbeddedAgentMessageWithOutcome = vi.fn<
      SubagentAnnounceDeliveryTestDeps["queueEmbeddedAgentMessageWithOutcome"]
    >((queuedSessionId) => {
      attempt += 1;
      if (attempt === 1) {
        vi.setSystemTime(118_000);
        return {
          queued: false,
          sessionId: queuedSessionId,
          reason: "compacting",
          gatewayHealth: "live",
        };
      }
      if (attempt === 2) {
        vi.setSystemTime(119_500);
        return {
          queued: false,
          sessionId: queuedSessionId,
          reason: "source_reply_delivery_mode_mismatch",
          gatewayHealth: "live",
        };
      }
      return {
        queued: true,
        sessionId: queuedSessionId,
        target: "embedded_run",
        gatewayHealth: "live",
      };
    });
    const budgetRequesterSessionKey = "agent:main:discord:dm:U123";
    const origin = { channel: "discord", to: "dm:U123", accountId: "acct-1" };
    setSubagentAnnounceDeliveryDepsForTest({
      callGateway,
      getRuntimeConfig: () => ({}),
      getRequesterSessionActivity: () => ({ sessionId, isActive: true }),
      loadRequesterSessionEntry: () => ({
        cfg: {},
        canonicalKey: budgetRequesterSessionKey,
        agentId: "main",
        entry: { sessionId, updatedAt: 1 },
      }),
      queueEmbeddedAgentMessageWithOutcome,
    });
    const delivery = deliverSubagentAnnouncement({
      requesterSessionKey: budgetRequesterSessionKey,
      targetRequesterSessionKey: budgetRequesterSessionKey,
      triggerMessage: "child done",
      requesterSessionOrigin: origin,
      completionDirectOrigin: origin,
      directOrigin: origin,
      requesterIsSubagent: false,
      expectsCompletionMessage: true,
      bestEffortDeliver: true,
      directIdempotencyKey: "announce-active-wake-budget",
      sourceRunId: "child-run",
      sourceTool: "subagent_announce",
      internalEvents: taskCompletionEvents({ childSessionId: "child-session-id" }),
    });
    await vi.runAllTimersAsync();

    expectDeliveryPath(await delivery, "steered");
    expect(queueEmbeddedAgentMessageWithOutcome).toHaveBeenCalledTimes(3);
    const retryOptions = mockCallArg(queueEmbeddedAgentMessageWithOutcome, 2, 2);
    expect(retryOptions.deliveryTimeoutMs).toBe(500);
    expect(retryOptions.sourceReplyDeliveryMode).toBeUndefined();
    expect(retryOptions.waitForTranscriptCommit).toBe(true);
    expect(callGateway).not.toHaveBeenCalled();
  });

  async function dispatchToRequester(
    handle: EmbeddedAgentQueueHandle,
    guards: {
      isSourceSessionAdmissionAllowed?: () => boolean;
      isSourceSessionEffectsAllowed?: () => boolean;
    },
  ) {
    const direct = vi.fn(async () => ({ delivered: true, path: "direct" as const }));
    setSubagentAnnounceDeliveryDepsForTest({
      getRuntimeConfig: () => ({}),
      getRequesterSessionActivity: () => ({ sessionId, isActive: true }),
      loadRequesterSessionEntry: () => ({
        cfg: {},
        canonicalKey: requesterSessionKey,
        agentId: "main",
        entry: { sessionId, updatedAt: 1 },
      }),
    });
    try {
      setActiveEmbeddedRun(sessionId, handle, requesterSessionKey);
      const result = await runSubagentAnnounceDispatch({
        expectsCompletionMessage: false,
        steer: () => maybeSteerSubagentAnnounce({ requesterSessionKey, steerMessage, ...guards }),
        direct,
      });
      return { result, direct };
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, requesterSessionKey);
      setSubagentAnnounceDeliveryDepsForTest();
    }
  }

  it.each([
    { name: "refuses source admission revoked during preparation", revoke: "before-injection" },
    {
      name: "keeps accepted delivery when source admission later closes",
      revoke: "after-injection",
    },
    {
      name: "retains the source effects fence after acceptance",
      revoke: "effects-after-injection",
    },
  ] as const)("$name", async ({ revoke }) => {
    const reachedBoundary = createDeferredCore();
    const continueDelivery = createDeferredCore();
    const injected: string[] = [];
    let admissionAllowed = true;
    let effectsAllowed = true;
    const handle = createEmbeddedRunHandle({ supportsTranscriptCommitWait: true });
    handle.messageInjectionV2 = {
      version: 2,
      isAvailable: () => true,
      queueMessage: async (text, _options, assertCurrent) => {
        if (revoke === "before-injection") {
          reachedBoundary.resolve();
          await continueDelivery.promise;
        }
        assertCurrent();
        injected.push(text);
        if (revoke !== "before-injection") {
          reachedBoundary.resolve();
          await continueDelivery.promise;
        }
      },
    };
    const delivery = dispatchToRequester(handle, {
      isSourceSessionAdmissionAllowed: () => admissionAllowed,
      isSourceSessionEffectsAllowed: () => effectsAllowed,
    });
    try {
      await Promise.race([
        reachedBoundary.promise,
        delivery.then(() => {
          throw new Error("Announcement settled before reaching V2 injection");
        }),
      ]);
      expect(injected).toEqual(revoke === "before-injection" ? [] : [steerMessage]);
      if (revoke === "effects-after-injection") {
        effectsAllowed = false;
      } else {
        admissionAllowed = false;
      }
      continueDelivery.resolve();
      const { result, direct } = await delivery;
      expect(injected).toEqual(revoke === "before-injection" ? [] : [steerMessage]);
      expect(direct).not.toHaveBeenCalled();
      expect(result).toMatchObject(
        revoke === "after-injection"
          ? { delivered: true, path: "steered" }
          : { delivered: false, path: "none", reason: "source_owner_changed", terminal: true },
      );
    } finally {
      continueDelivery.resolve();
      await delivery;
    }
  });

  it.each([false, true])(
    "routes announcements to a legacy requester with source admission guard=%s",
    async (guarded) => {
      const injected: string[] = [];
      const handle = createEmbeddedRunHandle({
        supportsTranscriptCommitWait: true,
        queueMessage: async (text) => {
          injected.push(text);
        },
      });
      const { result, direct } = await dispatchToRequester(
        handle,
        guarded ? { isSourceSessionAdmissionAllowed: () => true } : {},
      );

      expect(injected).toEqual(guarded ? [] : [steerMessage]);
      expect(direct).toHaveBeenCalledTimes(guarded ? 1 : 0);
      expect(result).toMatchObject({ delivered: true, path: guarded ? "direct" : "steered" });
    },
  );
});
