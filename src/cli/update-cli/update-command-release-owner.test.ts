import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { git } from "../../agents/worktrees/git-fixture.test-support.js";
import type * as ServiceModule from "../../daemon/service.js";
import type * as LockProcessModule from "../../infra/gateway-lock-process.js";
import type * as LockModule from "../../infra/gateway-lock.js";
import type { PackageUpdateTransaction } from "../../infra/package-update-swap-contract.js";
import { UpdatePreMutationError } from "../../infra/update-pre-mutation-error.js";
import { createUpdateRun, finishUpdateRun } from "../../infra/update-run-ledger.js";
import { getUpdateRun } from "../../infra/update-run-reader.js";
import type * as RecoveryAdmissionModule from "../../infra/update-run-recovery-admission.js";
import { ABANDONED_UPDATE_RUN_MS } from "../../infra/update-run-timeouts.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import { loadNodeHostConfig, NODE_HOST_CONFIG_KEY } from "../../node-host/config.js";
import { defaultRuntime } from "../../runtime.js";
import { writeConfigMachineState } from "../../state/config-machine-state-write.js";
import { createTempHomeEnv, type TempHomeEnv } from "../../test-utils/temp-home.js";
import type * as ReleaseCliModule from "../../update/cli.js";
import {
  checkUpdateInstallationSlot,
  admitNodeOnlyTrialRetirement,
  isNodeOnlyUpdateInstallation,
  readGitPinInstallation,
  readNodeOnlyPendingTrial,
  retireNodeOnlyPendingTrial,
} from "../../update/installation-identity.js";
import {
  acquireUpdateLock,
  readTrial,
  resolvePrefix,
  writeTrial,
  type Trial,
} from "../../update/store.js";
import * as gatewayProbe from "../daemon-cli/restart-health-probe.js";
import type * as SharedModule from "./shared.js";
import type * as AdmissionModule from "./update-command-admission-report.js";
import type * as AdmittedModule from "./update-command-admitted.js";
import * as candidateModule from "./update-command-candidate-admission.js";
import type * as ConfigModule from "./update-command-config.js";
import type * as EngineModule from "./update-command-database-engine.js";
import * as executionModule from "./update-command-execution.js";
import type * as ImmutableModule from "./update-command-immutable.js";
import type * as InitializationModule from "./update-command-initialization.js";
import * as migratedModule from "./update-command-migrated.js";
import * as nodeRuntimeModule from "./update-command-node-runtime.js";
import * as postUpdateModule from "./update-command-post-update.js";
import type * as RunModule from "./update-command-run.js";
import { admitUpdateCommandRun } from "./update-command-run.js";
import * as schemaModule from "./update-command-schema.js";
import * as targetModule from "./update-command-target.js";
import { recordUpdatePackageCompletion } from "./update-command-terminal.js";
import { updateCommand } from "./update-command.js";

const defaultFacts = vi.hoisted(() => ({
  root: "",
  serviceRoot: "",
  serviceStateDir: "",
  liveRoot: "",
  opaque: false,
  pid: 123,
  gateway: true,
  node: false,
  nodeCommand: true,
  unreadable: false,
  kind: "package" as "git" | "package",
  storedChannel: "stable",
}));
const facts = vi.hoisted(() => ({ ...defaultFacts }));
const release = vi.hoisted(() =>
  vi.fn<typeof ReleaseCliModule.runReleaseUpdateCli>(async () => undefined),
);
const legacy = vi.hoisted(() =>
  vi.fn(async (..._args: Parameters<typeof AdmittedModule.runAdmittedUpdate>) => {}),
);

vi.mock("../../update/cli.js", async (original) => ({
  ...(await original<typeof ReleaseCliModule>()),
  runReleaseUpdateCli: release,
}));
vi.mock("../../daemon/service.js", async (original) => ({
  ...(await original<typeof ServiceModule>()),
  resolveGatewayService: (kind?: string) => ({
    hasInstalledDefinition: async () => (kind === "node" ? facts.node : facts.gateway),
    readCommand: async () => {
      if (facts.unreadable) {
        throw new Error("service inspection unavailable");
      }
      return (kind === "node" ? facts.nodeCommand : facts.gateway)
        ? {
            programArguments: [
              process.execPath,
              path.join(facts.serviceRoot || facts.root, "dist/index.js"),
              ...(kind === "node" ? ["node", "run"] : ["gateway"]),
            ],
            ...(facts.serviceStateDir
              ? { environment: { OPENCLAW_STATE_DIR: facts.serviceStateDir } }
              : {}),
          }
        : null;
    },
  }),
}));
vi.mock("../../infra/gateway-lock.js", async (original) => ({
  ...(await original<typeof LockModule>()),
  readActiveGatewayLockIdentity: async () =>
    facts.liveRoot ? { pid: facts.pid, port: 18789 } : undefined,
}));
vi.mock("../../infra/gateway-lock-process.js", async (original) => ({
  ...(await original<typeof LockProcessModule>()),
  readGatewayLockProcessCmdline: () =>
    facts.opaque
      ? ["openclaw-gateway"]
      : [process.execPath, path.join(facts.liveRoot, "dist/index.js"), "gateway"],
}));
vi.mock("./update-command-immutable.js", async (original) => ({
  ...(await original<typeof ImmutableModule>()),
  tryRunImmutableUpdateCommand: async () => false,
}));
vi.mock("../../infra/update-run-recovery-admission.js", async (original) => ({
  ...(await original<typeof RecoveryAdmissionModule>()),
  assertUpdateRecoveryAdmission: async () => {},
}));
vi.mock("./update-command-run.js", async (original) => ({
  ...(await original<typeof RunModule>()),
  prepareUpdateCommand: async (opts: { channel?: string; restart?: boolean }) => ({
    discoveredRoot: facts.root,
    installKind: facts.kind,
    requestedChannel: opts.channel ?? null,
    shouldRestart: opts.restart !== false,
    timeoutMs: 5_000,
  }),
  resolveUpdateCommandAdmissionRoot: () => facts.root,
  resolveUpdateCommandAdmissionEnv: async () => process.env,
}));
vi.mock("./update-command-config.js", async (original) => ({
  ...(await original<typeof ConfigModule>()),
  readUpdateChannelConfig: async () => ({ storedChannel: facts.storedChannel }),
}));
vi.mock("./update-command-admission-report.js", async (original) => ({
  ...(await original<typeof AdmissionModule>()),
  withUpdateAdmissionReporting: async (_opts: unknown, run: () => Promise<unknown>) => run(),
}));
vi.mock("./shared.js", async (original) => ({
  ...(await original<typeof SharedModule>()),
  assertGlobalUpdateOwner: async () => {},
  assertMacosGitForUnownedCheckout: async () => {},
}));
vi.mock("./update-command-database-engine.js", async (original) => ({
  ...(await original<typeof EngineModule>()),
  withUpdateDatabaseEngine: async (
    _env: unknown,
    run: (readable: boolean, malformed: boolean) => Promise<unknown>,
  ) => run(true, false),
}));
vi.mock("./update-command-initialization.js", async (original) => ({
  ...(await original<typeof InitializationModule>()),
  updateStateNeedsInitialization: async () => false,
}));
vi.mock("./update-command-admitted.js", async (original) => ({
  ...(await original<typeof AdmittedModule>()),
  runAdmittedUpdate: legacy,
}));

