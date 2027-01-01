import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { persistAgentSession } from "../agents/command/attempt-execution.shared.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import {
  reserveSubagentCompletionControllerSource,
  reserveSubagentControllerSource,
} from "../agents/subagents/announce/subagent-announce-controller-source.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { buildRequesterSettleWakeIdentity } from "../agents/subagents/registry/subagent-requester-settle-identity.js";
import { captureRequesterContinuationCaller } from "../agents/subagents/requester-cron-authority.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveDefaultSessionStorePath } from "../config/sessions/paths.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { attachSessionControllerInputOperation } from "../sessions/session-controller.mailbox-claim.js";
import {
  bindSessionControllerSource,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
} from "../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import { ensureGatewayOwnerProfile } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "./chat-abort.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "./session-restart-resume.js";
import {
  pendingYieldWake,
  persistYieldedRun,
  spyOnResumeSources,
} from "./session-restart-resume.lifecycle.test-support.js";

const restartConfig = (): OpenClawConfig => ({
  agents: { entries: { main: {} } },
  commands: { ownerAllowFrom: ["discord:111", "discord:222"] },
});

function requesterAuthority(cfg: OpenClawConfig, senderId = "111") {
  const principal = expectDefined(
    decideChannelOwnerPrincipal(cfg, { channelId: "discord", accountId: "default", senderId }),
    "configured restart requester",
  );
  return captureChannelOperatorRunAuthority({ ...principal, getRuntimeConfig: () => cfg });
}

function recordedRequester(cfg: OpenClawConfig, senderId = "111") {
  return expectDefined(
    captureQueuedOperatorRecoverySource(requesterAuthority(cfg, senderId)),
    "recorded restart requester",
  );
}

