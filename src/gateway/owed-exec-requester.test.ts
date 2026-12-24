import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { nextEventLoopTurn } from "../../test/helpers/promise.js";
import "../test-utils/prepare-compiled-subprocesses.js";
import { prepareAdoptedDurableProcessNotification } from "../agents/bash-process-durable-notify.js";
import { acknowledgeNotifyOnExitFrom, addSession } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import * as execNotify from "../agents/bash-tools.exec-notify.js";
import type { ParticipationCeiling } from "../agents/participation-ceiling.js";
import { seedSubagentRunForReadTest } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { admitReplyTurn } from "../auto-reply/reply/reply-turn-admission.js";
import * as sessionEventBatch from "../auto-reply/reply/session-event-batch.js";
import { buildSessionEventContext } from "../auto-reply/reply/session-event-context.js";
import * as handoff from "../auto-reply/reply/session-event-handoff.js";
import { readSessionEventTargetOperatorAuthority } from "../auto-reply/reply/session-event-target.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  patchSessionEntryCore,
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { stageSessionPendingInput } from "../config/sessions/session-accessor.pending-inputs.js";
import { isIndexedSessionEntry } from "../config/sessions/session-entry-codec.js";
import * as pendingInputs from "../config/sessions/session-pending-input-history.js";
import {
  addSessionMember,
  setSessionMemberAccess,
} from "../config/sessions/session-sharing-store.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { rotateAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import * as bootLifecycle from "../infra/gateway-boot-lifecycle.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-error.js";
import {
  consumeSelectedSystemEventEntries,
  SystemEventQueueFullError,
} from "../infra/system-events.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import * as workAdmission from "../process/gateway-work-admission.js";
import { chatRef } from "../sessions/chat-ref.js";
import * as owedStore from "../sessions/owed.js";
import { owe, withhold } from "../sessions/owed.js";
import { buildPersistedUserTurnMessage } from "../sessions/user-turn-transcript.message.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "../state/agent-database-admission-error.js";
import { waitForAgentInputAdmission } from "../state/agent-database-preparation-context.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import { ensureCanonicalGatewayOwnerProfile } from "../state/user-profile-writes.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { fillSessionReadQueue } from "./full-queues.test-support.js";
import { decideChannelOwnerPrincipal, readCommandSenderAdmission } from "./operator-admission.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
import {
  captureChannelOperatorRunAuthority,
  prepareGatewayOperatorRunAuthority,
} from "./operator-run-authority.js";
import {
  normalizeGatewayOperatorRecoverySnapshot,
  type QueuedOperatorRecoverySource,
} from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import {
  pairedOperator,
  recoveryFixture,
  type RecoveryFixture,
} from "./operator-run-recovery.test-support.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
import * as inProcess from "./server-in-process-dispatch.js";
import { createOperatorClient } from "./server-plugin-in-process-dispatch.test-support.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";

const owner = { channelId: "discord", accountId: "default", senderId: "111" };
const ownerConfig = { commands: { ownerAllowFrom: ["discord:111"] } };

const woken = (
  target: Parameters<typeof readSessionEventTargetOperatorAuthority>[0] | undefined,
) => {
  const authority = target && readSessionEventTargetOperatorAuthority(target);
  if (!target || !authority) {
    return undefined;
  }
  const owners = Object.fromEntries(
    (["exec", "restart", "tool_handoff"] as const).map((source) => [
      source,
      readCommandSenderAdmission(
        buildSessionEventContext({
          cfg: {},
          agentId: "main",
          sessionKey: "agent:main:main",
          text: "Exec completed.",
          options: { source },
          occurrenceId: `owed-${source}-wake`,
          target,
          assertCurrent() {},
        }),
        [],
        [],
      ).grant.owner,
    ]),
  );
  const answers = new Set(Object.values(owners));
  return { profileId: authority.profileId, owner: answers.size === 1 ? owners.exec : owners };
};

async function exitAfterRestart(
  exec: RecoveryFixture,
  operatorSource?: QueuedOperatorRecoverySource,
  startedByRunId?: string,
  whileNotifying?: (
    process: ReturnType<typeof createProcessSessionFixture>,
    notified: Promise<unknown>,
  ) => Promise<void>,
) {
  const process = createProcessSessionFixture({ id: randomUUID(), backgrounded: true });
  Object.assign(process, {
    agentId: exec.target.agentId,
    sessionKey: exec.target.sessionKey,
    notifyOnExit: true,
    notifyOnExitEmptySuccess: true,
    exited: true,
    exitCode: 0,
    operatorSource,
    startedByRunId,
  });
  await prepareAdoptedDurableProcessNotification(process);
  addSession(process);
  using enqueue = vi
    .spyOn(sessionEventBatch, "enqueueBatchedSessionEventForHost")
    .mockReturnValue({ cancel: () => false, settled: new Promise(() => {}) } as never);
  const notified = withPluginRuntimeGatewayContextResolver(exec.context.resolveGatewayContext, () =>
    execNotify.maybeNotifyOnExit(process, "completed", false),
  );
  await whileNotifying?.(process, notified);
  await notified;
  return enqueue.mock.calls.map(([, options]) => woken(options.expectedTarget));
}