let home: TempHomeEnv;
async function packageAt(root: string) {
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "openclaw", version: "1.0.0" }),
  );
  await fs.writeFile(path.join(root, "dist/index.js"), "");
}
beforeEach(async () => {
  home = await createTempHomeEnv("update-release-owner-");
  Object.assign(facts, defaultFacts, { root: path.join(home.home, "package") });
  await packageAt(facts.root);
  release.mockClear();
  legacy.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await home.restore();
});
const options = () => ({ run: { runId: "routing-test", env: process.env } });
function saveForegroundNodeTarget() {
  writeConfigMachineState(
    NODE_HOST_CONFIG_KEY,
    {
      version: 1,
      nodeId: "foreground-node",
      gateway: { host: "gateway.example", port: 18789 },
    },
    { env: process.env },
  );
}
async function converted(relativeSlot = "openclaw") {
  const prefix = resolvePrefix();
  const selected = path.join(prefix, "releases", "selected", relativeSlot);
  await packageAt(selected);
  const slot = path.join(prefix, relativeSlot);
  await fs.mkdir(path.dirname(slot), { recursive: true });
  await fs.symlink(selected, slot, "junction");
}

it("refuses --tag main on a converted package installation", async () => {
  await converted();
  expect(await readTrial()).toBeNull();
  await expect(updateCommand({ ...options(), tag: "main" })).rejects.toThrow("resident launcher");
  expect(legacy).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
});

it.each(["stable", "beta"] as const)(
  "switches Git to the %s package release without the in-place installer",
  async (channel) => {
    facts.kind = "git";
    for (const resident of [false, true]) {
      if (resident) {
        await converted("lib/node_modules/openclaw");
      }
      await updateCommand({ ...options(), channel, tag: "./openclaw.tgz", restart: false });
      expect(release).toHaveBeenLastCalledWith(
        expect.objectContaining({ channel, tag: expect.any(String), restart: false }),
      );
      expect(legacy).not.toHaveBeenCalled();
    }
  },
);

