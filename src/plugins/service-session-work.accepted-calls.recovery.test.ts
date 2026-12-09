import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it } from "vitest";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import {
  addSessionMember,
  readSessionMembersInWorker,
} from "../config/sessions/session-sharing-store.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { OperatorRefusalError } from "../gateway/operator-refusal.js";
import { normalizeGatewayOperatorRecoverySnapshot } from "../gateway/operator-run-recovery-source.codec.js";
import {
  restoreGatewayQueuedOperatorRecovery,
  restoreScheduledAutomationOperator,
} from "../gateway/operator-run-recovery.js";
import { recoveryFixture } from "../gateway/operator-run-recovery.test-support.js";
import { runWithOperatorToolGatewayAuthority } from "../gateway/operator-tool-gateway-authority.js";
import { readPluginSessionWorkAuthority } from "../gateway/plugin-session-work-authority.js";
import { createTestRegisteredPluginService } from "../plugin-sdk/plugin-test-runtime.js";
import { seedPluginStateEntriesForTests } from "../plugin-state/plugin-state-store.test-helpers.js";
import { lookupPluginStateInWorker } from "../plugin-state/plugin-state-worker-client.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { getPluginRegistryRuntime } from "./registry-runtime-binding.js";
import {
  getGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "./runtime/gateway-request-scope.js";
import { resolvePluginServiceAcceptedCallWork } from "./service-session-work.accepted-call-binding.js";
import {
  ACCEPTED_CALL_CORE_OWNER,
  acceptedCallKey,
  acceptedCallNamespace,
  decodeAcceptedCallRecord,
} from "./service-session-work.accepted-call-record.js";

const voiceConfig: OpenClawConfig["plugins"] = {
  allow: ["voice-call"],
  entries: { "voice-call": { enabled: true, config: { enabled: false } } },
};

it("isolates unrelated unreadable provider custody without replacing ambiguous work", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config: OpenClawConfig = { agents: { entries: { main: {} } }, plugins: voiceConfig };
    await state.writeConfig(config);
    const service = await createTestRegisteredPluginService({
      pluginId: "voice-call",
      serviceId: "voicecall",
      config,
    });
    const calls = await resolvePluginServiceAcceptedCallWork(
      "voicecall",
      service.context.sessionWork,
    );
    const provider = calls.bindVoiceProvider({
      providerId: "twilio",
      verifyWebhook: (providerCallId: string) => ({
        ok: true,
        authenticated: true,
        verifiedRequestKey: `verified:${providerCallId}`,
      }),
      parseWebhookEvent: (providerCallId: string) => ({
        events: [{ callId: providerCallId, providerCallId, direction: "inbound" as const }],
      }),
      independentInboundAllowed: () => true,
      captureLiveCall: async () => undefined,
      captureRetainedCall: async () => undefined,
    });
    const identity = (callId: string) => ({ callId, placementOperationId: `placement:${callId}` });
    const scope = {
      pluginId: ACCEPTED_CALL_CORE_OWNER,
      namespace: acceptedCallNamespace("voice-call", "voicecall"),
    };
    const read = (callId: string) =>
      lookupPluginStateInWorker({ ...scope, key: acceptedCallKey(identity(callId)) });
    const accept = (providerCallId: string, callId: string) =>
      provider.withRequest(providerCallId, async (request) =>
        provider.acceptProviderCall(expectDefined(request.parse().events[0], "verified event"), {
          identity: identity(callId),
          agentId: "main",
          sessionKey: "agent:main:provider-recovery",
        }),
      );
    try {
      await accept("CA-future", "future");
      const original = decodeAcceptedCallRecord(await read("future"));
      const future = { ...original, version: 2, futureCustody: { opaque: true } };
      const seed = (value: unknown) =>
        seedPluginStateEntriesForTests([
          { ...scope, key: acceptedCallKey(original.identity), value },
        ]);
      seed(future);
      await expect(accept("CA-allowed", "allowed")).resolves.toMatchObject({
        identity: identity("allowed"),
      });
      await expect(accept("CA-allowed", "duplicate")).resolves.toMatchObject({
        identity: identity("allowed"),
      });
      expect(await read("duplicate")).toBeUndefined();
      await expect(accept("CA-future", "replacement")).rejects.toThrow(
        "matching application version",
      );
      expect(await read("replacement")).toBeUndefined();
      expect(await read("future")).toEqual(future);
      const { provider: _provider, ...ambiguous } = future;
      seed(ambiguous);
      await expect(accept("CA-other", "other")).rejects.toThrow("matching application version");
      expect(await read("other")).toBeUndefined();
      expect(await read("future")).toEqual(ambiguous);
    } finally {
      provider.close();
      await service.close();
    }
  }));

