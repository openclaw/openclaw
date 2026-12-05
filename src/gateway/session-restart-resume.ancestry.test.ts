import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { persistAgentSession } from "../agents/command/attempt-execution.shared.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import {
  reserveSubagentCompletionControllerSource,
  reserveSubagentControllerSource,
} from "../agents/subagents/announce/subagent-announce-controller-source.js";
import { subagentRegistryLog } from "../agents/subagents/registry/subagent-registry-lifecycle-log.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { buildRequesterSettleWakeIdentity } from "../agents/subagents/registry/subagent-requester-settle-identity.js";
import { captureRequesterContinuationCaller } from "../agents/subagents/requester-cron-authority.js";
import { prepareSessionEventInput } from "../auto-reply/reply/session-event-context.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveDefaultSessionStorePath } from "../config/sessions/paths.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import * as sessionEntryReads from "../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import { ensureGatewayOwnerProfile } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "./chat-abort.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "./session-restart-resume.js";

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
      for (const event of [
        { ts: 100, data: { phase: "start", startedAt: 100 } },
        {
          ts: 120,
          data: {
            phase: "end",
            yielded: true,
            livenessState: "paused",
            stopReason: "end_turn",
          },
        },
      ]) {
        await persistGatewaySessionLifecycleEvent({
          sessionKey: root.sessionKey,
          event: { ...event, runId: laterRunId, sessionId: root.sessionId },
        });
      }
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
        requesterSettleWake: {
          status: "pending",
          attemptCount: 0,
          requesterYieldBatch: true,
          requesterRunId: laterRunId,
          batchRunIds: [childRunId],
        },
      });
      subagentRuns.set(childRunId, child);
      const claim = claimAgentRunContext(
        childRunId,
        { agentId: "main", sessionKey: childSessionKey, sessionId: childSessionId },
        { trackOwner: true, ownsContext: true },
      );
      const resumedSources: Array<QueuedOperatorRecoverySource | undefined> = [];
      const resume = vi
        .spyOn(sessionEvents, "enqueueSessionEventForHost")
        .mockImplementation((text, options) => {
          resumedSources.push(
            captureQueuedOperatorRecoverySource(
              prepareSessionEventInput(text, options).operatorAuthority,
            ),
          );
          return {
            accepted: Promise.resolve({ ok: true }),
            id: "adopted-root-resume",
            settled: Promise.resolve({
              status: "completed",
              executionStarted: true,
              delivered: false,
            }),
            cancel: () => false,
          };
        });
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
              // The agent-command preparation writer clears terminal display fields before
              // its backend starts; the preceding yielded lifecycle still owns the row.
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
        // Once completion custody ends, the current yield needs ordinary root reconciliation.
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
  "resumes only the finished root of a running %s spawned worker",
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
      const resumedSources: Array<QueuedOperatorRecoverySource | undefined> = [];
      const resume = vi
        .spyOn(sessionEvents, "enqueueSessionEventForHost")
        .mockImplementation((text, options) => {
          resumedSources.push(
            captureQueuedOperatorRecoverySource(
              prepareSessionEventInput(text, options).operatorAuthority,
            ),
          );
          return {
            accepted: Promise.resolve({ ok: true }),
            id: "ancestry-resume",
            settled: Promise.resolve({
              status: "completed",
              executionStarted: true,
              delivered: false,
            }),
            cancel: () => false,
          };
        });
      try {
        await persistRunningSessionsForRestart({ cfg });
        expect(loadExactSessionEntry(root)?.entry.resumeAfterRestart).toEqual({
          operatorSource: leafSource,
        });
        for (const sessionKey of children) {
          expect(
            loadExactSessionEntry({ agentId: "main", sessionKey })?.entry.resumeAfterRestart,
          ).toBeUndefined();
        }
        releaseAgentRunContext(worker, claim);
        for (const sessionKey of children) {
          subagentRuns.delete(sessionKey);
        }
        await resumeMarkedSessions({
          context: createContext([], () => cfg),
          signal: new AbortController().signal,
          log: { warn() {} },
        });
        expect(resume).toHaveBeenCalledTimes(1);
        expect(resumedSources).toEqual([leafSource]);
        expect(resume.mock.calls.map(([, options]) => options.sessionKey)).toEqual([
          root.sessionKey,
        ]);
        expect(loadExactSessionEntry(root)?.entry.resumeAfterRestart).toBeUndefined();
      } finally {
        resume.mockRestore();
        releaseAgentRunContext(worker, claim);
        for (const sessionKey of children) {
          subagentRuns.delete(sessionKey);
        }
      }
    }),
);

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
        // Admit the other store first: neither its route nor its marker may absorb this chat.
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