it("uses the first-switch preparer for requested or saved dev, but not for a one-run package tag", async () => {
  facts.storedChannel = "dev";
  const ref = "a".repeat(40);
  vi.stubEnv("OPENCLAW_UPDATE_DEV_TARGET_REF", ref);
  try {
    const intent = expect.objectContaining({ devTarget: { mode: "detached", ref } });
    await updateCommand({ ...options(), restart: false });
    expect(release).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channel: undefined,
        storedChannel: "dev",
        restart: false,
        runningRoot: facts.root,
        firstDevSwitch: intent,
      }),
    );
    await updateCommand({ ...options(), tag: "1.2.3" });
    expect(release).toHaveBeenLastCalledWith(
      expect.objectContaining({ tag: "1.2.3", firstDevSwitch: undefined }),
    );
    await updateCommand({ ...options(), tag: "1.2.3", channel: "dev" });
    expect(release).toHaveBeenLastCalledWith(
      expect.objectContaining({ tag: undefined, channel: "dev", firstDevSwitch: intent }),
    );
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["package", "git"] as const)(
  "routes an unconverted node-only %s installation through its owner",
  async (kind) => {
    facts.kind = kind;
    facts.gateway = false;
    facts.node = true;
    const sha = "a".repeat(40);
    await updateCommand({ ...options(), ...(kind === "git" ? { sha } : {}) });
    if (kind === "git") {
      expect(release).toHaveBeenCalledWith(expect.objectContaining({ sha }));
      expect(legacy).not.toHaveBeenCalled();
    } else {
      expect(legacy).toHaveBeenCalledOnce();
      expect(release).not.toHaveBeenCalled();
    }
    await expect(fs.stat(resolvePrefix())).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("routes a stopped foreground node package installation through its package installer", async () => {
  facts.gateway = false;
  facts.node = false;
  saveForegroundNodeTarget();
  await updateCommand(options());
  expect(legacy).toHaveBeenCalledOnce();
  expect(release).not.toHaveBeenCalled();
  await expect(fs.stat(resolvePrefix())).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  { label: "no config file", raw: undefined, nodeOwned: true },
  { label: "no gateway.mode", raw: "{}", nodeOwned: true },
  { label: "gateway.mode=remote", raw: '{"gateway":{"mode":"remote"}}', nodeOwned: true },
  { label: "gateway.mode=local", raw: '{"gateway":{"mode":"local"}}', nodeOwned: false },
  { label: "an invalid config", raw: '{"gateway":', nodeOwned: false },
])("identifies a saved foreground node with $label", async ({ raw, nodeOwned }) => {
  facts.gateway = false;
  facts.node = false;
  saveForegroundNodeTarget();
  const configPath = path.join(home.home, ".openclaw", "openclaw.json");
  if (raw === undefined) {
    await expect(fs.stat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    await fs.writeFile(configPath, raw);
  }
  await expect(isNodeOnlyUpdateInstallation()).resolves.toBe(nodeOwned);
});

it("keeps the release updater when the saved node target cannot be read", async () => {
  facts.gateway = false;
  facts.node = false;
  saveForegroundNodeTarget();
  await fs.writeFile(path.join(home.home, ".openclaw", "node.json"), "{}");
  await expect(loadNodeHostConfig()).rejects.toThrow("retired node-host state remains");
  await expect(isNodeOnlyUpdateInstallation()).resolves.toBe(false);
});

it("keeps a saved foreground node target behind Gateway service and lock checks", async () => {
  facts.gateway = false;
  facts.node = false;
  saveForegroundNodeTarget();
  await expect(isNodeOnlyUpdateInstallation()).resolves.toBe(true);
  facts.liveRoot = facts.root;
  await expect(isNodeOnlyUpdateInstallation()).resolves.toBe(false);
  facts.liveRoot = "";
  facts.gateway = true;
  await expect(isNodeOnlyUpdateInstallation()).resolves.toBe(false);
});

async function unstartedTrial(patch: Partial<Trial> = {}) {
  const run = createUpdateRun({ trigger: "cli", before: { version: "1.0.0" } });
  const trial: Trial = {
    v: 2,
    runId: run.runId,
    phase: "pending",
    target: "releases/staged/openclaw",
    previous: facts.root,
    version: "1.0.1",
    createdAt: 0,
    attempts: 0,
    ...patch,
  };
  await writeTrial(trial);
  return trial;
}

it("routes a node-only package with an unstarted Gateway trial to its installer unchanged", async () => {
  facts.gateway = false;
  facts.node = true;
  const trial = await unstartedTrial();
  await updateCommand({ ...options(), dryRun: true });
  await updateCommand(options());
  expect(legacy).toHaveBeenCalledTimes(2);
  expect(release).not.toHaveBeenCalled();
  expect(await readTrial()).toEqual(trial);
  expect(getUpdateRun(trial.runId)).toMatchObject({ status: "running" });
});

it("keeps a stopped local Gateway on the release updater despite a saved foreground node target", async () => {
  facts.gateway = false;
  facts.node = false;
  saveForegroundNodeTarget();
  await fs.writeFile(
    path.join(home.home, ".openclaw", "openclaw.json"),
    JSON.stringify({ gateway: { mode: "local" } }),
  );
  const trial = await unstartedTrial();
  await expect(readNodeOnlyPendingTrial(facts.root)).resolves.toBeUndefined();
  await expect(isNodeOnlyUpdateInstallation()).resolves.toBe(false);
  await updateCommand(options());
  expect(release).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
  expect(await readTrial()).toEqual(trial);
});

it("routes a foreground node package with an unstarted Gateway trial to its installer unchanged", async () => {
  facts.gateway = false;
  facts.node = false;
  saveForegroundNodeTarget();
  const trial = await unstartedTrial();
  await expect(readNodeOnlyPendingTrial(facts.root)).resolves.toEqual(trial);
  await updateCommand({ ...options(), dryRun: true });
  await updateCommand(options());
  expect(legacy).toHaveBeenCalledTimes(2);
  expect(release).not.toHaveBeenCalled();
  expect(await readTrial()).toEqual(trial);
  expect(getUpdateRun(trial.runId)).toMatchObject({ status: "running" });
});

type Retention = Pick<UpdateStepResult, "exitCode" | "advisory"> | "throws" | undefined;

async function completePackage(
  trial: Trial,
  retention: Retention,
  result: Partial<UpdateRunResult> = {},
) {
  const complete = vi.fn<PackageUpdateTransaction["complete"]>(async () => {
    if (retention === "throws") {
      throw new Error("cleanup failed");
    }
    return (
      retention && {
        name: "package-backup-retention",
        command: "",
        cwd: "",
        durationMs: 0,
        ...retention,
      }
    );
  });
  const failure = await recordUpdatePackageCompletion(
    {
      packageTransaction: {
        backupRoot: "/backup",
        rollback: async () => {
          throw new Error("not used");
        },
        complete,
        afterVerifiedCommit: () => retireNodeOnlyPendingTrial(trial),
      },
      root: facts.root,
      opts: { json: true },
    },
    { status: "ok", mode: "npm", root: facts.root, steps: [], durationMs: 0, ...result },
    () => {},
  );
  return { complete, failure };
}

const rolledBack: Partial<UpdateRunResult> = {
  status: "error",
  recovery: { serviceRestartSafe: true, version: "0.9.0", packageRollbackVerified: true },
};
const readinessPending: Partial<UpdateRunResult> = {
  steps: [
    {
      name: "gateway verification",
      command: "",
      cwd: "",
      durationMs: 0,
      exitCode: 1,
      termination: "timeout",
      advisory: { kind: "recoverable-maintenance", message: "pending" },
    },
  ],
};

it.each([
  ["the package commits", undefined],
  ["a clean backup retention", { exitCode: 0 }],
  [
    "a recoverable cleanup advisory",
    { exitCode: 1, advisory: { kind: "recoverable-maintenance", message: "cleanup pending" } },
  ],
] as const)("retires the original unstarted Gateway trial after %s", async (_name, retention) => {
  facts.gateway = false;
  facts.node = true;
  const trial = await unstartedTrial();
  const { complete, failure } = await completePackage(trial, retention);
  expect(complete).toHaveBeenCalledOnce();
  expect(failure).toBeUndefined();
  expect(await readTrial()).toBeNull();
  expect(getUpdateRun(trial.runId)).toMatchObject({ status: "failed", reason: "interrupted" });
});

it.each([
  ["failed backup retention", { exitCode: 1 }, {}, true],
  ["backup retention without an exit code", { exitCode: null }, {}, true],
  ["a throwing backup retention", "throws", {}, true],
  ["an unverified activation", undefined, { status: "error" }, false],
  ["a verified rollback", { exitCode: 0 }, rolledBack, false],
  ["pending Gateway readiness", undefined, readinessPending, false],
] as const)("keeps the trial after %s", async (_name, retention, result, fails) => {
  facts.gateway = false;
  facts.node = true;
  const trial = await unstartedTrial();
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  const { failure } = await completePackage(trial, retention, result);
  expect(Boolean(failure)).toBe(fails);
  expect(await readTrial()).toEqual(trial);
  expect(getUpdateRun(trial.runId)).toMatchObject({ status: "running" });
});

it.each([
  ["a newer trial", "Another Gateway update now owns this installation and was left in place"],
  [
    "a running update",
    "If OpenClaw still runs from the same package path, run openclaw update again with a release that includes this fix to retire it. Otherwise, check openclaw update status before starting a Gateway.",
  ],
] as const)("leaves %s in place after the package commits", async (name, warning) => {
  facts.gateway = false;
  facts.node = true;
  const trial = await unstartedTrial();
  const newer = name === "a newer trial" ? await unstartedTrial() : undefined;
  const lock = newer ? undefined : await acquireUpdateLock({ runId: "other", deadlineMs: 60_000 });
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  try {
    expect((await completePackage(trial, undefined)).failure).toBeUndefined();
  } finally {
    if (lock?.acquired) {
      await lock.release();
    }
  }
  expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(warning));
  expect(error.mock.calls[0]?.[0]).not.toMatch(newer ? /again/ : /now owns/);
  expect(await readTrial()).toEqual(newer ?? trial);
  expect(getUpdateRun(trial.runId)).toMatchObject({ status: "running" });
});

it.each([
  ["replaces the routed trial", true],
  ["appears after routing found none", false],
] as const)("leaves a Gateway trial alone when it %s", async (_name, routed) => {
  facts.gateway = false;
  facts.node = true;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - ABANDONED_UPDATE_RUN_MS - 1_000);
  const original = routed ? await unstartedTrial() : undefined;
  clock.mockRestore();
  let published: Trial | undefined;
  let retained: Trial | undefined;
  legacy.mockImplementationOnce(async (_opts, prepared) => {
    published = await unstartedTrial();
    const run = await admitUpdateCommandRun({
      env: process.env,
      opts: {},
      root: facts.root,
      installKind: "package",
      nodeOnlyTrial: prepared.nodeOnlyTrial,
    });
    retained = admitNodeOnlyTrialRetirement(run.nodeOnlyTrial);
    if (retained) {
      await completePackage(retained, undefined);
    }
  });
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  await updateCommand(options());
  expect(release).not.toHaveBeenCalled();
  expect(retained).toEqual(original);
  expect(await readTrial()).toEqual(published);
  expect(getUpdateRun(published!.runId)).toMatchObject({ status: "running" });
  if (original) {
    expect(getUpdateRun(original.runId)).toMatchObject({ status: "running" });
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("now owns"));
  } else {
    expect(error).not.toHaveBeenCalled();
  }
});