async function withVoiceRecovery(
  config: OpenClawConfig,
  consume: (fixture: {
    service: Awaited<ReturnType<typeof createTestRegisteredPluginService>>;
    calls: Awaited<ReturnType<typeof resolvePluginServiceAcceptedCallWork>>;
    identity: { callId: string; placementOperationId: string };
    signal: AbortSignal;
    resolveGatewayContext: NonNullable<ReturnType<typeof getGatewayContextResolver>>;
  }) => Promise<void>,
) {
  const service = await createTestRegisteredPluginService({
    pluginId: "voice-call",
    serviceId: "voicecall",
    config,
  });
  const calls = await resolvePluginServiceAcceptedCallWork(
    "voicecall",
    service.context.sessionWork,
  );
  const identity = { callId: "recovered-call", placementOperationId: "recovered-placement" };
  const resolveGatewayContext = expectDefined(
    getGatewayContextResolver(
      expectDefined(getPluginRegistryRuntime(service.registry), "registered runtime"),
    ),
    "registered Gateway owner",
  );
  const lifetime = new AbortController();
  const borrow = {
    providerCallId: "CA-recovered-call",
    signal: lifetime.signal,
    assertCurrent: () => lifetime.signal.throwIfAborted(),
  };
  const provider = calls.bindVoiceProvider({
    providerId: "twilio",
    verifyWebhook: () => ({ ok: false }),
    parseWebhookEvent: () => ({ events: [] }),
    independentInboundAllowed: () => false,
    captureLiveCall: async (selected) => (selected.callId === identity.callId ? borrow : undefined),
    captureRetainedCall: async (selected) =>
      selected.callId === identity.callId ? borrow : undefined,
  });
  try {
    await consume({ service, calls, identity, signal: lifetime.signal, resolveGatewayContext });
  } finally {
    provider.close();
    lifetime.abort();
    await service.close();
  }
}

it("requires a fresh authentic host invocation for a saved local-host call", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config: OpenClawConfig = { agents: { entries: { main: {} } }, plugins: voiceConfig };
    await state.writeConfig(config);
    const requester = await recoveryFixture(
      state.stateDir,
      ensureProfileForEmail("different@example.test").id,
      { config },
    );
    await withVoiceRecovery(config, async ({ service, calls, identity, resolveGatewayContext }) => {
      const invoke = <T>(runLocal: () => Promise<T>) =>
        runWithLocalStateOwner({
          method: "voicecall.start",
          params: {},
          target: "accepted voice call",
          runLocal: () => withPluginRuntimeGatewayContextResolver(resolveGatewayContext, runLocal),
        });
      await invoke(() =>
        service.run(() =>
          calls.preparePlacement((placement) =>
            placement.accept({
              identity,
              agentId: requester.target.agentId,
              sessionKey: requester.target.sessionKey,
              provider: { id: "twilio", callId: "CA-recovered-call" },
            }),
          ),
        ),
      );
      const stranger = await requester.restore();
      try {
        await expect(
          calls.withFreshExecution(
            {
              identity,
              authority: stranger.authority,
              signal: new AbortController().signal,
              assertInvocationCurrent: requester.assertCurrent,
            },
            async () => "wrong requester",
          ),
        ).rejects.toThrow(OperatorRefusalError);
      } finally {
        stranger.release();
      }
      await expect(
        calls.withCurrentExecution(identity, async () => "no live invocation"),
      ).rejects.toThrow(OperatorRefusalError);
      await expect(
        invoke(() =>
          service.run(() => calls.withCurrentExecution(identity, async () => "same accepted call")),
        ),
      ).resolves.toEqual({ status: "completed", value: "same accepted call" });
      expect(await calls.lookupCall(identity.callId)).toEqual(identity);
    });
  }));