describe("restored process exit after a restart", () => {
  it("keeps the original read-scoped invitation for adopted and queued child completions", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const config: OpenClawConfig = {
        gateway: gatewayWithRole("invited", {
          agents: ["main"],
          sandbox: "required",
          scopes: ["operator.sessions.read"],
          sessions: {
            others: "invited",
            maxInvitedAccess: "send",
            invitedTools: ["read", "exec"],
          },
        }),
      };
      setRuntimeConfigSnapshot(config);
      const requester = ensureProfileForEmail("invited-exec@example.test");
      const creator = ensureProfileForEmail("invited-exec-creator@example.test");
      const captured = await recoveryFixture(stateDir, requester.id, {
        config,
        device: pairedOperator(),
        scopes: ["operator.sessions.read"],
        parentSessionKey: null,
      });
      const root = "/synthetic/invited-exec";
      const target = {
        ...captured.target,
        sessionKey: "agent:main:invited-exec",
        sessionId: "invited-exec",
      };
      const entry: typeof captured.entry = {
        ...captured.entry,
        sessionId: target.sessionId,
        visibility: "read-only",
        permissionMode: "full",
        sessionRoot: root,
        createdActor: { type: "human", source: "profile", id: creator.id },
      };
      await replaceSessionEntry(target, entry);
      const exec = { ...captured, target, entry };
      await addSessionMember(exec.target, {
        identityId: requester.id,
        addedBy: creator.id,
        access: "send",
      });
      const ceiling: ParticipationCeiling = {
        kind: "send",
        profileId: requester.id,
        sessionKey: exec.target.sessionKey,
        tools: ["read", "exec"],
        permission: "guarded",
        source: {
          agentId: "main",
          sessionId: exec.target.sessionId,
          lifecycleRevision: "original-lifecycle",
          creatorProfileId: creator.id,
          root,
        },
      };
      const snapshot = normalizeGatewayOperatorRecoverySnapshot({
        ...exec.snapshot,
        version: 2,
        participationCeiling: ceiling,
      });
      if (!snapshot) {
        throw new Error("Invalid participant fixture");
      }
      const source = { kind: "gateway", snapshot } as const;
      const admitted = await execNotify.captureOwedRequesterTarget(
        chatRef(exec.target),
        source,
        exec.context,
        () => {},
      );
      admitted.release();
      expect(await exitAfterRestart(exec, source)).toEqual([
        { profileId: requester.id, owner: false },
      ]);
      const child = {
        ...exec.target,
        sessionKey: "agent:main:subagent:invited-exec",
        sessionId: "invited-exec-child",
      };
      await upsertSessionEntryCore(child, {
        sessionId: child.sessionId,
        updatedAt: 1,
        spawnedBy: exec.target.sessionKey,
        parentSessionKey: exec.target.sessionKey,
        delegatedOperatorSource: source,
        createdActor: { type: "human", source: "profile", id: requester.id },
      });
      seedSubagentRunForReadTest({
        runId: "launch-A",
        childSessionKey: child.sessionKey,
        childSessionIdentity: { sessionId: child.sessionId },
        requesterSessionKey: exec.target.sessionKey,
        requesterDisplayKey: exec.target.sessionKey,
        task: "Wait for the background command",
        cleanup: "keep",
        pauseReason: "sessions_yield",
      });
      await exitAfterRestart({ ...exec, target: child }, source, "launch-A");
      let admittedCompletion: ReturnType<typeof admitReplyTurn> | undefined;
      using wake = vi
        .spyOn(execNotify, "wakeOwedExec")
        .mockImplementation(async (_owed, options) => {
          const completionTarget = options?.expectedTarget;
          if (!completionTarget) {
            throw new Error("Missing recovered completion target");
          }
          admittedCompletion = admitReplyTurn({
            ...child,
            operatorAuthority: readSessionEventTargetOperatorAuthority(completionTarget),
            kind: "queued_followup",
            resetTriggered: false,
            resolveGatewayContext: exec.context.resolveGatewayContext,
          });
          await admittedCompletion.then(
            (admission) => {
              if (admission.status === "owned") {
                admission.operation.complete();
              }
            },
            () => {},
          );
        });
      await continueSessionQueuedInputs(exec.context, child, {
        signal: new AbortController().signal,
        assertCurrent() {},
      });
      expect(wake).toHaveBeenCalledTimes(1);
      expect(wake.mock.calls[0]?.[0].originFacts).toHaveProperty("sourceRunId", "launch-A");
      await wake.mock.results[0]?.value;
      expect((await admittedCompletion)?.status).toBe("owned");
      const wakeTarget = wake.mock.calls[0]?.[1]?.expectedTarget;
      expect(
        wakeTarget && readSessionEventTargetOperatorAuthority(wakeTarget)?.participationCeiling,
      ).toEqual(ceiling);
      const unrelated = {
        ...child,
        sessionKey: "agent:main:unrelated-exec",
        sessionId: "unrelated-exec",
      };
      await upsertSessionEntryCore(unrelated, {
        sessionId: unrelated.sessionId,
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: requester.id },
      });
      await expect(
        execNotify.captureOwedRequesterTarget(chatRef(unrelated), source, exec.context, () => {}),
      ).rejects.toThrow();
      await setSessionMemberAccess(exec.target, { identityId: requester.id, access: "read" });
      for (const destination of [exec.target, child]) {
        await expect(
          execNotify.captureOwedRequesterTarget(
            chatRef(destination),
            source,
            exec.context,
            () => {},
          ),
        ).rejects.toThrow();
      }
    }));

  it("admits recovered exec work only in a target allowed by the requester's sandbox policy", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const config: OpenClawConfig = {
        gateway: gatewayWithRole("writer", {
          scopes: ["operator.write"],
          agents: "*",
          sessions: { others: "none" },
          sandbox: "required",
        }),
      };
      setRuntimeConfigSnapshot(config);
      const requester = ensureProfileForEmail("sandbox-exec@example.test");
      setUserProfileRole(requester.id, "writer");
      const exec = await recoveryFixture(stateDir, requester.id, {
        config,
        device: pairedOperator(),
        scopes: ["operator.write"],
      });
      const source = captureQueuedOperatorRecoverySource(exec.sourceAuthority);
      expect(await exitAfterRestart(exec, source)).toEqual([]);
      const sandboxed = await recoveryFixture(stateDir, requester.id, {
        config,
        device: pairedOperator(),
        scopes: ["operator.write"],
        sessionKey: "agent:main:sandboxed-recovery",
        sandbox: "required",
      });
      expect(await exitAfterRestart(sandboxed, source)).toEqual([
        { profileId: requester.id, owner: false },
      ]);
    }));

  it("keeps missing and explicitly unavailable requester custody from becoming the session owner", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      setRuntimeConfigSnapshot({});
      const requester = ensureProfileForEmail("unknown-exec@example.test");
      const exec = await recoveryFixture(stateDir, requester.id, { device: pairedOperator() });
      for (const source of [undefined, { kind: "unavailable", reason: "decode-failed" } as const]) {
        expect(await exitAfterRestart(exec, source)).toEqual([]);
      }
      expect(
        (await pendingInputs.listSessionPendingInputs(exec.target)).items.map((row) => row.state),
      ).toEqual(["cancelled", "cancelled"]);
      const reports = (await loadTranscriptEvents(exec.target))
        .filter(isIndexedSessionEntry)
        .filter((event) => event.type === "custom_message");
      expect(reports).toEqual([
        expect.objectContaining({
          content: expect.stringContaining("Command output recovered after restart."),
          display: true,
          excludeFromContext: true,
        }),
      ]);
    }));
  it.each([
    {
      requester: "member",
      scopes: ["operator.sessions.write"],
      sessionOwner: "gateway",
      owner: false,
    },
    { requester: "admin", scopes: ["operator.admin"], sessionOwner: "person", owner: true },
  ])("wakes a $requester's job as that requester", (cell) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      setRuntimeConfigSnapshot({});
      const requester = ensureProfileForEmail("exec-requester@example.test");
      const exec = await recoveryFixture(stateDir, requester.id, {
        device: pairedOperator(),
        scopes: cell.scopes,
      });
      const sessionOwner =
        cell.sessionOwner === "gateway"
          ? GATEWAY_OWNER_PROFILE_ID
          : ensureProfileForEmail("session-owner@example.test").id;
      await patchSessionEntryCore(
        exec.target,
        () => ({ createdActor: { type: "human", source: "profile", id: sessionOwner } }),
        { skipMaintenance: true },
      );
      const source = captureQueuedOperatorRecoverySource(exec.sourceAuthority);
      expect(await exitAfterRestart(exec, source)).toEqual([
        { profileId: requester.id, owner: cell.owner },
      ]);
      const [row] = (await pendingInputs.listSessionPendingInputs(exec.target)).items;
      expect(row?.message).toMatchObject({ originFacts: { operatorSource: source } });
    }),
  );

  it("never repeats a result that was read while a full queue refused its requester check", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      setRuntimeConfigSnapshot({});
      const requester = ensureProfileForEmail("exec-requester@example.test");
      const exec = await recoveryFixture(stateDir, requester.id, {
        device: pairedOperator(),
        scopes: ["operator.admin"],
      });
      const source = captureQueuedOperatorRecoverySource(exec.sourceAuthority);
      using wake = vi.spyOn(execNotify, "wakeOwedExec").mockResolvedValue();
      const wakes = await exitAfterRestart(exec, source, undefined, async (process, notified) => {
        // Only the requester check is refused: the save itself has a priority read.
        const reads = fillSessionReadQueue();
        try {
          await delay(1_000);
          acknowledgeNotifyOnExitFrom(process, exec.target);
          // A reset waits for this, so it must not wait for the queue to drain.
          await expect(Promise.race([notified.then(() => "ended"), delay(5_000)])).resolves.toBe(
            "ended",
          );
          await execNotify.settleExecCompletionSaves(3_000);
        } finally {
          await reads.release();
        }
      });
      expect(wakes).toEqual([]);
      const { items } = await pendingInputs.listSessionPendingInputs(exec.target);
      expect(items.map(({ state, endCause }) => ({ state, endCause }))).toEqual([
        { state: "cancelled", endCause: "user-stop" },
      ]);
      await continueSessionQueuedInputs(exec.context, exec.target, {
        signal: new AbortController().signal,
        assertCurrent() {},
      });
      expect(wake).not.toHaveBeenCalled();
    }));

  it("keeps the result visible with its cause when the requester lost session write", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      setRuntimeConfigSnapshot({});
      const requester = ensureProfileForEmail("exec-requester@example.test");
      const exec = await recoveryFixture(stateDir, requester.id, {
        device: pairedOperator(),
        scopes: ["operator.read"],
      });
      const source = captureQueuedOperatorRecoverySource(exec.sourceAuthority);
      expect(await exitAfterRestart(exec, source)).toEqual([]);
      const [row] = (await pendingInputs.listSessionPendingInputs(exec.target)).items;
      expect(row && { state: row.state, endCause: row.endCause }).toEqual({
        state: "cancelled",
        endCause: "revoked",
      });
    }));
});

