import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { readAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { captureScheduledOperatorSource } from "../../agents/operator-run-recovery-source.js";
import { ToolSearchRuntime } from "../../agents/tool-search-runtime.js";
import { resolveToolSearchConfig } from "../../agents/tool-search.js";
import { jsonResult } from "../../agents/tools/common.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { readScheduledSenderBit } from "../../cron/execution-context-registry.js";
import { CronService } from "../../cron/service.js";
import { resolveCronOperatorExecutionRevision } from "../../cron/service/jobs-tool-policy.js";
import { loadCronStore, saveCronStore } from "../../cron/store.js";
import { createCronScriptRuntime } from "../../cron/trigger-script.js";
import type { CronJobPatch, CronPayload, CronSchedule } from "../../cron/types.js";
import { revokeDeviceToken } from "../../infra/device-pairing-tokens.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForEmail,
  ensureCanonicalUserProfileForOpenClawIdIdentity,
  setCanonicalUserProfileRole,
} from "../../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { pruneStaleControlPlaneBuckets } from "../control-plane-rate-limit.js";
import { withCronHostProcessSource } from "../cron-command-source.js";
import { retainCronControlSource, restoreCronOperatorSource } from "../cron-operator-source.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import { restoreGatewayOperatorSource } from "../operator-run-recovery.js";
import {
  expectCurrent,
  pairedOperator,
  persistDevices,
  recoveryFixture,
} from "../operator-run-recovery.test-support.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { createReadService } from "../server-methods/cron-read.test-support.js";
import { cronHandlers } from "../server-methods/cron.js";
import {
  createContext,
  createOperatorClient,
} from "../server-plugin-in-process-dispatch.test-support.js";
import { SharedGatewaySessionGenerationState } from "../server-shared-auth-generation.js";
import { MEMBER_ROLE_PRESETS } from "./member-role-presets.test-support.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./tunnel-principal.js";

afterEach(() => {
  pruneStaleControlPlaneBuckets(Number.MAX_SAFE_INTEGER);
  setOpenClawIdTunnelPrincipalLookup(undefined);
  setOpenClawIdMemberAccountLookup(undefined);
});

it("seals watched-command executable edits to the editing device", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const config = {
      gateway: { openclawId: { enabled: true }, roles: { definitions: MEMBER_ROLE_PRESETS } },
      agents: { defaults: { workspace: path.join(stateDir, "workspace") } },
    };
    setRuntimeConfigSnapshot(config);
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const original: OpenClawIdTunnelPrincipal = {
      kind: "owner",
      peerKey: `iroh:${"ad".repeat(32)}`,
      authority: { clawId: "watch-claw", rootPub: "watch-root", listedSeq: 1 },
    };
    const editor: OpenClawIdTunnelPrincipal = {
      ...original,
      peerKey: `iroh:${"ae".repeat(32)}`,
      authority: { ...original.authority!, listedSeq: 2 },
    };
    const peers = new Map([
      [original.peerKey, original],
      [editor.peerKey, editor],
    ]);
    setOpenClawIdTunnelPrincipalLookup((key) => peers.get(key));
    const context = createContext([], () => config);
    context.resolveGatewayContext = () => context;
    const a = await recoveryFixture(stateDir, profile.id, {
      context,
      config,
      openclawIdPrincipal: original,
    });
    const b = await recoveryFixture(stateDir, profile.id, {
      context,
      config,
      openclawIdPrincipal: editor,
    });
    const scheduler = createTestGatewayScheduler();
    const cron = new CronService({
      storePath: path.join(stateDir, "cron", "jobs.json"),
      scheduler,
      cronEnabled: false,
      defaultAgentId: "main",
      log: { debug() {}, info() {}, warn() {}, error() {} },
      enqueueSystemEvent() {},
      runIsolatedAgentJob: async () => ({ status: "ok" }),
    });
    context.cron = cron;
    const watch: CronSchedule = { kind: "on-exit", command: "original-command" };
    const timer: CronSchedule = { kind: "every", everyMs: 3_600_000 };
    const cases: { name: string; before: CronSchedule; after: CronSchedule; changed: boolean }[] = [
      {
        name: "command",
        before: watch,
        after: { ...watch, command: "edited-command" },
        changed: true,
      },
      {
        name: "working directory",
        before: watch,
        after: { ...watch, cwd: stateDir },
        changed: true,
      },
      { name: "convert to watch", before: timer, after: watch, changed: true },
      { name: "convert to timer", before: watch, after: timer, changed: true },
      { name: "unchanged watch", before: watch, after: watch, changed: false },
      {
        name: "timer",
        before: timer,
        after: { kind: "every", everyMs: 7_200_000 },
        changed: false,
      },
    ];
    const jobs: { id: string; changed: boolean }[] = [];
    try {
      for (const row of cases) {
        const job = await cron.add(
          {
            name: row.name,
            agentId: "main",
            enabled: false,
            schedule: row.before,
            sessionTarget: "isolated",
            wakeMode: "now",
            delivery: { mode: "none" },
            payload: { kind: "agentTurn", message: "Record the result", toolsAllow: [] },
          },
          {
            operatorSource: {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "original",
              snapshot: a.snapshot,
            },
          },
        );
        await dispatchGatewayRequestInProcess(
          "cron.update",
          { id: job.id, patch: { schedule: row.after } },
          { client: b.client, context, hasCurrentClientAuthority: () => peers.has(editor.peerKey) },
        );
        const saved = expectDefined(await cron.readJob(job.id), row.name);
        expect(saved.operatorSource?.source.snapshot.openclawIdPrincipal?.peerKey, row.name).toBe(
          row.changed ? editor.peerKey : original.peerKey,
        );
        jobs.push({ id: job.id, changed: row.changed });
      }
      peers.delete(editor.peerKey);
      setOpenClawIdTunnelPrincipalLookup((key) => peers.get(key));
      for (const row of jobs) {
        const job = expectDefined(await cron.readJob(row.id), "saved watch");
        const restore = restoreCronOperatorSource({
          job,
          context,
          deliveryAttemptFence: null,
          sourceGuard() {},
        });
        if (row.changed) {
          await expect(restore).rejects.toMatchObject({
            cause: { refusal: "sign-in-ended" },
          });
        } else {
          const admitted = await restore;
          expect(admitted?.authority.openclawIdPrincipal?.peerKey).toBe(original.peerKey);
          admitted?.release();
        }
      }
    } finally {
      cron.stop();
      await scheduler.stop();
    }
  });
});

