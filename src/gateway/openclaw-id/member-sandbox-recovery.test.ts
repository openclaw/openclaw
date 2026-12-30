import { expect, it } from "vitest";
import { buildSessionEventContext } from "../../auto-reply/reply/session-event-context.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import {
  admitScheduledOccurrence,
  assembleScheduledAdmissionFacts,
} from "../../cron/execution-context-admission.js";
import { makeIsolatedAgentJobFixture } from "../../cron/isolated-agent/job-fixtures.js";
import type { CronStoredJob } from "../../cron/types.js";
import { linkOpenClawIdUserProfile } from "../../state/user-profile-openclaw-id.worker.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { resolveCreatorSandbox } from "../operator-role-policy.js";
import { restoreScheduledAutomationOperator } from "../operator-run-recovery.js";
import { recoveryFixture } from "../operator-run-recovery.test-support.js";
import { prepareGatewayOperatorSessionRun } from "../operator-session-run.js";
import { resolveAgentRunSessionCreation } from "../session-creation-provenance.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
} from "./tunnel-principal.js";

it("restored member runs and scheduled admission retain required profile sandbox facts without a default role", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async (ctx) => {
    const profile = ensureProfileForEmail("member-recovery-sandbox@example.test");
    const principal = {
      kind: "member" as const,
      peerKey: `iroh:${"ab".repeat(32)}`,
      accountId: "guest",
      role: "display-only",
      authority: { clawId: "claw", rootPub: "root", listedSeq: 1 },
    };
    const config: OpenClawConfig = {
      gateway: {
        openclawId: { enabled: true },
        roles: {
          definitions: {
            guest: {
              sessions: { others: "view" as const },
              agents: "*" as const,
              scopes: ["operator.sessions.write", "operator.cron"],
              sandbox: "required" as const,
            },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
    setUserProfileRole(profile.id, "guest");
    linkOpenClawIdUserProfile(
      { profileId: profile.id, accountId: principal.accountId, email: null },
      {},
    );
    setOpenClawIdMemberAccountLookup((accountId) => accountId === principal.accountId);
    setOpenClawIdTunnelPrincipalLookup(() => principal);
    try {
      const fixture = await recoveryFixture(ctx.stateDir, profile.id, {
        config,
        scopes: ["operator.sessions.write", "operator.cron"],
        openclawIdPrincipal: principal,
      });
      expect(resolveCreatorSandbox(config, resolveAgentRunSessionCreation(fixture.client))).toBe(
        "required",
      );
      const restored = await fixture.restore();
      try {
        const run = prepareGatewayOperatorSessionRun({
          authority: restored.authority,
          cfg: config,
          agentId: "main",
          sessionKey: "agent:main:recovered-guest",
          currentSource: () => ({}),
        });
        expect(run.creation).toMatchObject({
          via: "run",
          sandbox: "required",
          actor: { type: "human", source: "profile", id: profile.id },
        });
        expect(() => run.assertAuthorized({ sessionId: "host", updatedAt: 1 })).toThrow(
          "sandboxed session",
        );
        expect(() =>
          run.assertAuthorized({ sessionId: "guest", updatedAt: 1, sandbox: "required" }),
        ).not.toThrow();
        const job = makeIsolatedAgentJobFixture({
          createdActor: { type: "human", source: "profile", id: profile.id },
          operatorSource: {
            executionRevision: "execution-1",
            source: {
              kind: "gateway",
              version: 1,
              agentId: "main",
              sourceRunId: "source-run",
              snapshot: fixture.snapshot,
            },
          },
        });
        expect(
          assembleScheduledAdmissionFacts(
            {
              cfg: config,
              job,
              trigger: "cron",
              runId: "occurrence",
              agentId: "main",
              runSessionKey: "agent:main:cron:guest",
            },
            undefined,
            false,
          ),
        ).toMatchObject({ creatorRoleSandbox: "required" });
      } finally {
        restored.release();
      }
    } finally {
      setOpenClawIdTunnelPrincipalLookup(undefined);
      setOpenClawIdMemberAccountLookup(undefined);
    }
  });
});

it.each(["isolated", "main"] as const)(
  "keeps the admitted v2 member sandbox through %s execution without a live tunnel",
  async (sessionTarget) => {
    await withOpenClawTestState(
      { scenario: "minimal", prepareProfileCatalog: true },
      async ({ stateDir }) => {
        const profile = ensureProfileForEmail("scheduled-member@example.test");
        const grant = {
          v: 2,
          clawId: "claw",
          generation: "replacement",
          grantId: "rejoined",
        } as const;
        const sandboxed = sessionTarget === "main";
        const role = sandboxed ? "guest" : "contributor";
        const principal = {
          kind: "member",
          peerKey: `iroh:${"ab".repeat(32)}`,
          accountId: "member",
          role,
          authority: grant,
        } as const;
        const scopes: GatewayOperatorRoleDefinition["scopes"] = [
          "operator.sessions.write",
          "operator.cron",
        ];
        const cfg: OpenClawConfig = {
          gateway: {
            openclawId: { enabled: true },
            roles: {
              definitions: {
                [role]: {
                  sessions: { others: "view" },
                  agents: "*",
                  scopes,
                  sandbox: sandboxed ? "required" : undefined,
                },
              },
            },
          },
        };
        setRuntimeConfigSnapshot(cfg);
        setUserProfileRole(profile.id, role);
        linkOpenClawIdUserProfile(
          { profileId: profile.id, accountId: principal.accountId, email: null },
          {},
        );
        setOpenClawIdMemberAccountLookup((id) => id === principal.accountId);
        setOpenClawIdTunnelPrincipalLookup(() => principal);
        try {
          const fixture = await recoveryFixture(stateDir, profile.id, {
            config: cfg,
            scopes,
            openclawIdPrincipal: principal,
          });
          const job: CronStoredJob = {
            ...makeCronJob({ sessionTarget, delivery: { mode: "none" } }),
            createdActor: { type: "human", source: "profile", id: profile.id },
            operatorSource: {
              executionRevision: "revision",
              source: {
                version: 1,
                kind: "gateway",
                agentId: "main",
                sourceRunId: "turn",
                snapshot: fixture.snapshot,
              },
            },
          };
          let grantId: string = grant.grantId;
          setOpenClawIdTunnelPrincipalLookup(
            () => undefined,
            undefined,
            (recorded) =>
              recorded.peerKey === principal.peerKey ? { ...grant, grantId } : undefined,
          );
          (await fixture.restore()).release();
          const start = () =>
            restoreScheduledAutomationOperator({
              source: { kind: "gateway", snapshot: fixture.snapshot },
              context: fixture.context,
              agentId: "main",
              assertCurrent() {},
            });
          using resources = new DisposableStack();
          const operator = await start();
          resources.defer(operator.release);
          const operatorAuthority = operator.authority;
          grantId = "different-grant";
          const occurrence = await admitScheduledOccurrence({
            cfg,
            job,
            trigger: "cron",
            agentId: "main",
          });
          resources.defer(occurrence.release);
          const runSessionKey =
            sessionTarget === "main" ? "agent:main:main" : "agent:main:cron:job-1:run:one";
          if (sessionTarget === "main") {
            const ctx = buildSessionEventContext({
              cfg,
              agentId: "main",
              sessionKey: runSessionKey,
              text: "scheduled check",
              options: {
                source: "cron",
                scheduledAutomation: {
                  job,
                  occurrence,
                  operatorAuthority,
                  admissionSource: "operator-schedule",
                  assertCurrent() {},
                },
              },
              occurrenceId: "one",
              target: { sessionId: "", generation: "current" },
              assertCurrent() {},
            });
            expect(ctx.SessionCreation).toMatchObject({
              sandbox: "required",
              actor: job.createdActor,
            });
          }
          const minted = await occurrence.mint({
            cfg,
            agentId: "main",
            runId: "one",
            runSessionKey,
            operatorAuthority,
          });
          resources.defer(minted.release);
          expect(
            minted.result,
            minted.result.status === "fail" ? minted.result.error : undefined,
          ).toMatchObject({
            status: "ready",
            facts: {
              authority: { owner: false },
              resources: {
                sandbox: { required: sandboxed, basis: sandboxed ? ["creator-role"] : [] },
              },
            },
          });
          await expect(start()).rejects.toMatchObject({ refusal: "sign-in-ended" });
          await expect(fixture.restore()).rejects.toMatchObject({ refusal: "sign-in-ended" });
        } finally {
          setOpenClawIdTunnelPrincipalLookup(undefined);
          setOpenClawIdMemberAccountLookup(undefined);
        }
      },
    );
  },
);
