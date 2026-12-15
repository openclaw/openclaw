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
import type { CronSchedule } from "../../cron/types.js";
import { ensureDeviceToken, revokeDeviceToken } from "../../infra/device-pairing-tokens.js";
import { GatewayOperatorAccessUnavailableError } from "../../infra/operator-authority-error.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForOpenClawIdIdentity,
  setCanonicalUserProfileRole,
} from "../../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "../auth-policy.js";
import { retainCronControlSource, restoreCronOperatorSource } from "../cron-operator-source.js";
import { captureGatewayDeviceRevocation } from "../device-revocation.js";
import { restoreGatewayOperatorSource } from "../operator-run-recovery.js";
import {
  expectCurrent,
  pairedOperator,
  recoveryFixture,
} from "../operator-run-recovery.test-support.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import { cronHandlers } from "../server-methods/cron.js";
import {
  createContext,
  createOperatorClient,
} from "../server-plugin-in-process-dispatch.test-support.js";
import { setDeviceTokenBindingOwner } from "./device-token-binding.js";
import { MEMBER_ROLE_PRESETS } from "./member-role-presets.test-support.js";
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

async function ownerDevices(stateDir: string, resolveDefaultAgentId = () => "main") {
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
    resolveDefaultAgentId,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent() {},
    runIsolatedAgentJob: async () => ({ status: "ok" }),
  });
  context.cron = cron;
  return { original, editor, peers, context, a, b, scheduler, cron };
}

const edits = ["resume", "reschedule", "rename", "review"];
it.each(edits)("narrows %s to the editor's access", async (action) => {
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async ({ stateDir }) => {
      let defaultAgentId = "main";
      const { original, editor, peers, context, a, b, scheduler, cron } = await ownerDevices(
        stateDir,
        () => defaultAgentId,
      );
      for (const { client } of [a, b]) {
        client.connId = `${action}-${client.internal?.openclawIdPrincipal?.peerKey}`;
        client.internal = {
          ...client.internal,
          authenticatedControlUi: true,
          operatorAccessAuthority: null,
        };
      }
      const capture = captureGatewayDeviceRevocation(context, { role: "operator" }, () => true);
      try {
        const sessionKey = "agent:main:garden";
        const createConversation = () =>
          replaceSessionEntry(
            { agentId: a.target.agentId, storePath: a.target.storePath, sessionKey },
            { ...a.entry, sessionId: "garden" },
          );
        const payload = { kind: "agentTurn", message: "Check the garden", toolsAllow: [] };
        const { id } = await dispatchGatewayRequestInProcess<{ id: string }>(
          "cron.add",
          {
            name: "Garden",
            enabled: action !== "resume",
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            ...(action === "reschedule" || action === "review" ? { sessionKey } : {}),
            wakeMode: "now",
            payload,
            delivery: { mode: "none" },
          },
          {
            client: action === "rename" ? b.client : a.client,
            context,
            hasCurrentClientAuthority: capture.isCurrent,
          },
        );
        const read = async () => expectDefined(await cron.readJob(id), "saved job");
        const update = (patch: unknown, expectedConfigRevision?: string, client = b.client) =>
          dispatchGatewayRequestInProcess(
            "cron.update",
            { id, patch, expectedConfigRevision },
            { client, context, hasCurrentClientAuthority: capture.isCurrent },
          );
        const initial = await read();
        expect(initial.operatorSource?.source.snapshot.scopes).toEqual(["operator.admin"]);
        if (action === "reschedule") {
          await createConversation();
        }
        if (action === "resume") {
          expect(initial.operatorSource?.source.agentId).toBe("main");
          defaultAgentId = "ops";
          await expect(
            restoreCronOperatorSource({
              job: initial,
              context,
              deliveryAttemptFence: null,
              sourceGuard() {},
            }),
          ).rejects.toThrow(/definition or conversation changed/);
        }
        const control =
          action === "resume"
            ? { enabled: true }
            : action === "rename"
              ? { name: "Herbs" }
              : { schedule: { kind: "every", everyMs: 7_200_000 } };
        await update(control, resolveCronJobConfigRevision(initial), {
          ...a.client,
          connect: { ...a.client.connect, scopes: ["operator.write"] },
          internal: { ...a.client.internal, controlUiAdmin: undefined },
        });
        const active = await read();
        expect(active.enabled).toBe(true);
        expect(active.sourceConversation).toBeUndefined();
        expect(active.operatorSource?.source.agentId).toBe(defaultAgentId);
        expect(active.schedule).toMatchObject(control.schedule ?? initial.schedule);
        expect(active.name).toBe(control.name ?? initial.name);
        expect(active.operatorSource?.source.snapshot).toMatchObject({
          openclawIdPrincipal: original,
          scopes: ["operator.write"],
          controlUiAdmin: false,
          automationAdmin: false,
        });
        if (action !== "review") {
          return;
        }
        peers.delete(original.peerKey);
        await update(
          { enabled: true, payload, description: "Notes" },
          resolveCronJobConfigRevision(active),
        );
        expect((await read()).operatorSource).toEqual(active.operatorSource);
        await update({ enabled: false });
        const saved = await read();
        expect(saved.enabled).toBe(false);
        await expect(update({ enabled: true })).rejects.toThrow(
          /^This automation is still paused.*Choose Edit on this device.*Save changes and Resume/,
        );
        expect(await read()).toEqual(saved);
        await update({ payload });
        expect((await read()).operatorSource).toEqual(active.operatorSource);
        await update({ payload, description: "New notes" }, resolveCronJobConfigRevision(saved));
        const noted = await read();
        expect(noted.operatorSource).toEqual(saved.operatorSource);
        const review = () => update({ payload }, resolveCronJobConfigRevision(noted));
        setOpenClawIdTunnelPrincipalLookup((key) => {
          if (key === original.peerKey) {
            throw new Error("Original device lookup unavailable");
          }
          return peers.get(key);
        });
        await expect(review()).rejects.toBeInstanceOf(GatewayOperatorAccessUnavailableError);
        expect(await read()).toEqual(noted);
        setOpenClawIdTunnelPrincipalLookup((key) => peers.get(key));
        await createConversation();
        await review();
        expect((await read()).sourceConversation).toBeUndefined();
        await update({ enabled: true });
        const resumed = await read();
        expect(resumed.enabled).toBe(true);
        const restored = await restoreCronOperatorSource({
          job: resumed,
          context,
          deliveryAttemptFence: null,
          sourceGuard() {},
        });
        try {
          expect(restored?.authority.openclawIdPrincipal).toEqual(editor);
          expect(restored?.authority.scopes).toEqual(["operator.write"]);
          expect(restored?.authority.grant.owner).toBe(false);
        } finally {
          restored?.release();
        }
        const storePath = path.join(stateDir, "cron", "jobs.json");
        const store = await loadCronStore(storePath);
        const altered = expectDefined(store.jobs[0], "stored automation");
        altered.payload = { ...payload, kind: "agentTurn", message: "Different instructions" };
        await saveCronStore(storePath, store);
        await update({ enabled: false });
        const paused = await read();
        expect(paused.enabled).toBe(false);
        expect(paused.operatorSource).toEqual(resumed.operatorSource);
        await expect(
          update({ payload: paused.payload }, resolveCronJobConfigRevision(paused)),
        ).rejects.toThrow(/no longer match/i);
        expect(await read()).toEqual(paused);
      } finally {
        capture.release();
        cron.stop();
        await scheduler.stop();
      }
    },
  );
});