it.each([
  { kind: "member", target: "isolated", reset: false, direct: false },
  { kind: "owner", target: "isolated", reset: false, direct: false },
  { kind: "member", target: "main", reset: false, direct: false },
  { kind: "owner", target: "main", reset: false, direct: false },
  { kind: "member", target: "isolated", reset: true, direct: false },
  { kind: "member", target: "isolated", reset: true, direct: true },
  { kind: "member", target: "isolated", reset: true, direct: true, alternateRoute: true },
  { kind: "member", target: "isolated", reset: true, direct: true, directAdmin: true },
  { kind: "member", target: "isolated", reset: true, direct: true, editor: "sibling" },
  { kind: "member", target: "isolated", reset: false, direct: true },
  { kind: "member", target: "isolated", reset: false, direct: true, directAdmin: true },
  {
    kind: "member",
    target: "isolated",
    reset: false,
    direct: true,
    directAdmin: true,
    originalRevoked: true,
  },
  { kind: "member", target: "isolated", reset: false, direct: true, editor: "sibling" },
  { kind: "owner", target: "isolated", reset: false, direct: true, editor: "sibling" },
  {
    kind: "member",
    target: "isolated",
    reset: false,
    direct: true,
    editor: "reapproved",
    originalRevoked: true,
  },
] as const)(
  "keeps OCID $kind condition authority (target=$target reset=$reset directEdit=$direct directAdmin=$directAdmin editor=$editor originalRevoked=$originalRevoked alternateRoute=$alternateRoute)",
  async (scenario) => {
    const { kind, target, reset, direct } = scenario;
    const directAdmin = "directAdmin" in scenario && scenario.directAdmin;
    const editor = "editor" in scenario ? scenario.editor : undefined;
    const alternateRoute = "alternateRoute" in scenario && scenario.alternateRoute;
    const originalRevoked = "originalRevoked" in scenario && scenario.originalRevoked;
    await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const config = {
        gateway: { openclawId: { enabled: true }, roles: { definitions: MEMBER_ROLE_PRESETS } },
        agents: { defaults: { workspace: path.join(stateDir, "workspace") } },
      };
      setRuntimeConfigSnapshot(config);
      const profile =
        kind === "owner"
          ? await ensureCanonicalGatewayOwnerProfile("Synthetic owner")
          : await ensureCanonicalUserProfileForOpenClawIdIdentity({
              accountId: "condition-member",
              email: "condition-member@example.test",
            });
      if (kind === "member") {
        await setCanonicalUserProfileRole(profile.id, "operator");
      }
      let principal: OpenClawIdTunnelPrincipal | undefined = {
        ...(kind === "member"
          ? { kind, accountId: "condition-member", role: "operator" as const }
          : { kind }),
        peerKey: `iroh:${"da".repeat(32)}`,
        authority: { clawId: "condition-claw", rootPub: "condition-root", listedSeq: 1 },
      };
      const administrativeProfile = directAdmin
        ? await ensureCanonicalGatewayOwnerProfile("Synthetic owner")
        : undefined;
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const original = principal;
      const editingPeer: OpenClawIdTunnelPrincipal | undefined = directAdmin
        ? {
            kind: "owner",
            peerKey: `iroh:${"ab".repeat(32)}`,
            authority: {
              clawId: "condition-claw",
              rootPub: "condition-root",
              listedSeq: 2,
              ownerDevice: "administrative-device",
            },
          }
        : editor
          ? {
              ...original,
              peerKey: editor === "sibling" ? `iroh:${"ac".repeat(32)}` : original.peerKey,
              authority: { ...original.authority!, listedSeq: 2 },
            }
          : undefined;
      const lookup = (key: string) =>
        principal?.peerKey === key
          ? principal
          : editingPeer?.peerKey === key
            ? editingPeer
            : undefined;
      setOpenClawIdMemberAccountLookup((accountId) =>
        [principal, editingPeer].some(
          (peer) => peer?.kind === "member" && peer.accountId === accountId,
        ),
      );
      setOpenClawIdTunnelPrincipalLookup(lookup);
      const context = createContext([
        [
          "cron.update",
          "operator.admin",
          "cron",
          expectDefined(cronHandlers["cron.update"], "native cron.update handler"),
        ],
      ]);
      const fixture = await recoveryFixture(stateDir, profile.id, {
        context,
        config,
        openclawIdPrincipal: principal,
        scopes: kind === "owner" ? ["operator.admin"] : ["operator.write"],
      });
      fixture.context.getRuntimeConfig = () => config;
      fixture.context.resolveGatewayContext = () => fixture.context;
      const routeSessionKey = alternateRoute
        ? "agent:main:dashboard:alternate-route"
        : fixture.target.sessionKey;
      if (alternateRoute) {
        await replaceSessionEntry(
          { sessionKey: routeSessionKey },
          {
            ...fixture.entry,
            sessionId: "alternate-session",
            lifecycleRevision: "alternate",
          },
        );
      }
      const disposition = vi.fn();
      const effect = vi.fn(async () => jsonResult({ observed: true }));
      let observed: AdmittedRunOperatorAuthority | undefined;
      let sender: ReturnType<typeof readScheduledSenderBit>;
      const payload = vi.fn(async () => ({ status: "ok" as const }));
      const runtime = createCronScriptRuntime({
        config,
        resolveGatewayContext: () => fixture.context,
        prepareRuntime: async (request) => ({
          context: { config, agentId: "main", sessionKey: "agent:main:cron:condition" },
          scheduledToolPolicy: request.scheduledToolPolicy,
          createTools: async (admitted) => {
            observed = readAdmittedRunOperatorAuthority(admitted);
            sender = readScheduledSenderBit(admitted);
            return [
              {
                name: "probe",
                label: "Probe",
                description: "Record an effect",
                parameters: { type: "object", properties: {} },
                execute: effect,
              },
            ];
          },
        }),
        runHeadless: async ({ ctx }) => {
          const tools = new ToolSearchRuntime(ctx, resolveToolSearchConfig(ctx.runtimeConfig));
          await tools.callValue("probe", {});
          return { status: "completed", value: { fire: false }, output: [], toolCallCount: 1 };
        },
      });
      const cron = new CronService({
        storePath: path.join(stateDir, "cron", "jobs.json"),
        scheduler: createTestGatewayScheduler(),
        cronEnabled: true,
        cronConfig: { triggers: { enabled: true } },
        defaultAgentId: "main",
        log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        enqueueSystemEvent: () => {},
        admitScheduledOccurrence: ({ job }) =>
          admitScheduledOccurrence({ cfg: config, job, agentId: "main", trigger: "cron" }),
        evaluateCronTrigger: runtime.evaluateTrigger,
        runIsolatedAgentJob: payload,
      });
      fixture.context.cron = cron;
      try {
        const job = await cron.add(
          {
            name: "Original OCID condition",
            agentId: "main",
            enabled: true,
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: target,
            ...(target === "isolated" ? { sessionKey: routeSessionKey } : {}),
            wakeMode: "now",
            payload: { kind: "agentTurn", message: "Must not run", toolsAllow: ["probe"] },
            trigger: { script: "return {fire:false}" },
            owner: { agentId: "main", sessionKey: fixture.target.sessionKey, accountId: "default" },
          },
          {
            createdActor: { type: "human", source: "profile", id: profile.id },
            ...(target === "isolated"
              ? {
                  sourceConversation: {
                    sessionKey: fixture.target.sessionKey,
                    sessionId: fixture.target.sessionId,
                    lifecycleRevision: fixture.entry.lifecycleRevision,
                  },
                }
              : {}),
            operatorSource: {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "original-turn",
              snapshot: fixture.snapshot,
            },
            scheduledToolPolicy: {
              version: 1,
              mode: "account",
              ownerSessionKey: fixture.target.sessionKey,
              ownerAccountId: "default",
            },
          },
        );
        expect(job.operatorSource).toBeDefined();
        if (reset) {
          await replaceSessionEntry(fixture.target, {
            ...fixture.entry,
            sessionId: "reset-conversation",
            lifecycleRevision: "new-incarnation",
          });
        }
        if (originalRevoked) {
          principal = undefined;
          setOpenClawIdTunnelPrincipalLookup(lookup);
        }
        if (direct) {
          const client = createOperatorClient({
            profileId: administrativeProfile?.id ?? profile.id,
            scopes: directAdmin || kind === "owner" ? ["operator.admin"] : ["operator.write"],
          });
          client.internal = {
            authenticatedOperator: true,
            authenticatedControlUi: true,
            openclawIdPrincipal: editingPeer ?? principal,
            operatorAccessAuthority: null,
          };
          client.authPolicy = captureGatewayAuthPolicy(config, {
            role: "operator",
            authMethod: "trusted-proxy",
          });
          if (alternateRoute) {
            await dispatchGatewayRequestInProcess(
              "cron.update",
              { id: job.id, patch: { description: "Dashboard metadata renewal" } },
              { client, context: fixture.context, hasCurrentClientAuthority: () => true },
            );
            expect(cron.getJob(job.id)?.sourceConversation?.sessionKey).toBe(
              fixture.target.sessionKey,
            );
          }
          const reschedule = dispatchGatewayRequestInProcess<{ configRevision: string }>(
            "cron.update",
            { id: job.id, patch: { schedule: { kind: "every", everyMs: 7_200_000 } } },
            {
              client,
              context: fixture.context,
              hasCurrentClientAuthority: () => (editingPeer ?? principal) !== undefined,
            },
          );
          if (originalRevoked) {
            await expect(reschedule).rejects.toMatchObject({
              details: { code: "automation-edit-sign-in" },
            });
            expect(await cron.readJob(job.id)).toEqual(job);
            await cron.run(job.id, "force", { onTriggerDisposition: disposition });
            expect(disposition).toHaveBeenLastCalledWith("error");
            expect(effect).not.toHaveBeenCalled();
            return;
          }
          const reviewed = await reschedule;
          expect(reviewed).toMatchObject({ id: job.id });
          expect(cron.getJob(job.id)?.sourceConversation).toEqual(job.sourceConversation);
          expect(cron.getJob(job.id)?.operatorSource?.source.snapshot.openclawIdPrincipal).toEqual(
            fixture.snapshot.openclawIdPrincipal,
          );
          expect(cron.getJob(job.id)?.schedule).toMatchObject({
            kind: "every",
            everyMs: 7_200_000,
          });
          await dispatchGatewayRequestInProcess(
            "cron.update",
            {
              id: job.id,
              expectedConfigRevision: reviewed.configRevision,
              patch: { name: job.name, payload: job.payload },
            },
            {
              client,
              context: fixture.context,
              hasCurrentClientAuthority: () => (editingPeer ?? principal) !== undefined,
            },
          );
          expect(cron.getJob(job.id)?.sourceConversation).toEqual(
            reset && !directAdmin && !editor
              ? {
                  sessionKey: fixture.target.sessionKey,
                  sessionId: "reset-conversation",
                  lifecycleRevision: "new-incarnation",
                }
              : job.sourceConversation,
          );
          if (alternateRoute) {
            const explicitRoute = "agent:main:dashboard:explicit-route";
            await replaceSessionEntry(
              { sessionKey: explicitRoute },
              {
                ...fixture.entry,
                sessionId: "explicit-session",
                lifecycleRevision: "explicit",
              },
            );
            await dispatchGatewayRequestInProcess(
              "cron.update",
              { id: job.id, patch: { sessionKey: explicitRoute } },
              { client, context: fixture.context, hasCurrentClientAuthority: () => true },
            );
            expect(cron.getJob(job.id)?.sourceConversation).toEqual({
              sessionKey: explicitRoute,
              sessionId: "explicit-session",
              lifecycleRevision: "explicit",
            });
          }
          expect(cron.getJob(job.id)?.operatorSource?.source.snapshot.openclawIdPrincipal).toEqual(
            fixture.snapshot.openclawIdPrincipal,
          );
        }
        await cron.run(job.id, "force", { onTriggerDisposition: disposition });
        expect(disposition).toHaveBeenLastCalledWith("dropped");
        expect(effect).toHaveBeenCalledOnce();
        expect(payload).not.toHaveBeenCalled();
        principal = undefined;
        setOpenClawIdTunnelPrincipalLookup(lookup);
        await cron.run(job.id, "force", { onTriggerDisposition: disposition });
        expect(disposition).toHaveBeenLastCalledWith("error");
        expect(effect).toHaveBeenCalledOnce();
        expect(payload).not.toHaveBeenCalled();
        expect(observed?.openclawIdPrincipal).toEqual(fixture.snapshot.openclawIdPrincipal);
        expect(sender).toEqual(
          kind === "member" ? { senderIsOwner: false } : target === "main" ? undefined : {},
        );
      } finally {
        cron.stop();
        setOpenClawIdTunnelPrincipalLookup(undefined);
      }
    });
  },
);

