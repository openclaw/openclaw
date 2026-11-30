import { afterEach, expect, it, vi } from "vitest";
import { persistAuthProfileBatch } from "../../../agents/auth-profiles/upsert-with-lock.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { prepareCronRunInference } from "../../../cron/run-inference.js";
import { loadCronJobsStore, saveCronJobsStore } from "../../../cron/store.js";
import type { CronStoredJob } from "../../../cron/types.js";
import { runLegacyCronHealth } from "../../../flows/doctor-health-contribution-runners.state.js";
import type { OpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import * as doctor from "../../doctor-config-flow.test-support.js";
import { maybeRepairCronInferenceBindings } from "./inference-binding-migration.js";

// Doctor renames retired provider accounts (`gemini:x` -> `google:x`); a cron job's recorded
// inference account must follow that verified rename instead of stranding the automation.

const withAccounts = (run: (state: OpenClawTestState) => Promise<void>) =>
  withOpenClawTestState(
    {
      label: "cron-inference-renamed-account",
      env: { OPENAI_API_KEY: undefined, OPENAI_OAUTH_TOKEN: undefined },
    },
    async (state) => {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(
        new Error("No external I/O in offline migration"),
      );
      await run(state);
    },
  );

afterEach(() => vi.restoreAllMocks());

const saveProfiles = (...profiles: Parameters<typeof persistAuthProfileBatch>[0]["profiles"]) =>
  persistAuthProfileBatch({ profiles });
const saveJobs = (path: string, ...jobs: CronStoredJob[]) =>
  saveCronJobsStore(path, { version: 1, jobs });
const readJobs = async (path: string) => (await loadCronJobsStore(path)).jobs;
const apiProfile = (profileId: string, key: string) => ({
  profileId,
  credential: {
    type: "api_key" as const,
    provider: profileId.slice(0, profileId.indexOf(":")),
    key,
  },
});
async function configure(state: OpenClawTestState, cfg: OpenClawConfig) {
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  return cfg;
}
const migrate = (cfg: OpenClawConfig) =>
  maybeRepairCronInferenceBindings({ cfg, shouldRepair: true });
async function repair(configPath: string) {
  await doctor.withDoctorConfigMaintenance(async () => {
    await using ctx = await doctor.prepareDoctorContext(configPath);
    await runLegacyCronHealth(ctx);
  });
}
const legacyJob = (id: string): CronStoredJob => ({
  id,
  name: id,
  agentId: "main",
  enabled: true,
  createdAtMs: 1,
  updatedAtMs: 2,
  schedule: { kind: "every", everyMs: 60_000, anchorMs: 1 },
  sessionTarget: "isolated",
  wakeMode: "now",
  payload: { kind: "agentTurn", message: "Synthetic scheduled work" },
  delivery: { mode: "none" },
  state: { lastRunAtMs: 123, lastRunStatus: "ok", consecutiveErrors: 2 },
});

const pilotOAuth = (realm: "gemini" | "google") => ({
  profileId: `${realm}:pilot`,
  credential: {
    type: "oauth" as const,
    provider: realm,
    access: "synthetic-pilot-access",
    refresh: "synthetic-pilot-refresh",
    expires: Date.now() + 3_600_000,
  },
});
const pilotBinding = {
  version: 1 as const,
  provider: "gemini",
  profileId: "gemini:pilot",
  authorizationId: "f".repeat(64),
  authRequirement: "subscription" as const,
  source: "auto" as const,
};
const googleConfig = (state: OpenClawTestState, model: string): OpenClawConfig => ({
  agents: {
    entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
    defaults: { model },
  },
  plugins: { allow: ["google", "openai"], slots: { memory: "none" } },
});

it("follows Doctor's gemini -> google account rename instead of stranding the automation", async () => {
  await withAccounts(async (state) => {
    const cfg = await configure(state, googleConfig(state, "google/gemini-4-neon"));
    await saveProfiles(pilotOAuth("google"), apiProfile("openai:default", "fixture-key"));
    const store = state.statePath("cron", "jobs.json");
    const job = { ...legacyJob("pilot"), enabled: false, inferenceBinding: pilotBinding };
    await saveJobs(store, job);
    const authProfileIdMap = new Map([["gemini:pilot", "google:pilot"]]);
    await doctor.withDoctorConfigMaintenance(async () => {
      // Without Doctor's rename the old account is gone and the job is left as it was.
      const stranded = await migrate(cfg);
      expect(stranded.changes).toEqual([]);
      expect(stranded.warnings).toEqual([
        expect.stringMatching(/\(pilot\).*no usable upgrade receipt/i),
      ]);
      const planned = await maybeRepairCronInferenceBindings({
        cfg,
        shouldRepair: false,
        authProfileIdMap,
      });
      expect(planned.changes).toEqual([]);
      expect(planned.warnings).toEqual([
        expect.stringMatching(
          /\(pilot\): follow the renamed gemini:pilot account as google:pilot.*doctor --fix/,
        ),
      ]);
      expect(await readJobs(store)).toEqual([job]);
      const repaired = await maybeRepairCronInferenceBindings({
        cfg,
        shouldRepair: true,
        authProfileIdMap,
      });
      expect(repaired.warnings).toEqual([]);
      expect(repaired.changes.join("\n")).toContain(
        "follow the renamed gemini:pilot account as google:pilot",
      );
      expect(
        (await maybeRepairCronInferenceBindings({ cfg, shouldRepair: true, authProfileIdMap }))
          .changes,
      ).toEqual([]);
    });
    const [after] = await readJobs(store);
    expect(after).toEqual({
      ...job,
      inferenceBinding: {
        ...pilotBinding,
        provider: "google",
        profileId: "google:pilot",
        authorizationId: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(after?.inferenceBinding?.authorizationId).not.toBe(pilotBinding.authorizationId);
    const inference = await prepareCronRunInference({
      job: after!,
      cfg,
      agentDir: state.agentDir(),
      binding: after?.inferenceBinding,
    });
    try {
      inference?.assertCandidate("google", false);
      expect(inference?.runParams("google")).toMatchObject({ authProfileId: "google:pilot" });
    } finally {
      inference?.dispose();
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

it("refuses a rename onto an account of another provider", async () => {
  await withAccounts(async (state) => {
    const cfg = await configure(state, googleConfig(state, "google/gemini-4-neon"));
    await saveProfiles(apiProfile("openai:default", "fixture-key"));
    const store = state.statePath("cron", "jobs.json");
    const job = { ...legacyJob("pilot"), enabled: false, inferenceBinding: pilotBinding };
    await saveJobs(store, job);
    await doctor.withDoctorConfigMaintenance(async () => {
      const refused = await maybeRepairCronInferenceBindings({
        cfg,
        shouldRepair: true,
        authProfileIdMap: new Map([["gemini:pilot", "openai:default"]]),
      });
      expect(refused.changes).toEqual([]);
      expect(refused.warnings).toEqual([
        expect.stringContaining("openai:default is not a stored google account"),
      ]);
    });
    expect(await readJobs(store)).toEqual([job]);
  });
});

it("never names the retired gemini provider in account recovery advice", async () => {
  await withAccounts(async (state) => {
    // The live default still says gemini/ until Doctor (or the operator) rewrites config.
    const cfg = await configure(state, googleConfig(state, "gemini/gemini-4-neon"));
    await saveProfiles(pilotOAuth("google"));
    const store = state.statePath("cron", "jobs.json");
    await saveJobs(store, { ...legacyJob("pilot"), inferenceBinding: pilotBinding });
    await doctor.withDoctorConfigMaintenance(async () => {
      const { warnings } = await migrate(cfg);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(
        "openclaw automations edit pilot --model 'google/gemini-4-neon@<profileId>'",
      );
      expect(warnings[0]).not.toContain("gemini/");
    });
  });
});

it("moves a gemini-bound automation with the account in one Doctor repair", async () => {
  await withAccounts(async (state) => {
    await configure(state, googleConfig(state, "gemini/gemini-4-neon"));
    await saveProfiles(pilotOAuth("gemini"));
    const store = state.statePath("cron", "jobs.json");
    const job = { ...legacyJob("pilot"), enabled: false, inferenceBinding: pilotBinding };
    await saveJobs(store, job);
    await repair(state.configPath);
    const [after] = await readJobs(store);
    expect(after?.inferenceBinding).toEqual({
      ...pilotBinding,
      provider: "google",
      profileId: "google:pilot",
      authorizationId: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(after).toEqual({ ...job, inferenceBinding: after?.inferenceBinding });
    await repair(state.configPath);
    expect(await readJobs(store)).toEqual([after]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
