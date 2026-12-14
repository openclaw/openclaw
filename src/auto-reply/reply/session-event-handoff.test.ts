import "../../test-utils/prepare-compiled-subprocesses.js";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it as baseIt, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { withAgentDeletion } from "../../agents/agent-lifecycle-registry.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import {
  commitReplySessionInitialization,
  loadReplySessionInitializationSnapshot,
} from "../../config/sessions/session-accessor.reset.js";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import * as sessionReplacement from "../../config/sessions/session-accessor.sqlite-replacement-worker.js";
import * as sessionEntryRead from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_OCCURRENCE } from "../../cron/scheduled-occurrence.test-support.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunContext,
} from "../../infra/agent-run-registry.js";
import { GatewayOperatorAccessUnavailableError } from "../../infra/operator-authority-error.js";
import { bindOutboundSessionEntry } from "../../infra/outbound/outbound-session.js";
import {
  registerSessionBindingAdapter,
  unregisterSessionBindingAdapter,
  type SessionBindingRecord,
} from "../../infra/outbound/session-binding-service.js";
import {
  enqueueRequiredSystemEventEntry,
  isSystemEventTurnOwned,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../../infra/system-events.js";
import * as gatewayWork from "../../process/gateway-work-admission.js";
import { persistUserTurnTranscript } from "../../sessions/user-turn-transcript.persistence.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { sessionDeliveryOrigin, sessionDeliveryRoute } from "../../utils/delivery-context.read.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { buildSessionEventContext } from "./session-event-context.js";
import {
  assertSessionEventTargetCurrent as assertTargetCurrent,
  combineSessionEventTargetsForHost,
  captureSessionEventTargetForHost as captureTarget,
  enqueueSessionEventForHost as enqueueEvent,
} from "./session-event-handoff.js";
import { prepareSessionEventTargetForHost as prepareTarget } from "./session-event-target.js";
import { drainFormattedSystemEvents } from "./session-system-events.js";
const dispatch = vi.hoisted(() =>
  vi.fn<typeof import("../dispatch.js").dispatchInboundMessageWithRoutedChannelDispatcher>(() => {
    throw new Error("Unexpected reply dispatch for a retired event target");
  }),
);
// mock-isolation: Reject unexpected reply execution; retired-target cases stop before admission.
vi.mock("../dispatch.js", () => ({
  dispatchInboundMessageWithRoutedChannelDispatcher: dispatch,
}));

const continuation = vi.spyOn(gatewayWork, "runWithGatewayDetachedWorkContinuation");
const sessionKey = "agent:main:event-origin";
const eventScope = { agentId: "main", sessionKey };
const route = {
  channel: "telegram",
  to: "-100001",
  accountId: "event-account",
  threadId: "42",
};

function joinContinuations() {
  return Promise.allSettled(
    continuation.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
  );
}

type ReadOwner = sessionEntryRead.SessionEntryReadWorkerOwner;
function interceptReadOwner(intercept: (owner: ReadOwner) => ReadOwner | Promise<ReadOwner>) {
  const original = sessionEntryRead.withSessionEntryReadOnlyInWorker;
  return vi
    .spyOn(sessionEntryRead, "withSessionEntryReadOnlyInWorker")
    .mockImplementation((input, assertCurrent, consume, prepare) =>
      original(
        input,
        assertCurrent,
        (read, owner) => {
          const next = intercept(owner);
          return next instanceof Promise
            ? next.then((value) => consume(read, value))
            : consume(read, next);
        },
        prepare,
      ),
    );
}

async function expectStopped(
  receipt: ReturnType<typeof enqueueEvent>,
  status: "failed" | "cancelled",
  error?: string,
) {
  await expect(receipt.settled).resolves.toMatchObject({
    status,
    executionStarted: false,
    delivered: false,
    ...(error ? { error: expect.stringContaining(error) } : {}),
  });
}

function enqueueCompletion(
  expectedTarget: Parameters<typeof enqueueEvent>[1]["expectedTarget"],
  options: Omit<
    Parameters<typeof enqueueEvent>[1],
    "agentId" | "sessionKey" | "source" | "expectedTarget"
  > = {},
) {
  return enqueueEvent("Process completed", {
    ...eventScope,
    source: "exec",
    expectedTarget,
    ...options,
  });
}

async function withTargetFixture(
  run: (fixture: OpenClawTestState & { storePath: string }) => Promise<void>,
  options: { empty?: boolean; native?: boolean; allowDispatch?: boolean } = {},
) {
  await withOpenClawTestState(
    {
      label: "session-event-target",
      ...(options.native ? { env: { OPENCLAW_TEST_FAST: "0" } } : {}),
    },
    async (state) => {
      setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
      openOpenClawStateDatabase({ env: state.env });
      if (!options.empty) {
        const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
        writeSessionEntry(database, sessionKey, {
          sessionId: "original-session",
          lifecycleRevision: "original-revision",
          updatedAt: 1,
          delivery: normalizeSessionDeliveryState({ context: route }),
          permissionMode: "full",
        });
      }
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main", env: state.env });
      try {
        await run({ ...state, storePath });
        if (!options.allowDispatch) {
          expect(dispatch).not.toHaveBeenCalled();
        }
      } finally {
        resetSystemEventsForTest();
        gatewayWork.resetGatewayWorkAdmission();
        await joinContinuations();
        expect(gatewayWork.getActiveGatewayRootWorkCount()).toBe(0);
      }
    },
  );
}

type TargetFixture = OpenClawTestState & { storePath: string };
const it = baseIt.extend<{
  state: TargetFixture;
  nativeState: TargetFixture;
  receiptState: TargetFixture;
  coldState: TargetFixture;
  emptyState: TargetFixture;
}>({
  state: async ({ task: _task }, use) => withTargetFixture(use),
  nativeState: async ({ task: _task }, use) => withTargetFixture(use, { native: true }),
  receiptState: async ({ task: _task }, use) =>
    withTargetFixture(use, { native: true, allowDispatch: true }),
  coldState: async ({ task: _task }, use) => withTargetFixture(use, { empty: true, native: true }),
  emptyState: async ({ task: _task }, use) => withTargetFixture(use, { empty: true }),
});

beforeEach(() => {
  continuation.mockClear();
  dispatch.mockClear();
  resetSystemEventsForTest();
  gatewayWork.resetGatewayWorkAdmission();
});

afterAll(() => {
  continuation.mockRestore();
});

describe("session event target custody", () => {
  it("carries the persisted native conversation ID into a completion turn", async ({
    nativeState: { env },
  }) => {
    const nativeChannelId = "123456789012345678";
    const deliveryContext = { channel: "discord", to: `channel:${nativeChannelId}` };
    const database = openOpenClawAgentDatabase({ agentId: "main", env });
    writeSessionEntry(database, sessionKey, {
      sessionId: "original-session",
      lifecycleRevision: "original-revision",
      updatedAt: 1,
      delivery: normalizeSessionDeliveryState({
        context: deliveryContext,
        origin: { provider: "discord", nativeChannelId },
      }),
    });

    const target = await captureTarget("main", sessionKey, { env });
    const ctx = buildSessionEventContext({
      cfg: {},
      ...eventScope,
      text: "Process completed",
      options: { source: "exec" },
      occurrenceId: "native-conversation",
      deliveryContext: target.deliveryContext,
      target,
      assertCurrent() {},
    });

    expect(ctx.ChatId).toBe(nativeChannelId);
    expect(ctx.OriginatingTo).toBe(deliveryContext.to);
  });

  it.for([
    {
      channel: "discord",
      peerId: "222222222222222222",
      to: "user:222222222222222222",
      oldNativeId: "123456789012345678",
      verifiedId: "987654321098765432",
    },
    {
      channel: "slack",
      peerId: "team:T01234567:user:U98765432",
      to: "team:T01234567:user:U98765432",
      oldNativeId: "D01234567",
      verifiedId: "D98765432",
    },
  ] as const)(
    "requires inbound evidence for a rebound $channel DM",
    async ({ channel, peerId, to, oldNativeId, verifiedId }, { nativeState: { env } }) => {
      const sharedSessionKey = "agent:main:main";
      const deliveryContext = { channel, accountId: "default", to };
      const database = openOpenClawAgentDatabase({ agentId: "main", env });
      const writeOrigin = (nativeChannelId: string, observed: boolean) =>
        writeSessionEntry(
          database,
          sharedSessionKey,
          {
            sessionId: "shared-dm-session",
            chatType: "direct",
            updatedAt: observed ? 2 : 1,
            delivery: normalizeSessionDeliveryState({
              context: deliveryContext,
              origin: {
                provider: channel,
                accountId: "default",
                chatType: "direct",
                from: `${channel}:${peerId}`,
                to: deliveryContext.to,
                nativeChannelId,
              },
            }),
          },
          observed ? { routeContext: { peerId } } : {},
        );
      writeOrigin(oldNativeId, false);
      const unverified = await captureTarget("main", sharedSessionKey, { env });
      expect(unverified.deliveryContext).toMatchObject(deliveryContext);
      expect(unverified.settings?.nativeChannelId).toBeUndefined();

      writeOrigin(verifiedId, true);
      const verified = await captureTarget("main", sharedSessionKey, { env });
      expect(verified.deliveryContext).toMatchObject(deliveryContext);
      expect(verified.settings?.nativeChannelId).toBe(verifiedId);
    },
  );

  it.for([
    {
      channel: "slack",
      to: "team:T01234567:channel:C01234567",
      peerId: "team:T01234567:channel:C01234567",
      chatType: "channel",
      threadId: undefined,
    },
    {
      channel: "telegram",
      to: "telegram:-1001234567890:topic:42",
      peerId: "-1001234567890:topic:42",
      chatType: "group",
      threadId: 42,
    },
  ] as const)(
    "does not expose a saved $channel routing peer as ChatId",
    async ({ channel, to, peerId, chatType, threadId }, { nativeState: { env } }) => {
      const deliveryContext = { channel, to, accountId: "default", threadId };
      const database = openOpenClawAgentDatabase({ agentId: "main", env });
      writeSessionEntry(database, sessionKey, {
        sessionId: "legacy-channel-session",
        chatType,
        updatedAt: 1,
        delivery: normalizeSessionDeliveryState({
          context: deliveryContext,
          origin: { provider: channel, chatType, nativeChannelId: peerId, threadId },
        }),
      });
      const target = await captureTarget("main", sessionKey, { env });
      const ctx = buildSessionEventContext({
        cfg: {},
        ...eventScope,
        text: "Process completed",
        options: { source: "exec" },
        occurrenceId: "legacy-routing-peer",
        deliveryContext: target.deliveryContext,
        target,
        assertCurrent() {},
      });
      expect(ctx.OriginatingTo).toBe(to);
      expect(ctx.ChatId).toBeUndefined();
      expect(ctx.MessageThreadId).toBe(threadId);
    },
  );

  it.for([
    { channel: "discord", recipient: "111111111111111111", chatType: "direct" },
    { channel: "discord", recipient: "222222222222222222", chatType: "direct" },
    { channel: "slack", recipient: "team:T01234567:user:U01234567", chatType: "direct" },
    { channel: "slack", recipient: "team:T01234567:channel:C01234567", chatType: "channel" },
    { channel: "telegram", recipient: "-1001234567890:topic:42", chatType: "group" },
    {
      channel: "slack",
      recipient: "team:T01234567:user:U01234567",
      chatType: "direct",
      previousPeer: "team:T01234567:user:U01234567",
      previousNativePeer: "team:T01234567:user:U01234567",
    },
    {
      channel: "slack",
      recipient: "team:T76543210:user:U01234567",
      chatType: "direct",
      previousPeer: "team:T01234567:user:U01234567",
      previousNativePeer: "U01234567",
      changedWorkspace: true,
    },
    {
      channel: "slack",
      recipient: "team:T76543210:user:U01234567",
      chatType: "direct",
      changedWorkspace: true,
    },
  ] as const)(
    "binds a completion to its native conversation: %j",
    async (testCase, { nativeState: { env, storePath } }) => {
      const { channel, recipient, chatType } = testCase;
      const sharedKey = "agent:main:main";
      const firstPeer = channel === "discord" ? "111111111111111111" : "U01234567";
      const nativeChannelId = channel === "discord" ? "123456789012345678" : "D01234567";
      const to =
        channel === "discord"
          ? `user:${recipient}`
          : channel === "telegram"
            ? `telegram:${recipient}`
            : recipient;
      const previousTo =
        channel === "slack" ? "team:T01234567:user:U01234567" : `user:${firstPeer}`;
      const expectedNativeId =
        channel === "telegram"
          ? "-1001234567890"
          : "changedWorkspace" in testCase
            ? undefined
            : chatType === "channel"
              ? "C01234567"
              : channel === "slack" || recipient === firstPeer
                ? nativeChannelId
                : undefined;
      const database = openOpenClawAgentDatabase({ agentId: "main", env });
      writeSessionEntry(
        database,
        sharedKey,
        {
          sessionId: "shared-dm-session",
          updatedAt: 1,
          delivery: normalizeSessionDeliveryState({
            context: { channel, to: previousTo, accountId: "default" },
            origin: {
              provider: channel,
              chatType: "direct",
              from: `${channel}:${"previousPeer" in testCase ? testCase.previousPeer : firstPeer}`,
              to: previousTo,
              nativeDirectUserId:
                "previousNativePeer" in testCase
                  ? testCase.previousNativePeer
                  : channel === "discord"
                    ? firstPeer
                    : undefined,
              nativeChannelId: chatType === "direct" ? nativeChannelId : undefined,
              accountId: "default",
            },
          }),
        },
        channel === "discord" || channel === "slack"
          ? { routeContext: { peerId: channel === "slack" ? previousTo : firstPeer } }
          : {},
      );
      await bindOutboundSessionEntry({
        cfg: { session: { store: storePath, dmScope: "main" } },
        channel,
        accountId: "default",
        route: {
          sessionKey: sharedKey,
          baseSessionKey: sharedKey,
          peer: { kind: chatType, id: recipient },
          chatType,
          from: `${channel}:${recipient}`,
          to,
          ...(channel === "telegram" ? { nativeChannelId: "-1001234567890", threadId: 42 } : {}),
          ...(channel === "slack"
            ? chatType === "direct"
              ? { nativeDirectUserId: firstPeer }
              : { nativeChannelId: "C01234567" }
            : {}),
        },
      });
      const entry = loadSessionEntry({ agentId: "main", sessionKey: sharedKey, env });
      const target = await captureTarget("main", sharedKey, { env });
      const ctx = buildSessionEventContext({
        cfg: {},
        agentId: "main",
        sessionKey: sharedKey,
        text: "Process completed",
        options: { source: "exec" },
        occurrenceId: "shared-dm-completion",
        deliveryContext: target.deliveryContext,
        target,
        assertCurrent() {},
      });
      expect(sessionDeliveryRoute(entry)?.target?.to).toBe(to);
      expect(sessionDeliveryOrigin(entry)?.nativeChannelId).toBe(expectedNativeId);
      expect(target.settings?.nativeChannelId).toBe(expectedNativeId);
      expect(ctx.ChatId).toBe(expectedNativeId);
      expect(ctx.OriginatingTo).toBe(to);
      if (channel === "telegram") {
        expect(String(ctx.MessageThreadId)).toBe("42");
      }
    },
  );

  it.for(["busy", "aborted"] as const)(
    "reports a final dispatch refusal before event execution (%s)",
    async (refusal, { receiptState: { env } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const dispatchResult = {
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
        sessionEventFinalDispatchRefusal: refusal,
      };
      dispatch.mockResolvedValueOnce(dispatchResult);
      const receipt = enqueueCompletion(target);
      await expectStopped(receipt, "failed", `Final reply dispatch was ${refusal}`);
    },
  );

  it("refuses a pending stable occurrence without acknowledging committed input", async ({
    nativeState: { env },
  }) => {
    const target = await captureTarget("main", sessionKey, { env });
    const options = {
      ...eventScope,
      source: "plugin" as const,
      sourceTurnId: "pending-plugin-input",
      expectedTarget: target,
    };
    const first = enqueueEvent("Pending notice", options);
    try {
      expect(() => enqueueEvent("Pending notice", options)).toThrow("already pending");
    } finally {
      first.cancel();
      expect((await first.settled).previouslyCommitted).toBeUndefined();
    }
  });

  it.for(["committed", "unrelated", "replaced", "readmission"] as const)(
    "acknowledges only committed plugin input in the admitted transcript (%s)",
    async (kind, { receiptState: { env, storePath } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const sourceTurnId = "plugin-event:committed-fixture";
      await persistUserTurnTranscript({
        ...eventScope,
        storePath,
        sessionId: target.sessionId,
        sessionEntry: undefined,
        input: {
          text: "Committed notice",
          idempotencyKey: sourceTurnId,
          provenance:
            kind === "unrelated"
              ? { kind: "external_user" }
              : { kind: "internal_system", sourceTool: "plugin" },
        },
      });
      if (kind === "replaced") {
        await replaceSessionEntry(
          { ...eventScope, storePath },
          { sessionId: "replacement", lifecycleRevision: "new", updatedAt: Date.now() },
        );
      }
      const forwards = kind === "replaced" || kind === "readmission";
      if (forwards) {
        dispatch.mockImplementationOnce(() => {
          throw new Error("stop at retained admission");
        });
      }
      const occurrence =
        kind === "readmission"
          ? enqueueRequiredSystemEventEntry(
              "Committed notice",
              { sessionKey, sessionStorePath: storePath },
              { occurrenceId: sourceTurnId },
            )
          : undefined;
      if (kind === "readmission") {
        expect(occurrence).not.toBeNull();
      }
      const receipt = enqueueEvent("Committed notice", {
        ...eventScope,
        source: "plugin",
        sourceTurnId,
        expectedTarget: target,
        ...(occurrence ? { occurrences: [occurrence] } : {}),
      });
      if (kind === "committed") {
        expect(await receipt.accepted).toEqual({ ok: true });
        receipt.cancel();
        expect(await receipt.settled).toMatchObject({
          status: "completed",
          previouslyCommitted: true,
          executionStarted: false,
          delivered: false,
        });
        expect(peekSystemEventEntries(sessionKey)).toHaveLength(0);
        expect(dispatch).not.toHaveBeenCalled();
        return;
      }
      const outcome = await receipt.settled;
      expect(outcome.status).not.toBe("completed");
      expect(outcome.previouslyCommitted).toBeUndefined();
      if (forwards) {
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            replyOptions: expect.objectContaining({
              expectedExistingSessionId: kind === "replaced" ? "replacement" : "original-session",
            }),
          }),
        );
      } else {
        expect(dispatch).not.toHaveBeenCalled();
      }
    },
  );

  it("retains scheduled sandbox restrictions for every target and private skill pins only for absent ones", async ({
    state: _state,
  }) => {
    const profile = ensureProfileForEmail("scheduled-creator@example.test");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const guest = {
      agents: ["main"],
      sessions: { others: "none" as const },
      scopes: ["operator.read" as const],
      sandbox: "required" as const,
    };
    const cfg: OpenClawConfig = {
      gateway: { roles: { default: "guest", definitions: { guest } } },
    };
    const actor = { type: "human", source: "profile", id: profile.id } as const;
    const skills = [
      {
        skillId: "00000000-0000-0000-0000-000000000001",
        revision: "1".repeat(64),
        name: "private-report",
        ownerProfileId: profile.id,
      },
    ];
    const job = {
      ...makeCronJob({ sessionTarget: `session:${sessionKey}` }),
      createdActor: actor,
      skillLibrarySelections: skills,
    };
    for (const targetSessionId of ["", "existing-session"]) {
      const ctx = buildSessionEventContext({
        cfg,
        ...eventScope,
        text: "Check the report",
        options: {
          source: "cron",
          scheduledAutomation: {
            occurrence: TEST_SCHEDULED_OCCURRENCE,
            job,
            admissionSource: "operator-schedule",
            assertCurrent: () => {},
          },
        },
        occurrenceId: "scheduled-creation",
        target: { sessionId: targetSessionId, generation: "captured-generation" },
        assertCurrent: () => {},
      });
      expect(ctx.SessionCreation).toEqual({
        via: "cron",
        actor,
        sandbox: "required",
        ...(targetSessionId ? {} : { skillLibrarySelections: skills }),
      });
    }
  });

  it("cleans settled cron events from their captured store", async ({
    signal,
    coldState: state,
  }) => {
    const baseKey = "agent:main:cron:captured-store";
    const runKey = `${baseKey}:run:original`;
    const captured = {
      agentId: "main",
      env: { ...state.env, OPENCLAW_STATE_DIR: state.path("captured-state") },
      storePath: state.path("captured-sessions.sqlite"),
    };
    const replacement = { agentId: "main", env: state.env, storePath: state.storePath };
    openOpenClawStateDatabase({ env: captured.env });
    for (const [scope, sessionId] of [
      [captured, "captured-session"],
      [replacement, "replacement-session"],
    ] as const) {
      await replaceSessionEntry({ ...scope, sessionKey: baseKey }, { sessionId, updatedAt: 1 });
      await replaceSessionEntry(
        { ...scope, sessionKey: runKey },
        {
          sessionId,
          updatedAt: 1,
          cronRunContinuation: {
            lifecycleRevision: "original",
            phase: "ready",
            basePersisted: true,
          },
        },
      );
    }
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot({ ...cfg, session: { store: captured.storePath } });
    const target = await captureTarget("main", runKey, {
      env: captured.env,
    });
    setRuntimeConfigSnapshot({ ...cfg, session: { store: replacement.storePath } });
    const runScope = {
      sessionKey: runKey,
      sessionId: target.sessionId,
      agentId: "main",
      cronRunsByJobId: new Map([["nightly", { nextCheckEnabled: false }]]),
    };
    const claim = claimAgentRunContext("captured-cron-run", runScope, { trackOwner: true });
    const receipt = enqueueEvent("Process completed", {
      agentId: "main",
      sessionKey: runKey,
      source: "exec",
      expectedTarget: target,
    });
    releaseAgentRunContext("captured-cron-run", claim);
    receipt.cancel();
    expect(await withinTest(receipt.settled, signal)).toMatchObject({ status: "cancelled" });
    await withinTest(joinContinuations(), signal);
    expect(loadSessionEntry({ ...captured, sessionKey: runKey })).toBeUndefined();
    expect(loadSessionEntry({ ...captured, sessionKey: baseKey })?.sessionId).toBe(
      "captured-session",
    );
    expect(loadSessionEntry({ ...replacement, sessionKey: runKey })?.sessionId).toBe(
      "replacement-session",
    );
  });

  it("rejects deleted-agent events", async ({ nativeState: state }) => {
    const { env } = state;
    const target = await captureTarget("main", sessionKey, { env });
    {
      using resolution = vi.spyOn(path, "resolve");
      for (let index = 0; index < 10_000; index += 1) {
        assertTargetCurrent(target);
      }
      expect(resolution.mock.calls.length).toBe(0);
    }
    await withAgentDeletion(
      "main",
      async (begin) => {
        const deletion = await begin({
          agentId: "main",
          agentDir: state.agentDir("main"),
          workspaceDir: state.path("workspace"),
          sessionsDir: state.sessionsDir("main"),
          phase: "draining",
        });
        expect(() => assertTargetCurrent(target)).toThrow("Session event owner is being deleted");
        for (const expectedTarget of [target, undefined]) {
          const receipt = enqueueCompletion(expectedTarget);
          await expectStopped(receipt, "failed", "Session event agent is being deleted");
        }
        expect(peekSystemEventEntries(sessionKey)).toEqual([]);
        await deletion.rollback();
      },
      { env },
    );
    expect(() => assertTargetCurrent(target)).not.toThrow();
  });

  it("captures cold events across an empty usage refresh", async ({ coldState: { env } }) => {
    const { refreshCostUsageCacheForAgent } =
      await import("../../infra/session-cost-usage-aggregation.js");
    const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
    await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    using reader = interceptReadOwner(async (owner) => {
      expect(owner.source).toBeUndefined();
      await expect(refreshCostUsageCacheForAgent({ agentId: "main", env })).resolves.toBe(
        "refreshed",
      );
      return owner;
    });
    const target = await captureTarget("main", sessionKey, { env });
    expect(target.sessionId).toBe("");
    reader.mockRestore();
    await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    const prepared = await prepareTarget(target, { createIfMissing: true });
    using held = { [Symbol.dispose]: () => prepared.release() };
    void held;
    prepared.assertCurrent();
    expect((await fs.stat(databasePath)).isFile()).toBe(true);
    const next = await prepareTarget(target, { createIfMissing: true });
    next.release();
    prepared.assertCurrent();
  });

  it("preserves custody through Windows short-path spelling", async ({ coldState: state }) => {
    const root = await fs.realpath(state.path());
    const directory = path.join(root, "EVENT~1");
    const canonicalDirectory = path.join(root, "event-store");
    await fs.mkdir(canonicalDirectory);
    await fs.symlink(canonicalDirectory, directory, "junction");
    const storePath = path.join(directory, "event-store.sqlite");
    setRuntimeConfigSnapshot({
      agents: { entries: { main: {} } },
      session: { store: storePath },
    });
    openOpenClawAgentDatabase({ agentId: "main", path: storePath, env: state.env });
    const originalLstat = fsSync.lstatSync;
    using platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    void platform;
    using lstat = vi
      .spyOn(fsSync, "lstatSync")
      .mockImplementation((pathname, options) =>
        originalLstat(String(pathname) === directory ? canonicalDirectory : pathname, options),
      );
    void lstat;
    using reader = interceptReadOwner((owner) => ({
      ...owner,
      selectedStore: owner.selectedStore && { ...owner.selectedStore, physicalPath: storePath },
    }));
    const target = await captureTarget("main", sessionKey, { env: state.env });
    reader.mockRestore();
    const prepared = await prepareTarget(target, { createIfMissing: true });
    using held = { [Symbol.dispose]: () => prepared.release() };
    void held;
    prepared.assertCurrent();
    const scope = { agentId: "main", storePath, sessionKey, env: state.env };
    const snapshot = await loadReplySessionInitializationSnapshot(scope);
    const committed = await commitReplySessionInitialization({
      ...scope,
      activeSessionKey: sessionKey,
      expectedRevision: snapshot.revision,
      sessionEntry: {
        sessionId: "windows-first-session",
        lifecycleRevision: "first",
        updatedAt: 1,
      },
      bindCreation: prepared.bindCreation,
    });
    expect(committed.ok).toBe(true);
    expect(target).toMatchObject({
      sessionId: "windows-first-session",
      lifecycleRevision: "first",
    });
    prepared.assertCurrent();
  });

  it.for([false, true])(
    "joins cold preparation before cancellation (retained: %s)",
    async (preserve, { signal, coldState: { env } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const prepared = createDeferred();
      const release = createDeferred();
      const cancellation = new AbortController();
      const prepareDatabase = sessionReplacement.prepareSessionEntryReplacementDatabase;
      const preparation = vi
        .spyOn(sessionReplacement, "prepareSessionEntryReplacementDatabase")
        .mockImplementation(async (...args) => {
          await prepareDatabase(...args);
          prepared.resolve();
          cancellation.abort();
          await release.promise;
        });
      const occurrence = preserve
        ? enqueueRequiredSystemEventEntry("Cancelled fresh ingress", { sessionKey })
        : undefined;
      const receipt = enqueueEvent("Cancelled fresh ingress", {
        ...eventScope,
        source: "plugin",
        expectedTarget: target,
        createIfMissing: true,
        abortSignal: cancellation.signal,
        ...(occurrence
          ? { occurrences: [occurrence], preserveOccurrenceOnRejection: true as const }
          : {}),
      });
      let accepted = false;
      let settled = false;
      void receipt.accepted.then(() => {
        accepted = true;
      });
      void receipt.settled.then(() => {
        settled = true;
      });
      try {
        await withinTest(
          awaitGateBeforeSettlement(
            prepared.promise,
            receipt.settled,
            "event never prepared native storage",
          ),
          signal,
        );
        await Promise.resolve();
        expect({ accepted, settled }).toEqual({ accepted: false, settled: false });
        if (occurrence) {
          expect(isSystemEventTurnOwned(sessionKey, occurrence)).toBe(true);
        }
      } finally {
        release.resolve();
        preparation.mockRestore();
        await receipt.settled;
      }
      await expect(receipt.accepted).resolves.toMatchObject({ ok: false });
      await expectStopped(receipt, "cancelled");
      if (occurrence) {
        expect(isSystemEventTurnOwned(sessionKey, occurrence)).toBe(false);
        expect(peekSystemEventEntries(sessionKey)).toEqual([occurrence]);
      }
    },
  );

  it.for(["retained", "revoked", "already-revoked"] as const)(
    "does not prepare cold storage for %s work",
    async (kind, { emptyState: { env } }) => {
      const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
      const target = await captureTarget("main", sessionKey, { env });
      expect(target.sessionId).toBe("");
      await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
      let current = kind !== "already-revoked";
      const enqueue = () =>
        enqueueEvent("Fresh ingress", {
          ...eventScope,
          source: "plugin",
          expectedTarget: target,
          createIfMissing: kind === "retained" ? undefined : true,
          assertAcceptanceCurrent: () => {
            if (!current) {
              throw new Error("Submitting ingress was revoked");
            }
          },
        });
      if (kind === "already-revoked") {
        expect(enqueue).toThrow("Submitting ingress was revoked");
        expect(peekSystemEventEntries(sessionKey)).toEqual([]);
      } else {
        const receipt = enqueue();
        current &&= kind !== "revoked";
        const error = kind === "retained" ? /origin is missing/ : /ingress was revoked/;
        await expect(receipt.accepted).resolves.toMatchObject({
          ok: false,
          error: expect.stringMatching(error),
        });
        await expectStopped(receipt, "failed");
      }
      await expect(fs.stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
  it.for(["plugin", "tool_handoff"] as const)(
    "refuses a keyed %s retry while its occurrence is pending",
    async (source, { state: { env } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const contextKey = "tool-handoff:retry";
      const pending = enqueueRequiredSystemEventEntry("Tool result", {
        sessionKey,
        contextKey,
        deliveryContext: target.deliveryContext,
      });
      expect(() =>
        enqueueEvent("Tool result", { ...eventScope, source, contextKey, expectedTarget: target }),
      ).toThrow("an identical occurrence is already pending");
      expect(peekSystemEventEntries(sessionKey)).toEqual([pending]);
    },
  );

  it("batches retained owner authority only for the same requester", async ({ state: { env } }) => {
    setRuntimeConfigSnapshot({
      agents: { entries: { main: {} } },
      channels: { telegram: {} },
      commands: { ownerAllowFrom: ["456", "457"] },
    });
    const capture = (senderId: string) =>
      withGatewayToolCallerIdentity(
        { ...eventScope, requesterOrigin: { sessionKey, messageProvider: "telegram", senderId } },
        () => captureTarget("main", sessionKey, { env, retainRequesterOwner: true }),
      );
    const owner = await capture("456");
    const [sameOwner, guest, otherOwner] = await Promise.all([
      capture("456"),
      capture("789"),
      capture("457"),
    ]);
    expect(combineSessionEventTargetsForHost([owner, sameOwner])).toBeDefined();
    for (const other of [guest, otherOwner]) {
      expect(() => combineSessionEventTargetsForHost([owner, other])).toThrow(
        "requester authority",
      );
    }
  });

  it.for([
    ["a hidden subagent", "agent:main:subagent:helper", {}, false, false],
    ["a thread-bound subagent", "agent:main:subagent:helper", {}, true, undefined],
    [
      "a visible spawned session",
      "agent:main:dashboard:helper",
      { createdVia: "spawn", spawnDepth: 1, spawnedBy: sessionKey },
      false,
      undefined,
    ],
  ] as const)(
    "routes %s's event turns to the chat only when the user sees that session",
    async ([, childKey, spawn, bound, deliver], { state: { env }, onTestFinished }) => {
      if (bound) {
        const adapter = {
          channel: "telegram",
          accountId: "event-account",
          listBySession: (key: string): SessionBindingRecord[] =>
            key === childKey
              ? [
                  {
                    bindingId: "telegram:thread",
                    targetSessionKey: childKey,
                    targetKind: "subagent",
                    conversation: {
                      channel: "telegram",
                      accountId: "event-account",
                      conversationId: "42",
                    },
                    status: "active",
                    boundAt: 1,
                  },
                ]
              : [],
          resolveByConversation: () => null,
        };
        registerSessionBindingAdapter(adapter);
        onTestFinished(() => unregisterSessionBindingAdapter({ ...adapter, adapter }));
      }
      const database = openOpenClawAgentDatabase({ agentId: "main", env });
      writeSessionEntry(database, childKey, {
        sessionId: "child-session",
        updatedAt: 1,
        delivery: normalizeSessionDeliveryState({ context: route }),
        ...spawn,
      });
      const target = await captureTarget("main", childKey, { env });
      expect(target.deliveryContext).toEqual(route);
      expect(target.deliver).toBe(deliver);
    },
  );

  it("retains store, route and producer limits across lookup", async ({
    state: { env, path: fixturePath, storePath },
  }) => {
    const suppliedEnv = { ...env };
    const toolsAllow = ["read", "exec"];
    let invocationActive = true;
    let producerActive = true;
    const runId = "event-target-private-producer";
    registerAgentRunContext(runId, { agentId: "main", sessionKey, sessionEventDelivery: false });
    const targetPromise = withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey,
        sessionEventToolsAllow: toolsAllow,
        operationalRunInstance: createOperationalRunInstanceRef(runId),
        receiptAuthority: () => {
          if (!invocationActive) {
            throw new Error("agent tool caller authority is no longer active");
          }
        },
      },
      () =>
        captureTarget("main", sessionKey, {
          env: suppliedEnv,
          assertCurrent: () => {
            if (!producerActive) {
              throw new Error("Background producer retired");
            }
          },
        }),
    );
    clearAgentRunContext(runId);
    suppliedEnv.OPENCLAW_STATE_DIR = fixturePath("later-state");
    const target = await targetPromise;
    toolsAllow.push("message");
    invocationActive = false;

    expect(target).toMatchObject({
      ...eventScope,
      sessionId: "original-session",
      lifecycleRevision: "original-revision",
      storePath,
      deliveryContext: route,
      deliver: false,
      settings: { permissionMode: "full" },
      toolsAllow: ["read", "exec"],
    });
    expect(() => assertTargetCurrent(target)).not.toThrow();
    producerActive = false;
    expect(() => assertTargetCurrent(target)).toThrow("Background producer retired");
    expect(() => enqueueCompletion(target)).toThrow("Background producer retired");
    expect(peekSystemEventEntries(sessionKey)).toEqual([]);
  });

  it.for(["invocation", "producer", "queued producer"] as const)(
    "rejects %s retirement",
    async (owner, { state: { env } }) => {
      let active = true;
      const capture = withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey,
          receiptAuthority: () => {
            if (owner === "invocation" && !active) {
              throw new Error("agent tool caller authority is no longer active");
            }
          },
        },
        () =>
          captureTarget("main", sessionKey, {
            env,
            assertCurrent: () => {
              if (owner !== "invocation" && !active) {
                throw new Error("Background producer retired");
              }
            },
          }),
      );
      if (owner === "queued producer") {
        const receipt = enqueueCompletion(await capture);
        active = false;
        await expectStopped(receipt, "failed", "Background producer retired");
        await joinContinuations();
        expect(receipt.cancel()).toBe(false);
      } else {
        active = false;
        await expect(capture).rejects.toThrow(
          owner === "invocation" ? "no longer active" : "Background producer retired",
        );
      }
      expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    },
  );

  it("cancels pending occurrences when queues close", async ({ state: { env } }) => {
    const target = await captureTarget("main", sessionKey, { env });
    const suspension = gatewayWork.tryBeginGatewaySuspendAdmission(() => {});
    expect(suspension?.commit()).toBe(true);
    try {
      const receipt = enqueueCompletion(target);
      expect(peekSystemEventEntries(sessionKey).map((event) => event.id)).toEqual([receipt.id]);
      resetSystemEventsForTest();

      await expectStopped(receipt, "cancelled");
      await expect(receipt.accepted).resolves.toMatchObject({ ok: false });
      expect(receipt.cancel()).toBe(false);
      expect(gatewayWork.getGatewaySuspendAdmissionPhase()).toBe("prepared");
      expect(peekSystemEventEntries(sessionKey)).toEqual([]);
    } finally {
      suspension?.release();
    }
  });

  it("keeps declined private exec output with its retry owner, not the next turn", async ({
    state: { env },
  }) => {
    const check = async (
      target: Awaited<ReturnType<typeof captureTarget>>,
      options: Parameters<typeof enqueueCompletion>[1],
      attempts: number,
      passive: boolean,
    ) => {
      let refusals = 0;
      const receipt = enqueueCompletion(target, {
        ...options,
        assertAcceptanceCurrent: () => {
          if (
            peekSystemEventEntries(sessionKey).some((e) => isSystemEventTurnOwned(sessionKey, e))
          ) {
            refusals++;
            throw new GatewayOperatorAccessUnavailableError();
          }
        },
      });
      await expectStopped(receipt, "failed");
      const nextInput = await drainFormattedSystemEvents({
        ...eventScope,
        cfg: {},
        isMainSession: false,
        isNewSession: false,
      });
      expect(nextInput?.includes("Process completed") ?? false).toBe(passive);
      expect(refusals).toBe(attempts);
    };
    const channel = await captureTarget("main", sessionKey, { env });
    await check(
      channel,
      { execResultStored: true, deliveryContext: { channel: "webchat", to: sessionKey } },
      1,
      false,
    );
    await check(channel, { deliver: false }, 2, false);
    await check(channel, { execResultStored: true }, 1, true);

    await replaceSessionEntry(eventScope, { sessionId: "internal-chat", updatedAt: 1 });
    const internal = await captureTarget("main", sessionKey, { env });
    expect(internal.deliveryContext).toBeUndefined();
    await check(internal, { execResultStored: true }, 1, false);
    await check(internal, {}, 2, false);
  });

  it.for(["reject", "cancel", "removed"] as const)(
    "preserves passive occurrences after %s settlement",
    async (boundary, { state: { env } }) => {
      const target = await captureTarget("main", sessionKey, { env });
      const occurrence = enqueueRequiredSystemEventEntry("Deferred hook", { sessionKey });
      if (!occurrence) {
        throw new Error("Expected deferred hook occurrence");
      }
      if (boundary === "reject") {
        gatewayWork.markGatewayRestartDraining();
      }
      const receipt = enqueueEvent(occurrence.text, {
        ...eventScope,
        source: "hook",
        expectedTarget: target,
        occurrences: [occurrence],
        preserveOccurrenceOnRejection: true,
      });
      if (boundary === "cancel") {
        expect(receipt.cancel()).toBe(true);
      } else if (boundary === "removed") {
        resetSystemEventsForTest();
      }
      await expect(receipt.accepted).resolves.toMatchObject({ ok: false });
      await expectStopped(receipt, "cancelled");
      if (boundary === "reject") {
        await expect(receipt.settled).resolves.toMatchObject({
          terminalOutcome: { stopReason: "restart" },
          interruptedByRestart: true,
        });
      }
      expect(isSystemEventTurnOwned(sessionKey, occurrence)).toBe(false);
      expect(peekSystemEventEntries(sessionKey)).toEqual(
        boundary === "removed" ? [] : [occurrence],
      );
    },
  );
});

it("retains one requester until pre-admission cancellation", async ({ signal, state: { env } }) => {
  const release = vi.fn();
  const retain = vi.fn(() => release);
  const guest = createTestOperatorAuthority({
    profileId: "guest",
    scopes: ["operator.write"],
    retain,
  });
  const admin = createTestOperatorAuthority({
    profileId: "admin",
    scopes: ["operator.admin"],
  });
  const target = await captureTarget("main", sessionKey, {
    env,
    operatorAuthority: guest,
  });
  const other = await captureTarget("main", sessionKey, {
    env,
    operatorAuthority: admin,
  });
  expect(() => combineSessionEventTargetsForHost([target, other])).toThrow(
    "different captured destinations",
  );
  const receipt = enqueueCompletion(target);
  expect(receipt.cancel()).toBe(true);
  await expect(withinTest(receipt.settled, signal)).resolves.toMatchObject({
    status: "cancelled",
    executionStarted: false,
  });
  expect(retain).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});
