import { expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createDueIsolatedJob,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { registerChannelAccountReadiness } from "../../gateway/channel-account-readiness.js";
import { setOpenClawIdMemberAccountLookup } from "../../gateway/openclaw-id/tunnel-principal.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { linkUserChannelIdentity } from "../../state/user-channel-identities.js";
import * as identityOperations from "../../state/user-channel-identity-operations.js";
import { ensureOpenClawIdUserProfile } from "../../state/user-profile-openclaw-id.worker.js";
import { mergeCanonicalUserProfiles } from "../../state/user-profile-writes.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { admitScheduledOccurrence } from "../execution-context-admission.js";
import { resolveScheduledRequester } from "../execution-context.js";
import { assertCronOwnerAccess } from "../human-owner-access.js";
import { loadCronStore, saveCronStore } from "../store.js";
import type { CronStoredJob } from "../types.js";
import { runEvent } from "./ops-event.js";
import { stop } from "./ops-lifecycle.js";
import { update } from "./ops-mutations.js";
import { list, writeScratch } from "./ops-read.js";
import { run } from "./ops-run.js";

it.each(["agentTurn", "command", "empty scratch", "channel requester"] as const)(
  "pauses a removed person's %s automation without deleting it",
  (kind) =>
    withOpenClawTestState({ scenario: "minimal" }, async (fixture) => {
      const cfg = {
        channels: { telegram: { enabled: true } },
        gateway: { openclawId: { enabled: true } },
      };
      setRuntimeConfigSnapshot(cfg);
      const { id: ownerProfileId } = ensureOpenClawIdUserProfile(
        { accountId: "acct", email: "person@id.example.test" },
        {},
      );
      const now = Date.now();
      const storePath = fixture.statePath("cron", "jobs.json");
      const job: CronStoredJob = {
        ...createDueIsolatedJob({ id: "owned", nowMs: now - 2000, nextRunAtMs: now - 1000 }),
        schedule: { kind: "every", everyMs: 60_000 },
        ownerProfileId,
        ...(kind === "command" ? { payload: { kind, argv: ["echo", "synthetic"] } } : {}),
      };
      if (kind === "channel requester") {
        job.toolsAllowProvenance = {
          version: 1,
          source: "authenticated-requester",
          channelRequester: {
            version: 1,
            channel: "telegram",
            accountId: "default",
            senderId: "42",
          },
        };
      }
      const runs = kind === "empty scratch" ? 0 : 1;
      if (job.payload.kind === "agentTurn" && kind === "empty scratch") {
        job.payload.skipIfScratchEmpty = true;
      }
      const runner = vi.fn(async () => ({ status: "ok" as const }));
      const state = createCronRegressionState({
        storePath,
        nowMs: () => now,
        defaultAgentId: "main",
        isAgentAvailable: () => true,
        runIsolatedAgentJob: runner,
        runCommandJob: runner,
        admitScheduledOccurrence: ({ job: stored }) =>
          admitScheduledOccurrence({ cfg, job: stored, agentId: "main", trigger: "cron" }),
      });
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      await list(state);
      if (kind === "empty scratch") {
        await writeScratch(state, job.id, { content: "" });
      }
      let unpublish = () => {};
      const onTriggerDisposition = vi.fn();
      const attempt = async () => {
        runner.mockClear();
        await run(state, job.id, "force", { onTriggerDisposition });
        const saved = (await loadCronStore(storePath)).jobs[0];
        return { runs: runner.mock.calls.length, enabled: saved?.enabled, saved };
      };
      try {
        // OpenClaw ID is still starting, so membership is unknown rather than ended.
        expect(await attempt()).toMatchObject({ runs: 0, enabled: true });
        expect(onTriggerDisposition).toHaveBeenLastCalledWith("busy");
        expect(
          await runEvent(state, job.id, {
            sourceIdentity: "source",
            eventId: "event",
            receivedAtMs: now,
            payload: {},
            claim: { queueName: "queue", id: "event", token: "token" },
            commitGuard: () => {},
          }),
        ).toEqual({ kind: "pending", reason: "busy" });
        const read = vi
          .spyOn(identityOperations, "listCanonicalUserChannelIdentities")
          .mockRejectedValueOnce(new Error("storage failed"));
        expect(await attempt()).toMatchObject({ runs: 0, enabled: true });
        expect(read).toHaveBeenCalled();
        read.mockRestore();
        setOpenClawIdMemberAccountLookup((account) => account === "acct");
        expect(await attempt()).toMatchObject({ runs, enabled: true });
        setOpenClawIdMemberAccountLookup(() => false);
        const removed = await attempt();
        expect(removed).toMatchObject({ runs: 0, enabled: false });
        expect(resolveScheduledRequester(removed.saved!).kind).toBe(
          kind === "channel requester" ? "channel" : "profile",
        );
        expect(removed.saved?.state.nextRunAtMs).toBeUndefined();
        expect(removed.saved?.state.lastError).toContain(
          "owner's access to this Gateway has ended",
        );

        linkUserChannelIdentity(ownerProfileId, {
          channelId: "telegram",
          accountId: "default",
          senderId: "42",
        });
        const plugin = {
          ...createChannelTestPluginBase({ id: "telegram" }),
          gateway: { startAccount: async () => {} },
        };
        setActivePluginRegistry(
          createTestRegistry([{ pluginId: "telegram", plugin, source: "test" }]),
        );
        unpublish = registerChannelAccountReadiness({
          read: () => ({ cfg, readiness: { state: "ready", linked: undefined } }),
        });
        await update(state, job.id, { enabled: true });
        expect(await attempt()).toMatchObject({ runs, enabled: true });
      } finally {
        unpublish();
        setActivePluginRegistry(createTestRegistry());
        setOpenClawIdMemberAccountLookup(undefined);
        stop(state);
        await state.op;
      }
    }),
);

it("keeps a removed person's one-time automation ready to run once access returns", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (fixture) => {
    const cfg = { gateway: { openclawId: { enabled: true } } };
    setRuntimeConfigSnapshot(cfg);
    const { id: ownerProfileId } = ensureOpenClawIdUserProfile(
      { accountId: "acct", email: "person@id.example.test" },
      {},
    );
    let now = Date.now();
    const storePath = fixture.statePath("cron", "jobs.json");
    const runner = vi.fn(async () => ({ status: "ok" as const }));
    const state = createCronRegressionState({
      storePath,
      nowMs: () => now,
      defaultAgentId: "main",
      isAgentAvailable: () => true,
      runIsolatedAgentJob: runner,
      admitScheduledOccurrence: ({ job }) =>
        admitScheduledOccurrence({ cfg, job, agentId: "main", trigger: "cron" }),
    });
    const job: CronStoredJob = {
      ...createDueIsolatedJob({ id: "once", nowMs: now - 2000, nextRunAtMs: now - 1000 }),
      schedule: { kind: "at", at: new Date(now - 1000).toISOString() },
      deleteAfterRun: true,
      ownerProfileId,
    };
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    await list(state);
    try {
      // OpenClaw ID never becomes ready, for longer than the ordinary retry budget.
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await run(state, job.id, "due");
        const pending = (await loadCronStore(storePath)).jobs[0];
        expect(pending).toMatchObject({ enabled: true });
        now = pending!.state.nextRunAtMs!;
      }
      setOpenClawIdMemberAccountLookup(() => false);
      await run(state, job.id, "due");
      expect((await loadCronStore(storePath)).jobs[0]).toMatchObject({ enabled: false });
      expect(runner).not.toHaveBeenCalled();

      setOpenClawIdMemberAccountLookup((account) => account === "acct");
      await update(state, job.id, { enabled: true });
      await run(state, job.id, "due");
      expect(runner).toHaveBeenCalledOnce();
    } finally {
      setOpenClawIdMemberAccountLookup(undefined);
      stop(state);
      await state.op;
    }
  }));

it("checks the person a merged automation owner became", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({ gateway: { openclawId: { enabled: true } } });
    const { id: old } = ensureOpenClawIdUserProfile({ accountId: "old", email: null }, {});
    const { id: current } = ensureOpenClawIdUserProfile({ accountId: "acct", email: null }, {});
    await mergeCanonicalUserProfiles(old, current);
    const job = {
      ...createDueIsolatedJob({ id: "merged", nowMs: 0, nextRunAtMs: 0 }),
      ownerProfileId: old,
    };
    try {
      setOpenClawIdMemberAccountLookup((account) => account === "acct");
      await assertCronOwnerAccess(job);
      setOpenClawIdMemberAccountLookup(() => false);
      await expect(assertCronOwnerAccess(job)).rejects.toMatchObject({
        refusal: "automation-owner-access-ended",
      });
    } finally {
      setOpenClawIdMemberAccountLookup(undefined);
    }
  }));
