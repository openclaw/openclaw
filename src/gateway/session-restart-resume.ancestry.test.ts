import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRegistryLog } from "../agents/subagents/registry/subagent-registry-lifecycle-log.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { prepareSessionEventInput } from "../auto-reply/reply/session-event-context.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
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
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "./session-restart-resume.js";

const restartConfig = (): OpenClawConfig => ({
  agents: { entries: { main: {} } },
  commands: { ownerAllowFrom: ["discord:111", "discord:222"] },
});

function recordedRequester(cfg: OpenClawConfig, senderId = "111") {
  const principal = expectDefined(
    decideChannelOwnerPrincipal(cfg, { channelId: "discord", accountId: "default", senderId }),
    "configured restart requester",
  );
  return expectDefined(
    captureQueuedOperatorRecoverySource(
      captureChannelOperatorRunAuthority({ ...principal, getRuntimeConfig: () => cfg }),
    ),
    "recorded restart requester",
  );
}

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