it.each([
  "missing",
  "saved",
  "live-before-backend",
  "preparing-completion",
  "preparing-reopened-completion",
  "preparing-individual-completion",
] as const)(
  "keeps a later yielded root's requester separate from its adopted child (%s)",
  (custody) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = restartConfig();
      setRuntimeConfigSnapshot(cfg);
      const originalSource = recordedRequester(cfg, "111");
      const laterAuthority = requesterAuthority(cfg, "222");
      const laterSource = expectDefined(
        captureQueuedOperatorRecoverySource(laterAuthority),
        "later requester's source",
      );
      const root = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:adopted-root",
        sessionId: "adopted-root",
      };
      const laterRunId = "later-requester-run";
      const lifecycleRevision = "adopted-root-revision";
      replaceSessionEntrySync(root, {
        sessionId: root.sessionId,
        lifecycleRevision,
        activeWriterRunId: laterRunId,
        updatedAt: 100,
      });
      await persistYieldedRun(root, laterRunId);
      if (custody === "saved") {
        replaceSessionEntrySync(root, {
          ...loadExactSessionEntry(root)!.entry,
          resumeAfterRestart: { sourceRunId: laterRunId, operatorSource: laterSource },
        });
      }
      const childRunId = "original-child-run";
      const childSessionKey = "agent:main:subagent:adopted-child";
      const childSessionId = "adopted-child";
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: childSessionKey },
        {
          sessionId: childSessionId,
          updatedAt: 1,
          createdVia: "spawn",
          spawnedBy: root.sessionKey,
          parentSessionKey: root.sessionKey,
        },
      );
      const child = createSubagentRunRecord({
        runId: childRunId,
        childSessionKey,
        childAgentId: "main",
        childSessionIdentity: { sessionId: childSessionId },
        requesterSessionKey: root.sessionKey,
        requesterAgentId: "main",
        requesterOperatorSource: originalSource,
        completionRequesterSessionId: root.sessionId,
        completionRequesterLifecycleRevision: lifecycleRevision,
        expectsCompletionMessage: true,
        requesterSettleWake: pendingYieldWake(laterRunId, childRunId),
      });
      subagentRuns.set(childRunId, child);
      const claim = claimAgentRunContext(
        childRunId,
        { agentId: "main", sessionKey: childSessionKey, sessionId: childSessionId },
        { trackOwner: true, ownsContext: true },
      );
      const { resume, resumedSources } = spyOnResumeSources("adopted-root-resume");
      try {
        if (
          custody === "live-before-backend" ||
          custody === "preparing-completion" ||
          custody === "preparing-reopened-completion" ||
          custody === "preparing-individual-completion"
        ) {
          const completion =
            custody === "preparing-completion" || custody === "preparing-reopened-completion"
              ? buildRequesterSettleWakeIdentity({
                  requesterSessionKey: root.sessionKey,
                  requesterAgentId: root.agentId,
                  batchRunIds: [childRunId],
                })
              : undefined;
          const controllerInput =
            custody === "preparing-individual-completion"
              ? expectDefined(
                  await reserveSubagentCompletionControllerSource(child, "individual-completion"),
                  "reserved individual completion input",
                )
              : completion
                ? expectDefined(
                    await reserveSubagentControllerSource(
                      child,
                      completion.batchKey,
                      completion.runId,
                      captureRequesterContinuationCaller({
                        requesterSessionKey: root.sessionKey,
                        requesterSessionId: root.sessionId,
                        requesterAgentId: root.agentId,
                        batch: [child],
                        rearmGeneration: undefined,
                        runId: completion.runId,
                        isCurrent: () => subagentRuns.get(childRunId) === child,
                      }),
                    ),
                    "reserved child-settlement input",
                  )
                : undefined;
          if (custody === "preparing-individual-completion") {
            expect(controllerInput?.continuationCaller).toBeUndefined();
          }
          await withSessionTurn({ ...root, controllerInput }, async (operation) => {
            const active = expectDefined(operation, "independent interrupted requester");
            await active.bindToolAuthoritySnapshotAsync({
              personalToolOwner: {
                operatorAuthority: controllerInput
                  ? requesterAuthority(cfg, "111")
                  : laterAuthority,
              },
              fingerprint: () => "adopted-restart-policy",
              fingerprintAsync: async () => "adopted-restart-policy",
              project: () => "adopted-restart-policy",
              projectAsync: async () => "adopted-restart-policy",
            });
            if (custody === "preparing-reopened-completion") {
              const initialEntry = expectDefined(
                loadExactSessionEntry(root)?.entry,
                "yielded requester entry",
              );
              expect(initialEntry.endedAt).toBe(120);
              const prepared = await persistAgentSession({
                ...root,
                storePath: resolveDefaultSessionStorePath(root.agentId),
                sessionStore: { [root.sessionKey]: initialEntry },
                initialEntry,
                entry: {
                  ...initialEntry,
                  updatedAt: Date.now(),
                  status: undefined,
                  abortedLastRun: false,
                  endedAt: undefined,
                  lastRunError: undefined,
                },
                shouldPersist: (current) =>
                  current?.sessionId === root.sessionId &&
                  current.lifecycleRevision === lifecycleRevision,
              });
              expect(prepared).toMatchObject({
                sessionId: root.sessionId,
                lifecycleRunId: laterRunId,
                activeWriterRunId: laterRunId,
                lifecycleRevision,
              });
              expect(loadExactSessionEntry(root)?.entry.endedAt).toBeUndefined();
            }
            await persistRunningSessionsForRestart({ cfg });
          });
        } else {
          await persistRunningSessionsForRestart({ cfg });
        }
        const unavailable =
          custody === "missing" ||
          custody === "preparing-completion" ||
          custody === "preparing-reopened-completion" ||
          custody === "preparing-individual-completion";
        expect(loadExactSessionEntry(root)?.entry.resumeAfterRestart).toEqual(
          unavailable
            ? { operatorSource: { kind: "unavailable", reason: "no-source" } }
            : {
                ...(custody === "saved" ? { sourceRunId: laterRunId } : {}),
                operatorSource: laterSource,
              },
        );
        expect(subagentRuns.get(childRunId)?.requesterOperatorSource).toEqual(originalSource);
        releaseAgentRunContext(childRunId, claim);
        subagentRuns.retireCompletionAuthority(child);
        const warn = vi.fn();
        await resumeMarkedSessions({
          context: createContext([], () => cfg),
          signal: new AbortController().signal,
          log: { warn },
        });
        expect(resumedSources).toEqual(unavailable ? [] : [laterSource]);
        if (unavailable) {
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining("The original requester's sign-in was not saved"),
          );
        }
      } finally {
        resume.mockRestore();
        releaseAgentRunContext(childRunId, claim);
        subagentRuns.delete(childRunId);
      }
    }),
);