it.each([false, true])("isolates failed ancestry (direct owner: %s)", (directOwner) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = restartConfig();
    setRuntimeConfigSnapshot(cfg);
    const source = recordedRequester(cfg);
    const profile = ensureGatewayOwnerProfile("Restart owner");
    const roots = ["healthy-first", "broken", "healthy-last"].map((name) => ({
      agentId: "main",
      sessionKey: `agent:main:dashboard:${name}`,
      sessionId: name,
    }));
    const claims = roots.map((root) => {
      replaceSessionEntrySync(root, {
        sessionId: root.sessionId,
        updatedAt: 1,
        status: "done",
        createdActor: { type: "human", source: "profile", id: profile.id },
      });
      const worker = `agent:main:subagent:${root.sessionId}`;
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: worker },
        {
          sessionId: worker,
          updatedAt: 1,
          createdVia: "spawn",
          spawnedBy: root.sessionKey,
          parentSessionKey: root.sessionKey,
        },
      );
      subagentRuns.set(
        worker,
        createSubagentRunRecord({
          runId: worker,
          childSessionKey: worker,
          childAgentId: "main",
          requesterSessionKey: root.sessionKey,
          requesterAgentId: "main",
          requesterOperatorSource: source,
        }),
      );
      return {
        worker,
        claim: claimAgentRunContext(
          worker,
          { agentId: "main", ...(directOwner ? { sessionKey: worker, sessionId: worker } : {}) },
          { trackOwner: true, ownsContext: directOwner },
        ),
      };
    });
    const brokenWorker = expectDefined(claims[1], "broken claim").worker;
    const healthyRoots = [
      expectDefined(roots[0], "first root").sessionKey,
      expectDefined(roots[2], "last root").sessionKey,
    ];
    const failure = new Error("ancestry metadata unavailable");
    const read = sessionEntryReads.readSessionEntryReadOnlyInWorker;
    const reads = vi
      .spyOn(sessionEntryReads, "readSessionEntryReadOnlyInWorker")
      .mockImplementation((scope) =>
        scope.sessionKey === brokenWorker ? Promise.reject(failure) : read(scope),
      );
    const warn = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
    const resume = vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockReturnValue({
      accepted: Promise.resolve({ ok: true }),
      id: "healthy-root-resume",
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: false }),
      cancel: () => false,
    });
    try {
      await persistRunningSessionsForRestart({ cfg });
      expect(roots.map((root) => loadExactSessionEntry(root)?.entry.resumeAfterRestart)).toEqual([
        { operatorSource: source },
        undefined,
        { operatorSource: source },
      ]);
      expect(warn).toHaveBeenCalledWith(expect.any(String), {
        sessionKey: brokenWorker,
        error: failure,
      });
      for (const { worker, claim } of claims) {
        releaseAgentRunContext(worker, claim);
        subagentRuns.delete(worker);
      }
      await resumeMarkedSessions({
        context: createContext([], () => cfg),
        signal: new AbortController().signal,
        log: { warn() {} },
      });
      expect(resume.mock.calls.map(([, options]) => options.sessionKey).toSorted()).toEqual(
        healthyRoots.toSorted(),
      );
      expect(roots.map((root) => loadExactSessionEntry(root)?.entry.resumeAfterRestart)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
    } finally {
      reads.mockRestore();
      warn.mockRestore();
      resume.mockRestore();
      for (const { worker, claim } of claims) {
        releaseAgentRunContext(worker, claim);
        subagentRuns.delete(worker);
      }
    }
  }),
);
