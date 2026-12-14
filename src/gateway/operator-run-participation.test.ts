import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import {
  participationAllowsTool,
  type BoundParticipationCeiling,
} from "../agents/participation-ceiling.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { patchSessionEntryCore, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { captureSessionParticipationSource } from "../config/sessions/session-participation-source.js";
import {
  addSessionMember,
  removeSessionMember,
  setSessionMemberAccess,
} from "../config/sessions/session-sharing-store.js";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import { admitScheduledOccurrence } from "../cron/execution-context-admission.js";
import { CronService } from "../cron/service.js";
import { createNoopLogger } from "../cron/service.test-harness.js";
import {
  prepareUserProfileCatalog,
  prepareUserProfileIdentity,
} from "../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { restoreCronOperatorSource } from "./cron-operator-source.js";
import { captureGatewayDeviceRevocation } from "./device-revocation.js";
import { publishOperatorRoleConfigChange } from "./operator-role-policy.js";
import { retainGatewayOperatorInvocation } from "./operator-run-invocation.js";
import { normalizeGatewayOperatorRecoverySnapshot } from "./operator-run-recovery-source.codec.js";
import { captureGatewayOperatorRecoverySnapshot } from "./operator-run-recovery-source.js";
import { restoreGatewayOperatorSource } from "./operator-run-recovery.js";
import { withRecovery } from "./operator-run-recovery.test-support.js";
import { dispatchGatewayRequestInProcess } from "./server-in-process-dispatch.js";
import type { GatewayClient } from "./server-methods/types.js";
import { createOperatorClient } from "./server-plugin-in-process-dispatch.test-support.js";
import { SharedGatewaySessionGenerationState } from "./server-shared-auth-generation.js";
import { prepareSessionDelegatedOperatorAuthority } from "./session-delegated-operator-source.js";

const bound: BoundParticipationCeiling = {
  kind: "send",
  profileId: "participant",
  sessionKey: "agent:main:invited",
  tools: ["read"],
  permission: "read-only",
  source: {
    agentId: "main",
    sessionId: "invited",
    lifecycleRevision: null,
    creatorProfileId: "creator",
    root: "/invited",
  },
};