it.each(["member", "owner"] as const)(
  "keeps an admitted serialized OCID %s request while refusing stale source recovery",
  async (kind) => {
    await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      setRuntimeConfigSnapshot({
        gateway: { openclawId: { enabled: true }, roles: { definitions: MEMBER_ROLE_PRESETS } },
      });
      const profile =
        kind === "owner"
          ? await ensureCanonicalGatewayOwnerProfile("Synthetic owner")
          : await ensureCanonicalUserProfileForOpenClawIdIdentity({
              accountId: "acct-recovery",
              email: "ocid-member@example.test",
            });
      let current: OpenClawIdTunnelPrincipal | undefined =
        kind === "owner"
          ? { kind, peerKey: `iroh:${"ca".repeat(32)}` }
          : {
              kind,
              peerKey: `iroh:${"cb".repeat(32)}`,
              accountId: "acct-recovery",
              role: "operator",
            };
      if (kind === "member") {
        await setCanonicalUserProfileRole(profile.id, "operator");
      }
      current.authority = {
        clawId: "recovery-claw",
        rootPub: "recovery-root",
        listedSeq: 7,
        ...(kind === "owner" ? { ownerDevice: "recovery-owner-device" } : {}),
      };
      setOpenClawIdMemberAccountLookup(
        (accountId) => current?.kind === "member" && current.accountId === accountId,
      );
      setOpenClawIdTunnelPrincipalLookup(() => current);
      try {
        const fixture = await recoveryFixture(stateDir, profile.id, {
          openclawIdPrincipal: current,
          config:
            kind === "member"
              ? {
                  gateway: {
                    openclawId: { enabled: true },
                    roles: {
                      default: "reader",
                      definitions: {
                        ...MEMBER_ROLE_PRESETS,
                        reader: {
                          sessions: { others: "view" },
                          agents: "*",
                          scopes: ["operator.read"],
                        },
                      },
                    },
                  },
                }
              : {},
          scopes: kind === "owner" ? ["operator.admin"] : ["operator.write", "operator.read"],
        });
        const savedSnapshot = JSON.stringify(fixture.snapshot);
        const snapshot = JSON.parse(savedSnapshot);
        current = structuredClone(current);
        setOpenClawIdTunnelPrincipalLookup(() => current);
        const restored = await restoreGatewayOperatorSource({
          snapshot,
          context: fixture.context,
          assertCurrent: () => {},
        });
        try {
          expectCurrent(restored.authority);
          const scheduled = captureScheduledOperatorSource({
            authority: restored.authority,
            entry: fixture.entry,
            agentId: fixture.target.agentId,
            sessionKey: fixture.target.sessionKey,
            sourceRunId: "original-ocid-turn",
          });
          expect(scheduled?.snapshot).toBeDefined();
          if (kind === "member") {
            expect(restored.authority.readCurrentRoleFacts?.().assignedRole).toBe("operator");
            expect(restored.authority.rolePolicy?.sessionAccessCap).toBe("write");
            expect(restored.authority.scopes).toContain("operator.write");
          }
          const original = structuredClone(current);
          setOpenClawIdTunnelPrincipalLookup(undefined);
          expectCurrent(restored.authority);
          await expect(fixture.restore()).rejects.toThrow();
          setOpenClawIdTunnelPrincipalLookup(() => current);
          for (const authority of [
            { ...original.authority!, listedSeq: 8 },
            { ...original.authority!, clawId: "different-claw" },
            { ...original.authority!, rootPub: "different-root" },
          ]) {
            current = { ...original, authority };
            await expect(fixture.restore()).rejects.toThrow();
            expectCurrent(restored.authority);
          }
          if (original.kind === "member") {
            current = { ...original, role: "viewer" };
            const relabeled = await fixture.restore();
            try {
              expectCurrent(relabeled.authority);
              expect(relabeled.authority.readCurrentRoleFacts?.().assignedRole).toBe("operator");
              expect(relabeled.authority.rolePolicy?.sessionAccessCap).toBe("write");
              expect(relabeled.authority.scopes).toContain("operator.write");
            } finally {
              relabeled.release();
            }
            expectCurrent(restored.authority);
          }
          current = original;
          expectCurrent(restored.authority);
          const reloaded = await fixture.restore();
          try {
            expectCurrent(reloaded.authority);
          } finally {
            reloaded.release();
          }
        } finally {
          restored.release();
        }
      } finally {
        setOpenClawIdTunnelPrincipalLookup(undefined);
      }
    });
  },
);

