import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { spyOnScaledBackoffSleep } from "../../test/helpers/backoff-sleep.js";
import { createDeferred } from "../../test/helpers/promise.js";
import "../test-utils/prepare-compiled-subprocesses.js";
import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import { prepareAdoptedDurableProcessNotification } from "../agents/bash-process-durable-notify.js";
import { addSession } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import * as execNotify from "../agents/bash-tools.exec-notify.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import type { BoundParticipationCeiling } from "../agents/participation-ceiling.js";
import { seedSubagentRunForReadTest } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { admitReplyTurn } from "../auto-reply/reply/reply-turn-admission.js";
import { buildSessionEventContext } from "../auto-reply/reply/session-event-context.js";
import { createSessionEventReplyDelivery } from "../auto-reply/reply/session-event-delivery.js";
import * as handoff from "../auto-reply/reply/session-event-handoff.js";
import {
  readSessionEventTargetOperatorAuthority,
  readSessionEventTargetProducingRunModel,
  readSessionEventTargetTurnSender,
  readSessionEventTargetRuntimePolicySessionKey,
  renewSessionEventTargetForHost,
} from "../auto-reply/reply/session-event-target.js";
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
import * as sessionSources from "../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { rotateAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import {
  createExecRequestOwner,
  readExecRequestOwners,
  withExecRequestOwners,
} from "../infra/exec-request-context.js";
import * as bootLifecycle from "../infra/gateway-boot-lifecycle.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-error.js";
import type { PluginGatewayAccessPolicy } from "../plugins/gateway-access-policy.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import * as gatewayWork from "../process/gateway-work-admission.js";
import { chatRef } from "../sessions/chat-ref.js";
import * as owedResults from "../sessions/owed.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { buildPersistedUserTurnMessage } from "../sessions/user-turn-transcript.message.js";
import * as wakeOwner from "../sessions/wake.js";
import { exactToolGrant } from "../shared/tool-grant.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import { linkUserChannelIdentity } from "../state/user-channel-identities.js";
import { publishCanonicalUserChannelPolicy } from "../state/user-channel-identity-operations.js";
import * as userProfiles from "../state/user-profile-list.js";
import { ensureCanonicalGatewayOwnerProfile } from "../state/user-profile-writes.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureAgentTurnPrincipal } from "./agent-turn/principal.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { prepareChannelOperatorAuthority } from "./channel-operator-authority.js";
import { decideChannelOwnerPrincipal, readCommandSenderAdmission } from "./operator-admission.js";
import { OperatorRefusalError } from "./operator-refusal.js";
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
  restoreGatewayQueuedOperatorRecovery,
  restoreScheduledAutomationOperator,
} from "./operator-run-recovery.js";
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
let backoffSleep: ReturnType<typeof spyOnScaledBackoffSleep> | undefined;
beforeEach(() => {
  backoffSleep = spyOnScaledBackoffSleep();
});
afterEach(() => backoffSleep?.restore());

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

/** Runs the real wake owner, but stops each turn before a model would run. */
async function wakesDuring(
  run: () => Promise<unknown>,
  duringTurn?: (
    target: Parameters<typeof handoff.enqueueSessionEventForHost>[1]["expectedTarget"],
  ) => void,
) {
  using turns = vi
    .spyOn(handoff, "enqueueSessionEventForHost")
    .mockImplementation((_text, { expectedTarget }) => {
      duringTurn?.(expectedTarget);
      return {
        id: "stopped-turn",
        cancel: () => false,
        accepted: Promise.resolve({ ok: true }),
        settled: Promise.resolve({
          status: "cancelled",
          executionStarted: false,
          delivered: false,
        }),
      };
    });
  using waiting = vi.spyOn(wakeOwner, "wakeForOwed");
  await run();
  await Promise.all(waiting.mock.results.map(({ value }) => value.settled));
  return turns.mock.calls.map(([text, options]) => ({
    text,
    options,
    target: options.expectedTarget,
  }));
}