it.each(["nested-hidden", "direct-visible"] as const)(
  "resumes a running %s spawned worker itself, not its finished root",
  (kind) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = restartConfig();
      setRuntimeConfigSnapshot(cfg);
      const profile = ensureGatewayOwnerProfile("Restart owner");
      const leafSource = recordedRequester(cfg);
      const ancestorSource = recordedRequester(cfg, "222");
      const root = { agentId: "main", sessionKey: "agent:main:dashboard:root", sessionId: "root" };
      const coordinator = "agent:main:dashboard:coordinator";
      const worker = kind === "nested-hidden" ? "agent:main:subagent:worker" : coordinator;
      replaceSessionEntrySync(root, {
        sessionId: root.sessionId,
        updatedAt: 1,
        status: "done",
        createdActor: { type: "human", source: "profile", id: profile.id },
      });
      const children = kind === "nested-hidden" ? [coordinator, worker] : [worker];
      for (const [index, childSessionKey] of children.entries()) {
        const parent = index === 0 ? root.sessionKey : coordinator;
        replaceSessionEntrySync(
          { agentId: "main", sessionKey: childSessionKey },
          {
            sessionId: childSessionKey,
            updatedAt: 1,
            createdVia: "spawn",
            spawnedBy: parent,
            parentSessionKey: parent,
          },
        );
        subagentRuns.set(
          childSessionKey,
          createSubagentRunRecord({
            runId: childSessionKey,
            childSessionKey,
            childAgentId: "main",
            requesterSessionKey: parent,
            requesterAgentId: "main",
            requesterOperatorSource: childSessionKey === worker ? leafSource : ancestorSource,
            ...(childSessionKey !== worker ? { endedAt: 1 } : {}),
          }),
        );
      }
      const claim = claimAgentRunContext(
        worker,
        { agentId: "main", sessionKey: worker, sessionId: worker },
        { trackOwner: true, ownsContext: true },
      );
      const { resume, resumedSources } = spyOnResumeSources("ancestry-resume");
      try {
        await persistRunningSessionsForRestart({ cfg });
        expect(loadExactSessionEntry(root)?.entry.resumeAfterRestart).toBeUndefined();
        for (const sessionKey of children) {
          const marker = loadExactSessionEntry({ agentId: "main", sessionKey })?.entry
            .resumeAfterRestart;
          if (sessionKey === worker) {
            expect(marker).toMatchObject({ operatorSource: leafSource });
          } else {
            expect(marker).toBeUndefined();
          }
        }
        releaseAgentRunContext(worker, claim);
        for (const sessionKey of children) {
          subagentRuns.delete(sessionKey);
        }
        if (kind === "nested-hidden") {
          return;
        }
        await resumeMarkedSessions({
          context: createContext([], () => cfg),
          signal: new AbortController().signal,
          log: { warn() {} },
        });
        expect(resumedSources).toEqual([leafSource]);
        expect(resume.mock.calls.map(([, options]) => options.sessionKey)).toEqual([worker]);
        expect(
          loadExactSessionEntry({ agentId: "main", sessionKey: worker })?.entry.resumeAfterRestart,
        ).toBeUndefined();
      } finally {
        resume.mockRestore();
        releaseAgentRunContext(worker, claim);
        for (const sessionKey of children) {
          subagentRuns.delete(sessionKey);
        }
      }
    }),
);