it.each(["moved", "missing"] as const)(
  "does not admit a trial whose package root is %s",
  async (kind) => {
    facts.gateway = false;
    facts.node = true;
    const previous = path.join(path.dirname(facts.root), "openclaw@0.9.0");
    if (kind === "moved") {
      await packageAt(previous);
    }
    const trial = await unstartedTrial({ previous });
    await expect(readNodeOnlyPendingTrial(facts.root)).resolves.toBeUndefined();
    expect(await readTrial()).toEqual(trial);
    expect(getUpdateRun(trial.runId)).toMatchObject({ status: "running" });
  },
);

it.each([
  ["a Gateway definition", { gateway: true }, {}],
  ["a started trial", {}, { phase: "trial", attempts: 1 }],
  ["another installation", {}, { previous: "/elsewhere/openclaw" }],
  ["a serving release slot", { slot: true }, {}],
] as const)("does not admit a trial for %s", async (_name, host, patch) => {
  facts.gateway = "gateway" in host;
  facts.node = true;
  if ("slot" in host) {
    await converted();
  }
  const trial = await unstartedTrial(patch);
  await expect(readNodeOnlyPendingTrial(facts.root)).resolves.toBeUndefined();
  expect(await readTrial()).toEqual(trial);
});

it("refuses a recently active trial before the swap until Doctor treats it as abandoned", async () => {
  facts.gateway = false;
  facts.node = true;
  const trial = await unstartedTrial();
  const refusal = () => admitNodeOnlyTrialRetirement(trial);
  expect(refusal).toThrow(UpdatePreMutationError);
  expect(refusal).toThrow(/run openclaw update again after \d{4}-/);
  expect(await readTrial()).toEqual(trial);
  expect(getUpdateRun(trial.runId)).toMatchObject({ status: "running" });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + ABANDONED_UPDATE_RUN_MS + 1_000);
  expect(admitNodeOnlyTrialRetirement(trial)).toEqual(trial);
});

it.each([
  ["a node-only preview", false, true, "running"],
  ["a Gateway preview", true, true, "failed"],
  ["a node-only update", false, false, "running"],
  ["a Gateway update", true, false, "failed"],
] as const)("admits %s beside an aged trial run", async (_name, gateway, dryRun, status) => {
  facts.gateway = gateway;
  facts.node = true;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - ABANDONED_UPDATE_RUN_MS - 1_000);
  const trial = await unstartedTrial();
  clock.mockRestore();
  await admitUpdateCommandRun({
    env: process.env,
    opts: { dryRun },
    root: facts.root,
    installKind: "package",
    nodeOnlyTrial: dryRun ? undefined : await readNodeOnlyPendingTrial(facts.root),
  });
  expect(getUpdateRun(trial.runId)).toMatchObject({ status });
  expect(await readTrial()).toEqual(trial);
});