it.each([false, true])(
  "keeps a host command paused when its writer now requires a sandbox (save=%s)",
  async (save) => {
    await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const profile = await ensureCanonicalUserProfileForEmail("host-resume@example.test");
      await setCanonicalUserProfileRole(profile.id, "writer");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const writer = MEMBER_ROLE_PRESETS.operator;
      const { client, context, snapshot } = await recoveryFixture(stateDir, profile.id, {
        scopes: ["operator.write"],
        config: {
          gateway: {
            roles: {
              default: "isolated",
              definitions: { writer, isolated: { ...writer, sandbox: "required" } },
            },
          },
        },
      });
      client.internal = {
        ...client.internal,
        authenticatedControlUi: true,
        operatorAccessAuthority: null,
      };
      const storePath = path.join(stateDir, "cron", "jobs.json");
      const cron = createReadService({
        storePath,
        cronEnabled: false,
        defaultAgentId: "main",
        enqueueSystemEvent() {},
        runIsolatedAgentJob: async () => ({ status: "ok" }),
      });
      context.cron = cron;
      const capture = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
      try {
        const job = await cron.add(
          {
            name: "Paused command",
            enabled: false,
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            payload: { kind: "command", argv: ["fixture-command"] },
            delivery: { mode: "none" },
          },
          {
            createdActor: { type: "human", source: "profile", id: profile.id },
            operatorSource: {
              version: 1,
              kind: "gateway",
              agentId: "main",
              sourceRunId: "original",
              snapshot,
            },
          },
        );
        const before = await loadCronStore(storePath);
        const resume = (patch: CronJobPatch) =>
          dispatchGatewayRequestInProcess(
            "cron.update",
            { id: job.id, expectedConfigRevision: resolveCronJobConfigRevision(job), patch },
            { client, context, hasCurrentClientAuthority: capture.isCurrent },
          );
        await setCanonicalUserProfileRole(profile.id, "isolated");
        const run = vi.fn(async () => {});
        await expect(
          withCronHostProcessSource(
            { job, deliveryAttemptFence: null, sourceGuard() {} },
            () => context,
            run,
          ),
        ).rejects.toMatchObject({ cause: { refusal: "automation-host-sandbox-required" } });
        expect(run).not.toHaveBeenCalled();
        const patch = save
          ? {
              enabled: true,
              name: job.name,
              sessionTarget: job.sessionTarget,
              wakeMode: job.wakeMode,
            }
          : { enabled: true };
        await expect(resume(patch)).rejects.toMatchObject({
          message: expect.stringMatching(/requires a sandbox.*sandboxed session/i),
          details: { code: "automation-host-sandbox-required" },
        });
        expect(await loadCronStore(storePath)).toEqual(before);
        await setCanonicalUserProfileRole(profile.id, "writer");
        await expect(resume(patch)).resolves.toMatchObject({ enabled: true });
        expect((await cron.readJob(job.id))?.operatorSource).toEqual(job.operatorSource);
      } finally {
        capture.release();
        cron.stop();
      }
    });
  },
);