it("resumes an independent session itself, not the creator of its earlier follow-up", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const creator = { agentId: "main", sessionKey: "agent:main:dashboard:creator" };
    const worker = { agentId: "main", sessionKey: "agent:main:dashboard:independent" };
    replaceSessionEntrySync(creator, { sessionId: "creator", updatedAt: 1, status: "done" });
    replaceSessionEntrySync(worker, {
      sessionId: "independent",
      updatedAt: 1,
      createdVia: "spawn",
      createdIndependently: true,
      spawnedBy: creator.sessionKey,
      parentSessionKey: creator.sessionKey,
      spawnDepth: 1,
    });
    const earlierRunId = "earlier-follow-up";
    subagentRuns.set(
      earlierRunId,
      createSubagentRunRecord({
        runId: earlierRunId,
        childSessionKey: worker.sessionKey,
        childAgentId: "main",
        childSessionIdentity: { sessionId: "independent" },
        requesterSessionKey: creator.sessionKey,
        requesterAgentId: "main",
        endedAt: 1,
      }),
    );
    const runId = "running-follow-up";
    const claim = claimAgentRunContext(
      runId,
      { ...worker, sessionId: "independent" },
      { trackOwner: true, ownsContext: true },
    );
    try {
      await persistRunningSessionsForRestart({ cfg });
      expect(loadExactSessionEntry(worker)?.entry.resumeAfterRestart).toBeDefined();
      expect(loadExactSessionEntry(creator)?.entry.resumeAfterRestart).toBeUndefined();
    } finally {
      releaseAgentRunContext(runId, claim);
      subagentRuns.delete(earlierRunId);
    }
  }));

it.each(["delegated", "ordinary"] as const)(
  "keeps chat recovery in its physical store when the same key in another store is %s",
  (kind) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const cfg = restartConfig();
      setRuntimeConfigSnapshot(cfg);
      const source = recordedRequester(cfg);
      const key = "agent:main:dashboard:retained";
      const parentKey = "agent:main:dashboard:parent";
      const chat = {
        agentId: "main",
        sessionKey: key,
        sessionId: "chat",
        storePath: state.statePath("chat.sqlite"),
      };
      const other = { ...chat, sessionId: "other", storePath: state.statePath("other.sqlite") };
      const parent = { ...other, sessionKey: parentKey, sessionId: "parent" };
      const spawn = { createdVia: "spawn" as const, spawnedBy: parentKey, spawnDepth: 1 };
      replaceSessionEntrySync(chat, { sessionId: chat.sessionId, updatedAt: 1, ...spawn });
      replaceSessionEntrySync(other, {
        sessionId: other.sessionId,
        updatedAt: 1,
        ...(kind === "delegated" ? spawn : {}),
      });
      replaceSessionEntrySync(parent, { sessionId: parent.sessionId, updatedAt: 1 });
      const runId = "other-store-spawn";
      if (kind === "delegated") {
        subagentRuns.set(
          runId,
          createSubagentRunRecord({
            runId,
            childSessionKey: key,
            childAgentId: "main",
            childSessionIdentity: { sessionId: other.sessionId },
            requesterSessionKey: parentKey,
            requesterAgentId: "main",
            requesterStorePath: other.storePath,
            requesterOperatorSource: source,
          }),
        );
      }
      const rpc = registerChatAbortController({
        ...chat,
        runId: "direct-chat",
        kind: "chat-send",
        timeoutMs: 30_000,
        target: captureSessionTarget({
          ...chat,
          storeScope: chat.storePath,
          physicalStorePath: chat.storePath,
          incarnation: chat.sessionId,
        }),
      });
      try {
        const controllerInput = expectDefined(rpc.entry, "registered chat").input;
        await withSessionTurn(other, () =>
          withSessionTurn({ ...chat, controllerInput }, () =>
            persistRunningSessionsForRestart({ cfg }),
          ),
        );
        expect(loadExactSessionEntry(chat)?.entry.resumeAfterRestart).toMatchObject({
          directChat: true,
        });
        expect(loadExactSessionEntry(other)?.entry.resumeAfterRestart).toEqual(
          kind === "delegated"
            ? undefined
            : { operatorSource: { kind: "unavailable", reason: "no-source" } },
        );
        expect(loadExactSessionEntry(parent)?.entry.resumeAfterRestart).toEqual(
          kind === "delegated" ? { operatorSource: source } : undefined,
        );
      } finally {
        rpc.cleanup();
        subagentRuns.delete(runId);
      }
    }),
);