it("restores a participant-authorized call on its ordinary session-read start", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config: OpenClawConfig = {
      agents: { entries: { main: {} } },
      plugins: voiceConfig,
      gateway: {
        roles: {
          default: "participant",
          definitions: {
            participant: {
              scopes: ["operator.sessions.read"],
              agents: "*",
              sessions: {
                others: "invited",
                maxInvitedAccess: "send",
                invitedTools: ["voice_call"],
              },
            },
          },
        },
      },
    };
    await state.writeConfig(config);
    const profile = ensureProfileForEmail("participant-call@example.test");
    const creator = ensureProfileForEmail("participant-creator@example.test");
    const requester = await recoveryFixture(state.stateDir, profile.id, {
      config,
      scopes: ["operator.sessions.read"],
    });
    const target = {
      ...requester.target,
      sessionKey: "agent:main:participant-call",
      sessionId: "participant-call",
    };
    await replaceSessionEntry(target, {
      ...requester.entry,
      sessionId: target.sessionId,
      parentSessionKey: undefined,
      visibility: "shared",
      sessionRoot: "/invited",
      createdActor: { type: "human", source: "profile", id: creator.id },
    });
    await addSessionMember(target, { identityId: profile.id, addedBy: creator.id, access: "send" });
    expect(await readSessionMembersInWorker(target)).toMatchObject({
      entry: { sessionId: target.sessionId, createdActor: { id: creator.id } },
      members: [{ identityId: profile.id, access: "send" }],
    });
    const snapshot = expectDefined(
      normalizeGatewayOperatorRecoverySnapshot({
        ...requester.snapshot,
        version: 2,
        participationCeiling: {
          kind: "send",
          profileId: profile.id,
          sessionKey: target.sessionKey,
          tools: ["voice_call"],
          permission: "workspace",
          source: {
            agentId: target.agentId,
            sessionId: target.sessionId,
            lifecycleRevision: requester.entry.lifecycleRevision ?? null,
            creatorProfileId: creator.id,
            root: "/invited",
          },
        },
      }),
      "original participation source",
    );
    await withVoiceRecovery(
      config,
      async ({ service, calls, identity, signal, resolveGatewayContext }) => {
        const admitted = await restoreGatewayQueuedOperatorRecovery({
          source: { kind: "gateway", snapshot },
          agentId: target.agentId,
          context: expectDefined(resolveGatewayContext(), "live registered Gateway"),
          assertCurrent: requester.assertCurrent,
        });
        try {
          await service.run(() =>
            runWithOperatorToolGatewayAuthority(
              {
                operatorRunAuthority: admitted.authority,
                operatorRoleActor: { kind: "operator", profileId: profile.id },
                scopes: admitted.authority.scopes,
                signal,
                assertCurrent: requester.assertCurrent,
              },
              () =>
                calls.preparePlacement((placement) =>
                  placement.accept({
                    identity,
                    agentId: target.agentId,
                    sessionKey: target.sessionKey,
                    provider: { id: "twilio", callId: "CA-recovered-call" },
                  }),
                ),
            ),
          );
        } finally {
          admitted.release();
        }
        await expect(
          calls.withCurrentExecution(identity, async () => {
            expect(
              readPluginSessionWorkAuthority()?.operatorAuthority?.participationCeiling?.profileId,
            ).toBe(profile.id);
            return "participating";
          }),
        ).resolves.toEqual({ status: "completed", value: "participating" });
      },
    );
  }));