it("preserves command access on metadata edits and rejects revoked rescheduling", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const context = createContext();
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const firstDevice = pairedOperator();
    const secondDevice = { ...pairedOperator(), deviceId: "reschedule-editor" };
    const first = await recoveryFixture(stateDir, profile.id, { context, device: firstDevice });
    const second = await recoveryFixture(stateDir, profile.id, { context, device: secondDevice });
    const limited = await recoveryFixture(stateDir, profile.id, {
      context,
      device: secondDevice,
      scopes: ["operator.cron"],
    });
    for (const { client } of [second, limited]) {
      client.internal = {
        ...client.internal,
        authenticatedControlUi: true,
        operatorAccessAuthority: null,
      };
    }
    persistDevices(stateDir, [firstDevice, secondDevice], "both");
    const scheduler = createTestGatewayScheduler();
    const storePath = path.join(stateDir, "cron", "jobs.json");
    const cron = new CronService({
      storePath,
      scheduler,
      cronEnabled: false,
      defaultAgentId: "main",
      log: { debug() {}, info() {}, warn() {}, error() {} },
      enqueueSystemEvent() {},
      runIsolatedAgentJob: async () => ({ status: "ok" }),
    });
    context.cron = cron;
    const capture = captureGatewayDeviceRevocation(
      context,
      { deviceId: secondDevice.deviceId, role: "operator" },
      () => true,
    );
    const rpc = (method: string, params: unknown) =>
      dispatchGatewayRequestInProcess(method, params, {
        client: second.client,
        context,
        hasCurrentClientAuthority: capture.isCurrent,
      });
    const add = (payload: CronPayload, source: typeof first, enabled: boolean) =>
      cron.add(
        {
          name: "Paired work",
          enabled,
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload,
          delivery: { mode: "none" },
        },
        {
          createdActor: { type: "human", source: "profile", id: profile.id },
          operatorSource: {
            version: 1,
            kind: "gateway",
            agentId: "main",
            sourceRunId: "paired-work",
            snapshot: source.snapshot,
          },
        },
      );
    try {
      const command = await add({ kind: "command", argv: ["fixture-command"] }, second, false);
      const commandEdit = (patch: CronJobPatch) =>
        dispatchGatewayRequestInProcess(
          "cron.update",
          { id: command.id, patch },
          { client: limited.client, context, hasCurrentClientAuthority: capture.isCurrent },
        );
      await expect(commandEdit({ enabled: true, name: command.name })).rejects.toThrow(
        /requires operator.write/i,
      );
      await commandEdit({ description: "Notes only" });
      const noted = expectDefined(await cron.readJob(command.id), "command after notes");
      expect(noted.operatorSource).toEqual(command.operatorSource);
      await rpc("cron.update", {
        id: command.id,
        expectedConfigRevision: resolveCronJobConfigRevision(noted),
        patch: { name: command.name, enabled: true, sessionTarget: "isolated", wakeMode: "now" },
      });
      const resumed = expectDefined(await cron.readJob(command.id), "resumed command");
      expect(resumed.enabled).toBe(true);
      const restored = await restoreCronOperatorSource({
        job: resumed,
        context,
        deliveryAttemptFence: null,
        sourceGuard() {},
      });
      expectDefined(restored, "resumed command authority").release();
      const job = await add(
        { kind: "agentTurn", message: "Original", toolsAllow: [] },
        first,
        true,
      );
      const update = (patch: unknown) => rpc("cron.update", { id: job.id, patch });
      const schedule = { kind: "every", everyMs: 7_200_000 };
      await expect(update({ schedule })).resolves.toMatchObject({ enabled: true, schedule });
      const saved = expectDefined(await cron.readJob(job.id), "active paired job");
      expect(saved.operatorSource?.source).toEqual(job.operatorSource?.source);
      expect(saved.operatorSource?.executionRevision).toBe(
        resolveCronOperatorExecutionRevision(saved),
      );
      expect(
        await revokeDeviceToken({
          deviceId: firstDevice.deviceId,
          role: "operator",
          baseDir: stateDir,
        }),
      ).toMatchObject({ ok: true });
      await expect(
        restoreCronOperatorSource({
          job: saved,
          context,
          deliveryAttemptFence: null,
          sourceGuard() {},
        }),
      ).rejects.toThrow();
      await expect(
        update({ displayName: "Still active", description: "Metadata only" }),
      ).resolves.toMatchObject({ enabled: true, schedule });
      expect((await cron.readJob(job.id))?.operatorSource).toEqual(saved.operatorSource);
      const before = await loadCronStore(storePath);
      await expect(
        update({ schedule: { kind: "every", everyMs: 10_800_000 } }),
      ).rejects.toMatchObject({ details: { code: "automation-edit-sign-in" } });
      expect(await loadCronStore(storePath)).toEqual(before);
      await expect(update({ enabled: false })).resolves.toMatchObject({ enabled: false });
      await expect(
        update({
          displayName: "Paused work",
          schedule: { kind: "every", everyMs: 14_400_000 },
        }),
      ).resolves.toMatchObject({ enabled: false, displayName: "Paused work" });
      expect((await cron.readJob(job.id))?.operatorSource?.source).toEqual(
        saved.operatorSource?.source,
      );
      const paused = await loadCronStore(storePath);
      await expect(update({ enabled: true })).rejects.toMatchObject({
        details: { code: "automation-edit-sign-in" },
      });
      expect(await loadCronStore(storePath)).toEqual(paused);
    } finally {
      capture.release();
      cron.stop();
      await scheduler.stop();
    }
  });
});