it.each([
  {
    input: "event",
    delegated: "finished",
    internalEventExecution: { onStarted() {}, onTerminal() {} },
    inputProvenance: { kind: "internal_system", sourceTool: "exec" },
  },
  {
    input: "event",
    delegated: "live",
    internalEventExecution: { onStarted() {}, onTerminal() {} },
    inputProvenance: { kind: "internal_system", sourceTool: "exec" },
  },
  {
    input: "event",
    delegated: "yielded",
    internalEventExecution: { onStarted() {}, onTerminal() {} },
    inputProvenance: { kind: "internal_system", sourceTool: "exec" },
  },
  {
    input: "goal continuation",
    delegated: "finished",
    internalEventExecution: undefined,
    inputProvenance: { kind: "internal_system", sourceTool: "session_goal_continue" },
  },
  {
    input: "unnamed internal",
    delegated: "finished",
    internalEventExecution: undefined,
    inputProvenance: { kind: "internal_system" },
  },
  {
    input: "sessions_send",
    delegated: "finished",
    internalEventExecution: undefined,
    inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
  },
] as const)(
  "assigns a visible chat's $input turn to its owner when the delegated run is $delegated",
  ({ delegated, internalEventExecution, inputProvenance }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = restartConfig();
      setRuntimeConfigSnapshot(cfg);
      const delegatedSource = recordedRequester(cfg, "222");
      const parent = { agentId: "main", sessionKey: "agent:main:main", sessionId: "parent" };
      const chat = { agentId: "main", sessionKey: "agent:main:dashboard:chat", sessionId: "chat" };
      replaceSessionEntrySync(parent, {
        sessionId: parent.sessionId,
        updatedAt: 1,
        status: "done",
      });
      replaceSessionEntrySync(chat, {
        sessionId: chat.sessionId,
        updatedAt: 1,
        createdVia: "spawn",
        spawnedBy: parent.sessionKey,
        parentSessionKey: parent.sessionKey,
        spawnDepth: 1,
      });
      const runId = "delegated-run";
      subagentRuns.set(
        runId,
        createSubagentRunRecord({
          runId,
          childSessionKey: chat.sessionKey,
          childAgentId: chat.agentId,
          childSessionIdentity: { sessionId: chat.sessionId },
          requesterSessionKey: parent.sessionKey,
          requesterAgentId: parent.agentId,
          requesterOperatorSource: delegatedSource,
          ...(delegated === "live" ? {} : { endedAt: 1 }),
          ...(delegated === "yielded" ? { pauseReason: "sessions_yield" } : {}),
        }),
      );
      const claim =
        delegated === "live"
          ? claimAgentRunContext(runId, chat, { trackOwner: true, ownsContext: true })
          : undefined;
      const target = captureSessionTarget({
        ...chat,
        incarnation: chat.sessionId,
        storeScope: resolveDefaultSessionStorePath(chat.agentId),
      });
      const operation = createReplyOperation({ ...chat, target, resetTriggered: false });
      const source = createQueueTestRun(
        { prompt: "Background result", operatorAuthority: requesterAuthority(cfg, "111") },
        {
          ...chat,
          internalEventExecution,
          inputProvenance,
        },
      );
      const input = reserveSessionControllerSource(chat.sessionKey, {
        target,
        policy: { mode: "followup" },
      });
      bindSessionControllerSource(input, source);
      attachSessionControllerInputOperation(source, operation);
      try {
        await persistRunningSessionsForRestart({ cfg });
        expect(loadExactSessionEntry(parent)?.entry.resumeAfterRestart).toEqual(
          delegated === "yielded" ? { operatorSource: delegatedSource } : undefined,
        );
        const sourcePolicy = { settings: {}, sender: {} };
        expect(loadExactSessionEntry(chat)?.entry.resumeAfterRestart).toEqual(
          {
            finished: {
              directChat: true,
              operatorSource: recordedRequester(cfg, "111"),
              sourcePolicy,
            },
            live: { operatorSource: delegatedSource, sourcePolicy },
            yielded: undefined,
          }[delegated],
        );
      } finally {
        operation.complete();
        releaseSessionControllerClaim(input.claim!);
        await input.claim!.settlement.promise;
        if (claim) {
          releaseAgentRunContext(runId, claim);
        }
        subagentRuns.delete(runId);
      }
    }),
);
