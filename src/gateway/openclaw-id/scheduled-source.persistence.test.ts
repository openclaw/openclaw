import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { isCronJobActive } from "../../cron/active-jobs.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { cronJobReadView } from "../../cron/job-read-view.js";
import { readCronRunHistoryPageForTests } from "../../cron/run-history.test-support.js";
import { CronService } from "../../cron/service.js";
import { loadCronStore, noteCronJobsStoreCommit, saveCronStore } from "../../cron/store.js";
import { makeCronStreamSandboxTarget } from "../../cron/stream-sandbox.test-support.js";
import type { CronJobCreate } from "../../cron/types.js";
import { ensureDeviceToken, revokeDeviceToken } from "../../infra/device-pairing-tokens.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForOpenClawIdIdentity,
  setCanonicalUserProfileRole,
} from "../../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { buildCronExecOperationBinding } from "../operator-approval-standing-grants.js";
import {
  insertOperatorApproval,
  resolveOperatorApproval,
  listCronStandingGrants,
} from "../operator-approval-store.js";
import { createOperatorApproval } from "../operator-approval-store.test-support.js";
import { restoreGatewayOperatorSource } from "../operator-run-recovery.js";
import {
  expectCurrent,
  pairedOperator,
  recoveryFixture,
} from "../operator-run-recovery.test-support.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { setDeviceTokenBindingOwner } from "./device-token-binding.js";
import { MEMBER_ROLE_PRESETS } from "./member-role-presets.test-support.js";
import { linkedClaw, serviceFor } from "./openclaw-id.test-support.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./tunnel-principal.js";

afterEach(() => {
  setDeviceTokenBindingOwner(undefined);
  setOpenClawIdTunnelPrincipalLookup(undefined);
  setOpenClawIdMemberAccountLookup(undefined);
});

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

it.each([
  { name: "OpenClaw ID browser", clientId: "openclaw-control-ui", bound: true, keeps: true },
  { name: "native client", clientId: "openclaw-macos", bound: true, keeps: false },
  {
    name: "browser bound to another peer",
    clientId: "openclaw-control-ui",
    bound: false,
    keeps: false,
  },
])(
  "keeps saved work running after token revocation: $keeps for $name",
  async ({ clientId, bound, keeps }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const config = { gateway: { openclawId: { enabled: true } } };
      setRuntimeConfigSnapshot(config);
      const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
      const browser: OpenClawIdTunnelPrincipal = {
        kind: "owner",
        peerKey: `iroh:${"bf".repeat(32)}`,
        authority: { clawId: "signout-claw", rootPub: "signout-root", listedSeq: 2 },
      };
      const peers = new Map([[browser.peerKey, browser]]);
      setOpenClawIdTunnelPrincipalLookup((key) => peers.get(key));
      setDeviceTokenBindingOwner({
        lookup: () => (bound ? browser.peerKey : `iroh:${"cc".repeat(32)}`),
        record: async () => {},
        forget: async () => {},
        reportMismatch: () => {},
      });
      const context = createContext([], () => config);
      context.resolveGatewayContext = () => context;
      const fixture = await recoveryFixture(stateDir, profile.id, {
        context,
        config,
        device: { ...pairedOperator(), clientId },
        openclawIdPrincipal: browser,
      });
      const restore = async () => {
        const restored = await fixture.restore();
        expectCurrent(restored.authority);
        expect(restored.authority.scopes).toEqual(["operator.admin"]);
        restored.release();
      };

      await restore();
      const device = { deviceId: "recovery-device", role: "operator" };
      expect(await revokeDeviceToken({ ...device, baseDir: stateDir })).toMatchObject({ ok: true });
      if (!keeps) {
        await expect(fixture.restore()).rejects.toMatchObject({ refusal: "sign-in-ended" });
        return;
      }
      await restore();
      expect(await ensureDeviceToken({ ...device, scopes: ["operator.admin"] })).not.toBeNull();
      await restore();

      peers.delete(browser.peerKey);
      await expect(fixture.restore()).rejects.toMatchObject({ refusal: "sign-in-ended" });
    });
  },
);