it("keeps an unchanged Save bound to the original ordinary pairing", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const context = createContext();
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const firstDevice = pairedOperator();
    const secondDevice = { ...pairedOperator(), deviceId: "second-device" };
    const first = await recoveryFixture(stateDir, profile.id, {
      context,
      device: firstDevice,
      scopes: ["operator.write"],
    });
    const second = await recoveryFixture(stateDir, profile.id, { context, device: secondDevice });
    second.client.internal = {
      ...second.client.internal,
      authenticatedControlUi: true,
      operatorAccessAuthority: null,
    };
    persistDevices(stateDir, [firstDevice, secondDevice], "both");
    const scheduler = createTestGatewayScheduler();
    const storePath = path.join(stateDir, "cron", "jobs.json");
    const cron = new CronService({
      storePath,
      scheduler,
      cronEnabled: false,
      defaultAgentId: "main",
      log: { debug() {}, info() {}, warn() {}, error() {} },
      enqueueSystemEvent() {},
      runIsolatedAgentJob: async () => ({ status: "ok" }),
    });
    context.cron = cron;
    try {
      const job = await cron.add(
        {
          name: "Paired work",
          enabled: false,
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "Original", toolsAllow: [] },
          delivery: { mode: "none" },
        },
        {
          createdActor: { type: "human", source: "profile", id: profile.id },
          operatorSource: {
            version: 1,
            kind: "gateway",
            agentId: "main",
            sourceRunId: "first-pairing",
            snapshot: first.snapshot,
          },
        },
      );
      const capture = captureGatewayDeviceRevocation(
        context,
        { deviceId: secondDevice.deviceId, role: "operator" },
        () => true,
      );
      try {
        const update = (patch: CronJobPatch, expectedConfigRevision?: string) =>
          dispatchGatewayRequestInProcess(
            "cron.update",
            { id: job.id, patch, expectedConfigRevision },
            { client: second.client, context, hasCurrentClientAuthority: capture.isCurrent },
          );
        const unchanged = { name: job.name, payload: job.payload };
        await update(unchanged, resolveCronJobConfigRevision(job));
        const saved = expectDefined(await cron.readJob(job.id), "unchanged paired job");
        expect(saved.operatorSource).toEqual(job.operatorSource);
        persistDevices(stateDir, [secondDevice], "both");
        await expect(
          restoreGatewayOperatorSource({
            snapshot: expectDefined(saved.operatorSource, "original pairing").source.snapshot,
            context,
            assertCurrent() {},
          }),
        ).rejects.toThrow();
        for (const patch of [
          { enabled: true },
          { enabled: true, description: "Updated description" },
        ]) {
          await expect(update(patch)).rejects.toMatchObject({
            details: { code: "automation-edit-sign-in" },
          });
          expect(await cron.readJob(job.id)).toEqual(saved);
        }
        const stored = await loadCronStore(storePath);
        const stale = expectDefined(stored.jobs[0], "paused job");
        expectDefined(stale.operatorSource, "original source").executionRevision = "stale";
        await saveCronStore(storePath, stored);
        const revision = resolveCronJobConfigRevision(stale);
        await expect(update(unchanged, revision)).rejects.toMatchObject({
          details: { code: "automation-edit-sign-in" },
        });
        expect(await loadCronStore(storePath)).toEqual(stored);
        await update({ payload: { kind: "agentTurn", message: "Changed explicitly" } }, revision);
        const edited = expectDefined(await cron.readJob(job.id), "new executable consent");
        expect(edited.operatorSource?.source.snapshot.device).toEqual(second.snapshot.device);
        const restored = await restoreGatewayOperatorSource({
          snapshot: expectDefined(edited.operatorSource, "second pairing").source.snapshot,
          context,
          assertCurrent() {},
        });
        restored.release();
      } finally {
        capture.release();
      }
    } finally {
      cron.stop();
      await scheduler.stop();
    }
  });
});