it("restores an accepted automation call through its original start grant", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config: OpenClawConfig = {
      agents: { entries: { main: {} } },
      gateway: {
        roles: {
          default: "reader",
          definitions: {
            scheduler: { scopes: ["operator.cron"], agents: "*", sessions: { others: "none" } },
            reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
          },
        },
      },
      plugins: {
        allow: ["voice-call"],
        entries: { "voice-call": { enabled: true, config: { enabled: false } } },
      },
    };
    await state.writeConfig(config);
    const profile = ensureProfileForEmail("accepted-call-cron@example.test");
    setUserProfileRole(profile.id, "scheduler");
    const requester = await recoveryFixture(state.stateDir, profile.id, {
      config,
      scopes: ["operator.cron"],
    });
    const service = await createTestRegisteredPluginService({
      pluginId: "voice-call",
      serviceId: "voicecall",
      config,
    });
    const calls = await resolvePluginServiceAcceptedCallWork(
      "voicecall",
      service.context.sessionWork,
    );
    const lifetime = new AbortController();
    const identity = { callId: "cron-call", placementOperationId: "cron-placement" };
    const borrow = {
      providerCallId: "CA-cron-call",
      signal: lifetime.signal,
      assertCurrent: () => lifetime.signal.throwIfAborted(),
    };
    const provider = calls.bindVoiceProvider({
      providerId: "twilio",
      verifyWebhook: () => ({ ok: false }),
      parseWebhookEvent: () => ({ events: [] }),
      independentInboundAllowed: () => false,
      captureLiveCall: async (selected) =>
        selected.callId === identity.callId ? borrow : undefined,
      captureRetainedCall: async (selected) =>
        selected.callId === identity.callId ? borrow : undefined,
    });
    try {
      const admitted = await restoreScheduledAutomationOperator({
        source: { kind: "gateway", snapshot: requester.snapshot },
        agentId: requester.target.agentId,
        context: requester.context,
        assertCurrent: requester.assertCurrent,
      });
      try {
        await service.run(() =>
          runWithOperatorToolGatewayAuthority(
            {
              operatorRunAuthority: admitted.authority,
              operatorRoleActor: { kind: "operator", profileId: profile.id },
              scopes: admitted.authority.scopes,
              signal: lifetime.signal,
              assertCurrent: requester.assertCurrent,
            },
            () =>
              calls.preparePlacement((placement) =>
                placement.accept({
                  identity,
                  agentId: requester.target.agentId,
                  sessionKey: requester.target.sessionKey,
                  provider: { id: "twilio", callId: borrow.providerCallId },
                }),
              ),
          ),
        );
      } finally {
        admitted.release();
      }
      expect(await calls.lookupCall(identity.callId)).toEqual(identity);
      const consume = async () => {
        const authority = expectDefined(
          readPluginSessionWorkAuthority()?.operatorAuthority,
          "accepted automation authority",
        );
        expect(authority.profileId).toBe(profile.id);
        expect(authority.originStartGrant).toBe("operator.cron");
        expect(authority.scopes).toEqual(["operator.cron"]);
        return "continued";
      };
      await expect(calls.withCurrentExecution(identity, consume)).resolves.toEqual({
        status: "completed",
        value: "continued",
      });
      await expect(calls.withCurrentCompletion(identity, consume)).resolves.toEqual({
        status: "completed",
        value: "continued",
      });
      setUserProfileRole(profile.id, "reader");
      await expect(calls.withCurrentExecution(identity, consume)).rejects.toThrow(
        OperatorRefusalError,
      );
      await expect(calls.withCurrentCompletion(identity, consume)).rejects.toThrow(
        OperatorRefusalError,
      );
      expect(await calls.lookupCall(identity.callId)).toEqual(identity);
    } finally {
      provider.close();
      lifetime.abort();
      await service.close();
    }
  }));