async function exitAfterRestart(
  exec: RecoveryFixture,
  operatorSource?: QueuedOperatorRecoverySource,
  startedByRunId?: string,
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
  const wakes = await wakesDuring(() =>
    withPluginRuntimeGatewayContextResolver(exec.context.resolveGatewayContext, () =>
      execNotify.maybeNotifyOnExit(process, "completed", false),
    ),
  );
  return wakes.map(({ target }) => woken(target));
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
      const ceiling: BoundParticipationCeiling = {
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
        { operatorSource: source },
        exec.context,
        () => {},
      );
      admitted.release();
      const principal = captureAgentTurnPrincipal(exec.client);
      assert.isDefined(principal);
      const signedIn = await prepareGatewayOperatorRunAuthority({
        client: principal,
        context: exec.context,
        sourceAuthority: null,
      });
      assert.isDefined(signedIn);
      const held = createAdmittedRunOperatorAuthority({
        ...signedIn.authority,
        participationCeiling: ceiling,
      });
      const live = await execNotify.captureOwedRequesterTarget(
        chatRef(exec.target),
        { operatorSource: source },
        exec.context,
        () => {},
        held,
      );
      const { device, deviceScopeCeiling, gatewayAccessGrant, originStartGrant, scopes } = held;
      expect(readSessionEventTargetOperatorAuthority(live.target)).toMatchObject({
        participationCeiling: ceiling,
        device,
        deviceScopeCeiling,
        gatewayAccessGrant,
        originStartGrant,
        scopes,
      });
      const limited = { ...live.target, toolsAllow: ["read"] };
      expect(renewSessionEventTargetForHost(limited, live.target).toolsAllow).toEqual(["read"]);
      live.release();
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
      await owedResults.owe({
        id: "exec:child-exit",
        to: chatRef(child),
        kind: "exec",
        text: "Exec completed (child-exit, code 0)",
        originFacts: { operatorSource: source, sourceRunId: "launch-A" },
      });
      using turns = vi.spyOn(wakeOwner, "wakeForOwed").mockReturnValue({
        withdraw: () => false,
        settled: new Promise(() => {}),
      });
      await continueSessionQueuedInputs(exec.context, child, {
        signal: new AbortController().signal,
        assertCurrent() {},
      });
      expect(turns).toHaveBeenCalledTimes(1);
      const saved = turns.mock.calls[0]![0];
      expect(saved.owed.originFacts).toHaveProperty("sourceRunId", "launch-A");
      const childAdmission = await saved.admit((_requester, check) => check());
      const childAuthority = readSessionEventTargetOperatorAuthority(childAdmission.target);
      expect(childAuthority?.participationCeiling).toEqual(ceiling);
      const admittedCompletion = await admitReplyTurn({
        ...child,
        operatorAuthority: childAuthority,
        kind: "queued_followup",
        resetTriggered: false,
        resolveGatewayContext: exec.context.resolveGatewayContext,
      });
      expect(admittedCompletion.status).toBe("owned");
      if (admittedCompletion.status === "owned") {
        admittedCompletion.operation.complete();
      }
      childAdmission.release?.();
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
        execNotify.captureOwedRequesterTarget(
          chatRef(unrelated),
          { operatorSource: source },
          exec.context,
          () => {},
        ),
      ).rejects.toThrow();
      await setSessionMemberAccess(exec.target, { identityId: requester.id, access: "read" });
      for (const [destination, permission] of [
        [exec.target, undefined],
        [exec.target, held],
        [child, undefined],
      ] as const) {
        await expect(
          execNotify.captureOwedRequesterTarget(
            chatRef(destination),
            { operatorSource: source },
            exec.context,
            () => {},
            permission,
          ),
        ).rejects.toThrow();
      }
      signedIn.release();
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

  it("keeps the result visible with its cause when the requester lost session write", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      setRuntimeConfigSnapshot({});
      const requester = ensureProfileForEmail("exec-requester@example.test");
      const exec = await recoveryFixture(stateDir, requester.id, {
        device: pairedOperator(),
        scopes: ["operator.read"],
      });
      const source = captureQueuedOperatorRecoverySource(exec.sourceAuthority);
      await expect(
        execNotify.captureOwedRequesterTarget(
          chatRef(exec.target),
          { operatorSource: source },
          exec.context,
          () => {},
        ),
      ).rejects.toMatchObject({ refusal: "role-denies" });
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
    const oweExec = (
      id: string,
      operatorSource?: QueuedOperatorRecoverySource,
      saved: { sourceRunId?: string; sourcePolicy?: unknown } = {},
    ) =>
      owedResults.owe({
        id,
        to: chatRef(exec.target),
        kind: "exec",
        text: `Exec completed (${id}, code 0)`,
        ...(operatorSource ? { originFacts: { operatorSource, ...saved } } : {}),
      });
    const replay = async () => {
      const wakes = await wakesDuring(() => scan(exec));
      return wakes.map(({ text, target }) => [text, woken(target)]);
    };
    return { exec, source, oweExec, replay };
  }

  const scan = (exec: RecoveryFixture, context = exec.context, signal?: AbortSignal) =>
    continueSessionQueuedInputs(context, exec.target, {
      signal: signal ?? new AbortController().signal,
      assertCurrent() {},
    });
  const text = (id: string) => `Exec completed (${id}, code 0)`;
  const expectedOwner = { profileId: GATEWAY_OWNER_PROFILE_ID, owner: true };

  it("checks permission again when a wake is retried", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      await oweExec("exec:first", source);
      using turns = vi.spyOn(handoff, "enqueueSessionEventForHost").mockImplementation(() => {
        exec.setConfig({ commands: { ownerAllowFrom: ["discord:999"] } });
        throw new Error("the first wake could not start");
      });
      using waiting = vi.spyOn(wakeOwner, "wakeForOwed");
      const { agentId, sessionKey } = exec.target;
      const announced: Array<ReturnType<typeof pendingInputs.listSessionPendingInputs>> = [];
      const unsubscribe = onSessionLifecycleEvent((event) => {
        if (event.reason === "agent.input.settled") {
          expect(event).toMatchObject({ agentId, sessionKey });
          announced.push(pendingInputs.listSessionPendingInputs(exec.target));
        }
      });
      try {
        await scan(exec);
        expect(await waiting.mock.results[0]?.value.settled).toBe(false);
      } finally {
        unsubscribe();
      }
      expect(turns).toHaveBeenCalledTimes(1);
      expect((await Promise.all(announced)).map(({ items }) => items)).toEqual([
        [expect.objectContaining({ state: "cancelled", endCause: "revoked" })],
      ]);
    }));

  it("delivers saved exits together, in order, skipping withdrawals", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      for (const id of ["exec:first", "exec:retry", "exec:withdrawn", "exec:last"]) {
        await oweExec(id, source);
      }
      using admit = vi
        .spyOn(execNotify, "captureOwedRequesterTarget")
        .mockRejectedValueOnce(new GatewayOperatorAccessUnavailableError());
      const wakes = await wakesDuring(async () => {
        await scan(exec);
        await owedResults.withhold(
          { id: "exec:withdrawn", to: chatRef(exec.target), kind: "exec", text: "" },
          "user-stop",
        );
      });
      expect(admit).toHaveBeenCalledTimes(2);
      expect(wakes.map((wake) => woken(wake.target))).toEqual([expectedOwner]);
      expect(wakes[0]?.text.split("\n")).toEqual(
        ["exec:first", "exec:retry", "exec:last"].map(text),
      );
    }));

  it.each([
    { name: "one run", sharedRuns: undefined, run: { runId: "launch-A" } },
    { name: "several runs", sharedRuns: true, run: {} },
  ])("tells plugins the run of a saved turn only when it is certain: $name", (testCase) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      const { sharedRuns, run } = testCase;
      const shared = {
        id: "exec:first",
        to: chatRef(exec.target),
        kind: "exec" as const,
        text: [text("exec:first"), text("exec:second")].join("\n"),
        originFacts: { sourceRunId: "launch-A", sharedRuns },
      };
      const second = { ...shared, id: "exec:second" };
      await oweExec(shared.id, source, { sourceRunId: "launch-A" });
      await oweExec(second.id, source, { sourceRunId: sharedRuns ? "launch-B" : "launch-A" });
      await owedResults.fold(shared, [second]);
      const [wake, ...more] = await wakesDuring(() => scan(exec));
      expect(more).toEqual([]);
      const { options, target } = wake!;
      expect([wake!.text, options.sourceRunId]).toEqual([shared.text, "launch-A"]);
      const context = buildSessionEventContext({
        cfg: {},
        agentId: "main",
        sessionKey: exec.target.sessionKey,
        text: wake!.text,
        options,
        occurrenceId: shared.id,
        target: target!,
        assertCurrent() {},
      });
      expect(context.InputProvenance).toEqual({
        kind: "internal_system",
        sourceTool: "exec",
        ...run,
      });
    }),
  );

  const anna = { senderId: owner.senderId, senderName: "Anna" };
  const bob = { senderId: owner.senderId, senderName: "Bob" };
  const inGroup = { ...anna, chatType: "group", groupId: "ops", groupSpace: "server" };
  const inDirect = { ...anna, chatType: "direct", conversationId: "111" };
  it.each([
    { name: "saved before the limit was kept", saved: [undefined], turns: [{ senderId: "111" }] },
    {
      name: "the same limit",
      saved: [{ toolsAllow: ["read"] }, { toolsAllow: ["read"] }],
      turns: [{ tools: ["read"], senderId: "111" }],
    },
    {
      name: "different limits",
      saved: [{ toolsAllow: ["read"] }, { toolsAllow: ["exec"] }],
      turns: [
        { tools: ["read"], senderId: "111" },
        { tools: ["exec"], senderId: "111" },
      ],
    },
    { name: "Anna, then Bob", saved: [{ sender: anna }, { sender: bob }], turns: [anna, bob] },
    { name: "Bob, then Anna", saved: [{ sender: bob }, { sender: anna }], turns: [bob, anna] },
    {
      name: "a known and an unknown sender",
      saved: [{ sender: anna }, undefined],
      turns: [anna, { senderId: "111" }],
    },
    {
      name: "a sender in a direct chat",
      saved: [{ sender: { ...anna, chatType: "direct", conversationId: "111" } }],
      turns: [{ ...anna, chatType: "direct", conversationId: "111" }],
    },
    {
      name: "a group, then a direct chat",
      saved: [{ sender: inGroup }, { sender: inDirect }],
      turns: [inGroup, inDirect],
    },
    {
      name: "a direct chat, then a group",
      saved: [{ sender: inDirect }, { sender: inGroup }],
      turns: [inDirect, inGroup],
    },
    {
      name: "a chat whose permission mode was cleared",
      saved: [{ settings: { permissionMode: "guarded" } }],
      turns: [{ senderId: "111" }],
    },
    {
      name: "a read-only chat whose permission mode was cleared",
      saved: [{ settings: { permissionMode: "read-only" } }],
      turns: [{ mode: "read-only", senderId: "111" }],
    },
    {
      name: "a chat that got a permission mode",
      saved: [{ settings: {} }],
      current: "guarded",
      turns: [{ mode: "guarded", senderId: "111" }],
    },
    {
      name: "a limit that cannot be read",
      saved: [{ toolsAllow: 7, sender: anna }],
      turns: [{ tools: [], senderId: "111" }],
    },
    {
      name: "a sender the sign-in contradicts",
      saved: [{ toolsAllow: ["read"], sender: { senderId: "222" } }],
      turns: [{ tools: [], senderId: "111" }],
    },
  ])("gives each turn only its own saved limit and sender: $name", ({ saved, current, turns }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      for (const [index, sourcePolicy] of saved.entries()) {
        await oweExec(`exec:${index}`, source, { sourceRunId: "one-run", sourcePolicy });
      }
      if (current) {
        await patchSessionEntryCore(exec.target, () => ({ permissionMode: "guarded" }), {});
      }
      const wakes = await wakesDuring(() => scan(exec));
      expect(
        wakes.map(({ target }) => ({
          mode: target?.settings?.permissionMode,
          tools: target?.toolsAllow,
          sender: target && readSessionEventTargetTurnSender(target),
          savedAgain: execNotify.captureExecSource(target).sourcePolicy?.sender,
        })),
      ).toEqual(
        turns.map(
          ({ mode, tools, ...facts }: { mode?: string; tools?: string[]; senderId: string }) => {
            const sender = { messageProvider: "discord", accountId: "default", ...facts };
            return { mode, tools, sender, savedAgain: sender };
          },
        ),
      );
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

  it.each(["ready", "refused", "unavailable"] as const)(
    "sends a person's saved message without waiting when the command result is %s",
    (result) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await prepareSavedFollowup(stateDir);
        using requester = vi.spyOn(execNotify, "captureOwedRequesterTarget");
        if (result !== "ready") {
          requester.mockRejectedValueOnce(
            result === "refused"
              ? new OperatorRefusalError("sign-in-ended")
              : new GatewayOperatorAccessUnavailableError(),
          );
        }
        const order: string[] = [];
        using send = vi
          .spyOn(inProcess, "dispatchGatewayRequestInProcess")
          .mockImplementation(async () => {
            order.push(`message after ${requester.mock.calls.length} results`);
          });
        const wakes = await wakesDuring(() => scan(exec));
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[0]).toBe("chat.send");
        expect(order).toEqual(["message after 0 results"]);
        // Only the refused result ends; the others share the next turn.
        expect(wakes).toHaveLength(1);
        expect(wakes[0]?.text.split("\n")).toHaveLength(result === "refused" ? 1 : 2);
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
      using send = vi
        .spyOn(inProcess, "dispatchGatewayRequestInProcess")
        .mockImplementation(async (_method, params) => {
          order.push((params as { idempotencyKey: string }).idempotencyKey);
        });
      const wakes = await wakesDuring(async () => {
        await scan(exec, { ...exec.context, cron: { ...exec.context.cron, readJob } });
        expect(order).toEqual(saved);
      });
      expect(send).toHaveBeenCalledTimes(3);
      expect(wakes.map((wake) => wake.text)).toEqual([
        `${text("exec:first")}\n${text("exec:second")}`,
      ]);
    }));

  it("retries an automation follow-up by itself while a command result waits", ({ signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const exec = await prepareSavedInputs(stateDir, [
        "exec:first",
        "automation:one",
        "person:one",
      ]);
      const readJob = vi
        .fn()
        .mockRejectedValueOnce(new SqliteWorkerError("job store unavailable", "unavailable"))
        .mockResolvedValue(undefined);
      using send = vi
        .spyOn(inProcess, "dispatchGatewayRequestInProcess")
        .mockResolvedValue(undefined);
      const wakes = await wakesDuring(async () => {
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
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { timeout: 10_000 });
      });
      expect(readJob).toHaveBeenCalledTimes(2);
      expect(wakes.map((wake) => wake.text)).toEqual([text("exec:first")]);
    }));

  it("finds results again after another restart, though startup already finished", ({ signal }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      await oweExec("exec:first", source);
      using recovered = vi
        .spyOn(bootLifecycle, "completeGatewayAgentRestartRecovery")
        .mockResolvedValue();
      const restart = async () => {
        rotateAgentEventLifecycleGeneration();
        const startup = createAgentDatabaseStartupObservation(new Map(), signal);
        await resumeMarkedSessions({
          context: {
            ...exec.context,
            agentDatabaseStartup: startup,
            restartResumeWindows: { main: [{ startedAt: 100, endedAt: 200 }] },
          },
          signal,
          log: exec.context.logGateway,
        });
        expect(startup.hasPendingAgents).toBe(false);
      };
      {
        // The process dies before the wake owner starts a turn.
        using lost = vi.spyOn(wakeOwner, "wakeForOwed").mockReturnValue({
          withdraw: () => false,
          settled: new Promise(() => {}),
        });
        await restart();
        expect(lost).toHaveBeenCalledTimes(1);
        expect(recovered).toHaveBeenCalledTimes(1);
      }
      const wakes = await wakesDuring(restart);
      expect(wakes.map((wake) => wake.text)).toEqual([text("exec:first")]);
    }));

  it("checks permission for four chats at a time after a restart, not while turns run", ({
    signal,
  }) =>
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
        await owedResults.owe({
          id: `exec:${index}`,
          to: chatRef(target),
          kind: "exec",
          text: `Exit ${index}`,
          originFacts: { operatorSource: source },
        });
      }
      rotateAgentEventLifecycleGeneration();
      using recovered = vi
        .spyOn(bootLifecycle, "completeGatewayAgentRestartRecovery")
        .mockResolvedValue();
      const checked = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      const capture = execNotify.captureOwedRequesterTarget;
      using checks = vi
        .spyOn(execNotify, "captureOwedRequesterTarget")
        .mockImplementation(async (...args) => {
          await checked.promise;
          return capture(...args);
        });
      using turns = vi.spyOn(handoff, "enqueueSessionEventForHost").mockImplementation(() => ({
        id: "running-turn",
        cancel: () => false,
        accepted: Promise.resolve({ ok: true }),
        settled: finished.promise.then(() => ({
          status: "cancelled" as const,
          executionStarted: false,
          delivered: false,
        })),
      }));
      using waiting = vi.spyOn(wakeOwner, "wakeForOwed");
      try {
        await resumeMarkedSessions({
          context: {
            ...exec.context,
            agentDatabaseStartup: createAgentDatabaseStartupObservation(new Map(), signal),
            restartResumeWindows: { main: [{ startedAt: 100, endedAt: 200 }] },
          },
          signal,
          log: exec.context.logGateway,
        });
        // Startup is done although every result still waits.
        expect(recovered).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(4), { timeout: 10_000 });
        // Every chat's settle time is over by now, so only the limit holds the fifth one back.
        await new Promise((resolve) => {
          setTimeout(resolve, 500);
        });
        expect(checks).toHaveBeenCalledTimes(4);
        checked.resolve();
        // All five turns run at once: a running turn holds no permit.
        await vi.waitFor(() => expect(turns).toHaveBeenCalledTimes(5), { timeout: 10_000 });
      } finally {
        checked.resolve();
        finished.resolve();
      }
      await Promise.all(waiting.mock.results.map(({ value }) => value.settled));
    }));

  it("keeps the requester when a recovered result needs another try after a second restart", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec, replay } = await ownerFixture(stateDir);
      await oweExec("exec:first", source);
      try {
        using saved = vi.spyOn(owedResults, "owe");
        using turns = vi
          .spyOn(handoff, "enqueueSessionEventForHost")
          .mockImplementation((message, options) => ({
            id: "failed-turn",
            cancel: () => false,
            accepted: Promise.resolve({ ok: true }),
            settled: owedResults
              .withhold(
                {
                  id: options.sourceTurnId!,
                  to: chatRef(exec.target),
                  kind: "exec",
                  text: message,
                },
                "failed",
              )
              .then(() => ({
                status: "failed" as const,
                executionStarted: true,
                delivered: false,
                error: "model unavailable",
              })),
          }));
        using waiting = vi.spyOn(wakeOwner, "wakeForOwed");
        await scan(exec);
        await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce(), { timeout: 10_000 });
        await saved.mock.results[0]?.value;
        expect(turns).toHaveBeenCalledOnce();
        gatewayWork.markGatewayRestartDraining();
        await Promise.all(waiting.mock.results.map(({ value }) => value.settled));
      } finally {
        gatewayWork.resetGatewayWorkAdmission();
      }
      expect(await replay()).toEqual([
        [expect.stringContaining(text("exec:first")), expectedOwner],
      ]);
    }));

  it("lets Stop end a result that waits for its turn after a restart", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      await oweExec("exec:first", source);
      const wakes = await wakesDuring(async () => {
        await scan(exec);
        const { agentId, sessionKey } = exec.target;
        const stop = captureExecRequestCancellation({ agentId, sessionKey });
        expect(stop.cancel()).toBe(true);
        await stop.settle();
        const [row] = (await pendingInputs.listSessionPendingInputs(exec.target)).items;
        expect(row).toMatchObject({ state: "cancelled", endCause: "user-stop" });
      });
      expect(wakes).toEqual([]);
    }));

  it("lets Stop find a recovered result by its run without giving the turn an owner", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source } = await ownerFixture(stateDir);
      for (const sourceRunId of ["stopped-run", "kept-run"]) {
        await owedResults.owe({
          id: `exec:${sourceRunId}`,
          to: chatRef(exec.target),
          kind: "exec",
          text: text(sourceRunId),
          originFacts: {
            operatorSource: source,
            sourceRunId,
            execDelivery: { visibility: "parent", reportRoute: "topic" },
          },
        });
      }
      using turns = vi.spyOn(handoff, "enqueueSessionEventForHost").mockImplementation(() => ({
        id: "recovered-turn",
        cancel: () => false,
        accepted: Promise.resolve({ ok: true }),
        settled: Promise.resolve({
          status: "cancelled",
          executionStarted: false,
          delivered: false,
        }),
      }));
      using waiting = vi.spyOn(wakeOwner, "wakeForOwed");
      await scan(exec);
      const { agentId, sessionKey } = exec.target;
      const stop = captureExecRequestCancellation({ agentId, sessionKey, runId: "stopped-run" });
      expect(stop.cancel()).toBe(true);
      await stop.settle();
      await Promise.all(waiting.mock.results.map(({ value }) => value.settled));
      expect(turns.mock.calls.map(([message]) => message)).toEqual([text("kept-run")]);
      // Without owners, the turn knows the run may have ended before it answered the user.
      const options = turns.mock.calls[0]?.[1];
      expect(options).toMatchObject({
        sourceRunId: "kept-run",
        execResultStored: true,
        execDelivery: { visibility: "parent", reportRoute: "topic" },
      });
      expect(readExecRequestOwners(options ?? {})).toBeUndefined();
    }));

  it.each([
    {
      saved: "before the upgrade",
      notice: `MCP job finished (job-1, 2s):\n<<<EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>\nSource: API\n---\nsee /tmp/remote.png\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>\n/tmp/job-image.png`,
      facts: {},
      images: "MCP job finished (job-1, 2s):\n\n/tmp/job-image.png",
    },
    {
      saved: "without images",
      notice: "MCP job finished (job-1, 2s):\nsee /tmp/remote.png",
      facts: { mcpTaskImages: "" },
      images: undefined,
    },
  ])(
    "scans only a recovered MCP notice's own images when it was saved $saved",
    ({ notice, facts, images }) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const { exec, source } = await ownerFixture(stateDir);
        await owedResults.owe({
          id: "exec:mcp-job",
          to: chatRef(exec.target),
          kind: "exec",
          text: notice,
          originFacts: { operatorSource: source, mcpTask: true, ...facts },
        });
        using turns = vi.spyOn(wakeOwner, "wakeForOwed").mockReturnValue({
          withdraw: () => false,
          settled: new Promise(() => {}),
        });
        await scan(exec);
        expect(turns.mock.calls[0]?.[0].owed.originFacts?.mcpTaskImages).toBe(images);
      }),
  );

  it("leaves the result owed when the Gateway shuts down first", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec } = await ownerFixture(stateDir);
      await oweExec("exec:first", source);
      const abort = new AbortController();
      try {
        const wakes = await wakesDuring(async () => {
          await scan(exec, exec.context, abort.signal);
          gatewayWork.markGatewayRestartDraining();
          abort.abort();
        });
        expect(wakes).toEqual([]);
      } finally {
        gatewayWork.resetGatewayWorkAdmission();
      }
      expect((await pendingInputs.listSessionPendingInputs(exec.target)).items).toEqual([
        expect.objectContaining({ state: "queued" }),
      ]);
    }));

  it("wakes the owner's result as the owner and saves missing-custody output without a turn", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec, replay } = await ownerFixture(stateDir);
      await oweExec("exec:owner-job", source);
      await oweExec("exec:member-job");
      expect(await replay()).toEqual([[text("exec:owner-job"), expectedOwner]]);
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

