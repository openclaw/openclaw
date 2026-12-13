import { expect, it, vi } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { createTestAdmittedRunContext } from "../../agents/admitted-run-context.test-support.js";
import { resolveTurnToolSurface } from "../../agents/agent-tools.turn-authority.js";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import { readReplyInputChannel } from "../../agents/harness/host-private-capabilities.js";
import { createSubagentRunRecord } from "../../agents/subagent-test-fixtures.test-helpers.js";
import {
  captureRequesterContinuationCaller,
  prepareRequesterCronAuthority,
  promoteRequesterCronAuthority,
  consumeRequesterCronAuthorityAdmission,
  revokeRequesterCronAuthority,
} from "../../agents/subagents/requester-cron-authority.js";
import { fakeTool } from "../../agents/test-helpers/fake-tool.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { prepareSessionPortalToolAccess } from "../../agents/tools/session-portal-target.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { SessionEntry } from "../../config/sessions.js";
import { decideTurnGrant } from "../../gateway/operator-admission.js";
import {
  claimAgentRunDelegatedAuthority,
  registerAgentRunContext,
  clearAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { markDirectChannelUserMessage } from "../../sessions/channel-input-origin.js";
import { readUserTurnRequesterOrigin } from "../../sessions/user-turn-transcript-admission.js";
import {
  bindRequesterProfile,
  bindUnlinkedChannelRequester,
  readAdmittedUnlinkedChannelRequester,
} from "../requester-profile.js";
import { runReplyAgent } from "./agent-runner-run.js";
import { prepareChannelRunAdmission } from "./channel-run-admission.js";
import type { runPreparedReply } from "./get-reply-run.js";
import { registerTelegramRequesterAuthorityCases } from "./get-reply-run.telegram-requester.test-support.js";
import {
  baseParams,
  createProviderSurface,
  type createPreparedReplyTurn,
} from "./get-reply-run.test-support.js";
import { resolveInboundReplyToolAuthorityOverlay } from "./reply-tool-authority-inbound.js";

type ReplyParams = Parameters<typeof runPreparedReply>[0];
export function registerPendingRequesterAuthorityCases({
  runPrepared,
  loadSessionEntryMock,
  requireRunReplyAgentCall,
  turn,
}: {
  runPrepared: (overrides?: Partial<ReplyParams>) => ReturnType<typeof runPreparedReply>;
  loadSessionEntryMock: { mockReturnValue(value: SessionEntry): unknown };
  requireRunReplyAgentCall: () => Parameters<typeof runReplyAgent>[0];
  turn: typeof createPreparedReplyTurn;
}): void {
  registerTelegramRequesterAuthorityCases(runPrepared);
  it.each([
    { internal: false, revokeSource: false },
    { internal: false, revokeSource: true },
    { internal: true, revokeSource: false },
  ])(
    "carries only direct originally-unlinked requester facts into admission (internal=$internal, revokeSource=$revokeSource)",
    async ({ internal, revokeSource }) => {
      const params = turn("Create a session", {
        ...createProviderSurface("discord"),
        SenderId: "unlinked-sender",
        AccountId: "default",
        ...(internal ? { InputProvenance: { kind: "internal_system" as const } } : {}),
      });
      bindUnlinkedChannelRequester(params.ctx, () => true);
      await runPrepared(params);
      // prepareReplyAgentTurn clones this projection before run admission.
      const sourceContext = { ...requireRunReplyAgentCall().followupRun.run };
      const source = new AbortController();
      const prepare = (runId: string) =>
        prepareChannelRunAdmission({
          cfg: {},
          agentId: "default",
          runId,
          ingressKind: "channel",
          boundary: "prepared-reply-test",
          sourceContext,
          assertSourceCurrent: () => source.signal.throwIfAborted(),
        });
      const admission = prepare("originally-unlinked");
      const later = prepare("later-system-turn");
      try {
        const admitted = await admission.admit("embedded");
        const requester = readAdmittedUnlinkedChannelRequester(admitted.operationalRunInstance);
        expect(Boolean(requester)).toBe(!internal);
        requester?.();
        const next = await later.admit("embedded");
        expect(readAdmittedUnlinkedChannelRequester(next.operationalRunInstance)).toBeUndefined();
        if (requester) {
          if (revokeSource) {
            source.abort(new Error("unlinked request source revoked"));
          } else {
            admission.close();
          }
          expect(requester).toThrow(/no longer active/);
        }
      } finally {
        admission.close();
        later.close();
      }
    },
  );
  it("admits a linked nonowner Telegram reminder through the real owner gate", async () => {
    const sessionKey = "agent:default:telegram:group:chat-1:topic:7";
    const runId = "personal-reminder-entrypoint";
    const params = turn(
      "remind me",
      {
        ...createProviderSurface("telegram"),
        OriginatingChannel: "telegram",
        OriginatingTo: "chat-1",
        ChatType: "group",
        SenderId: "human-a",
        AccountId: "default",
        MessageThreadId: 7,
        SessionKey: sessionKey,
      },
      {},
      { InboundAccessAuthorized: true },
    );
    const operatorAuthority = createAdmittedRunOperatorAuthority({
      profileId: "human-a-profile",
      canonicalIdentity: { profileId: "human-a-profile" },
      scopes: ["operator.write"],
      grant: decideTurnGrant(["operator.write"]),
    });
    bindRequesterProfile(params.ctx, {
      id: "human-a-profile",
      displayName: "A",
      operatorAuthority,
      operatorIsCurrent: () => true,
      isCurrent: () => true,
    });
    const instance = createTestAdmittedRunContext(runId).operationalRunInstance;
    registerAgentRunContext(runId, { sessionKey, agentId: "default" });
    const authority = claimAgentRunDelegatedAuthority(instance);
    const gate = {
      result: undefined as Awaited<ReturnType<ReturnType<typeof fakeTool>["execute"]>> | undefined,
    };
    vi.mocked(runReplyAgent).mockImplementationOnce(async ({ followupRun }) => {
      gate.result = await withGatewayToolCallerIdentity(
        {
          agentId: "default",
          sessionKey,
          operationalRunInstance: instance,
          approvalAuthority: authority,
          requesterOrigin: followupRun.run.requesterOrigin,
        },
        async () => {
          const portal = prepareSessionPortalToolAccess({
            sessionKey,
            agentId: "default",
            senderIsOwner: false,
            sandboxed: false,
            runId,
          });
          const automation = {
            ...fakeTool("automations", "automations"),
            execute: async () => ({ content: [], details: { reachedScheduler: true } }),
          };
          const { tools } = resolveTurnToolSurface({
            turnTools: [automation],
            ownerOnlyDenied: new Set(portal.ownerOnlyCoreToolDenylist),
          });
          return await tools[0]!.execute("reminder", { action: "add" });
        },
      );
      return undefined;
    });
    try {
      await runPrepared({ ...params, sessionKey, opts: { operatorAuthority, runId } });
      // Surface the real gate response in the baseline failure, rather than
      // allowing a test label to stand in for the production error text.
      if ((gate.result?.details as { gated?: boolean } | undefined)?.gated) {
        throw new Error(JSON.stringify(gate.result?.content));
      }
      expect(gate.result).toMatchObject({
        details: { reachedScheduler: true },
      });
      expect(
        requireRunReplyAgentCall().opts?.cronCreatorAuthorityCapability?.personalReminder,
      ).toMatchObject({
        profileId: "human-a-profile",
        sessionKey,
        to: "chat-1",
        threadId: 7,
      });
    } finally {
      releaseAgentRunDelegatedAuthority(authority);
      clearAgentRunContext(runId);
    }
  });

  it("retains a linked nonadmin requester as the causal origin of delegated work", async () => {
    const params = turn("Please inspect this", {
      ...createProviderSurface("x"),
      SenderId: "10",
      AccountId: "default",
    });
    bindRequesterProfile(params.ctx, {
      id: "linked-human",
      displayName: "Ada",
      isCurrent: () => true,
    });
    await runPrepared(params);
    const run = requireRunReplyAgentCall().followupRun;
    expect(run.operatorAuthority).toBeUndefined();
    expect(run.run.requesterOrigin).toMatchObject({ delegatedCreatorProfileId: "linked-human" });
  });

  it.each([false, true])(
    "preserves sender attribution and human continuation eligibility (bot=%s)",
    async (isBot) => {
      const params = {
        ...turn(
          "hello",
          {
            ...createProviderSurface("telegram"),
            OriginatingChannel: "telegram",
            OriginatingTo: "chat-1",
            ChatType: "direct",
            SenderId: "user-42",
            SenderName: "Ada",
            SenderUsername: "ada",
            SenderIsBot: isBot,
          },
          {},
          { InboundAccessAuthorized: true },
        ),
        sessionEntry: {
          sessionId: "session-1",
          updatedAt: 1,
          chatType: "direct" as const,
        },
      };
      if (!isBot) {
        markDirectChannelUserMessage(params.ctx);
      }
      await runPrepared(params);

      const message = requireRunReplyAgentCall().followupRun.userTurnTranscriptRecorder?.message;
      expect(message?.provenance?.kind).toBe(isBot ? undefined : "external_user");
      expect(requireRunReplyAgentCall().followupRun.run.inputProvenance).toBeUndefined();
      expect(message).toMatchObject({
        __openclaw: { senderId: "user-42", senderName: "Ada", senderUsername: "ada" },
      });
      const overlay = resolveInboundReplyToolAuthorityOverlay({
        ctx: params.ctx,
        senderIsOwner: true,
        disableTools: false,
      });
      expect([
        readReplyInputChannel(requireRunReplyAgentCall().followupRun.run),
        readReplyInputChannel(overlay),
      ]).toEqual(isBot ? [undefined, undefined] : ["telegram", "telegram"]);
    },
  );

  type IdentityCase = [string, ReplyParams["ctx"], string?, string?];
  const direct = { ChatType: "direct", From: " discord:alice " };
  const phone = "+15550100100";
  const rawId = "transport-identity";
  it.each<IdentityCase>([
    ["blank sender", { ...direct, SenderId: " ", SenderE164: " " }, "discord:alice"],
    ["senderless group", { ChatType: "group", From: "discord:alice" }],
    ["conversation From", { From: "discord:channel:123" }],
    ["raw sender", { ...direct, SenderId: rawId, SenderE164: phone }, rawId, phone],
    ["phone only", { ...direct, SenderE164: phone }, undefined, phone],
  ])("captures requester identity for %s", async (_name, context, senderId, senderE164) => {
    const params = baseParams();
    params.command.senderId = "configured-owner-alias";
    await runPrepared({
      ...params,
      conversation: undefined,
      ...turn("continue the work", { ...createProviderSurface("discord"), ...context }),
    });
    const { followupRun } = requireRunReplyAgentCall();
    for (const origin of [
      followupRun.run.requesterOrigin,
      readUserTurnRequesterOrigin(followupRun.userTurnTranscriptRecorder),
    ]) {
      expect(origin).toBeDefined();
      expect([origin?.senderId, origin?.senderE164]).toEqual([senderId, senderE164]);
    }
  });
  it.each(["fresh-non-owner", "fresh-owner", "inter-session", "replay"] as const)(
    "retires pending owner task authority only for new channel input: %s",
    async (kind) => {
      const sessionKey = "agent:default:discord:channel:123";
      const sessionId = "pending-owner-session";
      const originalRunId = "pending-owner-run";
      const child = createSubagentRunRecord({
        runId: "pending-child",
        requesterTurnRunId: originalRunId,
        requesterAgentId: "default",
        childSessionKey: "agent:default:subagent:child",
        requesterSessionKey: sessionKey,
        requesterSettleWake: {
          status: "pending",
          attemptCount: 0,
          requesterYieldBatch: true,
          rearmGeneration: 1,
          batchRunIds: ["pending-child"],
        },
      });
      const batch = [child];
      const runs = new Map([[child.runId, child]]);
      const sessionEntry: SessionEntry = { sessionId, updatedAt: 1, lifecycleRevision: "original" };
      loadSessionEntryMock.mockReturnValue(sessionEntry);
      const { operationalRunInstance } = createTestAdmittedRunContext(originalRunId);
      const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
      registerAgentRunContext(originalRunId, { sessionKey, sessionId, agentId: "default" });
      const scope = createCronCreatorAuthorityCapability(
        originalRunId,
        { kind: "external", channel: "discord" },
        { source: "channel-owner" },
      )!;
      const params = baseParams();
      setRuntimeConfigSnapshot(params.cfg);
      try {
        await runWithCronCreatorAuthorityCapability(scope, () =>
          withGatewayToolCallerIdentity(
            {
              agentId: "default",
              sessionKey,
              operationalRunInstance,
              approvalAuthority: authority,
            },
            async () => {
              const prepared = prepareRequesterCronAuthority({
                requesterSessionKey: sessionKey,
                requesterAgentId: "default",
                requesterTurnRunId: originalRunId,
              });
              try {
                const capture = await prepared?.bind({ batch, runs });
                expect(capture).toBeDefined();
                capture!.commit();
              } finally {
                await prepared?.release();
              }
            },
          ),
        );
        promoteRequesterCronAuthority({
          requesterTurnRunId: originalRunId,
          batch,
          rearmGeneration: 1,
        });
        const provenance =
          kind === "inter-session"
            ? { kind: "inter_session" as const, sourceTool: "sessions_send" }
            : undefined;
        params.command.senderIsOwner = kind === "fresh-owner";
        await runPrepared({
          ...params,
          conversation: undefined,
          sessionKey,
          sessionId,
          sessionEntry,
          ...turn("new request", {
            ...createProviderSurface("discord"),
            ChatType: "group",
            SenderId: "sender",
            InputProvenance: provenance,
          }),
          opts: { suppressNextUserMessagePersistence: kind === "replay" },
        });
        expect(runReplyAgent).toHaveBeenCalledOnce();
        await captureRequesterContinuationCaller({
          requesterSessionKey: sessionKey,
          requesterSessionId: sessionId,
          requesterAgentId: "default",
          batch,
          rearmGeneration: 1,
          runId: "successor",
          isCurrent: () => true,
        }).run(async () => {
          const admission = consumeRequesterCronAuthorityAdmission({
            runId: "successor",
            sessionKey,
            sessionId,
            inputProvenance: {
              kind: "inter_session",
              sourceTool: "subagent_settle",
              sourceSessionKey: child.childSessionKey,
            },
          });
          expect(Boolean(admission)).toBe(kind !== "fresh-non-owner" && kind !== "fresh-owner");
          if (admission) {
            expect(admission.callerOrigin).toEqual({ kind: "unknown" });
          }
        });
      } finally {
        revokeRequesterCronAuthority(sessionKey);
        releaseAgentRunDelegatedAuthority(authority);
        clearAgentRunContext(originalRunId);
        clearRuntimeConfigSnapshot();
      }
    },
  );
}