describe("configured channel owner's saved work after a restart", () => {
  async function ownerFixture(stateDir: string) {
    setRuntimeConfigSnapshot(ownerConfig);
    const member = ensureProfileForEmail("guild-member@example.test");
    const exec = await recoveryFixture(stateDir, member.id, { device: pairedOperator() });
    exec.setConfig(ownerConfig);
    const principal = decideChannelOwnerPrincipal(ownerConfig, owner);
    const authority =
      principal &&
      captureChannelOperatorRunAuthority({ ...principal, getRuntimeConfig: () => ownerConfig });
    const source = captureQueuedOperatorRecoverySource(authority);
    expect(source).toEqual({ kind: "channel-owner", sender: owner });
    const oweExec = (id: string, operatorSource?: QueuedOperatorRecoverySource) =>
      owe({
        id,
        to: chatRef(exec.target),
        kind: "exec",
        text: `Exec completed (${id}, code 0)`,
        ...(operatorSource ? { originFacts: { operatorSource } } : {}),
      });
    const replay = async () => {
      using wake = vi.spyOn(execNotify, "wakeOwedExec").mockResolvedValue();
      await continueSessionQueuedInputs(exec.context, exec.target, {
        signal: new AbortController().signal,
        assertCurrent: () => {},
      });
      return wake.mock.calls.map(([owed, options]) => [owed.id, woken(options?.expectedTarget)]);
    };
    return { exec, source, oweExec, replay };
  }

  function trackReplay(signal = new AbortController().signal) {
    const work: Array<ReturnType<typeof continueSessionQueuedInputs>> = [];
    return {
      signal,
      assertCurrent() {},
      onPending(pending: ReturnType<typeof continueSessionQueuedInputs>) {
        work.push(pending);
      },
      async settle() {
        expect(work).toHaveLength(1);
        return await work.shift();
      },
    };
  }

  it("rechecks a waiting result after the earlier command settles", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      await oweExec("exec:first", source);
      await oweExec("exec:waiting", source);
      const held = Promise.withResolvers<void>();
      using wake = vi.spyOn(execNotify, "wakeOwedExec").mockReturnValue(held.promise);
      const work = trackReplay();
      try {
        await continueSessionQueuedInputs(exec.context, exec.target, work);
        expect(wake).toHaveBeenCalledTimes(1);
        exec.setConfig({ commands: { ownerAllowFrom: ["discord:999"] } });
      } finally {
        held.resolve();
      }
      expect(await work.settle()).toBeUndefined();
      expect(wake.mock.calls.map(([owed]) => owed.id)).toEqual(["exec:first"]);
      expect((await pendingInputs.listSessionPendingInputs(exec.target)).items).toContainEqual(
        expect.objectContaining({
          message: expect.objectContaining({ idempotencyKey: "exec:waiting" }),
          state: "cancelled",
          endCause: "revoked",
        }),
      );
    }));

  it("keeps saved exits in order across authority and read retries, skipping withdrawals", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      for (const id of ["exec:first", "exec:retry", "exec:withdrawn", "exec:last"]) {
        await oweExec(id, source);
      }
      const held = Promise.withResolvers<void>();
      using admit = vi.spyOn(execNotify, "captureOwedRequesterTarget");
      using wake = vi
        .spyOn(execNotify, "wakeOwedExec")
        .mockResolvedValue()
        .mockReturnValueOnce(held.promise);
      const work = trackReplay();
      using read = vi.spyOn(pendingInputs, "readSessionQueuedInputPage");
      try {
        expect(await continueSessionQueuedInputs(exec.context, exec.target, work)).toBeUndefined();
        expect(admit).toHaveBeenCalledTimes(1);
        await withhold(
          { id: "exec:withdrawn", to: chatRef(exec.target), kind: "exec", text: "" },
          "user-stop",
        );
        read.mockClear().mockRejectedValueOnce(new Error("Pending input read interrupted"));
        admit.mockRejectedValueOnce(new GatewayOperatorAccessUnavailableError());
      } finally {
        held.resolve();
      }
      const replay = await work.settle();
      expect(read).toHaveBeenCalledTimes(2);
      expect(replay?.error).toBeInstanceOf(GatewayOperatorAccessUnavailableError);
      await Promise.all([replay?.resume(), replay?.resume()]);
      expect(await work.settle()).toBeUndefined();
      const expectedOwner = { profileId: GATEWAY_OWNER_PROFILE_ID, owner: true };
      expect(wake.mock.calls.map(([owed, opts]) => [owed.id, woken(opts?.expectedTarget)])).toEqual(
        [
          ["exec:first", expectedOwner],
          ["exec:retry", expectedOwner],
          ["exec:last", expectedOwner],
        ],
      );
    }));

  it("delivers every saved exit in order after a full queue refuses to read them", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      const ids = ["exec:first", "exec:second", "exec:last"];
      for (const id of ids) {
        await oweExec(id, source);
      }
      const full = new WorkerTaskError("worker task capacity reached", "overloaded");
      const held = Promise.withResolvers<void>();
      using wake = vi
        .spyOn(execNotify, "wakeOwedExec")
        .mockResolvedValue()
        .mockReturnValueOnce(held.promise);
      const work = trackReplay();
      using read = vi.spyOn(pendingInputs, "readSessionQueuedInputPage");
      read.mockRejectedValueOnce(full);
      const refusedPage = await continueSessionQueuedInputs(exec.context, exec.target, work);
      expect(refusedPage).toMatchObject({ error: full, retryScriptWake: true });
      expect(wake).not.toHaveBeenCalled();
      try {
        await refusedPage?.resume();
        expect(wake).toHaveBeenCalledTimes(1);
        // The waiting result's own read is tried twice before recovery hands it back.
        read.mockRejectedValueOnce(full).mockRejectedValueOnce(full);
      } finally {
        held.resolve();
      }
      const refusedResult = await work.settle();
      expect(refusedResult).toMatchObject({ error: full, retryScriptWake: true });
      await refusedResult?.resume();
      expect(await work.settle()).toBeUndefined();
      expect(wake.mock.calls.map(([owed]) => owed.id)).toEqual(ids);
    }));

  it.each([
    ["once", 1],
    ["until the next start", Number.POSITIVE_INFINITY],
  ])("delivers a waiting result once when its database is closed %s", (_until, failures) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      await oweExec("exec:waiting", source);
      const delivered: string[] = [];
      using enqueue = vi
        .spyOn(sessionEventBatch, "enqueueBatchedSessionEventForHost")
        .mockImplementation((text) => {
          delivered.push(text);
          return {
            id: "test-turn",
            accepted: Promise.resolve({ ok: true }),
            cancel: () => false,
            settled: Promise.resolve({
              status: "completed" as const,
              executionStarted: true,
              delivered: true,
            }),
          };
        });
      enqueue.mockImplementationOnce(() => {
        throw new SystemEventQueueFullError();
      });
      const readSaved = owedStore.readPendingOwed;
      let reads = 0;
      const read = vi.spyOn(owedStore, "readPendingOwed").mockImplementation(async (item) => {
        reads += 1;
        if (reads <= failures) {
          throw new AgentDatabaseExecutionAdmissionClosedError("reopening");
        }
        return await readSaved(item);
      });
      const stopping = new AbortController();
      const shutdown = vi
        .spyOn(workAdmission, "getGatewayShutdownCleanupSignal")
        .mockReturnValue(stopping.signal);
      try {
        const waiting = execNotify.wakeOwedExec(
          { id: "exec:waiting", to: chatRef(exec.target), kind: "exec", text: "result 42" },
          {},
          undefined,
          1,
        );
        await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(2), 10_000);
        stopping.abort();
        await waiting;
      } finally {
        shutdown.mockRestore();
        read.mockRestore();
      }
      expect(delivered).toHaveLength(failures === 1 ? 1 : 0);
      const work = trackReplay();
      rotateAgentEventLifecycleGeneration();
      await continueSessionQueuedInputs(exec.context, exec.target, work);
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      await delay(500);
      expect(delivered).toHaveLength(1);
    }),
  );

  async function prepareSavedInputs(stateDir: string, inputs: string[]) {
    const { exec, source, oweExec } = await ownerFixture(stateDir);
    const id = exec.sourceAuthority.profileId;
    const stored = [];
    for (const input of inputs) {
      if (input.startsWith("exec:")) {
        await oweExec(input, source);
        continue;
      }
      const automation = input.startsWith("automation:");
      stored.push(
        await stageSessionPendingInput(exec.target, {
          runId: input,
          ...(automation
            ? {
                scriptWakeOrigin: {
                  kind: "script-wake" as const,
                  jobId: input,
                  jobRevision: "one",
                  policy: "{}",
                },
              }
            : { recoverySource: captureQueuedOperatorRecoverySource(exec.sourceAuthority) }),
          message: buildPersistedUserTurnMessage({
            text: `Text of ${input}`,
            idempotencyKey: input,
            ...(automation
              ? { provenance: { kind: "internal_system" as const, sourceTool: "cron" } }
              : { sender: { id, identity: { type: "profile" as const, id } } }),
          }),
          assertCurrent() {},
          trackCompletion: false,
        }),
      );
    }
    const retained = await pendingInputs.captureSessionQueuedInputsForRestart(exec.target, [
      exec.target,
    ]);
    retained.preserve();
    rotateAgentEventLifecycleGeneration();
    for (const input of stored) {
      expect(input).toBeDefined();
      input?.finish("interrupted", "failed");
      await input?.settled?.();
    }
    return exec;
  }
  const prepareSavedFollowup = (stateDir: string, laterResults: string[] = []) =>
    prepareSavedInputs(stateDir, ["exec:first", "exec:second", "saved-followup", ...laterResults]);

  it("admits a saved request before waiting results and ahead of a fresh send", ({ signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const exec = await prepareSavedFollowup(stateDir, ["exec:third"]);
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const last = Promise.withResolvers<void>();
      const startup = createAgentDatabaseStartupObservation(new Map(), signal);
      const deliver = execNotify.wakeOwedExec;
      using wake = vi.spyOn(execNotify, "wakeOwedExec").mockImplementation((...args) => {
        const delivery = deliver(...args);
        if (args[0].id === "exec:third") {
          last.resolve(delivery);
        }
        return delivery;
      });
      const gates = [first, second];
      using host = vi
        .spyOn(handoff, "enqueueSessionEventForHost")
        .mockImplementation((_, options) => {
          const gate = gates.shift();
          const settled = (async () => {
            await gate?.promise;
            await waitForAgentInputAdmission(exec.target.agentId, {
              owner: startup,
              sessionKey: options.sessionKey,
              cfg: ownerConfig,
              signal,
            });
            consumeSelectedSystemEventEntries(options.sessionKey, options.occurrences ?? []);
            return { status: "cancelled" as const, executionStarted: false, delivered: false };
          })();
          return {
            id: "test-turn",
            accepted: Promise.resolve({ ok: true }),
            cancel: () => false,
            settled,
          };
        });
      let priorResults: number | undefined;
      using send = vi
        .spyOn(inProcess, "dispatchGatewayRequestInProcess")
        .mockImplementation(async () => {
          priorResults = wake.mock.calls.length;
        });
      try {
        await resumeMarkedSessions({
          context: { ...exec.context, agentDatabaseStartup: startup },
          signal,
          log: exec.context.logGateway,
        });
        expect(wake).toHaveBeenCalledOnce();
        // The first result still holds the chat, so neither message may wait for it.
        expect(send).toHaveBeenCalledOnce();
        await startup.waitForAgentPreparation(exec.target.agentId, {
          forInput: true,
          sessionKey: exec.target.sessionKey,
          signal,
        });
        expect(wake).toHaveBeenCalledOnce();
        first.resolve();
        second.resolve();
        await last.promise;
        expect(host).toHaveBeenCalledTimes(3);
        expect(wake.mock.calls.map(([owed]) => owed.id)).toEqual([
          "exec:first",
          "exec:second",
          "exec:third",
        ]);
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[0]).toBe("chat.send");
        expect(priorResults).toBe(0);
      } finally {
        first.resolve();
        second.resolve();
      }
    }));

  it.each(["refused", "unavailable"] as const)(
    "sends a person's saved message when the first command result is %s",
    (failure) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await prepareSavedFollowup(stateDir);
        using requester = vi
          .spyOn(execNotify, "captureOwedRequesterTarget")
          .mockRejectedValueOnce(
            failure === "refused"
              ? new Error("Requester is gone")
              : new GatewayOperatorAccessUnavailableError(),
          );
        using wake = vi.spyOn(execNotify, "wakeOwedExec").mockResolvedValue();
        using send = vi
          .spyOn(inProcess, "dispatchGatewayRequestInProcess")
          .mockResolvedValue(undefined);
        using warning = vi.spyOn(exec.context.logGateway, "warn");
        const work = trackReplay();
        const replay = await continueSessionQueuedInputs(exec.context, exec.target, work);
        expect(send).toHaveBeenCalledOnce();
        expect(warning).toHaveBeenCalledOnce();
        if (failure === "unavailable") {
          expect(wake).not.toHaveBeenCalled();
          await replay?.resume();
        }
        expect(await work.settle()).toBeUndefined();
        expect(send).toHaveBeenCalledOnce();
        expect(wake.mock.calls.map(([owed]) => owed.id)).toEqual(
          failure === "refused" ? ["exec:second"] : ["exec:first", "exec:second"],
        );
        expect(requester).toHaveBeenCalledTimes(failure === "refused" ? 2 : 3);
      }),
  );

  it("keeps people and automation follow-ups in their saved order ahead of waiting results", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const saved = [
        "person:one",
        "automation:one",
        "person:two",
        "automation:two",
        "person:three",
      ];
      const exec = await prepareSavedInputs(stateDir, ["exec:first", "exec:second", ...saved]);
      const order: string[] = [];
      const readJob = vi.fn(async (id: string) => {
        order.push(id);
        return undefined;
      });
      const context = { ...exec.context, cron: { ...exec.context.cron, readJob } };
      const held = Promise.withResolvers<void>();
      using wake = vi.spyOn(execNotify, "wakeOwedExec").mockImplementation(async ({ id }) => {
        order.push(id);
        await held.promise;
      });
      using send = vi
        .spyOn(inProcess, "dispatchGatewayRequestInProcess")
        .mockImplementation(async (_method, params) => {
          order.push((params as { idempotencyKey: string }).idempotencyKey);
        });
      const work = trackReplay();
      try {
        await continueSessionQueuedInputs(context, exec.target, work);
        expect(order).toEqual([...saved, "exec:first"]);
      } finally {
        held.resolve();
      }
      expect(await work.settle()).toBeUndefined();
      expect(order).toEqual([...saved, "exec:first", "exec:second"]);
      expect(send).toHaveBeenCalledTimes(3);
      expect(wake).toHaveBeenCalledTimes(2);
    }));

  it("retries an automation follow-up by itself when a command result is blocked too", ({
    signal,
  }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const exec = await prepareSavedInputs(stateDir, [
        "exec:first",
        "exec:second",
        "automation:one",
        "person:one",
      ]);
      const readJob = vi
        .fn()
        .mockRejectedValueOnce(new SqliteWorkerError("job store unavailable", "unavailable"))
        .mockResolvedValue(undefined);
      const capture = execNotify.captureOwedRequesterTarget;
      using requester = vi
        .spyOn(execNotify, "captureOwedRequesterTarget")
        .mockImplementationOnce(capture)
        .mockRejectedValueOnce(new GatewayOperatorAccessUnavailableError());
      using wake = vi.spyOn(execNotify, "wakeOwedExec").mockResolvedValue();
      using send = vi
        .spyOn(inProcess, "dispatchGatewayRequestInProcess")
        .mockResolvedValue(undefined);
      await resumeMarkedSessions({
        context: {
          ...exec.context,
          cron: { ...exec.context.cron, readJob },
          agentDatabaseStartup: createAgentDatabaseStartupObservation(new Map(), signal),
        },
        signal,
        log: exec.context.logGateway,
      });
      // Nobody writes to the chat: startup has to come back by itself.
      await vi.waitFor(
        () => {
          expect(send).toHaveBeenCalledOnce();
          expect(wake.mock.calls.map(([owed]) => owed.id)).toEqual(["exec:first", "exec:second"]);
        },
        { timeout: 10_000 },
      );
      expect(readJob).toHaveBeenCalledTimes(2);
      expect(requester).toHaveBeenCalledTimes(3);
    }));

  it("resumes unread results on the next send after startup and after a retry", ({ signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      const ids = ["exec:first", "exec:second", "exec:third", "exec:last"];
      for (const id of ids) {
        await oweExec(id, source);
      }
      const held = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
      const done = Promise.withResolvers<void>();
      const third = Promise.withResolvers<void>();
      using wake = vi
        .spyOn(execNotify, "wakeOwedExec")
        .mockImplementation(async ({ id }) => {
          if (id === "exec:last") {
            done.resolve();
          }
        })
        .mockReturnValueOnce(held[0].promise)
        .mockReturnValueOnce(held[1].promise)
        .mockReturnValueOnce(third.promise);
      rotateAgentEventLifecycleGeneration();
      using recovered = vi
        .spyOn(bootLifecycle, "completeGatewayAgentRestartRecovery")
        .mockResolvedValue();
      const startup = createAgentDatabaseStartupObservation(new Map(), signal);
      const send = () =>
        startup.waitForAgentPreparation(exec.target.agentId, {
          forInput: true,
          sessionKey: exec.target.sessionKey,
          signal,
        });
      try {
        await resumeMarkedSessions({
          context: {
            ...exec.context,
            agentDatabaseStartup: startup,
            restartResumeWindows: { main: [{ startedAt: 100, endedAt: 200 }] },
          },
          signal,
          log: exec.context.logGateway,
        });
        await send();
        const unavailable = new Error("Pending input storage is unavailable");
        for (const [i, turn] of held.entries()) {
          expect(wake).toHaveBeenCalledTimes(i + 1);
          expect(startup.hasPendingAgents).toBe(true);
          const blocked = Promise.withResolvers<void>();
          using warning = vi
            .spyOn(exec.context.logGateway, "warn")
            .mockImplementation(() => blocked.resolve());
          warning.mockClear();
          using read = vi
            .spyOn(pendingInputs, "readSessionQueuedInputPage")
            .mockRejectedValueOnce(unavailable)
            .mockRejectedValueOnce(unavailable);
          turn.resolve();
          await blocked.promise;
          await nextEventLoopTurn();
          expect(read).toHaveBeenCalledTimes(2);
          expect(recovered).not.toHaveBeenCalled();
          expect(warning).toHaveBeenCalledOnce();
          expect(wake).toHaveBeenCalledTimes(i + 1);
          await send();
        }
        expect(wake).toHaveBeenCalledTimes(3);
        third.resolve();
        await done.promise;
        await nextEventLoopTurn();
        expect(recovered.mock.calls.map(([agent, through]) => [agent, through])).toEqual([
          ["main", 200],
        ]);
        expect(startup.hasPendingAgents).toBe(false);
        expect(wake.mock.calls.map(([owed]) => owed.id)).toEqual(ids);
      } finally {
        third.resolve();
        for (const turn of held) {
          turn.resolve();
        }
      }
    }));

  it("shares restart permits across chats without holding them through delivery", ({ signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source } = await ownerFixture(stateDir);
      for (let index = 0; index < 5; index++) {
        const target = {
          ...exec.target,
          sessionKey: `agent:main:waiting-${index}`,
          sessionId: `waiting-${index}`,
        };
        await replaceSessionEntry(target, {
          ...exec.entry,
          sessionId: target.sessionId,
          updatedAt: Date.now(),
          lifecycleRevision: `waiting-lifecycle-${index}`,
        });
        for (const turn of ["first", "second"]) {
          await owe({
            id: `exec:${index}:${turn}`,
            to: chatRef(target),
            kind: "exec",
            text: `Exit ${turn}`,
            originFacts: { operatorSource: source },
          });
        }
      }
      const first = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const full = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const last = Promise.withResolvers<void>();
      rotateAgentEventLifecycleGeneration();
      using recovered = vi
        .spyOn(bootLifecycle, "completeGatewayAgentRestartRecovery")
        .mockResolvedValue();
      const startup = createAgentDatabaseStartupObservation(new Map(), signal);
      let secondWakes = 0;
      using wake = vi.spyOn(execNotify, "wakeOwedExec").mockImplementation(({ id }) => {
        if (id.endsWith(":first")) {
          return first.promise;
        }
        if (++secondWakes === 5) {
          last.resolve();
        }
        return finish.promise;
      });
      const read = pendingInputs.readSessionQueuedInputPage;
      let starts = 0;
      using queued = vi
        .spyOn(pendingInputs, "readSessionQueuedInputPage")
        .mockImplementation(async (target, opts) => {
          if (opts?.id) {
            if (++starts === 4) {
              full.resolve();
            }
            await release.promise;
          }
          return read(target, opts);
        });
      try {
        await resumeMarkedSessions({
          context: {
            ...exec.context,
            agentDatabaseStartup: startup,
            restartResumeWindows: { main: [{ startedAt: 100, endedAt: 200 }] },
          },
          signal,
          log: exec.context.logGateway,
        });
        expect(wake).toHaveBeenCalledTimes(5);
        first.resolve();
        await full.promise;
        await nextEventLoopTurn();
        const admitted = starts;
        const checkpoints = recovered.mock.calls.length;
        release.resolve();
        await last.promise;
        await nextEventLoopTurn();
        expect(admitted).toBe(4);
        expect(checkpoints).toBe(0);
        expect(recovered.mock.calls.map(([agent, through]) => [agent, through])).toEqual([
          ["main", 200],
        ]);
        expect(wake).toHaveBeenCalledTimes(10);
        expect(
          new Set(
            queued.mock.calls.filter(([, opts]) => opts?.id).map(([target]) => target.sessionKey),
          ).size,
        ).toBe(5);
        expect(startup.hasPendingAgents).toBe(false);
      } finally {
        first.resolve();
        release.resolve();
        finish.resolve();
      }
    }));

  it("stops waiting without admitting the next requester on shutdown", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      const held = Promise.withResolvers<void>();
      const abort = new AbortController();
      await oweExec("exec:first", source);
      await oweExec("exec:waiting", source);
      using admit = vi.spyOn(execNotify, "captureOwedRequesterTarget");
      using wake = vi.spyOn(execNotify, "wakeOwedExec").mockReturnValue(held.promise);
      const work = trackReplay(abort.signal);
      try {
        await continueSessionQueuedInputs(exec.context, exec.target, work);
        abort.abort();
        expect(await work.settle()).toBeUndefined();
        expect(admit).toHaveBeenCalledTimes(1);
        expect(wake).toHaveBeenCalledTimes(1);
      } finally {
        held.resolve();
      }
    }));

  it("wakes the owner's result as the owner and saves missing-custody output without a turn", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec, replay } = await ownerFixture(stateDir);
      await oweExec("exec:owner-job", source);
      await oweExec("exec:member-job");
      expect(await replay()).toEqual([
        ["exec:owner-job", { profileId: GATEWAY_OWNER_PROFILE_ID, owner: true }],
      ]);
      expect((await pendingInputs.listSessionPendingInputs(exec.target)).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.objectContaining({ idempotencyKey: "exec:member-job" }),
            state: "cancelled",
            endCause: "restart-unrecoverable",
          }),
        ]),
      );
      expect(await loadTranscriptEvents(exec.target)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "custom_message",
            content: expect.stringContaining("Exec completed (exec:member-job, code 0)"),
            display: true,
            excludeFromContext: true,
          }),
        ]),
      );
      const restarted = await exitAfterRestart(exec, source);
      expect(restarted).toEqual([{ profileId: GATEWAY_OWNER_PROFILE_ID, owner: true }]);
    }));

  it("refuses a removed owner's result visibly", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec, replay } = await ownerFixture(stateDir);
      await oweExec("exec:owner-job", source);
      exec.setConfig({ commands: { ownerAllowFrom: ["discord:999"] } });
      expect(await replay()).toEqual([]);
      const [row] = (await pendingInputs.listSessionPendingInputs(exec.target)).items;
      expect(row && { state: row.state, endCause: row.endCause }).toEqual({
        state: "cancelled",
        endCause: "revoked",
      });
    }));
});

it("recovers a local owner's process output only while local ownership remains configured", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const localProfile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const exec = await recoveryFixture(stateDir, localProfile.id, { device: pairedOperator() });
    const cfg: OpenClawConfig = { gateway: { auth: { mode: "none" } } };
    exec.setConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const client = createOperatorClient({ profileId: localProfile.id, scopes: ["operator.write"] });
    client.internal = { isLocalClient: true };
    client.authPolicy = captureGatewayAuthPolicy(cfg, { role: "operator", authMethod: "none" });
    const admitted = await prepareGatewayOperatorRunAuthority({ client, context: exec.context });
    expect(admitted).toBeDefined();
    const source = captureQueuedOperatorRecoverySource(admitted?.authority);
    admitted?.release();
    expect(await exitAfterRestart(exec, source)).toEqual([
      { profileId: localProfile.id, owner: false },
    ]);
    exec.setConfig({ gateway: { auth: { mode: "token", token: "synthetic-test-token" } } });
    expect(await exitAfterRestart(exec, source)).toEqual([]);
  }));