it.each(["agentTurn", "script", "parent"] as const)(
  "renews an expired %s source without changing its definition or scope ceiling",
  async (kind) => {
    await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const context = createContext();
      const generations = new SharedGatewaySessionGenerationState({
        current: "old",
        required: null,
      });
      context.sharedGatewaySessionGenerationState = generations;
      const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const old = await recoveryFixture(stateDir, profile.id, {
        context,
        sharedGeneration: "old",
        scopes: ["operator.write"],
      });
      const scheduler = createTestGatewayScheduler();
      const cron = new CronService({
        storePath: path.join(stateDir, "cron", "jobs.json"),
        scheduler,
        cronEnabled: false,
        defaultAgentId: "main",
        log: { debug() {}, info() {}, warn() {}, error() {} },
        enqueueSystemEvent() {},
        runIsolatedAgentJob: async () => ({ status: "ok" }),
      });
      context.cron = cron;
      try {
        const payload =
          kind === "script"
            ? { kind, script: "return {};", toolsAllow: [] }
            : { kind: "agentTurn" as const, message: "Keep the saved ceiling", toolsAllow: [] };
        let job = await cron.add(
          {
            name: "Saved work",
            enabled: false,
            ...(kind === "script" ? { activationPending: true } : {}),
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: kind === "parent" ? `session:${old.target.sessionKey}` : "isolated",
            ...(kind === "parent"
              ? {
                  owner: {
                    agentId: "main",
                    sessionKey: old.target.sessionKey,
                    accountId: "default",
                  },
                }
              : {}),
            wakeMode: "now",
            payload,
            delivery: { mode: "none" },
          },
          {
            createdActor: { type: "human", source: "profile", id: profile.id },
            ...(kind === "parent"
              ? {
                  sourceConversation: {
                    sessionKey: old.target.sessionKey,
                    sessionId: old.target.sessionId,
                    lifecycleRevision: old.entry.lifecycleRevision,
                  },
                  scheduledToolPolicy: {
                    version: 1 as const,
                    mode: "account" as const,
                    ownerSessionKey: old.target.sessionKey,
                    ownerAccountId: "default",
                  },
                }
              : {}),
            operatorSource: {
              version: 1,
              ...(kind === "parent"
                ? { sessionKey: old.target.sessionKey }
                : { kind: "gateway" as const }),
              agentId: "main",
              sourceRunId: "old",
              snapshot: old.snapshot,
            },
          },
        );
        if (kind === "parent") {
          old.client.internal = {
            ...old.client.internal,
            authenticatedControlUi: true,
            operatorAccessAuthority: null,
          };
          const custodyCapture = captureGatewayDeviceRevocation(
            context,
            { role: "operator" },
            () => true,
          );
          try {
            await dispatchGatewayRequestInProcess(
              "cron.update",
              { id: job.id, patch: { description: "Unchanged parent custody" } },
              {
                client: old.client,
                context,
                hasCurrentClientAuthority: custodyCapture.isCurrent,
              },
            );
          } finally {
            custodyCapture.release();
          }
          job = expectDefined(await cron.readJob(job.id), "parent-bound renewal");
          expect(job.operatorSource?.source.kind).toBeUndefined();
          expect(job.operatorSource?.source).toMatchObject({ sessionKey: old.target.sessionKey });
        }
        const generation = "current";
        generations.publish({ current: generation, required: generation });
        const fresh = await recoveryFixture(stateDir, profile.id, {
          context,
          sharedGeneration: generation,
          scopes: ["operator.admin"],
        });
        fresh.client.internal = { ...fresh.client.internal, authenticatedControlUi: true };
        await expect(
          restoreGatewayOperatorSource({ snapshot: old.snapshot, context, assertCurrent() {} }),
        ).rejects.toThrow();
        expect(job.operatorSource?.executionRevision).toBe(
          resolveCronOperatorExecutionRevision(job),
        );
        const capture = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
        try {
          const paused = await cron.readJob(job.id);
          await expect(
            dispatchGatewayRequestInProcess(
              "cron.update",
              { id: job.id, patch: { enabled: true } },
              { client: fresh.client, context, hasCurrentClientAuthority: capture.isCurrent },
            ),
          ).rejects.toMatchObject({ details: { code: "automation-edit-sign-in" } });
          expect(await cron.readJob(job.id)).toEqual(paused);
          await dispatchGatewayRequestInProcess(
            "cron.update",
            { id: job.id, patch: { enabled: false } },
            { client: fresh.client, context, hasCurrentClientAuthority: capture.isCurrent },
          );
          expect((await cron.readJob(job.id))?.operatorSource).toEqual(job.operatorSource);
          const reviewed = await dispatchGatewayRequestInProcess<{ configRevision: string }>(
            "cron.update",
            { id: job.id, patch: { description: "Notes only" } },
            { client: fresh.client, context, hasCurrentClientAuthority: capture.isCurrent },
          );
          expect((await cron.readJob(job.id))?.operatorSource).toEqual(job.operatorSource);
          await dispatchGatewayRequestInProcess(
            "cron.update",
            {
              id: job.id,
              expectedConfigRevision: reviewed.configRevision,
              patch:
                kind === "script"
                  ? { name: job.name, sessionTarget: job.sessionTarget, wakeMode: job.wakeMode }
                  : { name: job.name, payload },
            },
            { client: fresh.client, context, hasCurrentClientAuthority: capture.isCurrent },
          );
        } finally {
          capture.release();
        }
        const saved = expectDefined(await cron.readJob(job.id), "saved work");
        expect(saved.operatorSource?.source.snapshot.sharedGeneration).toBe(generation);
        expect(saved.operatorSource?.source.snapshot.scopes).toEqual(["operator.write"]);
        if (kind === "parent") {
          expect(saved.operatorSource?.source).toMatchObject({
            sessionKey: old.target.sessionKey,
          });
          expect(saved.operatorSource?.source.kind).toBeUndefined();
        }
        const restored = await restoreGatewayOperatorSource({
          snapshot: expectDefined(saved.operatorSource, "renewed source").source.snapshot,
          context,
          assertCurrent() {},
        });
        restored.release();
        await dispatchGatewayRequestInProcess(
          "cron.update",
          { id: job.id, patch: { enabled: true } },
          { client: fresh.client, context, hasCurrentClientAuthority: () => true },
        );
        const scheduled = await restoreCronOperatorSource({
          job: expectDefined(await cron.readJob(job.id), "resumed job"),
          context,
          deliveryAttemptFence: null,
          sourceGuard() {},
        });
        expect(scheduled?.authority.scopes).toEqual(["operator.write"]);
        scheduled?.release();
        if (kind === "parent") {
          await cron.update(
            job.id,
            { sessionTarget: "isolated" },
            {
              sourceConversation: {
                sessionKey: "agent:main:another-parent",
                sessionId: "another-parent",
              },
            },
          );
          expect((await cron.readJob(job.id))?.operatorSource).toBeUndefined();
        }
      } finally {
        cron.stop();
        await scheduler.stop();
      }
    });
  },
);

it("pauses an unpinned job after the default agent changes without renewing its source", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    let agentId = "main";
    const context = createContext();
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const owner = await recoveryFixture(stateDir, profile.id, { context });
    const scheduler = createTestGatewayScheduler();
    const cron = new CronService({
      storePath: path.join(stateDir, "cron", "jobs.json"),
      scheduler,
      cronEnabled: false,
      resolveDefaultAgentId: () => agentId,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      enqueueSystemEvent() {},
      runIsolatedAgentJob: async () => ({ status: "ok" }),
    });
    context.cron = cron;
    try {
      const job = await cron.add(
        {
          name: "Unpinned work",
          enabled: true,
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "Work" },
        },
        {
          operatorSource: {
            version: 1,
            kind: "gateway",
            agentId: "main",
            sourceRunId: "old",
            snapshot: owner.snapshot,
          },
        },
      );
      agentId = "ops";
      const update = (patch: CronJobPatch) =>
        dispatchGatewayRequestInProcess(
          "cron.update",
          { id: job.id, patch },
          { client: owner.client, context, hasCurrentClientAuthority: () => true },
        );
      for (const patch of [{ description: "Notes" }, { displayName: "Label" }]) {
        await expect.soft(update(patch)).resolves.toMatchObject(patch);
        expect.soft(await cron.readJob(job.id)).toMatchObject({
          ...patch,
          enabled: true,
          operatorSource: job.operatorSource,
        });
      }
      await expect(
        restoreCronOperatorSource({
          job: expectDefined(await cron.readJob(job.id), "edited job"),
          context,
          deliveryAttemptFence: null,
          sourceGuard() {},
        }),
      ).rejects.toThrow(/definition or conversation changed/);
      await update({ enabled: false });
      expect(await cron.readJob(job.id)).toMatchObject({
        enabled: false,
        operatorSource: job.operatorSource,
      });
      await expect(update({ enabled: true })).rejects.toMatchObject({
        details: { code: "automation-edit-sign-in" },
      });
      await expect(cron.update(job.id, { enabled: true })).rejects.toThrow(/another agent/);
    } finally {
      cron.stop();
      await scheduler.stop();
    }
  });
});

