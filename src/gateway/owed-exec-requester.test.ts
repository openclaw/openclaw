import "../test-utils/prepare-compiled-subprocesses.js";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { prepareAdoptedDurableProcessNotification } from "../agents/bash-process-durable-notify.js";
import { addSession } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import * as execNotify from "../agents/bash-tools.exec-notify.js";
import type { ParticipationCeiling } from "../agents/participation-ceiling.js";
import { seedSubagentRunForReadTest } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { admitReplyTurn } from "../auto-reply/reply/reply-turn-admission.js";
import * as sessionEventBatch from "../auto-reply/reply/session-event-batch.js";
import { buildSessionEventContext } from "../auto-reply/reply/session-event-context.js";
import { readSessionEventTargetOperatorAuthority } from "../auto-reply/reply/session-event-target.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  assignSessionOwner,
  loadTranscriptEvents,
  patchSessionEntryCore,
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { isIndexedSessionEntry } from "../config/sessions/session-entry-codec.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import {
  addSessionMember,
  setSessionMemberAccess,
} from "../config/sessions/session-sharing-store.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { chatRef } from "../sessions/chat-ref.js";
import { owe } from "../sessions/owed.js";
import { ensureCanonicalGatewayOwnerProfile } from "../state/user-profile-writes.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { decideChannelOwnerPrincipal, readCommandSenderAdmission } from "./operator-admission.js";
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
import { createOperatorClient } from "./server-plugin-in-process-dispatch.test-support.js";
import { prepareSessionSystemTurnAuthority } from "./session-sharing-authorization-async.js";

const owner = { channelId: "discord", accountId: "default", senderId: "111" };
const ownerConfig = { commands: { ownerAllowFrom: ["discord:111"] } };

// The woken turn's requester and its owner decision, read the way the turn's commands and owner
// tools read it (`portal`, `gateway`, ...): from the context the session event builds. Every
// continuation entry kind on the same admitted target gives the same answer.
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

// A durable or lost ordinary process restored from its record exits after a Gateway restart.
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
  using enqueue = vi
    .spyOn(sessionEventBatch, "enqueueBatchedSessionEventForHost")
    .mockReturnValue({ cancel: () => false, settled: new Promise(() => {}) } as never);
  await withPluginRuntimeGatewayContextResolver(exec.context.resolveGatewayContext, () =>
    execNotify.maybeNotifyOnExit(process, "completed", false),
  );
  return enqueue.mock.calls.map(([, options]) => woken(options.expectedTarget));
}

describe("restored process exit after a restart", () => {
  it("keeps the original read-scoped invitation for adopted and queued child completions", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const config: OpenClawConfig = {
        gateway: {
          roles: {
            default: "invited",
            definitions: {
              invited: {
                agents: ["main"],
                sandbox: "required",
                scopes: ["operator.sessions.read"],
                sessions: {
                  others: "invited",
                  maxInvitedAccess: "send",
                  invitedTools: ["read", "exec"],
                },
              },
            },
          },
        },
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
        gateway: {
          roles: {
            default: "writer",
            definitions: {
              writer: {
                scopes: ["operator.write"],
                agents: "*",
                sessions: { others: "none" },
                sandbox: "required",
              },
            },
          },
        },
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
      expect((await listSessionPendingInputs(exec.target)).items.map((row) => row.state)).toEqual([
        "cancelled",
        "cancelled",
      ]);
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
    // (a) A member's job in the owner's session wakes as the member, not the owner.
    {
      requester: "member",
      scopes: ["operator.sessions.write"],
      sessionOwner: "gateway",
      owner: false,
    },
    // (b) An admin's job in another person's session wakes as the admin.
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
      if (cell.sessionOwner === "gateway") {
        await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
        assignSessionOwner(exec.target, {
          owner: { type: "agent", id: exec.target.agentId },
          assignedBy: { type: "system", id: "fixture" },
          sourceProfileId: sessionOwner,
          expectedSessionId: exec.target.sessionId,
        });
        const intake = await prepareSessionSystemTurnAuthority({
          ...exec.target,
          context: exec.context,
          pluginInput: {
            ...exec.target,
            lifecycleRevision: exec.entry.lifecycleRevision,
            senderId: "supplier",
            prepare: async () => {},
          },
        });
        try {
          expect(intake?.authority).toMatchObject({
            profileId: sessionOwner,
            grant: { owner: true },
          });
        } finally {
          intake?.release();
        }
      }
      const source = captureQueuedOperatorRecoverySource(exec.sourceAuthority);
      expect(await exitAfterRestart(exec, source)).toEqual([
        { profileId: requester.id, owner: cell.owner },
      ]);
      // The stored result carries the source, so a second restart follows the same requester.
      const [row] = (await listSessionPendingInputs(exec.target)).items;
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
      expect(await exitAfterRestart(exec, source)).toEqual([]);
      const [row] = (await listSessionPendingInputs(exec.target)).items;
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

  // (c) The owner's result keeps the owner grant; (e) a member's result in the same guild
  // session never borrows it: missing custody can publish only display output.
  it("wakes the owner's result as the owner and saves missing-custody output without a turn", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec, replay } = await ownerFixture(stateDir);
      await oweExec("exec:owner-job", source);
      await oweExec("exec:member-job");
      expect(await replay()).toEqual([
        ["exec:owner-job", { profileId: GATEWAY_OWNER_PROFILE_ID, owner: true }],
      ]);
      expect((await listSessionPendingInputs(exec.target)).items).toEqual(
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

  // (d) A sender removed from commands.ownerAllowFrom is refused, and the result shows why.
  it("refuses a removed owner's result visibly", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const { exec, source, oweExec, replay } = await ownerFixture(stateDir);
      await oweExec("exec:owner-job", source);
      exec.setConfig({ commands: { ownerAllowFrom: ["discord:999"] } });
      expect(await replay()).toEqual([]);
      const [row] = (await listSessionPendingInputs(exec.target)).items;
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