it("previews only jobs bound to the linked claw and root without starting the scheduler", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const claw = await linkedClaw();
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
    const { service } = serviceFor(claw.authority, undefined, undefined, {
      scheduledWorkImpact: (lineage) => cron.openClawIdResetImpact(lineage),
    });
    const impact = () => service.resetImpact("local_operator");
    const rootPub = claw.authority.current()!.authority!.anchor.root_pub;
    const saver = (clawId: string, root: string) => ({
      saver: {
        profileId: "owner",
        limited: false,
        openClawIdLineage: { clawId, rootPub: root },
      },
    });
    const current = saver(claw.clawId, rootPub);
    const timer: CronJobCreate = {
      name: claw.clawId,
      agentId: "main",
      enabled: true,
      schedule: { kind: "every", everyMs: 60000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "record" },
      delivery: { mode: "none" },
    };
    const stream: CronJobCreate = { ...timer, schedule: { kind: "stream", command: ["echo"] } };
    try {
      expect(await impact()).toMatchObject({ scheduledWork: null });
      expect(cron.getLoadedJobs()).toBeUndefined();
      await cron.add(timer);
      await cron.add(timer, saver("other", rootPub));
      await cron.add(timer, saver(claw.clawId, "old-root"));
      expect(await impact()).toMatchObject({ scheduledWork: { enabled: 0, disabled: 0 } });
      const affected = await cron.add({ ...timer, name: "unrelated" }, current);
      await cron.add({ ...stream, enabled: false }, current);
      await cron.add(stream, { ...current, streamSandbox: makeCronStreamSandboxTarget() });
      await cron.add(stream, current);
      const before = structuredClone(cron.getLoadedJobs());
      expect(await impact()).toMatchObject({ scheduledWork: { enabled: 3, disabled: 1 } });
      expect(cron.getLoadedJobs()).toEqual(before);
      await cron.update(affected.id, { enabled: false });
      expect(await impact()).toMatchObject({ scheduledWork: { enabled: 2, disabled: 2 } });
      noteCronJobsStoreCommit(cron.getStoreKey());
      expect(await impact()).toMatchObject({ scheduledWork: null });
      await cron.readJob(affected.id);
      expect(await impact()).toMatchObject({ scheduledWork: { enabled: 2, disabled: 2 } });
      const store = await loadCronStore(cron.getStoreKey());
      expectDefined(store.jobs[0], "stored automation").openClawIdLineage = "unknown";
      await saveCronStore(cron.getStoreKey(), store);
      noteCronJobsStoreCommit(cron.getStoreKey());
      await cron.readJob(affected.id);
      expect(await impact()).toMatchObject({ scheduledWork: null });
    } finally {
      cron.stop();
      await scheduler.stop();
    }
  });
});