it("keeps owner-only standing within the retained scope and fences control edits to it", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const config = {
      gateway: { roles: { definitions: MEMBER_ROLE_PRESETS } },
    };
    setRuntimeConfigSnapshot(config);
    const device: OpenClawIdTunnelPrincipal = {
      kind: "owner",
      peerKey: `iroh:${"ce".repeat(32)}`,
      authority: { clawId: "clamp-claw", rootPub: "clamp-root", listedSeq: 1 },
    };
    setOpenClawIdTunnelPrincipalLookup(() => device);
    const context = createContext();
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const fixture = (scopes: string[]) =>
      recoveryFixture(stateDir, profile.id, { context, openclawIdPrincipal: device, scopes });
    const broad = await fixture(["operator.admin"]);
    const narrow = await fixture(["operator.write"]);
    for (const client of [broad.client, narrow.client]) {
      client.internal = { ...client.internal, authenticatedControlUi: true };
    }
    const handshake = broad.snapshot;
    if (handshake.sourceIngress === "principal") {
      throw new Error("expected a handshake source");
    }
    const source = (snapshot: typeof broad.snapshot) => ({
      version: 1 as const,
      kind: "gateway" as const,
      agentId: "main",
      sourceRunId: "turn",
      snapshot,
    });
    const cron = new CronService({
      storePath: path.join(stateDir, "cron", "jobs.json"),
      scheduler: createTestGatewayScheduler(),
      cronEnabled: true,
      defaultAgentId: "main",
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      enqueueSystemEvent: () => {},
      runIsolatedAgentJob: async () => ({ status: "ok" }),
    });
    context.cron = cron;
    context.resolveGatewayContext = () => context;
    try {
      for (const [scopes, owner] of [
        [["operator.admin"], true],
        [["operator.write"], false],
      ] as const) {
        const restored = await restoreGatewayOperatorSource({
          snapshot: { ...handshake, scopes: [...scopes], controlUiAdmin: true },
          context,
          assertCurrent: () => {},
        });
        try {
          expect(restored.authority.grant.owner).toBe(owner);
        } finally {
          restored.release();
        }
      }
      const sessionKey = "agent:main:dashboard:standing-parent";
      const parent = {
        sessionId: "standing-parent",
        lifecycleRevision: "original",
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: profile.id } as const,
      };
      await replaceSessionEntry({ sessionKey }, parent);
      let job = await cron.add(
        {
          name: "standing ceiling",
          sessionKey,
          enabled: true,
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "isolated",
          wakeMode: "next-heartbeat",
          payload: { kind: "agentTurn", message: "Must not run" },
        },
        {
          createdActor: { type: "human", source: "profile", id: profile.id },
          operatorSource: source(narrow.snapshot),
          sourceConversation: {
            sessionKey,
            sessionId: parent.sessionId,
            lifecycleRevision: parent.lifecycleRevision,
          },
        },
      );
      for (const client of [broad.client, narrow.client]) {
        const storePath = path.join(stateDir, "cron", "jobs.json");
        const stored = await loadCronStore(storePath);
        const staleJob = expectDefined(
          stored.jobs.find((row) => row.id === job.id),
          "saved job",
        );
        const staleSource = expectDefined(staleJob.operatorSource, "saved sign-in");
        staleJob.enabled = true;
        staleSource.executionRevision = "retained-stale-execution";
        await saveCronStore(storePath, stored);
        await replaceSessionEntry(
          { sessionKey },
          { ...parent, sessionId: "reset-parent", lifecycleRevision: "reset" },
        );
        await dispatchGatewayRequestInProcess(
          "cron.update",
          { id: job.id, patch: { enabled: false } },
          { client: broad.client, context, hasCurrentClientAuthority: () => true },
        );
        expect((await cron.readJob(job.id))?.operatorSource).toEqual(staleSource);
        expect((await cron.readJob(job.id))?.sourceConversation).toEqual(
          staleJob.sourceConversation,
        );
        await dispatchGatewayRequestInProcess(
          "cron.update",
          { id: job.id, patch: { description: "Paused notes" } },
          { client, context, hasCurrentClientAuthority: () => true },
        );
        const paused = expectDefined(await cron.readJob(job.id), "paused after metadata edit");
        expect(paused.operatorSource).toEqual(staleSource);
        await expect(cron.update(job.id, { enabled: true })).rejects.toThrow(
          /sign-in.*Automations/i,
        );
        await dispatchGatewayRequestInProcess(
          "cron.update",
          {
            id: job.id,
            expectedConfigRevision: resolveCronJobConfigRevision(paused),
            patch: { name: job.name, payload: job.payload },
          },
          { client, context, hasCurrentClientAuthority: () => true },
        );
        job = expectDefined(await cron.readJob(job.id), "saved authorization");
        expect(job.enabled).toBe(false);
        expect(job.operatorSource?.executionRevision).toBe(
          resolveCronOperatorExecutionRevision(job),
        );
        expect(job.operatorSource?.source.snapshot.scopes).toEqual(narrow.snapshot.scopes);
      }
      await dispatchGatewayRequestInProcess(
        "cron.update",
        { id: job.id, patch: { enabled: true } },
        { client: broad.client, context, hasCurrentClientAuthority: () => true },
      );
      job = expectDefined(await cron.readJob(job.id), "resumed job");
      expect(job.enabled).toBe(true);
      const restored = expectDefined(
        await restoreCronOperatorSource({
          job,
          context,
          deliveryAttemptFence: null,
          sourceGuard() {},
        }),
        "resumed source",
      );
      const occurrence = await admitScheduledOccurrence({
        cfg: config,
        job,
        agentId: "main",
        trigger: "cron",
      });
      try {
        expect(restored.authority.scopes).not.toContain("operator.admin");
        const execution = await occurrence.mint({
          cfg: config,
          agentId: "main",
          runId: "resumed-standing-ceiling",
          runSessionKey: "agent:main:cron:standing-ceiling",
          operatorAuthority: restored.authority,
        });
        try {
          expect(execution.result).toMatchObject({
            status: "ready",
            facts: { authority: { owner: false, basis: "operator-source" } },
          });
        } finally {
          execution.release();
        }
      } finally {
        occurrence.release();
        restored.release();
      }
      const control = retainCronControlSource({
        job,
        nextJob: { ...job, enabled: true },
        capture: {
          operatorSource: source({ ...handshake, controlUiAdmin: true }),
          assertOperatorSourceCurrent: () => {},
        },
        context,
      });
      expect(control.operatorSource?.snapshot.scopes).not.toContain("operator.admin");
      expect(control.operatorSource?.snapshot.controlUiAdmin).toBe(false);
      expect(() => control.assertOperatorSourceCurrent?.()).not.toThrow();
      await cron.update(
        job.id,
        { description: "narrowed elsewhere" },
        {
          operatorSource: source({ ...narrow.snapshot, scopes: ["operator.read"] }),
          operatorSourceCaptured: true,
          operatorSourceExecutionRevision: resolveCronOperatorExecutionRevision(job),
        },
      );
      expect(() => control.assertOperatorSourceCurrent?.()).toThrow("standing scope changed");
    } finally {
      cron.stop();
      setOpenClawIdTunnelPrincipalLookup(undefined);
    }
  });
});