const verifyParticipantAutomationRenewal = (enabled: boolean) =>
  withRecovery(
    async (fixture, stateDir, profile) => {
      let config = fixture.context.getRuntimeConfig();
      const context = fixture.context;
      const generations = new SharedGatewaySessionGenerationState({
        current: "participant-old",
        required: null,
      });
      context.sharedGatewaySessionGenerationState = generations;
      const creator = ensureProfileForEmail("participant-inviter@example.test");
      await setCanonicalUserProfileRole(creator.id, "admin");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const target = {
        ...fixture.target,
        sessionKey: "agent:main:participant-renewal",
        sessionId: "participant-renewal",
      };
      const entry = {
        ...fixture.entry,
        sessionId: target.sessionId,
        parentSessionKey: undefined,
        visibility: "shared" as const,
        sessionRoot: "/invited",
        createdActor: { type: "human" as const, source: "profile" as const, id: creator.id },
      };
      await replaceSessionEntry(target, entry);
      await addSessionMember(target, {
        identityId: profile.id,
        addedBy: creator.id,
        access: "send",
      });
      const ceiling: BoundParticipationCeiling = {
        kind: "send",
        profileId: profile.id,
        sessionKey: target.sessionKey,
        tools: ["read", "exec"],
        permission: "workspace",
        source: captureSessionParticipationSource(
          target.sessionKey,
          { agentId: "main", canonicalKey: target.sessionKey, entry },
          "/invited",
        ),
      };
      const snapshot = expectDefined(
        normalizeGatewayOperatorRecoverySnapshot({
          ...fixture.snapshot,
          version: 2,
          participationCeiling: ceiling,
        }),
        "participant source",
      );
      expect(snapshot.modelPolicy).toBeDefined();
      const scheduler = createTestGatewayScheduler();
      const cron = new CronService({
        storePath: path.join(stateDir, "cron", "jobs.json"),
        scheduler,
        cronEnabled: false,
        defaultAgentId: "main",
        log: createNoopLogger(),
        enqueueSystemEvent() {},
        runIsolatedAgentJob: async () => ({ status: "ok" }),
      });
      context.cron = cron;
      try {
        const job = await cron.add(
          {
            name: "Participant work",
            enabled,
            schedule: { kind: "every", everyMs: 3_600_000 },
            agentId: "main",
            sessionTarget: `session:${target.sessionKey}`,
            wakeMode: "now",
            payload: {
              kind: "agentTurn",
              message: "Keep invitation limits",
              toolsAllow: ["read"],
            },
            delivery: { mode: "none" },
            owner: { agentId: "main", sessionKey: target.sessionKey, accountId: "default" },
          },
          {
            createdActor: { type: "human", source: "profile", id: profile.id },
            scheduledToolPolicy: {
              version: 1,
              mode: "account",
              ownerSessionKey: target.sessionKey,
              ownerAccountId: "default",
            },
            operatorSource: {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "participant",
              snapshot,
            },
          },
        );
        const restore = async () =>
          restoreCronOperatorSource({
            job: expectDefined(await cron.readJob(job.id), "saved work"),
            context,
            deliveryAttemptFence: null,
            sourceGuard() {},
          });
        const initial = expectDefined(await restore(), "initial participant");
        initial.release();
        generations.publish({ current: "participant-current", required: "participant-current" });
        await expect(restore()).rejects.toThrow();
        const fresh = {
          client: {
            ...fixture.client,
            connId: "participant-renewed",
            sharedGatewaySessionGeneration: "participant-current",
            internal: { ...fixture.client.internal },
          },
        };
        const other = {
          client: createOperatorClient({ profileId: creator.id, scopes: ["operator.admin"] }),
        };
        other.client.usesSharedGatewayAuth = true;
        other.client.sharedGatewaySessionGeneration = "participant-current";
        other.client.internal = { authenticatedOperator: true };
        other.client.authPolicy = captureGatewayAuthPolicy(config, {
          role: "operator",
          authMethod: "token",
        });
        context.getRuntimeConfig = () => config;
        const update = async (
          client: GatewayClient,
          patch: Record<string, unknown>,
          expectedConfigRevision?: string,
          origin: "dashboard" | "rpc" = "dashboard",
        ) => {
          client.internal = {
            ...client.internal,
            authenticatedControlUi: origin === "dashboard" ? true : undefined,
            operatorAccessAuthority: null,
          };
          const capture = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
          try {
            return await dispatchGatewayRequestInProcess(
              "cron.update",
              { id: job.id, patch, expectedConfigRevision },
              { client, context, hasCurrentClientAuthority: capture.isCurrent },
            );
          } finally {
            capture.release();
          }
        };
        for (const client of [other.client, fresh.client]) {
          await expect(update(client, { description: "Notes only" })).resolves.toMatchObject({
            enabled,
            description: "Notes only",
          });
          expect((await cron.readJob(job.id))?.operatorSource).toEqual(job.operatorSource);
          await expect(restore()).rejects.toThrow();
        }
        const schedule = { kind: "every", everyMs: 7_200_000 };
        const reschedule = update(fresh.client, { schedule }, undefined, "rpc");
        if (enabled) {
          await expect(reschedule).rejects.toMatchObject({
            details: { code: "automation-edit-sign-in" },
          });
        } else {
          await expect(reschedule).resolves.toMatchObject({ schedule });
        }
        expect((await cron.readJob(job.id))?.operatorSource?.source).toEqual(
          job.operatorSource?.source,
        );
        await expect(restore()).rejects.toMatchObject({ cause: { refusal: "sign-in-ended" } });
        const edit = async (client: GatewayClient) => {
          const current = expectDefined(await cron.readJob(job.id), "reviewed work");
          return update(
            client,
            {
              name: current.name,
              payload: { kind: "agentTurn", message: "Keep invitation limits" },
            },
            resolveCronJobConfigRevision(current),
          );
        };
        await edit(fresh.client);
        let saved = expectDefined(await cron.readJob(job.id), "renewed work");
        expect(saved.operatorSource?.source.snapshot.sharedGeneration).toBe("participant-current");
        expect(saved.operatorSource?.source.snapshot.participationCeiling).toEqual(ceiling);
        expect(saved.operatorSource?.source.snapshot.modelPolicy).toEqual(snapshot.modelPolicy);
        const admitted = expectDefined(await restore(), "renewed participant");
        const occurrence = await admitScheduledOccurrence({
          cfg: config,
          job: saved,
          agentId: "main",
          trigger: "cron",
        });
        try {
          expect(admitted.authority.grant.owner).toBe(false);
          expect(
            admitted.authority.modelPolicy?.allows({ provider: "openai", model: "gpt-4.1" }),
          ).toBe(true);
          expect(
            admitted.authority.modelPolicy?.allows({ provider: "openai", model: "gpt-4.1-mini" }),
          ).toBe(false);
          const execution = await occurrence.mint({
            cfg: config,
            agentId: "main",
            runId: "participant-renewal",
            runSessionKey: target.sessionKey,
            operatorAuthority: admitted.authority,
          });
          try {
            expect(execution.result).toMatchObject({
              status: "ready",
              facts: { authority: { owner: false } },
            });
          } finally {
            execution.release();
          }
        } finally {
          occurrence.release();
          admitted.release();
        }
        const narrowed = structuredClone(config);
        narrowed.gateway!.roles!.definitions.invited!.sessions.invitedTools = ["read"];
        narrowed.gateway!.roles!.definitions.invited!.sessions.invitedPermission = "read-only";
        config = narrowed;
        setRuntimeConfigSnapshot(config);
        publishOperatorRoleConfigChange(context);
        const restricted = expectDefined(await restore(), "narrowed participant");
        try {
          await edit({
            ...fresh.client,
            internal: { ...fresh.client.internal, operatorRunAuthority: restricted.authority },
          });
        } finally {
          restricted.release();
        }
        saved = expectDefined(await cron.readJob(job.id), "narrowed saved work");
        const retained = expectDefined(
          saved.operatorSource?.source.snapshot.participationCeiling,
          "retained invitation",
        );
        expect(retained.permission).toBe("read-only");
        expect(participationAllowsTool(retained, "exec")).toBe(false);
        await setSessionMemberAccess(target, { identityId: profile.id, access: "read" });
        const change = enabled ? edit(fresh.client) : update(fresh.client, { enabled: true });
        await expect(change).rejects.toMatchObject({
          details: { code: "session-send-required" },
          message: expect.stringContaining("Ask the session owner to let you send messages again."),
        });
        if (!enabled) {
          await expect(update(other.client, { enabled: true })).rejects.toMatchObject({
            details: { code: "automation-edit-sign-in" },
          });
        }
        expect(await cron.readJob(job.id)).toEqual(saved);
        await removeSessionMember(target, profile.id);
        await expect(restore()).rejects.toThrow(/was not found/i);
        const invitationEnded = {
          details: { code: "invitation-ended" },
          message: expect.stringContaining("Ask the session owner to invite you again."),
        };
        await expect(edit(fresh.client)).rejects.toMatchObject(invitationEnded);
        expect(await cron.readJob(job.id)).toEqual(saved);
        await expect(update(other.client, { enabled: false })).resolves.toMatchObject({
          enabled: false,
        });
        const paused = await cron.readJob(job.id);
        await expect(edit(fresh.client)).rejects.toMatchObject(invitationEnded);
        await expect(update(fresh.client, { enabled: true })).rejects.toMatchObject(
          invitationEnded,
        );
        await expect(update(other.client, { enabled: true })).rejects.toMatchObject({
          details: { code: "automation-edit-sign-in" },
        });
        expect(await cron.readJob(job.id)).toEqual(paused);
      } finally {
        cron.stop();
        await scheduler.stop();
      }
    },
    {
      sharedGeneration: "participant-old",
      scopes: ["operator.cron", "operator.sessions.read"],
      config: {
        agents: { entries: { main: { model: "openai/gpt-4.1" } } },
        gateway: {
          roles: {
            default: "invited",
            definitions: {
              invited: {
                agents: ["main"],
                scopes: ["operator.cron", "operator.sessions.read"],
                modelPolicy: { allow: ["openai/gpt-4.1"] },
                sessions: {
                  others: "invited",
                  maxInvitedAccess: "send",
                  invitedTools: ["read", "exec"],
                  invitedPermission: "workspace",
                },
              },
              admin: { agents: "*", scopes: ["operator.admin"], sessions: { others: "write" } },
            },
          },
        },
      },
    },
  );