describe("a running command's result", () => {
  type Role = Parameters<typeof gatewayWithRole>[1];
  const role = (scopes: Role["scopes"], more: Partial<Role> = {}): OpenClawConfig => ({
    gateway: gatewayWithRole("member", {
      scopes,
      agents: "*",
      sessions: { others: "none" },
      ...more,
    }),
  });

  const group = { channel: "discord", to: "channel:group" };
  const runModel = { provider: "test-provider", model: "run-override" };

  /** Why a signed-in person's permission could not be saved for a restart. */
  const heldSources = [
    "saved",
    "unauthenticated",
    "no-auth-method",
    "no-grant",
    "device-no-token",
    "shared-auth-no-generation",
    "remote-ingress-no-source",
    "decode-failed",
  ] as const;
  type HeldSource = (typeof heldSources)[number];
  const remoteSignIn: NonNullable<OpenClawConfig["gateway"]>["auth"] = {
    mode: "trusted-proxy",
    trustedProxy: {
      userHeader: "cf-access-authenticated-user-email",
      requiredHeaders: ["cf-access-jwt-assertion"],
    },
  };

  async function signedInAuthority(
    exec: RecoveryFixture,
    source: HeldSource,
    signal?: AbortSignal,
  ) {
    const { client } = exec;
    const { profileId } = exec.sourceAuthority;
    const internal = (client.internal ??= {});
    if (source === "unauthenticated") {
      internal.authenticatedOperator = undefined;
    } else if (source === "no-auth-method") {
      client.authPolicy = undefined;
    } else if (source === "device-no-token") {
      internal.operatorDeviceTokenIdentity = undefined;
    } else if (source === "shared-auth-no-generation") {
      client.usesSharedGatewayAuth = true;
    } else if (source === "decode-failed") {
      assert.isDefined(client.authPolicy);
      client.authPolicy = { ...client.authPolicy, verifiedIdentity: "x".repeat(200_000) };
    } else if (source === "remote-ingress-no-source") {
      client.authPolicy = captureGatewayAuthPolicy(exec.context.getRuntimeConfig(), {
        role: "operator",
        authMethod: "remote-ingress",
      });
      internal.remoteIngressPrincipal = {
        bindingId: "fixture",
        pluginId: "fixture",
        audienceId: "audience",
        principal: { kind: "person", profileId },
        authenticatedUserProfile: {
          profileId,
          displayName: null,
          avatarRevision: "0",
          hasAvatar: false,
          updatedAt: 1,
        },
        preparedSessionProfile: { profileId, role: "member", aliases: new Set() },
        operatorRoleActor: { kind: "operator", profileId },
        scopes: ["operator.write"],
        signal: new AbortController().signal,
        assertCurrent() {},
      };
    }
    let online = true;
    const principal = captureAgentTurnPrincipal(client);
    assert.isDefined(principal);
    const admitted = await prepareGatewayOperatorRunAuthority({
      client: principal,
      context: exec.context,
      hasCurrentClientAuthority: () => online,
      ...(signal && { invocationAuthority: { signal, assertCurrent() {} } }),
      ...(source === "no-grant" ? {} : { sourceAuthority: null }),
    });
    assert.isDefined(admitted);
    online = false;
    expect(captureQueuedOperatorRecoverySource(admitted.authority)).toMatchObject(
      source === "saved" ? { kind: "gateway" } : { kind: "unavailable", reason: source },
    );
    return admitted;
  }

  /** Runs with one access policy plugin that decides who gets in. */
  async function withAccessPolicy(
    authorize: PluginGatewayAccessPolicy["authorize"],
    run: (role: Partial<Role>) => Promise<void>,
  ) {
    const pluginId = "linked-access";
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(createPluginRecord({ id: pluginId }));
    registry.gatewayAccessPolicies.push({ pluginId, source: "fixture", policy: { authorize } });
    const previous = captureActivePluginRegistrySnapshot();
    stageActivePluginRegistry(registry, null, "default");
    try {
      await run({ accessPolicyPlugin: pluginId });
    } finally {
      restoreActivePluginRegistrySnapshot(previous);
    }
  }
  const granted = (grantId?: string) => ({
    grantId,
    signal: new AbortController().signal,
    assertCurrent() {},
  });

  async function runningExec(
    stateDir: string,
    options: {
      requester: boolean;
      publicReply?: true;
      /** One command per linked chat sender; a sender named twice starts two in one turn. */
      linked?: string[];
      reset?: false;
      role?: Partial<Role>;
      sandbox?: boolean;
      /** The command finishes outside a Gateway request, like a background MCP job. */
      detached?: true;
      /** A scheduled run started the command, in its own chat or in the main chat. */
      job?: "own chat" | "main chat";
      /** Their sign-in can't be saved. Their message waited in a busy chat, or the sign-in ended. */
      unsavedSignIn?: "waited" | "ended";
      scopes?: Role["scopes"];
      /** A person signed in to the Gateway starts this many commands, then goes offline. */
      held?: { commands?: number; source: HeldSource; signal?: AbortSignal };
    },
  ) {
    const configure = (...definition: Parameters<typeof role>): OpenClawConfig => {
      const { gateway } = role(...definition);
      return options.held?.source === "remote-ingress-no-source"
        ? { gateway: { ...gateway, auth: remoteSignIn } }
        : { gateway };
    };
    const allowed = options.scopes ?? ["operator.write"];
    const config = configure(allowed, options.role);
    setRuntimeConfigSnapshot(config);
    const requester = ensureProfileForEmail("running-exec@example.test");
    setUserProfileRole(requester.id, "member");
    const exec = await recoveryFixture(stateDir, requester.id, {
      config,
      device: pairedOperator(),
      scopes: allowed,
      ...(options.sandbox ? { sandbox: "required" as const } : {}),
      ...(options.job === "own chat"
        ? { sessionKey: "agent:main:cron:nightly:run:nightly-run" }
        : {}),
    });
    const { agentId, sessionKey, sessionId } = exec.target;
    const runId = "nightly-run";
    const claim = options.job
      ? claimAgentRunContext(
          runId,
          {
            agentId,
            sessionKey,
            sessionId,
            cronRunsByJobId: new Map([["nightly", { nextCheckEnabled: false }]]),
          },
          { trackOwner: true },
        )
      : undefined;
    const authorities = new Map([[undefined as string | undefined, exec.sourceAuthority]]);
    if (options.job) {
      const { authority } = await restoreScheduledAutomationOperator({
        source: captureQueuedOperatorRecoverySource(exec.sourceAuthority),
        agentId,
        context: exec.context,
        assertCurrent() {},
      });
      authorities.set(undefined, authority);
    }
    let endSignIn = () => {};
    if (options.unsavedSignIn) {
      assert.isDefined(exec.client.internal);
      exec.client.internal.operatorDeviceTokenIdentity = undefined;
      const sent = await prepareGatewayOperatorRunAuthority({
        client: exec.client,
        context: exec.context,
        sourceAuthority: null,
      });
      assert.isDefined(sent);
      const source = captureQueuedOperatorRecoverySource(sent.authority);
      expect(source).toEqual({ kind: "unavailable", reason: "device-no-token" });
      if (options.unsavedSignIn === "waited") {
        const { authority } = await restoreGatewayQueuedOperatorRecovery({
          source,
          liveAuthority: sent.authority,
          agentId,
          context: exec.context,
          assertCurrent() {},
        });
        authorities.set(undefined, authority);
      } else {
        authorities.set(undefined, sent.authority);
        endSignIn = sent.release;
      }
    }
    let endTurn = () => {};
    if (options.held) {
      const admitted = await signedInAuthority(exec, options.held.source, options.held.signal);
      authorities.set(undefined, admitted.authority);
      endTurn = admitted.release;
    }
    for (const [index, senderId] of [...new Set(options.linked)].entries()) {
      const sender = { channelId: "discord", accountId: "default", senderId };
      const person = index ? ensureProfileForEmail(`${senderId}@example.test`) : requester;
      setUserProfileRole(person.id, "member");
      linkUserChannelIdentity(person.id, sender);
      await publishCanonicalUserChannelPolicy(config.gateway, undefined);
      const link = await prepareChannelOperatorAuthority(config, sender);
      assert(link.state === "linked");
      authorities.set(
        senderId,
        captureChannelOperatorRunAuthority({
          ...link.operatorProfile,
          recoveryReference: link.recoveryReference,
          getRuntimeConfig: () => config,
        }),
      );
    }
    const start = async (senderId?: string, sessionEventModel: ModelRef = runModel) => {
      const process = withExecRequestOwners(
        createProcessSessionFixture({ id: randomUUID(), backgrounded: true }),
        options.job ? [createExecRequestOwner({ agentId, sessionKey, runId })] : undefined,
      );
      Object.assign(process, {
        agentId,
        sessionKey,
        notifyOnExit: true,
        notifyOnExitEmptySuccess: true,
        exited: true,
        exitCode: 0,
        notifySessionTarget: await withGatewayToolCallerIdentity(
          {
            agentId,
            sessionKey,
            sessionEventDelivery: options.publicReply ? undefined : false,
            sessionEventModel,
          },
          () =>
            handoff.captureSessionEventTargetForHost(agentId, sessionKey, {
              operatorAuthority: options.requester ? authorities.get(senderId) : undefined,
              runtimePolicySessionKey: "agent:main:sandboxed-policy",
              producerPolicy: { toolsAllow: exactToolGrant(["read"]) },
            }),
        ),
      });
      if (options.detached) {
        assert.isDefined(process.notifySessionTarget);
        bindGatewayContextResolver(process.notifySessionTarget, exec.context.resolveGatewayContext);
      }
      addSession(process);
      return process;
    };
    const processes: Awaited<ReturnType<typeof start>>[] = [];
    const starters = Array.from({ length: options.held?.commands ?? 1 }, () => undefined);
    for (const senderId of options.linked ?? starters) {
      processes.push(await start(senderId));
    }
    endSignIn();
    if (options.reset !== false) {
      await patchSessionEntryCore(exec.target, () => ({ lifecycleRevision: "automatic-reset" }), {
        skipMaintenance: true,
      });
    }
    const notify = () => {
      const finished = () =>
        Promise.all(
          processes
            .splice(0)
            .map((process) => execNotify.maybeNotifyOnExit(process, "completed", false)),
        );
      return options.detached
        ? finished()
        : withPluginRuntimeGatewayContextResolver(exec.context.resolveGatewayContext, finished);
    };
    return {
      context: exec.context,
      target: exec.target,
      requester,
      notify,
      stop: () => captureExecRequestCancellation({ agentId, sessionKey, runId }).cancel(),
      endRun: () => {
        if (claim) {
          releaseAgentRunContext(runId, claim);
        }
      },
      setRole: async (scopes: Role["scopes"], more: Partial<Role> = options.role ?? {}) => {
        const next = configure(scopes, more);
        exec.setConfig(next);
        setRuntimeConfigSnapshot(next);
        await publishCanonicalUserChannelPolicy(next.gateway, undefined);
      },
      /** Starts one more command from the turn that has this permission. */
      startFrom: async (authority: typeof exec.sourceAuthority, model?: ModelRef) => {
        authorities.set(undefined, authority);
        processes.push(await start(undefined, model));
      },
      finish: async (duringTurn?: Parameters<typeof wakesDuring>[1]) => {
        try {
          return await wakesDuring(() => {
            if (processes.length < 2) {
              return notify();
            }
            // The first scaled sleep can end before the second exit saves its result.
            // Wait for the batch to register its wakes before either turn can start.
            const notified = createDeferred();
            backoffSleep?.waitBeforeNextSleep([notified.promise]);
            return notify().finally(() => notified.resolve());
          }, duringTurn);
        } finally {
          endTurn();
        }
      },
    };
  }

  it("is held back when its requester lost access before an automatic reset was checked", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const exec = await runningExec(stateDir, { requester: true });
      await exec.setRole(["operator.read"]);
      expect(await exec.finish()).toEqual([]);
      const [row] = (await pendingInputs.listSessionPendingInputs(exec.target)).items;
      expect(row).toMatchObject({ state: "cancelled", endCause: "revoked" });
    }));

  it.each([
    { requester: true, name: "keeps the limits of the run that started it" },
    { requester: false, name: "arrives without a saved requester" },
  ])("$name after an automatic reset", ({ requester }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const exec = await runningExec(stateDir, { requester });
      const [wake, ...others] = await exec.finish();
      expect(others).toEqual([]);
      const target = wake?.target;
      assert.isDefined(target);
      expect(target.toolsAllow).toEqual(exactToolGrant(["read"]));
      expect(readSessionEventTargetRuntimePolicySessionKey(target)).toBe(
        "agent:main:sandboxed-policy",
      );
      expect(readSessionEventTargetProducingRunModel(target)).toEqual(runModel);
    }),
  );

  describe("started by a scheduled run", () => {
    const manageOnly: Role["scopes"] = ["operator.read", "operator.cron"];
    const unavailable = () => {
      throw new GatewayOperatorAccessUnavailableError();
    };
    const firstRow = async (target: RecoveryFixture["target"]) =>
      (await pendingInputs.listSessionPendingInputs(target)).items[0];

    /** The command finished, in the run's own chat by default. Its turns are counted, not run. */
    async function withFinishedCommand(
      options: {
        saved?: boolean;
        scopes?: Role["scopes"];
        job?: "own chat" | "main chat";
        /** A signed-in person started the command in that chat, not the job. */
        held?: { source: HeldSource };
      },
      run: (command: {
        exec: Awaited<ReturnType<typeof runningExec>>;
        authorize: ReturnType<typeof vi.fn<PluginGatewayAccessPolicy["authorize"]>>;
        turns: () => number;
      }) => Promise<void>,
    ) {
      backoffSleep?.restore();
      await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const authorize = vi.fn<PluginGatewayAccessPolicy["authorize"]>(() =>
          granted(randomUUID()),
        );
        await withAccessPolicy(authorize, async (accessRole) => {
          const { saved = true, scopes, job = "own chat", held } = options;
          const exec = await runningExec(stateDir, {
            requester: true,
            reset: false,
            job,
            held,
            role: accessRole,
            scopes,
          });
          using store = vi.spyOn(owedResults, "owe");
          if (!saved) {
            store.mockRejectedValue(new Error("database is locked"));
          }
          using turns = vi.spyOn(handoff, "enqueueSessionEventForHost").mockImplementation(() => ({
            id: "finished-turn",
            cancel: () => false,
            accepted: Promise.resolve({ ok: true }),
            settled: Promise.resolve({
              status: "completed",
              executionStarted: true,
              delivered: true,
            }),
          }));
          authorize.mockClear();
          try {
            await run({ exec, authorize, turns: () => turns.mock.calls.length });
          } finally {
            exec.endRun();
          }
        });
      });
    }
    /** Longer than the wait between two attempts. */
    const nextAttempt = () => sleep(1_300);

    it.each([
      { job: "own chat", scopes: manageOnly },
      { job: "own chat", scopes: ["operator.write"] },
      { job: "main chat", scopes: manageOnly },
      { job: "main chat", scopes: ["operator.write"] },
      { job: "main chat", scopes: manageOnly, ended: true },
    ] as const)(
      "arrives with only that run's rights ($job, $scopes, ended: $ended)",
      ({ job, scopes, ...options }) =>
        withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
          const exec = await runningExec(stateDir, {
            requester: true,
            reset: false,
            job,
            scopes: [...scopes],
          });
          await exec.setRole(["operator.admin"]);
          if ("ended" in options) {
            exec.endRun();
          }
          const [wake, ...others] = await exec.finish();
          exec.endRun();
          expect(others).toEqual([]);
          const target = wake?.target;
          assert.isDefined(target);
          expect(readSessionEventTargetOperatorAuthority(target)?.scopes).toEqual(scopes);
          expect(target.toolsAllow).toEqual(exactToolGrant(["read"]));
          expect(readSessionEventTargetProducingRunModel(target)).toEqual(runModel);
        }),
    );

    it.each([{ job: "own chat" }, { job: "main chat" }] as const)(
      "is held back once its owner can no longer manage automations ($job)",
      ({ job }) =>
        withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
          const exec = await runningExec(stateDir, {
            requester: true,
            reset: false,
            job,
            scopes: manageOnly,
          });
          await exec.setRole(["operator.read"]);
          expect(await exec.finish()).toEqual([]);
          exec.endRun();
          expect(await firstRow(exec.target)).toMatchObject({
            state: "cancelled",
            endCause: "revoked",
          });
        }),
    );

    it.each([
      { saved: true },
      { saved: false },
      { saved: true, held: { source: "saved" } },
      { saved: false, held: { source: "saved" } },
      { saved: true, held: { source: "device-no-token" } },
      { saved: false, held: { source: "device-no-token" } },
    ] as const)(
      "arrives once when permission can't be checked at first (saved: $saved, signed in: $held.source)",
      (options) =>
        withFinishedCommand(options, async ({ exec, authorize, turns }) => {
          authorize.mockImplementationOnce(unavailable);
          await exec.notify();
          expect(turns()).toBe(0);
          await vi.waitFor(() => expect(turns()).toBe(1), { timeout: 10_000 });
          await nextAttempt();
          expect(turns()).toBe(1);
          expect(authorize).toHaveBeenCalledTimes(2);
        }),
    );

    it.each([{ job: "own chat" }, { job: "main chat" }] as const)(
      "arrives once when no Gateway was ready as the command ended ($job)",
      (options) =>
        withFinishedCommand(options, async ({ exec, turns }) => {
          let ready = false;
          exec.context.resolveGatewayContext = () => (ready ? exec.context : undefined);
          await exec.notify();
          expect(turns()).toBe(0);
          ready = true;
          await vi.waitFor(() => expect(turns()).toBe(1), { timeout: 10_000 });
          await nextAttempt();
          expect(turns()).toBe(1);
        }),
    );

    it.each([
      { name: "Stop", endCause: "user-stop", end: "stop" },
      { name: "the end of the run", endCause: "failed", end: "endRun" },
      { name: "a lost right to manage automations", endCause: "revoked", end: "demote" },
    ] as const)("$name ends the wait for a check", ({ end, endCause }) =>
      withFinishedCommand({ scopes: manageOnly }, async ({ exec, authorize, turns }) => {
        authorize.mockImplementation(unavailable);
        await exec.notify();
        expect(await firstRow(exec.target)).toMatchObject({ state: "queued" });
        if (end === "demote") {
          await exec.setRole(["operator.read"]);
          authorize.mockImplementation(() => granted(randomUUID()));
        } else {
          exec[end]();
        }
        await vi.waitFor(
          async () =>
            expect(await firstRow(exec.target)).toMatchObject({ state: "cancelled", endCause }),
          { timeout: 10_000 },
        );
        const checks = authorize.mock.calls.length;
        await nextAttempt();
        expect(authorize).toHaveBeenCalledTimes(checks);
        expect(turns()).toBe(0);
      }),
    );

    it("does not arrive when Stop comes while it is being checked again", () =>
      withFinishedCommand({}, async ({ exec, authorize, turns }) => {
        authorize.mockImplementationOnce(unavailable).mockImplementationOnce(() => {
          exec.stop();
          return granted(randomUUID());
        });
        await exec.notify();
        await vi.waitFor(
          async () =>
            expect(await firstRow(exec.target)).toMatchObject({
              state: "cancelled",
              endCause: "user-stop",
            }),
          { timeout: 10_000 },
        );
        expect(turns()).toBe(0);
      }));
  });

  it.each([
    { signIn: "waited", now: ["operator.write"], turns: 1 },
    { signIn: "waited", now: ["operator.read"], turns: 0 },
    { signIn: "ended", now: ["operator.write"], turns: 0 },
  ] as const)(
    "of a person whose sign-in can't be saved ($signIn, role now: $now, turns: $turns)",
    ({ signIn, now, turns }) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await runningExec(stateDir, {
          requester: true,
          reset: false,
          unsavedSignIn: signIn,
        });
        await exec.setRole([...now]);
        expect(await exec.finish()).toHaveLength(turns);
        const { items } = await pendingInputs.listSessionPendingInputs(exec.target);
        expect(items[0]).toMatchObject(turns ? {} : { state: "cancelled", endCause: "revoked" });
      }),
  );

  describe("started by a linked chat sender", () => {
    const rows = async (exec: { target: RecoveryFixture["target"] }) =>
      (await pendingInputs.listSessionPendingInputs(exec.target)).items.map(
        ({ state, endCause }) => ({ state, endCause }),
      );
    const authorityOf = (
      wake?: Pick<Awaited<ReturnType<typeof wakesDuring>>[number], "text" | "target">,
    ) => {
      assert.isDefined(wake?.target);
      return readSessionEventTargetOperatorAuthority(wake.target);
    };

    it.each([
      { reset: undefined },
      { reset: false as const },
      { reset: undefined, detached: true as const },
      { reset: false as const, detached: true as const },
    ])(
      "arrives once while their role stays the same (reset: $reset, detached: $detached)",
      ({ reset, detached }) =>
        withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
          const exec = await runningExec(stateDir, {
            requester: true,
            linked: ["222"],
            reset,
            detached,
          });
          const [wake, ...others] = await exec.finish();
          expect(others).toEqual([]);
          expect(authorityOf(wake)).toMatchObject({
            profileId: exec.requester.id,
            scopes: ["operator.write"],
          });
        }),
    );

    it.each([
      { reset: undefined, scope: "operator.sessions.write" as const },
      { reset: undefined, scope: "operator.read" as const },
      { reset: false as const, scope: "operator.sessions.write" as const },
      { reset: false as const, scope: "operator.read" as const },
    ])("is held back once their role is lowered to $scope (reset: $reset)", ({ reset, scope }) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await runningExec(stateDir, { requester: true, linked: ["222"], reset });
        await exec.setRole([scope]);
        expect(await exec.finish()).toEqual([]);
        expect(await rows(exec)).toEqual([{ state: "cancelled", endCause: "revoked" }]);
      }),
    );

    it("stays saved while their rights cannot be checked", () =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const grantId = randomUUID();
        const authorize = vi.fn(() => granted(grantId));
        await withAccessPolicy(authorize, async (accessRole) => {
          const exec = await runningExec(stateDir, {
            requester: true,
            linked: ["222"],
            role: accessRole,
          });
          const saved: ReturnType<typeof rows>[] = [];
          authorize.mockImplementationOnce(() => {
            saved.push(rows(exec));
            backoffSleep?.waitBeforeNextSleep(saved);
            throw new GatewayOperatorAccessUnavailableError();
          });
          const [wake, ...others] = await exec.finish();
          expect(await Promise.all(saved)).toEqual([[{ state: "queued", endCause: undefined }]]);
          expect(others).toEqual([]);
          expect(authorityOf(wake)?.scopes).toEqual(["operator.write"]);
        });
      }));

    it.each([
      { senders: ["222", "222"], turns: 1 },
      { senders: ["222", "333"], turns: 2 },
    ])("keeps each sender's own rights when $senders finish together", ({ senders, turns }) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await runningExec(stateDir, {
          requester: true,
          linked: senders,
          role: { sessions: { others: "write" } },
        });
        const wakes = await exec.finish();
        const people = wakes.map((wake) => authorityOf(wake)?.profileId);
        expect(new Set(people).size).toBe(turns);
        expect(people).toContain(exec.requester.id);
        expect(wakes.map(({ text }) => text.split("\n").length)).toEqual(
          Array.from({ length: turns }, () => senders.length / turns),
        );
      }),
    );

    it.each([
      { now: ["run-override", "other"], turns: 1 },
      { now: ["other"], turns: 0 },
    ])("never runs with a model that is no longer allowed (allowed: $now)", ({ now, turns }) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const allow = (models: string[]) => ({
          modelPolicy: { allow: models.map((model) => `test-provider/${model}`) },
        });
        const exec = await runningExec(stateDir, {
          requester: true,
          linked: ["222"],
          reset: false,
          role: allow(["run-override", "other"]),
        });
        await exec.setRole(["operator.write"], allow(now));
        const wakes = await exec.finish();
        expect(wakes.map((wake) => authorityOf(wake)?.modelPolicy?.allows(runModel))).toEqual(
          Array.from({ length: turns }, () => true),
        );
      }),
    );

    it.each([{ reset: undefined }, { reset: false as const }])(
      "still arrives when their access policy gives no grant id (reset: $reset)",
      ({ reset }) =>
        withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
          await withAccessPolicy(
            () => granted(),
            async (accessRole) => {
              const exec = await runningExec(stateDir, {
                requester: true,
                linked: ["222"],
                reset,
                role: accessRole,
              });
              const [wake, ...others] = await exec.finish();
              expect(others).toEqual([]);
              expect(authorityOf(wake)?.profileId).toBe(exec.requester.id);
            },
          );
        }),
    );

    it("is held back once their saved permission is cleared", () =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const grantId = randomUUID();
        await withAccessPolicy(
          () => granted(grantId),
          async (accessRole) => {
            const exec = await runningExec(stateDir, {
              requester: true,
              linked: ["222"],
              reset: false,
              role: accessRole,
            });
            await exec.setRole(["operator.write"], {
              ...accessRole,
              sessions: { others: "write" },
            });
            expect(await exec.finish()).toEqual([]);
            expect(await rows(exec)).toEqual([{ state: "cancelled", endCause: "revoked" }]);
          },
        );
      }));
  });

  describe("started by a signed-in person who has gone offline", () => {
    const authorityOf = (
      wake?: Pick<Awaited<ReturnType<typeof wakesDuring>>[number], "text" | "target">,
    ) => {
      assert.isDefined(wake?.target);
      const authority = readSessionEventTargetOperatorAuthority(wake.target);
      assert.isDefined(authority);
      return authority;
    };
    const models = (...allow: string[]) => ({
      modelPolicy: { allow: allow.map((model) => `test-provider/${model}`) },
    });

    it.each(heldSources)(
      "arrives with the same rights, and so does the result of a command from its turn (%s)",
      (source) =>
        withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
          const exec = await runningExec(stateDir, {
            requester: true,
            reset: false,
            held: { source },
          });
          let commandEnded: (() => void) | undefined;
          const [wake, ...others] = await exec.finish((target) => {
            commandEnded = authorityOf({ text: "", target }).retain?.();
          });
          expect(others).toEqual([]);
          const authority = authorityOf(wake);
          expect(authority).toMatchObject({
            profileId: exec.requester.id,
            scopes: ["operator.write"],
          });
          await exec.startFrom(authority);
          const [next, ...more] = await exec.finish();
          commandEnded?.();
          expect(more).toEqual([]);
          expect(authorityOf(next).scopes).toEqual(["operator.write"]);
        }),
    );

    it("does not add checks or open admissions with every command started from its turn", () =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const permission = new AbortController();
        let open = 0;
        const prepareIdentity = userProfiles.prepareUserProfileIdentity;
        using spies = new DisposableStack();
        const identities = spies.use(vi.spyOn(userProfiles, "prepareUserProfileIdentity"));
        identities.mockImplementation(async (...args) => {
          const identity = await prepareIdentity(...args);
          open += 1;
          const release = vi.fn(() => {
            if (release.mock.calls.length === 1) {
              open -= 1;
            }
            identity.release();
          });
          return { ...identity, release };
        });
        const exec = await runningExec(stateDir, {
          requester: true,
          reset: false,
          held: { source: "saved", signal: permission.signal },
        });
        let checks = 0;
        const compose = sessionSources.composeSessionSourceAssertion;
        const assertions = spies.use(vi.spyOn(sessionSources, "composeSessionSourceAssertion"));
        assertions.mockImplementation((sources, assertAll, options) =>
          compose(
            sources,
            (assertSources) => {
              checks += 1;
              (assertAll ?? ((run) => run()))(assertSources);
            },
            options,
          ),
        );
        const measured = new Map<number, { checks: number; open: number }>();
        let commandEnded: (() => void) | undefined;
        for (let commands = 1; commands <= 5; commands += 1) {
          const previousEnded = commandEnded;
          const [wake] = await exec.finish((target) => {
            commandEnded = authorityOf({ text: "", target }).retain?.();
          });
          previousEnded?.();
          const authority = authorityOf(wake);
          if ([1, 2, 5].includes(commands)) {
            checks = 0;
            authority.retain?.()();
            measured.set(commands, { checks, open });
          }
          await exec.startFrom(authority);
        }
        const first = measured.get(1);
        expect(measured).toEqual(new Map([1, 2, 5].map((commands) => [commands, first])));
        const last = authorityOf((await exec.finish())[0]);
        permission.abort(new Error("Permission ended"));
        expect(last.signal?.aborted).toBe(true);
        expect(() => last.retain?.()).toThrow("Permission ended");
        commandEnded?.();
        expect(open).toBe(0);
      }));

    it.each(heldSources)("is held back once their role is read-only (%s)", (source) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await runningExec(stateDir, {
          requester: true,
          reset: false,
          held: { source },
        });
        await exec.setRole(["operator.read"]);
        expect(await exec.finish()).toEqual([]);
        const [row] = (await pendingInputs.listSessionPendingInputs(exec.target)).items;
        expect(row).toMatchObject({ state: "cancelled", endCause: "revoked" });
      }),
    );

    type RoleChange = Required<
      Pick<
        Role,
        "agents" | "sessions" | "sandbox" | "accessPrograms" | "projects" | "workerProfiles"
      >
    >;
    const narrow: RoleChange = {
      agents: ["main"],
      sessions: { others: "none" },
      sandbox: "required",
      accessPrograms: { cyber: [] },
      projects: ["first"],
      workerProfiles: ["first"],
    };
    const wide: RoleChange = {
      agents: ["main", "second"],
      sessions: { others: "write" },
      sandbox: "inherit",
      accessPrograms: { cyber: ["daybreak_blue"] },
      projects: ["first", "second"],
      workerProfiles: ["first", "second"],
    };

    it.each([
      ...(
        ["agents", "sessions", "sandbox", "accessPrograms", "projects", "workerProfiles"] as const
      ).map((field) => ({
        change: `narrower ${field}`,
        from: wide,
        to: { ...wide, [field]: narrow[field] },
      })),
      { change: "wider role", from: narrow, to: wide },
    ])("arrives under a $change", ({ from, to }) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await runningExec(stateDir, {
          requester: true,
          reset: false,
          held: { source: "saved" },
          role: from,
          sandbox: to.sandbox === "required",
        });
        await exec.setRole(["operator.write"], to);
        const [wake] = await exec.finish();
        const authority = authorityOf(wake);
        expect(authority.readCurrentRoleFacts?.().policy).toMatchObject(to);
        expect(authority.rolePolicy).toMatchObject({
          agents: to.agents,
          sessionAccessCap: to.sessions.others,
          sandboxRequired: to.sandbox === "required",
          accessPrograms: to.accessPrograms,
        });
      }),
    );

    it("is held back once their role requires a sandbox the chat doesn't have", () =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await runningExec(stateDir, {
          requester: true,
          reset: false,
          held: { source: "saved" },
        });
        await exec.setRole(["operator.write"], { sandbox: "required" });
        expect(await exec.finish()).toEqual([]);
        const [row] = (await pendingInputs.listSessionPendingInputs(exec.target)).items;
        expect(row).toMatchObject({ state: "cancelled", endCause: "revoked" });
      }));

    it("never allows a model their role no longer has", () =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await runningExec(stateDir, {
          requester: true,
          reset: false,
          held: { source: "saved" },
          role: models("run-override", "other"),
        });
        await exec.setRole(["operator.write"], models("other"));
        const [wake] = await exec.finish();
        expect(authorityOf(wake).modelPolicy?.allows(runModel)).toBe(false);
      }));

    it("keeps the limits of the run that started it when their role gained rights", () =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await runningExec(stateDir, {
          requester: true,
          reset: false,
          held: { source: "saved" },
          role: models("run-override"),
        });
        await exec.setRole(["operator.admin"], models("run-override", "other"));
        const [wake] = await exec.finish();
        const authority = authorityOf(wake);
        expect(authority.scopes).toEqual(["operator.write"]);
        expect(authority.modelPolicy?.allows({ provider: "test-provider", model: "other" })).toBe(
          false,
        );
        expect(wake?.target?.toolsAllow).toEqual(exactToolGrant(["read"]));
        assert.isDefined(wake?.target);
        expect(readSessionEventTargetProducingRunModel(wake.target)).toEqual(runModel);
      }));

    it.each([
      { name: "share a turn when the rights are equal", change: {}, turns: 1 },
      {
        name: "stay apart when a fallback model started one",
        change: {},
        model: { provider: "test-provider", model: "fallback" },
        turns: 2,
      },
      {
        name: "stay apart when one has fewer scopes",
        change: { scopes: ["operator.sessions.write"] },
        turns: 2,
      },
      {
        name: "stay apart when one has a smaller grant",
        change: {
          grant: {
            owner: false,
            automations: "none" as const,
            skillAuthoring: false,
            questionReplace: false,
            commands: "none" as const,
          },
        },
        turns: 2,
      },
      {
        name: "stay apart when one has no confirmed identity",
        change: { canonicalIdentity: null },
        turns: 2,
      },
      {
        name: "stay apart when one can be ended on its own",
        change: { signal: new AbortController().signal },
        turns: 2,
      },
    ])("results from two permissions $name", ({ change, model, turns }) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const exec = await runningExec(stateDir, {
          requester: true,
          reset: false,
          held: { source: "saved" },
        });
        let endTurn: (() => void) | undefined;
        const [first] = await exec.finish((target) => {
          endTurn = authorityOf({ text: "", target }).retain?.();
        });
        const authority = authorityOf(first);
        await exec.startFrom(authority);
        await exec.startFrom(
          createAdmittedRunOperatorAuthority({ ...authority, ...change }),
          model,
        );
        const wakes = await exec.finish();
        expect(wakes.map(({ text }) => text.split("\n").length)).toEqual(
          turns === 1 ? [2] : [1, 1],
        );
        endTurn?.();
      }),
    );

    it("shares one check between two results, and waits while it is not possible", () =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const authorize = vi.fn(() => granted(randomUUID()));
        await withAccessPolicy(authorize, async (accessRole) => {
          const exec = await runningExec(stateDir, {
            requester: true,
            reset: false,
            held: { commands: 2, source: "saved" },
            role: accessRole,
          });
          const saved: Promise<unknown>[] = [];
          authorize.mockClear();
          authorize.mockImplementationOnce(() => {
            saved.push(
              pendingInputs
                .listSessionPendingInputs(exec.target)
                .then(({ items }) => items.map(({ state }) => state)),
            );
            backoffSleep?.waitBeforeNextSleep(saved);
            throw new GatewayOperatorAccessUnavailableError();
          });
          const [wake, ...others] = await exec.finish();
          expect(await Promise.all(saved)).toEqual([["queued", "queued"]]);
          expect(others).toEqual([]);
          expect(wake?.text.split("\n")).toHaveLength(2);
          expect(authorize).toHaveBeenCalledTimes(2);
        });
      }));
  });

  it("runs with the lower rights its requester has now after an automatic reset", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const exec = await runningExec(stateDir, { requester: true });
      await exec.setRole(["operator.sessions.write"]);
      const [wake] = await exec.finish();
      assert.isDefined(wake?.target);
      expect(readSessionEventTargetOperatorAuthority(wake.target)).toMatchObject({
        profileId: exec.requester.id,
        scopes: ["operator.sessions.write"],
      });
    }));

  it.each([
    { name: "keeps a private reply out of the group", publicReply: undefined, route: undefined },
    { name: "still answers the group", publicReply: true as const, route: group },
  ])("$name after an automatic reset", ({ publicReply, route }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const exec = await runningExec(stateDir, { requester: true, publicReply });
      const [wake] = await exec.finish();
      assert.isDefined(wake?.target);
      const { agentId, sessionKey } = exec.target;
      const delivery = createSessionEventReplyDelivery({
        options: { agentId, sessionKey, source: "exec" },
        agentId,
        sessionKey,
        signal: new AbortController().signal,
        target: () => wake.target,
        route: () => group,
        prepareCurrent: async () => {},
        assertCurrent() {},
        assertEffectCurrent() {},
        shouldSuppressFinal: () => false,
      });
      expect(delivery.channelRoute).toEqual(route);
    }),
  );
});
