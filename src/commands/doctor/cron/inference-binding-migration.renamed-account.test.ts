import { afterEach, expect, it, vi } from "vitest";
import { captureAuthProfileAuthorization } from "../../../agents/auth-profiles/authorization.js";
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
import { cronBindingRenameProofKey } from "./inference-binding-rename.js";
import { inspectCronJobsForDoctor } from "./store-repair.js";

// Doctor renames retired provider accounts (`google-gemini-cli:x` -> `google:x`); a cron job's recorded
// inference account follows that rename only when it was current for the old account.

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

const subscriptionAccount = (realm: "google-gemini-cli" | "google") => ({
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
  provider: "google-gemini-cli",
  profileId: "google-gemini-cli:pilot",
  authorizationId: "f".repeat(64),
  authRequirement: "subscription" as const,
  source: "auto" as const,
};
const googleConfig = (
  state: OpenClawTestState,
  model: string,
  extra: Partial<OpenClawConfig> = {},
): OpenClawConfig => ({
  agents: {
    entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
    defaults: { model },
  },
  plugins: { allow: ["google", "openai"], slots: { memory: "none" } },
  ...extra,
});
const profileIdMap = new Map([["google-gemini-cli:pilot", "google:pilot"]]);
/** What Doctor's auth repair hands over after proving `authorizationId` before the rename. */
async function renameProven(authorizationId: string) {
  const [stored] = (await inspectCronJobsForDoctor({ env: process.env })).jobs;
  return {
    profileIdMap,
    proofs: new Map([
      [
        cronBindingRenameProofKey(stored!),
        { profileId: "google-gemini-cli:pilot", authorizationId },
      ],
    ]),
  };
}

it("follows Doctor's Google CLI account rename for a binding proven current before it", async () => {
  await withAccounts(async (state) => {
    const cfg = await configure(state, googleConfig(state, "google/gemini-2.5-flash"));
    await saveProfiles(subscriptionAccount("google"));
    const store = state.statePath("cron", "jobs.json");
    const job = { ...legacyJob("pilot"), enabled: false, inferenceBinding: pilotBinding };
    await saveJobs(store, job);
    await doctor.withDoctorConfigMaintenance(async () => {
      const authProfileRename = await renameProven(pilotBinding.authorizationId);
      // Without the rename the old account is gone and the job is left as it was.
      const stranded = await migrate(cfg);
      expect(stranded.changes).toEqual([]);
      expect(stranded.warnings).toEqual([
        expect.stringMatching(/\(pilot\).*no usable upgrade receipt/i),
      ]);
      const planned = await maybeRepairCronInferenceBindings({
        cfg,
        shouldRepair: false,
        authProfileRename,
      });
      expect(planned.changes).toEqual([]);
      expect(planned.warnings).toEqual([
        expect.stringContaining(
          "(pilot): its google-gemini-cli:pilot account was renamed to google:pilot without repair, so its recorded account was not moved. To keep it on that account, run openclaw automations edit pilot --model google/gemini-2.5-flash@google:pilot.",
        ),
      ]);
      expect(await readJobs(store)).toEqual([job]);
      const repaired = await maybeRepairCronInferenceBindings({
        cfg,
        shouldRepair: true,
        authProfileRename,
      });
      expect(repaired.warnings).toEqual([]);
      expect(repaired.changes.join("\n")).toContain(
        "follow the renamed google-gemini-cli:pilot account as google:pilot",
      );
      expect(
        (await maybeRepairCronInferenceBindings({ cfg, shouldRepair: true, authProfileRename }))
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
    } finally {
      inference?.dispose();
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});

it.each([
  [
    "an unproven binding",
    "e".repeat(64),
    [subscriptionAccount("google")],
    /no usable upgrade receipt/,
  ],
  [
    "another provider's account",
    pilotBinding.authorizationId,
    [apiProfile("openai:default", "fixture-key")],
    /is not a stored google account/,
    "openai:default",
  ],
  [
    "a missing renamed account",
    pilotBinding.authorizationId,
    [apiProfile("openai:default", "fixture-key")],
    /google:pilot is not a stored google account/,
  ],
  [
    "a different auth requirement",
    pilotBinding.authorizationId,
    [apiProfile("google:pilot", "fixture-key")],
    /google:pilot no longer provides subscription inference/,
  ],
] as const)("leaves the job unchanged for %s", async (_case, proven, profiles, warning, to?) => {
  await withAccounts(async (state) => {
    const cfg = await configure(state, googleConfig(state, "google/gemini-2.5-flash"));
    await saveProfiles(...profiles);
    const store = state.statePath("cron", "jobs.json");
    const job = { ...legacyJob("pilot"), enabled: false, inferenceBinding: pilotBinding };
    await saveJobs(store, job);
    await doctor.withDoctorConfigMaintenance(async () => {
      const rename = await renameProven(proven);
      const result = await maybeRepairCronInferenceBindings({
        cfg,
        shouldRepair: true,
        authProfileRename: to
          ? { ...rename, profileIdMap: new Map([["google-gemini-cli:pilot", to]]) }
          : rename,
      });
      expect(result.changes).toEqual([]);
      expect(result.warnings).toEqual([expect.stringMatching(warning)]);
    });
    expect(await readJobs(store)).toEqual([job]);
  });
});

const customGoogleCli: Partial<OpenClawConfig> = {
  models: {
    providers: {
      "google-gemini-cli": {
        api: "openai-completions",
        baseUrl: "https://gemini.invalid/v1",
        apiKey: "fixture-key",
        models: [],
      },
    },
  },
};

it.each<[string, Partial<OpenClawConfig>, string]>([
  ["the retired Google CLI provider prefix", {}, "google/gemini-2.5-flash"],
  [
    "a configured custom Google CLI provider",
    customGoogleCli,
    "google-gemini-cli/gemini-2.5-flash",
  ],
])("names %s correctly in account recovery advice", async (_case, extra, advised) => {
  await withAccounts(async (state) => {
    // The live default can still say google-gemini-cli/ until Doctor (or the operator) rewrites config.
    const cfg = await configure(
      state,
      googleConfig(state, "google-gemini-cli/gemini-2.5-flash", extra),
    );
    await saveProfiles(subscriptionAccount("google"));
    const store = state.statePath("cron", "jobs.json");
    await saveJobs(store, { ...legacyJob("pilot"), inferenceBinding: pilotBinding });
    await doctor.withDoctorConfigMaintenance(async () => {
      const { warnings } = await migrate(cfg);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(
        `openclaw automations edit pilot --model '${advised}@<profileId>'`,
      );
    });
  });
});

it("moves only current Gemini CLI automations with the account in one Doctor repair", async () => {
  await withAccounts(async (state) => {
    const cfg = await configure(state, googleConfig(state, "google-gemini-cli/gemini-2.5-flash"));
    await saveProfiles(apiProfile("google-gemini-cli:pilot", "fixture-key"));
    const current = await captureAuthProfileAuthorization({
      cfg,
      agentDir: state.agentDir(),
      profileId: "google-gemini-cli:pilot",
      assertCurrent() {},
    });
    const binding = {
      ...pilotBinding,
      authRequirement: "api-key" as const,
      authorizationId: current.authorizationId,
    };
    current.dispose();
    const store = state.statePath("cron", "jobs.json");
    const job = { ...legacyJob("pilot"), enabled: false, inferenceBinding: binding };
    // Its account was replaced after it was recorded, so runs refuse it; the rename must not revive it.
    const stale = {
      ...job,
      id: "stale",
      name: "stale",
      inferenceBinding: { ...binding, authorizationId: pilotBinding.authorizationId },
    };
    await saveJobs(store, job, stale);
    await repair(state.configPath);
    const [after, staleAfter] = await readJobs(store);
    expect(after).toEqual({
      ...job,
      inferenceBinding: {
        ...binding,
        provider: "google",
        profileId: "google:pilot",
        authorizationId: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(staleAfter).toEqual(stale);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