it.each([true, false])(
  "renews expired participant automation sign-in without widening or reviving its invitation (enabled=%s)",
  verifyParticipantAutomationRenewal,
);

it("captures a principal-ingress participant with the same strict durable dialect", () =>
  withRecovery(async (fixture, _root, profile) => {
    const identity = await prepareUserProfileIdentity(profile.id);
    try {
      const authority = createTestOperatorAuthority({
        canonicalIdentity: null,
        profileId: profile.id,
        scopes: ["operator.sessions.read"],
        gatewayAccessGrant: null,
        participationCeiling: { ...bound, profileId: profile.id },
      });
      const snapshot = await captureGatewayOperatorRecoverySnapshot({
        authority,
        identity,
        config: fixture.context.getRuntimeConfig(),
        modelPolicy: undefined,
        client: {
          ...fixture.client,
          internal: {
            ...fixture.client.internal,
            remoteIngressPrincipal: {
              bindingId: "fixture",
              pluginId: "fixture",
              audienceId: "audience",
              principal: { kind: "person", profileId: profile.id },
              authenticatedUserProfile: {
                profileId: profile.id,
                displayName: null,
                avatarRevision: "0",
                hasAvatar: false,
                updatedAt: 1,
              },
              preparedSessionProfile: {
                profileId: profile.id,
                role: null,
                aliases: new Set(["recovery@example.test"]),
              },
              operatorRoleActor: { kind: "operator", profileId: profile.id },
              scopes: [...authority.scopes],
              signal: new AbortController().signal,
              assertCurrent() {},
              recoverySource: {
                pluginId: "fixture",
                audienceId: "audience",
                recoveryId: "original",
              },
            },
          },
        },
      });
      expect(
        createAdmittedRunOperatorAuthority({ ...authority, recoverySnapshot: snapshot.snapshot })
          .recoverySnapshot,
      ).toMatchObject({
        version: 2,
        sourceIngress: "principal",
        participationCeiling: authority.participationCeiling,
      });
    } finally {
      identity.release();
    }
  }));