it("seals watched-command executable edits to the editing device", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const { original, editor, peers, context, a, b, scheduler, cron } =
      await ownerDevices(stateDir);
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
  "keeps OCID $kind condition authority (target=$target reset=$reset directEdit=$direct directAdmin=$directAdmin editor=$editor originalRevoked=$originalRevoked)",
  async (scenario) => {
    const { kind, target, reset, direct } = scenario;
    const directAdmin = "directAdmin" in scenario && scenario.directAdmin;
    const editor = "editor" in scenario ? scenario.editor : undefined;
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
            openclawIdPrincipal: editingPeer ?? principal,
            operatorAccessAuthority: null,
          };
          client.authPolicy = captureGatewayAuthPolicy(config, {
            role: "operator",
            authMethod: "trusted-proxy",
          });
          await expect(
            dispatchGatewayRequestInProcess(
              "cron.update",
              { id: job.id, patch: { schedule: { kind: "every", everyMs: 7_200_000 } } },
              {
                client,
                context: fixture.context,
                hasCurrentClientAuthority: () => (editingPeer ?? principal) !== undefined,
              },
            ),
          ).resolves.toMatchObject({ id: job.id });
          expect(cron.getJob(job.id)?.operatorSource?.source.snapshot.openclawIdPrincipal).toEqual(
            fixture.snapshot.openclawIdPrincipal,
          );
          expect(cron.getJob(job.id)?.schedule).toMatchObject({
            kind: "every",
            everyMs: 7_200_000,
          });
        }
        if (originalRevoked) {
          await cron.run(job.id, "force", { onTriggerDisposition: disposition });
          expect(disposition).toHaveBeenLastCalledWith("error");
          expect(effect).not.toHaveBeenCalled();
          return;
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

it("keeps owner-only standing within the retained scope and fences control edits to it", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({
      gateway: { roles: { definitions: MEMBER_ROLE_PRESETS } },
    });
    const device: OpenClawIdTunnelPrincipal = {
      kind: "owner",
      peerKey: `iroh:${"ce".repeat(32)}`,
      authority: { clawId: "clamp-claw", rootPub: "clamp-root", listedSeq: 1 },
    };
    setOpenClawIdTunnelPrincipalLookup(() => device);
    const context = createContext();
    const profile = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
    const fixture = (scopes: string[]) =>
      recoveryFixture(stateDir, profile.id, { context, openclawIdPrincipal: device, scopes });
    const broad = await fixture(["operator.admin"]);
    const narrow = await fixture(["operator.write"]);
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
      const job = await cron.add(
        {
          name: "standing ceiling",
          enabled: true,
          schedule: { kind: "every", everyMs: 3_600_000 },
          sessionTarget: "isolated",
          wakeMode: "next-heartbeat",
          payload: { kind: "agentTurn", message: "Must not run" },
        },
        { operatorSource: source(narrow.snapshot) },
      );
      const control = retainCronControlSource({
        job,
        patch: { enabled: true },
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