it.each([
  ["a node-only preview keeps", "package", true, '{"v":2,', "running"],
  ["a Git preview supersedes", "git", true, '{"v":2,', "failed"],
  ["a Git update supersedes", "git", false, '{"v":2,', "failed"],
  ["a preview without a receipt supersedes", "package", true, undefined, "failed"],
] as const)("%s a stale identityless run", async (_name, kind, dryRun, body, status) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - ABANDONED_UPDATE_RUN_MS - 1_000);
  const stale = createUpdateRun({ trigger: "cli" });
  clock.mockRestore();
  const receipt = path.join(resolvePrefix(), "releases", ".trial");
  if (body) {
    await fs.mkdir(path.dirname(receipt), { recursive: true });
    await fs.writeFile(receipt, body);
  }
  const run = await admitUpdateCommandRun({
    env: process.env,
    opts: { dryRun },
    root: facts.root,
    installKind: kind,
  });
  expect(getUpdateRun(run.runId)).toMatchObject({ status: "running" });
  expect(getUpdateRun(stale.runId)).toMatchObject({ status });
  expect(await fs.readFile(receipt, "utf8").catch(() => undefined)).toBe(body);
});

it.each(["requested", "stored"] as const)(
  "keeps a %s dev switch with an unstarted trial on the release owner",
  async (source) => {
    facts.gateway = false;
    facts.node = true;
    if (source === "stored") {
      facts.storedChannel = "dev";
    }
    const trial = await unstartedTrial();
    await updateCommand({
      ...options(),
      ...(source === "requested" ? { channel: "dev" } : {}),
      restart: false,
    });
    expect(release).toHaveBeenCalledOnce();
    expect(legacy).not.toHaveBeenCalled();
    expect(await readTrial()).toEqual(trial);
  },
);

it.each(["1.2.3", "beta", "./openclaw.tgz", "npm:openclaw@1.2.3"])(
  "keeps documented package target %s on its release owner",
  async (tag) => {
    await updateCommand({ ...options(), tag, restart: false });
    expect(release).toHaveBeenCalledWith(
      expect.objectContaining({ restart: false, tag: expect.any(String) }),
    );
    expect(legacy).not.toHaveBeenCalled();
  },
);