it("narrows same-role invitation fields on recovery without widening retained work", () =>
  withRecovery(
    async (fixture) => {
      const creator = ensureProfileForEmail("original-creator@example.test");
      const target = {
        ...fixture.target,
        sessionKey: "agent:main:participant-policy",
        sessionId: "participant-policy",
      };
      await replaceSessionEntry(target, {
        ...fixture.entry,
        sessionId: target.sessionId,
        parentSessionKey: undefined,
        visibility: "shared",
        sessionRoot: "/invited",
        createdActor: { type: "human", source: "profile", id: creator.id },
      });
      await addSessionMember(target, {
        identityId: fixture.snapshot.profileId,
        addedBy: creator.id,
        access: "send",
      });
      const ceiling: BoundParticipationCeiling = {
        ...bound,
        profileId: fixture.snapshot.profileId,
        sessionKey: target.sessionKey,
        permission: "workspace",
        tools: ["read", "exec"],
        source: {
          ...bound.source,
          sessionId: target.sessionId,
          lifecycleRevision: fixture.entry.lifecycleRevision ?? null,
          creatorProfileId: creator.id,
        },
      };
      const snapshot = expectDefined(
        normalizeGatewayOperatorRecoverySnapshot({
          ...fixture.snapshot,
          version: 2,
          participationCeiling: ceiling,
        }),
        "participant snapshot",
      );
      const restore = (source = snapshot) =>
        restoreGatewayOperatorSource({
          snapshot: source,
          context: fixture.context,
          assertCurrent() {},
        });
      const original = await restore();
      try {
        for (const different of [false, true]) {
          const current = createAdmittedRunOperatorAuthority({
            ...original.authority,
            participationCeiling: {
              ...ceiling,
              tools: ["*"],
              permission: "full",
              ...(different ? { source: { ...ceiling.source, root: "/other" } } : {}),
            },
          });
          const derive = () =>
            retainGatewayOperatorInvocation(
              { authority: original.authority, release() {} },
              { participationAuthority: current, assertCurrent() {} },
            );
          if (different) {
            expect(derive).toThrow("one original invitation");
          } else {
            const derived = derive();
            expect(derived.authority.participationCeiling).toEqual({
              ...original.authority.participationCeiling,
              toolConstraints: [["*"]],
            });
            derived.release();
          }
        }

        const child = await prepareSessionDelegatedOperatorAuthority({
          context: fixture.context,
          agentId: "main",
          entry: {
            sessionId: "delegated-child",
            updatedAt: 1,
            delegatedOperatorSource: { kind: "gateway", snapshot },
          },
          authority: createTestOperatorAuthority({
            canonicalIdentity: null,
            profileId: "different-admin",
            scopes: ["operator.admin"],
          }),
        });
        expect(child?.authority.profileId).toBe(fixture.snapshot.profileId);
        expect(child?.authority.recoverySnapshot?.profileId).toBe(fixture.snapshot.profileId);
        expect(child?.authority.participationCeiling).toEqual(
          original.authority.participationCeiling,
        );
        child?.release();
        const narrow = structuredClone(fixture.context.getRuntimeConfig());
        narrow.gateway!.roles!.definitions.invited!.sessions = {
          others: "invited",
          maxInvitedAccess: "send",
          invitedPermission: "read-only",
          invitedTools: ["read"],
        };
        fixture.setConfig(narrow);
        publishOperatorRoleConfigChange(fixture.context);
        expect(original.authority.signal?.aborted).toBe(false);
        const restricted = await restore();
        try {
          expect(restricted.authority.participationCeiling?.permission).toBe("read-only");
          expect(
            participationAllowsTool(
              expectDefined(restricted.authority.participationCeiling, "restricted invitation"),
              "exec",
            ),
          ).toBe(false);
          const retained = expectDefined(
            restricted.authority.recoverySnapshot,
            "durable restriction",
          );
          const wide = structuredClone(narrow);
          wide.gateway!.roles!.definitions.invited!.sessions = {
            others: "invited",
            maxInvitedAccess: "send",
            invitedPermission: "full",
            invitedTools: ["*"],
          };
          fixture.setConfig(wide);
          publishOperatorRoleConfigChange(fixture.context);
          const resumed = await restore(retained);
          try {
            expect(resumed.authority.participationCeiling?.permission).toBe("read-only");
            expect(
              participationAllowsTool(
                expectDefined(resumed.authority.participationCeiling, "resumed invitation"),
                "exec",
              ),
            ).toBe(false);
          } finally {
            resumed.release();
          }
        } finally {
          restricted.release();
        }
        await patchSessionEntryCore(target, () => ({ sessionRoot: "/different-invitation-root" }));
        await expect(restore()).rejects.toThrow("Session is unavailable for this principal.");
      } finally {
        original.release();
      }
    },
    {
      scopes: ["operator.sessions.read"],
      config: {
        gateway: {
          roles: {
            default: "invited",
            definitions: {
              invited: {
                agents: ["main"],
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
      },
    },
  ));