it("suspends only the reset lineage, revokes grants and requires fresh authority after restart", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const config = {
      gateway: { openclawId: { enabled: true }, roles: { definitions: MEMBER_ROLE_PRESETS } },
      agents: { defaults: { workspace: path.join(stateDir, "workspace") } },
    };
    setRuntimeConfigSnapshot(config);
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const lineage = { v: 2 as const, clawId: "current", generation: "old-generation" };
    const owner: OpenClawIdTunnelPrincipal = {
      kind: "owner",
      peerKey: `iroh:${"de".repeat(32)}`,
      authority: { ...lineage, grantId: "first" },
    };
    const memberProfile = await ensureCanonicalUserProfileForOpenClawIdIdentity({
      accountId: "reset-member",
      email: "reset-member@example.test",
    });
    await setCanonicalUserProfileRole(memberProfile.id, "operator");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    let live = owner;
    const formerMember: OpenClawIdTunnelPrincipal = {
      kind: "member",
      accountId: "reset-member",
      role: "operator",
      peerKey: `iroh:${"ac".repeat(32)}`,
      authority: { ...lineage, grantId: "first-member" },
    };
    let activeMember: OpenClawIdTunnelPrincipal | undefined = formerMember;
    setOpenClawIdMemberAccountLookup(
      (id) => activeMember?.kind === "member" && id === activeMember.accountId,
    );
    setOpenClawIdTunnelPrincipalLookup((key) =>
      key === live.peerKey ? live : key === activeMember?.peerKey ? activeMember : undefined,
    );
    const context = createContext([], () => config);
    context.resolveGatewayContext = () => context;
    const original = await recoveryFixture(stateDir, profile.id, {
      config,
      context,
      openclawIdPrincipal: owner,
    });
    const scheduler = createTestGatewayScheduler();
    const stopped = vi.fn(async () => {});
    const create = () =>
      new CronService({
        scheduler,
        storePath: path.join(stateDir, "cron", "jobs.json"),
        cronEnabled: false,
        defaultAgentId: "main",
        log: { debug() {}, info() {}, warn() {}, error() {} },
        enqueueSystemEvent() {},
        runIsolatedAgentJob: async () => ({ status: "ok" }),
        stopSuspendedWatcher: stopped,
      });
    let cron = create();
    context.cron = cron;
    const timer: CronJobCreate = {
      name: "same",
      agentId: "main",
      enabled: true,
      schedule: { kind: "every", everyMs: 3600000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "keep", toolsAllow: [] },
      delivery: { mode: "none" },
    };
    const saver = { profileId: profile.id, limited: false, openClawIdLineage: lineage };
    const stream: CronJobCreate = { ...timer, schedule: { kind: "stream", command: ["echo"] } };
    const mint = async (id: string) => {
      const job = expectDefined(await cron.readJob(id), "stored job");
      const now = Date.now();
      await insertOperatorApproval({
        approval: createOperatorApproval(id, { createdAtMs: now, expiresAtMs: now + 60000 }),
      });
      await resolveOperatorApproval({
        id,
        decision: "allow-always",
        resolver: { kind: "device", id: "reviewer" },
        nowMs: now + 1,
        standingGrant: {
          kind: "cron",
          agentId: "main",
          cronJobId: id,
          jobConfigRevision: resolveCronJobConfigRevision(job),
          operationBinding: buildCronExecOperationBinding({
            command: "echo test",
            cwd: undefined,
            env: undefined,
          }),
          expiresAtMs: null,
        },
      });
    };
    try {
      const local = await cron.add(timer);
      const other = await cron.add(timer, {
        saver: { ...saver, openClawIdLineage: { ...lineage, clawId: "other" } },
      });
      const job = await cron.add({ ...timer, declarationKey: "reset-test" }, { saver });
      const disabled = await cron.add({ ...timer, enabled: false }, { saver });
      const member = await cron.add(timer, {
        createdActor: { type: "human", source: "profile", id: memberProfile.id },
        saver: { ...saver, profileId: memberProfile.id, limited: true },
      });
      const paused = await cron.add({ ...stream, enabled: false }, { saver });
      const sandbox = await cron.add(stream, {
        saver,
        streamSandbox: makeCronStreamSandboxTarget(),
      });
      await mint(job.id);
      await mint(local.id);
      const beforeJob = structuredClone(await cron.readJob(job.id));
      const before = await listCronStandingGrants();
      expect(before).toHaveLength(2);
      let current = true;
      probe.admission(workerAdmission, (request, grant, admit) => {
        if (request.stage === "commit") {
          current = false;
        }
        return admit(request, grant);
      });
      try {
        await expect(
          cron.suspendOpenClawIdJobs(lineage, () => {
            if (!current) {
              throw new Error("stale reset");
            }
          }),
        ).rejects.toThrow("stale reset");
      } finally {
        vi.restoreAllMocks();
      }
      expect(stopped).not.toHaveBeenCalled();
      expect(await cron.readJob(job.id)).toEqual(beforeJob);
      expect(await listCronStandingGrants()).toEqual(before);
      activeMember = undefined;
      const suspend = () => cron.suspendOpenClawIdJobs(lineage, () => {});
      expect(await suspend()).toEqual({ enabled: 3, disabled: 2, stopRequested: 0 });
      expect(stopped).toHaveBeenCalledTimes(5);
      const grants = await listCronStandingGrants();
      expect(grants.find((g) => g.cronJobId === job.id)).toMatchObject({
        revokedBy: "openclaw-id-reset",
      });
      expect(grants.find((g) => g.cronJobId === local.id)).toEqual(
        before.find((g) => g.cronJobId === local.id),
      );
      expect(await cron.readJob(local.id)).toEqual(local);
      expect(await cron.readJob(other.id)).toEqual(other);
      cron.stop();
      await cron.waitForIdle();
      cron = create();
      context.cron = cron;
      const suspended = expectDefined(await cron.readJob(job.id), "suspended job");
      expect(suspended).toMatchObject({
        enabled: false,
        schedule: job.schedule,
        payload: job.payload,
        openClawIdLineage: lineage,
        openClawIdSuspension: { ...lineage, wasEnabled: true },
      });
      expect(cronJobReadView(suspended)).not.toHaveProperty("openClawIdSuspension");
      expect(cronJobReadView(suspended).reauthorizationRequired).toBe(true);
      expect(await cron.readJob(paused.id)).toMatchObject({
        enabled: false,
        openClawIdSuspension: { wasEnabled: false },
      });
      expect(await cron.readJob(sandbox.id)).toMatchObject({
        enabled: false,
        openClawIdSuspension: { wasEnabled: true },
      });
      expect(await suspend()).toMatchObject({ enabled: 3, disabled: 2 });
      expect(await listCronStandingGrants()).toEqual(grants);
      await expect(cron.run(job.id, "force")).resolves.toMatchObject({
        ran: false,
        reason: "disabled",
      });
      await expect(cron.update(job.id, { enabled: true })).rejects.toThrow(/reauthorize/i);
      await expect(cron.add({ ...timer, declarationKey: "reset-test" })).rejects.toThrow(
        /reauthorize/i,
      );
      const expectedConfigRevision = resolveCronJobConfigRevision(suspended);
      const enable = (client: typeof original.client, id: string, revision?: string) =>
        dispatchGatewayRequestInProcess(
          "cron.update",
          { id, patch: { enabled: true }, expectedConfigRevision: revision },
          { client, context, hasCurrentClientAuthority: () => true },
        );
      await expect(enable(original.client, job.id, expectedConfigRevision)).rejects.toThrow(
        /reauthorize/i,
      );
      live = { ...owner, authority: { ...lineage, generation: "replacement", grantId: "fresh" } };
      const replacement = await recoveryFixture(stateDir, profile.id, {
        config,
        context,
        openclawIdPrincipal: live,
      });
      await expect(enable(replacement.client, job.id)).rejects.toThrow(/reauthorize/i);
      await expect(enable(replacement.client, job.id, expectedConfigRevision)).rejects.toThrow(
        /reauthorize/i,
      );
      const invoke = <T>(method: string, params: unknown) =>
        dispatchGatewayRequestInProcess<T>(method, params, {
          client: replacement.client,
          context,
          hasCurrentClientAuthority: () => true,
        });
      const list = () =>
        invoke<{ jobs: { id: string; revision: string; name: string; wasEnabled: boolean }[] }>(
          "cron.listSuspended",
          {},
        );
      const { jobs } = await list();
      expect(jobs).toHaveLength(4);
      expect(jobs).toContainEqual(expect.objectContaining({ id: sandbox.id, recreate: true }));
      expect(jobs).toContainEqual({
        id: job.id,
        revision: expectedConfigRevision,
        name: job.name,
        wasEnabled: true,
      });
      expect(jobs).toContainEqual({
        id: disabled.id,
        revision: expect.any(String),
        name: disabled.name,
        wasEnabled: false,
      });
      const reviewed = jobs.map(({ id, revision }) => ({ id, revision }));
      const reauthorize = (items: typeof reviewed) => invoke("cron.reauthorize", { jobs: items });
      await expect(reauthorize([...reviewed, ...reviewed])).rejects.toThrow();
      const otherRevision = resolveCronJobConfigRevision(
        expectDefined(await cron.readJob(member.id), "other profile"),
      );
      const mixed = reviewed.map((item) =>
        item.id === disabled.id ? { ...item, revision: expectedConfigRevision } : item,
      );
      mixed.push({ id: member.id, revision: otherRevision });
      await expect(
        dispatchGatewayRequestInProcess(
          "cron.listSuspended",
          {},
          { client: original.client, context, hasCurrentClientAuthority: () => true },
        ),
      ).resolves.toEqual({ jobs: [] });
      const enrolled = live;
      probe.admission(workerAdmission, (request, grant, admit) => {
        if (request.stage === "commit") {
          live = owner;
        }
        return admit(request, grant);
      });
      try {
        await expect(reauthorize(reviewed)).rejects.toThrow();
        expect(live).toBe(owner);
      } finally {
        live = enrolled;
        vi.restoreAllMocks();
      }
      expect((await list()).jobs).toEqual(jobs);
      const outcome = await reauthorize(mixed);
      expect(outcome).toEqual({
        restored: expect.arrayContaining([
          { id: job.id, enabled: true },
          { id: paused.id, enabled: false },
        ]),
        skipped: expect.arrayContaining([
          { id: member.id, reason: "unavailable" },
          { id: disabled.id, reason: "changed" },
          { id: sandbox.id, reason: "approval-required" },
        ]),
      });
      expect(await cron.readJob(member.id)).toMatchObject({
        enabled: false,
        openClawIdSuspension: { wasEnabled: true },
      });
      expect(await cron.readJob(paused.id)).not.toHaveProperty("openClawIdSuspension");
      const localOperator = await recoveryFixture(stateDir, profile.id, {
        context,
        config,
        localOperator: true,
        device: pairedOperator(),
      });
      expect(
        await dispatchGatewayRequestInProcess(
          "cron.reauthorize",
          { jobs: reviewed.filter((item) => item.id === disabled.id) },
          { client: localOperator.client, context, hasCurrentClientAuthority: () => true },
        ),
      ).toEqual({
        restored: [{ id: disabled.id, enabled: false }],
        skipped: [],
      });
      expect(await cron.readJob(disabled.id)).toMatchObject({ enabled: false });
      expect(await cron.readJob(disabled.id)).not.toHaveProperty("openClawIdSuspension");
      expect(await cron.readJob(disabled.id)).not.toHaveProperty("openClawIdLineage");
      expect((await list()).jobs.map((item) => item.id)).toEqual([sandbox.id]);
      const resumed = await cron.readJob(job.id);
      expect(resumed).toMatchObject({
        enabled: true,
        ownerProfileId: profile.id,
        openClawIdLineage: { ...lineage, generation: "replacement" },
      });
      expect(resumed).not.toHaveProperty("openClawIdSuspension");
      const suspendedStream = expectDefined(await cron.readJob(sandbox.id), "sandbox stream");
      await expect(
        enable(replacement.client, sandbox.id, resolveCronJobConfigRevision(suspendedStream)),
      ).rejects.toThrow(/reauthorize/i);
      expect(await cron.readJob(sandbox.id)).toMatchObject({
        enabled: false,
        openClawIdSuspension: { wasEnabled: true },
      });
      activeMember = {
        ...formerMember,
        authority: { ...lineage, generation: "replacement", grantId: "rejoined" },
      };
      const rejoined = await recoveryFixture(stateDir, memberProfile.id, {
        config,
        context,
        openclawIdPrincipal: activeMember,
        scopes: ["operator.write"],
      });
      rejoined.client.internal = { ...rejoined.client.internal, operatorAccessAuthority: null };
      const memberRequest = {
        client: rejoined.client,
        context,
        hasCurrentClientAuthority: () => true,
      };
      expect(
        await dispatchGatewayRequestInProcess("cron.listSuspended", {}, memberRequest),
      ).toEqual({
        jobs: [{ id: member.id, revision: otherRevision, wasEnabled: true, name: timer.name }],
      });
      expect(
        await dispatchGatewayRequestInProcess(
          "cron.reauthorize",
          { jobs: [{ id: member.id, revision: otherRevision }] },
          memberRequest,
        ),
      ).toEqual({ restored: [{ id: member.id, enabled: true }], skipped: [] });
      expect(await cron.readJob(member.id)).toMatchObject({
        enabled: true,
        ownerProfileId: memberProfile.id,
        limitedRights: true,
        openClawIdLineage: { ...lineage, generation: "replacement" },
      });
      expect(await cron.readJob(paused.id)).toMatchObject({ enabled: false });
      expect(await listCronStandingGrants()).toEqual(grants);
    } finally {
      cron.stop();
      await scheduler.stop();
    }
  });
});