it("does not redirect an implicit Git update because a package channel was saved", async () => {
  facts.kind = "git";
  await updateCommand(options());
  expect(release).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([
  ["v2026.12.7", "v2026.12.7"],
  ["latest", undefined],
  ["openclaw@latest", undefined],
  ["_next", undefined],
  ["2026.12.7.tgz", undefined],
])("passes only exact release pins to the Git updater (%s)", async (tag, expected) => {
  facts.kind = "git";
  await updateCommand({ ...options(), tag });
  expect(release).toHaveBeenCalledWith(expect.objectContaining({ gitTag: expected }));
});

it.each([
  "v2026.13.7",
  "v2026x12.7",
  "v2026.12.7#",
  "v206.12.7",
  "vv2026.12.7",
  "^2026.12.7",
  "~2026.12.7",
  "refs/tags/v2026.12.7",
  "abcdef0123456789abcdef0123456789abcdef01",
  "b63f2a870855",
  "HEAD~1",
  "main..stable",
])("rejects malformed Git release %s before updating the channel", async (tag) => {
  facts.kind = "git";
  await expect(updateCommand({ ...options(), tag })).rejects.toThrow(tag);
  expect(release).not.toHaveBeenCalled();
});

it.each(["service", "foreground"])(
  "refuses a second root before first conversion (%s)",
  async (owner) => {
    const other = path.join(home.home, "owner");
    await packageAt(other);
    facts.gateway = owner === "service";
    if (owner === "service") {
      facts.serviceRoot = other;
    } else {
      facts.liveRoot = other;
    }
    await expect(checkUpdateInstallationSlot(facts.root)).rejects.toThrow(
      "not the invoking installation",
    );
    await expect(fs.stat(resolvePrefix())).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("reads the live Git worktree's version only for pins and preserves an unreadable result", async () => {
  await git(facts.root, "init", "--quiet");
  facts.gateway = false;
  facts.liveRoot = facts.root;
  await fs.writeFile(
    path.join(facts.root, "dist/build-info.json"),
    JSON.stringify({ version: "2026.12.10" }),
  );
  const probe = vi
    .spyOn(gatewayProbe, "confirmGatewayReachable")
    .mockRejectedValue(new Error("Gateway unavailable"));
  await checkUpdateInstallationSlot(facts.root);
  expect(probe).not.toHaveBeenCalled();
  await expect(readGitPinInstallation(facts.root)).resolves.toMatchObject({ version: null });
});

it.each(["missing", "existing"])(
  "ignores a service unit that serves another state directory (%s)",
  async (state) => {
    const other = path.join(home.home, "owner");
    await packageAt(other);
    facts.serviceRoot = other;
    facts.serviceStateDir = path.join(home.home, "owner-state");
    facts.liveRoot = facts.root;
    const env = { ...process.env, OPENCLAW_STATE_DIR: path.join(home.home, "custom-state") };
    if (state === "existing") {
      await fs.mkdir(facts.serviceStateDir);
      await fs.mkdir(env.OPENCLAW_STATE_DIR);
    }
    await expect(checkUpdateInstallationSlot(facts.root, env)).resolves.toBeUndefined();
  },
);

it.each(["shared", "other device", "unknown inode"] as const)(
  "checks the stopped service's directory identity before first conversion (%s)",
  async (identity) => {
    const homeReal = await fs.realpath(home.home);
    const other = path.join(homeReal, "owner");
    await packageAt(other);
    const stateDir = path.join(homeReal, "caller-state");
    facts.serviceRoot = other;
    facts.serviceStateDir = path.join(homeReal, "service-state");
    await fs.mkdir(stateDir);
    await fs.mkdir(facts.serviceStateDir);

    const stat = fs.stat;
    vi.spyOn(fs, "stat").mockImplementation(async (pathname, statOptions) => {
      const result = await stat(pathname, statOptions);
      if (
        result !== undefined &&
        statOptions?.bigint &&
        (pathname === stateDir || pathname === facts.serviceStateDir)
      ) {
        Object.assign(result, {
          dev: identity === "other device" && pathname === stateDir ? 18n : 17n,
          ino: identity === "unknown inode" ? 0n : 23n,
        });
      }
      return result;
    });
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const check = checkUpdateInstallationSlot(facts.root, env);
    if (identity === "shared") {
      await expect(check).rejects.toThrow(
        `installation at ${other}, not the invoking installation`,
      );
    } else {
      await expect(check).resolves.toBeUndefined();
    }
  },
);

it("still refuses a foreign root when the unit serves the same state directory", async () => {
  const other = path.join(home.home, "owner");
  await packageAt(other);
  const stateDir = path.join(home.home, "custom-state");
  facts.serviceRoot = other;
  facts.serviceStateDir = stateDir;
  const env = { ...process.env, OPENCLAW_PROFILE: "work", OPENCLAW_STATE_DIR: stateDir };
  await expect(checkUpdateInstallationSlot(facts.root, env)).rejects.toThrow(
    /not the invoking installation.*openclaw\.mjs --profile work update$/,
  );
});

it.each([
  ["the shared package", "owner"],
  ["the other profile's release", "state-other/git-install/releases/r1/openclaw"],
  [
    "the other profile's early nested release",
    "state-other/git-install/releases/r1/lib/node_modules/openclaw",
  ],
])("points to a separate installation when the service resolves to %s", async (_name, root) => {
  const other = path.join(home.home, root);
  await packageAt(other);
  const launcher = path.join(home.home, "state-other", "git-install", "openclaw-launcher.mjs");
  await fs.mkdir(path.dirname(launcher), { recursive: true });
  await fs.writeFile(launcher, "");
  if (root === "owner") {
    await fs.writeFile(path.join(other, ".openclaw-launcher"), `${launcher}\n`);
  } else {
    const slot = path.join(path.dirname(launcher), root.split("/r1/")[1]!);
    await fs.mkdir(path.dirname(slot), { recursive: true });
    await fs.symlink(other, slot, "junction");
  }
  const stateDir = path.join(home.home, "custom-state");
  facts.serviceRoot = other;
  facts.serviceStateDir = stateDir;
  const env = { ...process.env, OPENCLAW_PROFILE: "work", OPENCLAW_STATE_DIR: stateDir };
  await expect(checkUpdateInstallationSlot(facts.root, env)).rejects.toThrow(
    /Nothing changed\. Another profile updated that shared installation.*#give-a-profile-its-own-installation$/,
  );
});

it.each([
  ["in a release-like folder", "git-install/releases/r1/lib/node_modules/openclaw", undefined],
  ["with a blank launcher marker", "owner", "\n"],
])("keeps the retry command for an npm installation %s", async (_name, root, marker) => {
  const other = path.join(home.home, root);
  await packageAt(other);
  if (marker) {
    await fs.writeFile(path.join(other, ".openclaw-launcher"), marker);
  }
  const stateDir = path.join(home.home, "custom-state");
  facts.serviceRoot = other;
  facts.serviceStateDir = stateDir;
  const env = { ...process.env, OPENCLAW_PROFILE: "work", OPENCLAW_STATE_DIR: stateDir };
  await expect(checkUpdateInstallationSlot(facts.root, env)).rejects.toThrow(
    /To update that installation, run: .*openclaw\.mjs --profile work update$/,
  );
});

it("does not turn unreadable service inspection into a new installation refusal", async () => {
  facts.unreadable = true;
  await expect(checkUpdateInstallationSlot(facts.root)).resolves.toBeUndefined();
});

it("refuses an opaque live foreground owner without inventing an installation root", async () => {
  facts.gateway = false;
  facts.liveRoot = facts.root;
  facts.opaque = true;
  await expect(checkUpdateInstallationSlot(facts.root)).rejects.toMatchObject({
    name: "UnverifiedForegroundUpdateOwnerError",
    message: expect.stringMatching(/Control UI.*operator access.*stop the Gateway/u),
  });
  await expect(fs.stat(resolvePrefix())).rejects.toMatchObject({ code: "ENOENT" });
});

it("lets the Gateway identify its own argv even when its OS title has no root", async () => {
  facts.gateway = false;
  facts.liveRoot = facts.root;
  facts.opaque = true;
  facts.pid = process.pid;
  const argv = process.argv;
  process.argv = [process.execPath, path.join(facts.root, "dist/index.js"), "gateway"];
  try {
    await expect(checkUpdateInstallationSlot(facts.root)).resolves.toBeUndefined();
    const link = path.join(resolvePrefix(), "openclaw");
    process.argv[1] = path.join(link, "dist/index.js");
    vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "1");
    await expect(checkUpdateInstallationSlot(facts.root)).rejects.toMatchObject({
      reason: "installation-unclassified",
      message: expect.stringContaining(link),
    });
  } finally {
    process.argv = argv;
  }
});

async function installThroughUpdateFlow(
  args: Parameters<typeof AdmittedModule.runAdmittedUpdate>,
  installedRoot: string | undefined,
) {
  const [opts, , recoveryState, , env, executeUpdate] = args;
  vi.spyOn(targetModule, "resolveUpdateCommandTarget").mockResolvedValue({
    root: facts.root,
    mode: "pnpm",
    updateInstallKind: "package",
    configSnapshot: { valid: true, config: {} },
    channel: "stable",
    tag: "latest",
  } as Awaited<ReturnType<typeof targetModule.resolveUpdateCommandTarget>>);
  vi.spyOn(candidateModule, "withUpdateCandidateAdmission").mockImplementation(
    async (_params, execute) => execute(),
  );
  vi.spyOn(schemaModule, "preflightUpdateCommandSchemas").mockResolvedValue(
    {} as Awaited<ReturnType<typeof schemaModule.preflightUpdateCommandSchemas>>,
  );
  vi.spyOn(nodeRuntimeModule, "preparePackageUpdateRuntime").mockResolvedValue({
    ok: true,
    value: {},
  } as Awaited<ReturnType<typeof nodeRuntimeModule.preparePackageUpdateRuntime>>);
  const result: UpdateRunResult = {
    status: "ok",
    mode: "pnpm",
    root: installedRoot,
    steps: [],
    durationMs: 0,
  };
  vi.spyOn(executionModule, "executeMutableUpdate").mockImplementation(async () => {
    if (installedRoot) {
      await fs.rename(facts.root, installedRoot);
      await packageAt(facts.root);
    }
    return {
      mutationStarted: true,
      candidateOpenedState: false,
      preManagedServiceStop: undefined,
      ownedManagedUpdateContext: undefined,
      recoveryEnv: undefined,
      result,
    };
  });
  vi.spyOn(migratedModule, "inspectActivatedUpdateState").mockResolvedValue(undefined);
  const finishUpdate = vi.spyOn(postUpdateModule, "finishUpdate").mockResolvedValue(result);
  const run = createUpdateRun({ trigger: "cli" }, { env });
  await executeUpdate(
    { ...opts, run: { runId: run.runId, env } },
    { progress: {}, stop: () => {}, suspend: () => {}, resume: () => {} } as Parameters<
      typeof executeUpdate
    >[1],
    {} as Parameters<typeof executeUpdate>[2],
  );
  expect(finishUpdate).toHaveBeenCalledOnce();
  expect(recoveryState.triageTarget.failureResult).toMatchObject({ status: "ok" });
}

type NodeSelectionCase = {
  name: string;
  outcome?: Parameters<typeof finishUpdateRun>[1];
  gateway?: boolean;
  selectors?: string[];
  version?: string;
  schema?: number;
  dryRun?: boolean;
  active?: "serving" | "pending";
  packageSchema?: number;
  moved?: "new folder" | "unknown";
  profile?: string;
  loop?: boolean;
  lock?: () => string;
  service?:
    | "same"
    | "linked"
    | "separate"
    | "other state"
    | "linked state"
    | "missing package"
    | "unreadable"
    | "failed inspection";
  kept: boolean;
  message?: RegExp;
};

it.each<NodeSelectionCase>([
  { name: "an update", kept: false, message: /newer version 2026\.12\.21.*uses 2026\.12\.18/u },
  { name: "an update through the release route", gateway: true, kept: false },
  {
    name: "an already current installation",
    outcome: { status: "skipped", reason: "already-current" },
    kept: false,
  },
  { name: "only a previous selector", selectors: ["current.previous"], kept: false },
  { name: "a failed update", outcome: { status: "failed", reason: "test" }, kept: true },
  { name: "a rolled back update", outcome: { status: "rolled-back", reason: "test" }, kept: true },
  { name: "a skipped update", outcome: { status: "skipped", reason: "test" }, kept: true },
  { name: "a dry run", dryRun: true, kept: true },
  {
    name: "a dry run with an unreadable selector",
    dryRun: true,
    selectors: ["current"],
    loop: true,
    kept: true,
  },
  { name: "an older node version", version: "2026.12.17", kept: true },
  {
    name: "a different state schema",
    schema: 2,
    kept: true,
    message: /openclaw update --tag 2026\.12\.21/u,
  },
  {
    name: "a first release activation beside the old package",
    gateway: true,
    active: "serving",
    kept: false,
    message: /From its next start it uses 2026\.12\.18/u,
  },
  {
    name: "a release whose schema matches the node but not the old package",
    gateway: true,
    active: "serving",
    packageSchema: 2,
    kept: false,
  },
  {
    name: "an already current package on the release route",
    gateway: true,
    outcome: { status: "skipped", reason: "already-current" },
    kept: false,
  },
  {
    name: "a prepared release that has not started",
    gateway: true,
    active: "pending",
    kept: true,
    message: /started with 2026\.12\.18, run openclaw update --tag 2026\.12\.18 /u,
  },
  {
    name: "a prepared release with a different state schema",
    gateway: true,
    active: "pending",
    schema: 2,
    kept: true,
    message: /openclaw update --tag 2026\.12\.21/u,
  },
  {
    name: "a prepared release newer than the node",
    gateway: true,
    active: "pending",
    version: "2026.12.17",
    kept: true,
  },
  {
    name: "a live activation lock",
    lock: () => `${process.pid}:node`,
    kept: true,
    message:
      /^Warning: .*run the same update command again, then start the node\..*Another node update holds/u,
  },
  {
    name: "a first node update that is still running",
    selectors: [],
    lock: () => `${process.pid}:node`,
    kept: true,
    message: /^Warning: .*then start the node\..*Another node update holds/u,
  },
  {
    name: "an unwritten activation lock",
    lock: () => "",
    kept: true,
    message: /^Warning: .*Another node update holds/u,
  },
  {
    name: "an update of the package the node service starts",
    service: "same",
    kept: false,
    message: /From its next start it uses 2026\.12\.18/u,
  },
  {
    name: "an update of the package the node service starts through a link",
    service: "linked",
    kept: false,
    message: /From its next start it uses 2026\.12\.18/u,
  },
  {
    name: "an update beside a node service with its own package",
    service: "separate",
    kept: true,
    message: /its own copy of OpenClaw.*keeps running a version newer than 2026\.12\.18\.$/u,
  },
  {
    name: "a release update beside a node service with its own package",
    gateway: true,
    active: "serving",
    service: "separate",
    kept: true,
    message: /its own copy of OpenClaw.*keeps running a version newer than 2026\.12\.18\.$/u,
  },
  {
    name: "a prepared release whose node service still starts the current package",
    gateway: true,
    active: "pending",
    service: "same",
    kept: true,
    message: /started with 2026\.12\.18, run openclaw update --tag 2026\.12\.18 /u,
  },
  {
    name: "an update beside a separate node service that reaches this state directory through a link",
    service: "linked state",
    kept: true,
    message: /its own copy of OpenClaw/u,
  },
  {
    name: "an update beside a node service for another state directory",
    service: "other state",
    kept: false,
    message: /From its next start it uses 2026\.12\.18/u,
  },
  {
    name: "an update beside a node service without a package",
    service: "missing package",
    kept: true,
    message: /^Warning: .*node service.*could not be determined/u,
  },
  {
    name: "an update beside an unreadable node service",
    service: "unreadable",
    kept: true,
    message: /^Warning: .*definition of the node service could not be read/u,
  },
  {
    name: "an update beside a node service whose inspection fails",
    service: "failed inspection",
    kept: true,
    message: /^Warning: .*service inspection unavailable/u,
  },
  {
    name: "a package manager that moved the package",
    moved: "new folder",
    kept: false,
    message: /uses 2026\.12\.18/u,
  },
  {
    name: "an update that names no package folder",
    moved: "unknown",
    kept: true,
    message: /^Warning: .*package was not found/u,
  },
  {
    name: "an update that names no package folder without a node version",
    moved: "unknown",
    selectors: [],
    kept: true,
  },
  {
    name: "a different state schema in a profile",
    profile: "work",
    schema: 2,
    kept: true,
    message: /run openclaw --profile work update --tag 2026\.12\.21\./u,
  },
  {
    name: "a prepared release in a profile",
    profile: "work",
    gateway: true,
    active: "pending",
    kept: true,
    message: /run openclaw --profile work update --tag 2026\.12\.18 to/u,
  },
  {
    name: "a lock left by a dead process",
    lock: () => `${spawnSync(process.execPath, ["-e", ""]).pid}:node`,
    kept: false,
  },
])("settles the version a node runs after $name", async (entry) => {
  const { outcome = { status: "succeeded" }, selectors = ["current.previous", "current"] } = entry;
  facts.gateway = entry.gateway ?? false;
  facts.node = !facts.gateway;
  const directory = path.join(path.dirname(resolvePrefix()), "node-runtime");
  const runtime = path.join(directory, "releases", "newer");
  const selected =
    process.platform === "win32"
      ? path.join(runtime, "node_modules", "openclaw")
      : path.join(runtime, "lib", "node_modules", "openclaw");
  const releaseRoot = path.join(resolvePrefix(), "releases", "selected", "openclaw");
  if (entry.active === "serving") {
    await converted();
  }
  for (const [root, version, state] of [
    [facts.root, entry.active ? "2026.12.16" : "2026.12.18", entry.packageSchema ?? 1],
    ...(entry.active ? [[releaseRoot, "2026.12.18", 1] as const] : []),
    [selected, entry.version ?? "2026.12.21", entry.schema ?? 1],
  ] as const) {
    await packageAt(root);
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "openclaw", version, openclaw: { schemaVersions: { state } } }),
    );
  }
  for (const name of selectors) {
    await fs.symlink(entry.loop ? name : runtime, path.join(directory, name), "junction");
  }
  const lock = path.join(directory, "activation.lock");
  if (entry.lock) {
    await fs.writeFile(lock, entry.lock());
  }
  facts.nodeCommand = Boolean(entry.service) && entry.service !== "unreadable";
  if (entry.service === "linked") {
    facts.serviceRoot = `${facts.root}-link`;
    await fs.symlink(facts.root, facts.serviceRoot, "junction");
  } else if (entry.service === "separate" || entry.service === "missing package") {
    facts.serviceRoot = path.join(path.dirname(resolvePrefix()), "node-service");
    if (entry.service === "separate") {
      await packageAt(facts.serviceRoot);
    }
  } else if (entry.service === "other state") {
    facts.serviceRoot = path.join(path.dirname(resolvePrefix()), "node-service");
    facts.serviceStateDir = path.join(path.dirname(resolvePrefix()), "other-state");
  } else if (entry.service === "linked state") {
    facts.serviceRoot = path.join(path.dirname(resolvePrefix()), "node-service");
    await packageAt(facts.serviceRoot);
    facts.serviceStateDir = path.join(path.dirname(resolvePrefix()), "linked-state");
    await fs.symlink(path.dirname(directory), facts.serviceStateDir, "junction");
  }
  const finish = async () => {
    facts.unreadable = entry.service === "failed inspection";
    facts.node = Boolean(entry.service);
    if (entry.active === "pending") {
      await unstartedTrial({ target: path.relative(resolvePrefix(), releaseRoot) });
      return;
    }
    finishUpdateRun(createUpdateRun({ trigger: "cli" }).runId, outcome);
  };
  if (facts.gateway) {
    release.mockImplementationOnce(finish);
  } else {
    legacy.mockImplementationOnce(async (...args) => {
      if (entry.moved) {
        const root = entry.moved === "unknown" ? undefined : `${facts.root}-moved`;
        await installThroughUpdateFlow(args, root);
      }
      await finish();
    });
  }
  vi.stubEnv("OPENCLAW_PROFILE", entry.profile);
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});

  await updateCommand({ ...options(), dryRun: entry.dryRun });

  const names = await fs.readdir(directory);
  expect(names.filter((name) => name.startsWith("current")).toSorted()).toEqual(
    entry.kept ? selectors.toSorted() : [],
  );
  expect(names.includes("activation.lock")).toBe(Boolean(entry.lock));
  if (entry.message) {
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(entry.message));
  } else if (entry.kept) {
    expect(error).not.toHaveBeenCalled();
  }
});