it.each(["reset", "unlink"])("stops a forced run on %s and keeps history", async (action) => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const scheduler = createTestGatewayScheduler();
    const entered = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    const lineage = { clawId: "claw", rootPub: "retired" };
    const { id: profileId } = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const cron = new CronService({
      scheduler,
      storePath: path.join(stateDir, "cron", "jobs.json"),
      cronEnabled: true,
      defaultAgentId: "main",
      log: { debug() {}, info() {}, warn() {}, error() {} },
      enqueueSystemEvent() {},
      admitScheduledOccurrence: ({ job }) =>
        admitScheduledOccurrence({ cfg: {}, job, agentId: "main", trigger: "cron" }),
      runIsolatedAgentJob: async ({ abortSignal }) => {
        const signal = expectDefined(abortSignal, "active run signal");
        entered.resolve(signal);
        await finish.promise;
        return { status: "error", error: "stopped" };
      },
    });
    try {
      const job = await cron.add(
        {
          name: "manual",
          agentId: "main",
          enabled: false,
          schedule: { kind: "every", everyMs: 3600000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "agentTurn", message: "keep" },
          delivery: { mode: "none" },
        },
        {
          saver: { profileId, limited: false, openClawIdLineage: lineage },
        },
      );
      const run = cron.run(job.id, "force");
      const signal = await Promise.race([
        entered.promise,
        run.then(() => {
          throw new Error("run ended before entering payload");
        }),
      ]);
      if (action === "unlink") {
        await cron.stopOpenClawIdRuns({ ...lineage, clawId: "other" });
        expect(signal.aborted).toBe(false);
        expect(await cron.stopOpenClawIdRuns(lineage)).toEqual({ stopRequested: 1 });
        expect(await cron.stopOpenClawIdRuns(lineage)).toEqual({ stopRequested: 1 });
      } else {
        expect(await cron.suspendOpenClawIdJobs(lineage, () => {})).toEqual({
          enabled: 0,
          disabled: 1,
          stopRequested: 1,
        });
      }
      expect(signal.aborted).toBe(true);
      finish.resolve();
      await run;
      await vi.waitFor(() => {
        expect(isCronJobActive(job.id)).toBe(false);
        expect(
          readCronRunHistoryPageForTests({ storeKey: cron.getStoreKey(), jobId: job.id, limit: 10 })
            .total,
        ).toBe(1);
      });
      const saved = await cron.readJob(job.id);
      expect(saved?.enabled).toBe(false);
      if (action === "unlink") {
        expect(await cron.stopOpenClawIdRuns(lineage)).toEqual({ stopRequested: 0 });
        expect(saved?.openClawIdSuspension).toBeUndefined();
      } else {
        expect(saved?.openClawIdSuspension).toMatchObject({ wasEnabled: false });
      }
    } finally {
      finish.resolve();
      cron.stop();
      await scheduler.stop();
    }
  });
});
