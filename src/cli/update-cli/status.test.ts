import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as configModule from "../../config/config.js";
import type * as GatewayCall from "../../gateway/call.js";
import { recordDeferredPluginMigrations as recordMigrations } from "../../infra/deferred-plugin-migrations.js";
import {
  completeGatewayBootLifecycle,
  beginGatewayBootLifecycle,
} from "../../infra/gateway-boot-lifecycle.js";
import { resolveGatewayStateOwnerPath } from "../../infra/gateway-state-owner.js";
import { createPackageReleasePrefixFixture } from "../../infra/package-release-slot.test-support.js";
import {
  createSessionSqliteMigrationRun as createMigration,
  updateMigrationManifestTarget as updateMigration,
  writeSessionSqliteMigrationManifest as writeMigration,
} from "../../infra/session-sqlite-migration-manifest.js";
import * as updateCheck from "../../infra/update-check.js";
import * as immutableInspection from "../../infra/update-immutable-inspection.js";
import { readUpdateRunDriver } from "../../infra/update-run-driver.js";
import {
  createUpdateRun,
  findActiveUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  listUpdateRuns,
  recordUpdateRunPhase,
  recordUpdateRunVerification,
} from "../../infra/update-run-ledger.js";
import * as reportHealth from "../../infra/update-run-report-health.js";
import { ABANDONED_UPDATE_RUN_MS } from "../../infra/update-run-timeouts.js";
import { captureRetainedNativeWorkerSource } from "../../infra/worker-native-lifecycle.js";
import {
  closeOpenClawStateDatabaseAsync as closeState,
  closeOpenClawStateDatabaseForTest as closeStateForTest,
  openOpenClawStateDatabase as openState,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath as statePathFor } from "../../state/openclaw-state-db.paths.js";
import { claimOpenClawStateOwnership } from "../../state/openclaw-state-ownership-operations.js";
import * as packageWriteAccess from "../../update/package-write-access.js";
import { VERSION } from "../../version.js";
import * as restartHealthProbe from "../daemon-cli/restart-health-probe.js";
import * as shared from "./shared.js";
import { updateStatusCommand as updateStatus } from "./status.js";
import { registerUpdateStatusWarningTests } from "./status.warnings.test-support.js";
import * as serviceAccount from "./update-command-admit-service-account.js";
import * as refusedRestartRecovery from "./update-refused-restart-recovery.js";

const runtime = vi.hoisted(() => ({
  log: vi.fn(),
  error: vi.fn(),
  writeJson: vi.fn(),
  exit: vi.fn(),
}));

const service = vi.hoisted(() => ({
  readCommand: vi.fn(),
  resolveNodeRuntimeInfo: vi.fn(),
  audit: vi.fn(),
}));
const callGateway = vi.hoisted(() => vi.fn());
vi.mock("../../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GatewayCall>()),
  callGateway,
}));

vi.mock("../../daemon/service.js", () => ({
  resolveGatewayService: () => ({ readCommand: service.readCommand }),
}));
vi.mock("../../daemon/service-audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/service-audit.js")>()),
  auditGatewayServiceConfig: service.audit,
}));
vi.mock("../../daemon/runtime-paths.js", () => ({
  resolveNodeRuntimeInfo: service.resolveNodeRuntimeInfo,
}));
vi.mock("../../config/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/paths.js")>()),
  isDefaultInstallIdentity: () => true,
}));

vi.mock("../../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime.js")>()),
  defaultRuntime: runtime,
}));
vi.mock("../../infra/update-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/update-check.js")>()),
  checkUpdateStatus: async () => ({
    root: "/fixture/openclaw",
    installKind: "package",
    packageManager: "npm",
    registry: { latestVersion: "2026.9.2" },
  }),
}));
vi.mock("./shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared.js")>()),
  resolveUpdateRoot: async () => "/fixture/openclaw",
}));

const tempDirs = createTempDirTracker();
const outputText = () => runtime.log.mock.calls.flat().join("\n");
const jsonResult = () => runtime.writeJson.mock.lastCall?.[0];
function expectOutput(...included: string[]) {
  included.forEach((part) => expect(outputText()).toContain(part));
}
function mockImmutable(
  immutable: NonNullable<Awaited<ReturnType<typeof updateCheck.checkUpdateStatus>>["immutable"]>,
  latestVersion?: string,
) {
  vi.spyOn(updateCheck, "checkUpdateStatus").mockResolvedValue({
    root: immutable.currentPath,
    installKind: "immutable",
    packageManager: "unknown",
    immutable,
    ...(latestVersion ? { registry: { latestVersion } } : {}),
  });
}
async function textStatus() {
  await updateStatus({});
  return outputText();
}
async function jsonStatus() {
  await updateStatus({ json: true });
  return jsonResult();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(packageWriteAccess, "canWriteUpdatePackage").mockResolvedValue(true);
  callGateway.mockReset().mockRejectedValue(new Error("Gateway unavailable"));
  service.readCommand.mockResolvedValue(null);
  service.audit.mockResolvedValue({ ok: true, issues: [] });
  const stateDir = tempDirs.make("openclaw-update-status-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
});

it("keeps the selected profile in the config repair command in text and JSON", async () => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  vi.spyOn(configModule, "readSourceConfigBestEffort").mockResolvedValue({ gateway: { port: 0 } });

  const hint = "Run openclaw --profile work doctor --fix to repair the configuration.";
  expect(await textStatus()).toContain(hint);
  expect((await jsonStatus()).configWarnings).toContain(hint);
});

it.each([
  {
    label: "a newer release and a system service",
    latest: "9999.0.0",
    advice: "Run: root command",
  },
  { label: "a newer release without one", latest: "9999.0.0", advice: undefined },
  { label: "no newer release", latest: "2026.9.2", advice: "Run: root command" },
])("names the way to update an unwritable package with $label", async ({ latest, advice }) => {
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  vi.spyOn(updateCheck, "checkUpdateStatus").mockResolvedValue({
    root: "/fixture/openclaw",
    installKind: "package",
    packageManager: "npm",
    registry: { latestVersion: latest },
  });
  const rootCommand = vi
    .spyOn(serviceAccount, "systemServiceUpdateAdvice")
    .mockResolvedValue(advice);
  vi.spyOn(configModule, "readSourceConfigBestEffort").mockResolvedValue({
    update: { channel: "beta", auto: { enabled: true } },
  });
  vi.mocked(packageWriteAccess.canWriteUpdatePackage).mockResolvedValue(false);

  await textStatus();

  expectOutput(
    "the package is not writable by this account",
    latest === "9999.0.0" && advice
      ? advice
      : "openclaw --profile work update shows the steps for this installation",
  );
  expect(rootCommand.mock.calls).toEqual(
    latest === "9999.0.0" ? [[process.env, "/fixture/openclaw", "9999.0.0"]] : [],
  );
});

it.each([
  { name: "newer npm", selected: "0.0.1", build: "resident-build" },
  { name: "older npm", selected: "9999.0.0", build: "resident-build" },
  { name: "unknown build", selected: VERSION, build: undefined },
  { name: "pending", selected: VERSION, build: "cli-build", phase: "pending" },
  { name: "remote", selected: "0.0.1", build: "resident-build", remote: true },
  { name: "app-owned", selected: "0.0.1", build: "resident-build" },
  { name: "app-owned same build", selected: VERSION, build: "cli-build" },
  { name: "app-owned pending", selected: "0.0.1", build: "resident-build", phase: "pending" },
] as const)("separates CLI, selected release and observed Gateway: $name", async (variant) => {
  const fixture = { phase: undefined, remote: false, ...variant };
  const state = process.env.OPENCLAW_STATE_DIR!;
  const prefix = path.join(state, "git-install");
  const selected = path.join(prefix, "releases", "resident", "openclaw");
  const cli = path.join(state, "npm", "openclaw");
  for (const [root, version, buildId] of [
    [cli, VERSION, "cli-build"],
    [selected, fixture.selected, fixture.build],
  ] as const) {
    await fs.mkdir(path.join(root, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "openclaw", version }),
    );
    await fs.writeFile(path.join(root, "dist", "build-info.json"), JSON.stringify({ buildId }));
  }
  await fs.symlink(selected, path.join(prefix, "openclaw"), "dir");
  if (fixture.name.startsWith("app-owned")) {
    await fs.writeFile(
      path.join(selected, "openclaw-install-owner.json"),
      JSON.stringify({
        schemaVersion: 1,
        owner: "macos-app",
        displayName: "OpenClaw.app",
        updateHint: "Update OpenClaw.app to update this Gateway.",
      }),
    );
  }
  const trial = fixture.phase
    ? {
        v: 2,
        runId: "fixture-trial",
        phase: fixture.phase,
        target: path.join(state, "checkout", "openclaw"),
        previous: selected,
        version: "9999.0.1",
        buildId: "candidate-build",
        createdAt: 1,
        attempts: 0,
      }
    : null;
  if (trial) {
    await fs.mkdir(path.join(trial.target, ".git"), { recursive: true });
    await fs.writeFile(path.join(prefix, "releases", ".trial"), JSON.stringify(trial));
  }
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(cli);
  vi.spyOn(restartHealthProbe, "confirmGatewayReachable").mockResolvedValue({
    reachable: false,
    gatewayVersion: fixture.phase || fixture.name === "unknown build" ? null : "0.0.1",
    gatewayBuildId: "resident-build",
    activatedPluginErrors: [],
    unavailablePlugins: [],
    channelProbeErrors: [],
  });
  if (fixture.remote) {
    vi.spyOn(configModule, "readSourceConfigBestEffort").mockResolvedValue({
      gateway: { mode: "remote" },
    });
  }
  vi.stubEnv("OPENCLAW_PROFILE", "work");
  if (fixture.name === "app-owned" || fixture.name === "app-owned pending") {
    vi.mocked(packageWriteAccess.canWriteUpdatePackage).mockResolvedValue(false);
  }

  const result = await jsonStatus();
  expect(result.releaseStatus).toMatchObject({
    cli: { version: VERSION, build: "cli-build", source: "npm" },
    selectedRelease: { version: fixture.selected, build: fixture.build ?? null },
    trial,
    gateway: {
      kind:
        fixture.remote || fixture.phase || fixture.name === "unknown build"
          ? "unavailable"
          : "responding",
    },
  });
  await textStatus();
  expectOutput("Active release", "resident launcher (selected)", VERSION);
  expect(outputText()).not.toMatch(/up to date/i);
  if (fixture.name === "older npm") {
    expect(result.releaseStatus.notice).toContain(
      `openclaw --profile work update --tag ${VERSION}`,
    );
    expectOutput("not downgraded");
  } else if (fixture.name === "app-owned pending") {
    expect(result.releaseStatus.notice).toBe(
      `${VERSION} is installed but is not selected by the resident launcher.`,
    );
    expect(result.releaseStatus.releaseOwner).toMatchObject({ owner: "macos-app" });
    expect(outputText()).not.toContain("sudo openclaw update");
    expect(outputText()).not.toContain("Run: openclaw --profile work update");
  } else if (fixture.name.startsWith("app-owned")) {
    expect(result.releaseStatus.notice).toBe(
      "OpenClaw.app selected the active release, so this CLI cannot update it. To hand Gateway updates to this installation, follow https://docs.openclaw.ai/platforms/mac/switch-to-npm",
    );
    expect(outputText()).not.toContain("sudo openclaw update");
  } else if (fixture.name === "newer npm" || fixture.name === "unknown build") {
    expect(result.releaseStatus.notice).toContain("openclaw --profile work update");
  }
  if (fixture.phase) {
    expectOutput("Release trial", "9999.0.1 · Git build of", fixture.phase);
    expect(result.releaseStatus.trialCheckout).toBe(await fs.realpath(trial!.target));
    expect(JSON.parse(await fs.readFile(path.join(prefix, "releases", ".trial"), "utf8"))).toEqual(
      trial,
    );
  }
  if (fixture.remote) {
    expect(restartHealthProbe.confirmGatewayReachable).not.toHaveBeenCalled();
    expectOutput("not verified (remote)");
  }
});

it("names the selected release directory once when the resident launcher reports a selection", async () => {
  const state = process.env.OPENCLAW_STATE_DIR!;
  const prefix = path.join(state, "git-install");
  const resident = path.join(prefix, "releases", "resident", "openclaw");
  await fs.mkdir(path.join(resident, "dist"), { recursive: true });
  await fs.writeFile(
    path.join(resident, "package.json"),
    JSON.stringify({ name: "openclaw", version: VERSION }),
  );
  await fs.writeFile(
    path.join(resident, "dist", "build-info.json"),
    JSON.stringify({ buildId: "resident-build" }),
  );
  await fs.symlink(resident, path.join(prefix, "openclaw"), "dir");

  const releases = createPackageReleasePrefixFixture(tempDirs.make("update-status-releases-"));
  releases.addRelease("selected-release", VERSION, "resident-build");
  releases.addRelease("retained-release", "2026.12.14", "retained-build");
  releases.linkTo("selected-release");

  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(releases.slot);
  vi.spyOn(restartHealthProbe, "confirmGatewayReachable").mockResolvedValue({
    reachable: true,
    gatewayVersion: VERSION,
    gatewayBuildId: "resident-build",
    activatedPluginErrors: [],
    unavailablePlugins: [],
    channelProbeErrors: [],
  });
  vi.stubEnv("OPENCLAW_PROFILE", "work");

  const output = await textStatus();
  expect(output.match(/Active release/g) ?? []).toHaveLength(1);
  expect(output).toContain("resident launcher (selected)");
  expect(output).toContain("Release directory");
  expect(output).toContain("selected-release");
  expect(output).toContain("Retained release");
  expect(output).toContain("retained-release");

  const result = await jsonStatus();
  expect(
    result.packageReleases
      .map((release: { id: string; selected: boolean }) => [release.id, release.selected])
      .toSorted(),
  ).toEqual([
    ["retained-release", false],
    ["selected-release", true],
  ]);
});

it.each([
  ["installed ahead", "2026.10.1", "2026.9.4", "2026.9.4", false],
  ["serving moved", "2026.9.4", "2026.10.1", "2026.9.4", true],
  ["installed ahead, no observation", "2026.10.1", "2026.9.4", undefined, false],
  ["newer Gateway, no observation", "2026.9.4", "2026.10.1", undefined, false],
] as const)(
  "projects failed history: %s",
  async (_name, installed, version, recorded, historical) => {
    const run = createUpdateRun({
      trigger: "chat",
      target: { kind: "git", channel: "dev" },
      before: { version: installed },
      origin: { nextAction: "Run openclaw update." },
    });
    if (recorded) {
      recordUpdateRunVerification(run.runId, { serviceRunning: true, runningVersion: recorded });
    }
    finishUpdateRun(run.runId, { status: "failed", reason: "preflight-no-good-commit" });
    vi.spyOn(reportHealth, "readUpdateRunReportHealth").mockResolvedValue({
      kind: "responding",
      version,
    });
    await updateStatus({});
    if (historical) {
      expectOutput("Last update run failed (preflight-no-good-commit)");
      expect(outputText()).not.toContain("Run openclaw update.");
    } else {
      expectOutput("OpenClaw couldn't finish updating", "Run openclaw update.");
    }
  },
);

it.each([
  { json: true, remote: false },
  { json: false, remote: false },
  { json: true, remote: true },
])("local replacement (JSON: $json, remote: $remote)", async ({ json, remote }) => {
  const reason = "gateway.installation_replaced: on-disk 2026.9.5 differs from running 2026.9.4";
  const completedAtMs = Date.UTC(2026, 8, 19, 12);
  const bootId = (await beginGatewayBootLifecycle(process.env, completedAtMs - 1_000)).id;
  await completeGatewayBootLifecycle(
    bootId,
    { outcome: "planned_restart", reason },
    process.env,
    completedAtMs,
  );
  if (remote) {
    vi.spyOn(configModule, "readSourceConfigBestEffort").mockResolvedValue({
      agents: { defaults: { model: { primary: "openai/gpt-5" } } },
      gateway: { mode: "remote" },
    });
  }

  await updateStatus({ json });

  if (remote) {
    expect(jsonResult()).not.toHaveProperty("lastGatewayInstallationReplacement");
    expect(jsonResult()).not.toHaveProperty("configWarnings");
  } else if (json) {
    expect(jsonResult()).toMatchObject({
      lastGatewayInstallationReplacement: { reason, completedAtMs },
    });
  } else {
    expectOutput(
      "Previous Gateway installation replacement",
      new Date(completedAtMs).toISOString(),
      reason,
    );
  }
});

it.each([
  { json: false, failure: null },
  { json: false, failure: "read" },
  { json: true, failure: "read" },
  { json: true, failure: "audit" },
  { json: false, failure: "unmanaged" },
])("service facts (JSON: $json, failure: $failure)", async ({ json, failure }) => {
  const drift = [{ message: "Service.KillMode: missing; installer expects mixed." }];
  service.readCommand.mockResolvedValue({ programArguments: ["/fixture/gateway"] });
  service.audit.mockResolvedValue({ ok: true, issues: [], definitionDrift: drift });
  if (failure === "read") {
    service.readCommand.mockRejectedValue(new Error("Service manager unavailable"));
  } else if (failure !== null) {
    service.audit.mockResolvedValue({
      ok: true,
      issues: [],
      definitionDriftError: "Service definition inspection failed: unit unreadable",
      ...(failure === "unmanaged" ? { definitionUnmanaged: true } : {}),
    });
  }

  await updateStatus({ json });

  if (failure === "unmanaged") {
    expect(outputText()).not.toContain("inspection failed");
  } else if (failure === "read" && !json) {
    expect(outputText().split("Service manager unavailable")).toHaveLength(2);
  } else if (failure === "read") {
    expect(jsonResult()).not.toHaveProperty("serviceDefinition");
    expect(jsonResult()).toMatchObject({
      availability: expect.any(Object),
      inspectionErrors: [
        { section: "service command", message: expect.stringContaining("unavailable") },
      ],
    });
  } else if (failure === "audit") {
    expect(jsonResult()).toMatchObject({
      availability: expect.any(Object),
      serviceDefinition: {
        drift: [],
        warnings: [expect.stringContaining("inspection failed")],
      },
    });
  } else {
    expectOutput(drift[0]!.message);
  }
});

it.each([false, true])(
  "reports the host shutdown limit without service drift (JSON: %s)",
  async (json) => {
    const message = "Host shutdown or reboot limits the Gateway drain to 5s.";
    const unrelated = "Agent exec isolation is unavailable.";
    service.readCommand.mockResolvedValue({ programArguments: ["/fixture/gateway"] });
    service.audit.mockResolvedValue({
      ok: false,
      issues: [
        { code: "systemd-exec-delegation", repair: "host", message: unrelated },
        {
          code: "systemd-user-manager-stop-timeout",
          repair: "host",
          message: `\x1b[31m${message}\x1b[0m`,
        },
      ],
    });

    await updateStatus({ json });

    expect(service.audit).toHaveBeenCalledOnce();
    if (json) {
      expect(jsonResult().serviceDefinition).toEqual({ drift: [], warnings: [message] });
    } else {
      expect(outputText().split(`Warning: ${message}`)).toHaveLength(2);
      expect(outputText()).not.toContain(unrelated);
    }
  },
);

it.each(["late failure", "already reported", "not applicable"] as const)(
  "reports refused restart recovery inspection once (%s)",
  async (outcome) => {
    const message = "Effective LaunchAgent service command could not be inspected.";
    const nextAction = "Run openclaw triage to investigate the service.";
    const { runId } = createUpdateRun({ trigger: "cli" });
    finishUpdateRun(runId, { status: "failed", reason: "service-revalidation-failed", nextAction });
    const recovery = vi.spyOn(refusedRestartRecovery, "resolveRefusedRestartRecovery");
    if (outcome === "not applicable") {
      recovery.mockResolvedValue(undefined);
    } else {
      recovery.mockRejectedValue(new Error(message));
    }
    if (outcome === "already reported") {
      service.readCommand.mockRejectedValue(new Error(message));
    }

    await updateStatus({ json: true });
    expect(jsonResult().lastRun).toMatchObject({ runId, origin: { nextAction } });
    expect(recovery).not.toHaveBeenCalled();

    const output = await textStatus();
    expect(output).toContain("Next: " + nextAction);
    expect(recovery).toHaveBeenCalledOnce();
    expect(runtime.log.mock.calls.flat().filter((line) => line.includes(message))).toEqual(
      outcome === "not applicable"
        ? []
        : [
            (outcome === "already reported"
              ? "service command unavailable: "
              : "OpenClaw couldn’t check how to restart the Gateway: ") + message,
          ],
    );
  },
);

it.each([false, true])("immutable coverage, not package updates (JSON: %s)", async (json) => {
  const immutable = {
    root: "/opt/openclaw",
    currentSha: "a".repeat(40),
    currentPath: `/opt/openclaw/releases/${"a".repeat(40)}`,
    prepared: {
      sha: "b".repeat(40),
      path: `/opt/openclaw/releases/${"b".repeat(40)}`,
      buildDigest: "c".repeat(64),
      preparedAtMs: 123,
    },
  };
  mockImmutable(immutable, "99.0.0");
  const coverage: immutableInspection.ImmutableUpdateCoverage = {
    target: {
      sha: immutable.prepared.sha,
      preparation: "prepared",
      schemaVersions: { state: 20, agent: 25 },
    },
    unsupportedReasons: [
      "Immutable activation does not support the agent schema crossing 24 → 25.",
    ],
    warnings: [],
  };
  vi.spyOn(immutableInspection, "inspectImmutableUpdateCoverage").mockResolvedValue(coverage);

  await updateStatus({ json });
  if (json) {
    expect(jsonResult()).toMatchObject({ immutableCoverage: coverage });
    return;
  }
  expectOutput(
    "immutable (/opt/openclaw)",
    "aaaaaaaaaaaa",
    "prepared bbbbbbbbbbbb",
    "activation unavailable",
    "agent schema crossing 24 → 25",
  );
  expect(outputText()).not.toContain("npm update");
});

it.each([
  { outcome: "succeeded", label: "accepted", pending: true, verified: true },
  { outcome: "rolled-back", label: "restored", pending: false, verified: true },
  { outcome: "succeeded", label: "accepted", pending: false, verified: false },
] as const)(
  "reports immutable $label history separately from pending recovery",
  async ({ outcome, label, pending, verified }) => {
    const immutable = {
      root: "/opt/example",
      currentSha: "a".repeat(40),
      currentPath: "/opt/example/current",
      activationEnabled: true,
      activation: pending
        ? {
            operationId: "11111111-1111-4111-8111-111111111111",
            phase: "verifying" as const,
            previousSha: "a".repeat(40),
            candidateSha: "b".repeat(40),
            failure: "candidate-verification-pending",
            recoveryCommand: "/usr/bin/node /opt/example.control/recovery.mjs",
          }
        : undefined,
      lastActivation: {
        operationId: "22222222-2222-4222-8222-222222222222",
        outcome,
        selectedSha: "a".repeat(40),
        verifiedAtMs: 1000,
        gateway: verified
          ? {
              pid: 4242,
              bootId: "fixture-boot",
              version: "2026.10.1",
              buildId: "fixture-build",
            }
          : undefined,
      },
    };
    mockImmutable(immutable);
    await textStatus();
    expectOutput(label, "Last immutable activation", "verified");
    if (verified) {
      expectOutput("fixture-build", "PID 4242", "fixture-boot");
    } else {
      expect(outputText()).not.toContain("Last verified Gateway");
    }
    if (pending) {
      expectOutput(
        "pending recovery · verifying",
        "candidate-verification-pending",
        "/usr/bin/node /opt/example.control/recovery.mjs",
      );
    }
    expect(await jsonStatus()).toMatchObject({ update: { immutable } });
  },
);

it.each([true, false])(
  "keeps update status independent of channel connectivity (JSON: %s)",
  async (json) => {
    await updateStatus({ json, timeout: "2" });

    expect(callGateway).not.toHaveBeenCalled();
    if (json) {
      expect(jsonResult().inspectionErrors ?? []).toEqual([]);
      expect(jsonResult()).not.toHaveProperty("channelIssues");
    } else {
      expect(outputText()).not.toContain("channels unavailable");
    }
  },
);

it.each([true, false])(
  "preserves diagnostics when SQLite history is unsafe (JSON: %s)",
  async (json) => {
    const sqliteVersion = "3.51.2";
    const recorded = createUpdateRun({ trigger: "cli" });
    await closeState();
    closeStateForTest();
    const workerThreads = process.getBuiltinModule("node:worker_threads");
    const admissionKey = "openclaw.sqliteNativeRuntimeAdmission";
    const inheritedAdmission = workerThreads.getEnvironmentData(admissionKey);
    onTestFinished(() => workerThreads.setEnvironmentData(admissionKey, inheritedAdmission));
    workerThreads.setEnvironmentData(admissionKey, undefined);
    vi.resetModules();
    const sqlitePrototype: {
      prepare: (this: DatabaseSync, sql: string) => ReturnType<DatabaseSync["prepare"]>;
    } = DatabaseSync.prototype;
    const realPrepare = sqlitePrototype.prepare;
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      return realPrepare.call(this, sql.replaceAll("sqlite_version()", `'${sqliteVersion}'`));
    });
    const freshGuard = await import("../../infra/runtime-guard.js");
    vi.spyOn(freshGuard, "detectRuntime").mockResolvedValue({
      kind: "node",
      version: process.versions.node,
      execPath: "/fixture/node",
      pathEnv: "/fixture",
      hasNodeSqlite: true,
      sqliteVersion,
      sqliteProbe: {
        available: true,
        version: sqliteVersion,
        text: true,
        blob: true,
        json: true,
      },
    });
    const command = await import("./status.js");
    const ledger = await import("../../infra/update-run-ledger.js");
    const readOwner = await import("../../state/openclaw-state-db-readonly.js");
    const workerRead = vi.spyOn(readOwner, "executeExistingOpenClawStateRead");
    let nativeFailure: unknown;
    expect(() => {
      try {
        ledger.findActiveUpdateRun();
      } catch (error) {
        nativeFailure = error;
        throw error;
      }
    }).toThrow("SQLite support is unavailable or unsafe");
    workerRead.mockRejectedValue(nativeFailure);
    await expect(command.updateStatusCommand({ json })).resolves.toBeUndefined();
    if (json) {
      const result = jsonResult();
      expect(result).toHaveProperty("availability");
      expect(result).toMatchObject({
        runStatusError: expect.any(String),
        runtimeFindings: [
          {
            severity: "error",
            message: expect.stringContaining("SQLite 3.51.2"),
            fixHint: expect.stringContaining("nvm install 26"),
          },
        ],
      });
      expect([result?.activeRun, result?.lastRun]).toEqual([undefined, undefined]);
      expect(result).not.toHaveProperty("abandonedRun");
    } else {
      expectOutput(
        "OpenClaw update status",
        "Update run status unavailable:",
        "SQLite 3.51.2",
        "nvm install 26",
      );
    }
    workerRead.mockRestore();
    prepare.mockRestore();
    expect(ledger.getUpdateRun(recorded.runId)).toEqual(recorded);
  },
);

it.each([
  { version: "24.22.1", state: "admitted" },
  { version: "26.0.0", state: "unsupported" },
])("reports $state service Node $version", async ({ version, state }) => {
  vi.stubGlobal("process", {
    ...process,
    versions: { ...process.versions, node: "26.12.1" },
  });
  service.readCommand.mockResolvedValue({
    programArguments: ["/fixture/node", "openclaw.mjs", "gateway"],
  });
  service.resolveNodeRuntimeInfo.mockResolvedValue({
    status: state === "unsupported" ? "unsupported" : "supported",
    version,
    sqliteVersion: state === "unsupported" ? "3.50.2" : "3.53.0",
    nodeSharedSqlite: false,
  });
  if (state === "unsupported") {
    await updateStatus({ json: true });
    // The CLI's own Node can add a finding of its own, depending on the machine.
    expect(jsonResult()?.runtimeFindings).toContainEqual(
      expect.objectContaining({
        source: "gateway-service",
        message: expect.stringContaining(version),
        requirement: expect.stringContaining(">=24.16.0 <25, or >=26.1.0"),
        fixHint: expect.stringContaining("https://openclaw.ai/install.sh"),
      }),
    );
  }
  await updateStatus({});
  if (state === "admitted") {
    expect(runtime.log).not.toHaveBeenCalledWith(expect.stringContaining("nvm install 26"));
  } else {
    expectOutput(version, "npm", "nvm install 26");
  }
});

afterEach(async () => {
  await closeState();
  closeStateForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  tempDirs.cleanup();
});

registerUpdateStatusWarningTests(() => outputText());

it.each([false, true])(
  "prioritizes an active update over availability (finished=%s)",
  async (finished) => {
    vi.spyOn(updateCheck, "checkUpdateStatus").mockResolvedValue({
      root: "/fixture/openclaw",
      installKind: "package",
      packageManager: "npm",
      registry: { latestVersion: "9999.0.0" },
    });
    const run = createUpdateRun({ trigger: "cli" });
    await recordMigrations({
      pending: [
        {
          pluginId: "sample",
          reason: "Plugin upgrade did not complete.",
          command: "openclaw doctor --fix",
        },
      ],
    });
    recordUpdateRunPhase(run.runId, "validating");
    if (finished) {
      finishUpdateRun(run.runId, { status: "succeeded" });
    }
    const output = await textStatus();
    expect(output.includes("available ·")).toBe(finished);
    expect(output.includes("Update available")).toBe(finished);
    expect(output.includes("Let the current update or repair finish")).toBe(!finished);
    if (!finished) {
      expect(output).toContain("in progress · validating");
      expect(output.trim()).toMatch(/run `openclaw update status` in your terminal\.$/);
    }
    expect(await jsonStatus()).toMatchObject({
      availability: { available: true },
    });
  },
);

it.each([true, false])("unreadable migration preserves availability (JSON: %s)", async (json) => {
  const storePath = path.join(
    process.env.OPENCLAW_STATE_DIR!,
    "agents",
    "main",
    "sessions",
    "sessions.json",
  );
  const migration = createMigration(process.env, [
    {
      agentId: "main",
      storePath,
      sqlitePath: path.join(
        process.env.OPENCLAW_STATE_DIR!,
        "agents",
        "main",
        "agent",
        "openclaw-agent.sqlite",
      ),
    },
  ]);
  migration.manifest.completedAt = migration.manifest.startedAt;
  migration.manifest.targets[0]!.issues = [
    { code: "entry_invalid", message: "Missing sessionId." },
  ];
  writeMigration(migration);
  await recordMigrations({
    pending: [
      {
        pluginId: "codex",
        reason: "The configured plugin package is missing.",
        command: "openclaw plugins install @openclaw/codex",
      },
    ],
  });
  openState()
    .db.prepare("UPDATE migration_runs SET report_json = ? WHERE id = ?")
    .run("not-json", "deferred-plugin-migration:codex");
  await expect(updateStatus({ json })).resolves.toBeUndefined();
  if (json) {
    const result = jsonResult();
    expect(result).toMatchObject({
      availability: expect.any(Object),
      migrationWarningsError: expect.any(String),
    });
    expect(result.migrationWarnings).toEqual([`${storePath}: [entry_invalid] Missing sessionId.`]);
  } else {
    expectOutput(
      "OpenClaw update status",
      "Pending migration status unavailable:",
      "Missing sessionId.",
    );
  }
});

it("separates validated import notices from current warnings without changing retained evidence", async () => {
  const stateDir = process.env.OPENCLAW_STATE_DIR!;
  const targets = ["main", "other"].map((agentId) => ({
    agentId,
    storePath: path.join(stateDir, "agents", agentId, "sessions", "sessions.json"),
    sqlitePath: path.join(stateDir, "agents", agentId, "agent", "openclaw-agent.sqlite"),
  }));
  const warnings = [
    { code: "entry_invalid", message: "Missing sessionId.", sessionKey: "agent:main:invalid" },
    { code: "transcript_malformed", message: "Malformed JSONL.", sessionKey: "agent:other:broken" },
  ];
  const first = createMigration(process.env, targets);
  for (const [index, target] of targets.entries()) {
    updateMigration(first, target, [warnings[index]!], {
      validationBeforeArchive: "passed",
    });
  }
  first.manifest.completedAt = new Date().toISOString();
  writeMigration(first);
  const expectedWarnings = targets.map(
    (target, index) =>
      `${target.storePath}: [${warnings[index]!.code}] ${warnings[index]!.message}`,
  );
  const expectStatus = async (expected: string[], historical: string[]) => {
    runtime.log.mockClear();
    runtime.writeJson.mockClear();
    const result = await jsonStatus();
    expect(result.migrationWarnings).toEqual(expected);
    expect(result.historicalMigrationNotices ?? []).toEqual(historical);
    expect(result).not.toHaveProperty("lastRun");
  };
  const original = await fs.readFile(first.manifestPath);
  await expectStatus(expectedWarnings.slice(1), expectedWarnings.slice(0, 1));
  const output = await textStatus();
  expect(output).toContain(`Past session import: ${expectedWarnings[0]}`);
  expect(output).not.toContain(`Warning: ${expectedWarnings[0]}`);
  expect(output).toContain(`Warning: ${expectedWarnings[1]}`);
  expect(await fs.readFile(first.manifestPath)).toEqual(original);

  first.manifest.failedAt = first.manifest.completedAt;
  writeMigration(first);
  await expectStatus(expectedWarnings, []);
  delete first.manifest.failedAt;
  for (const validationBeforeArchive of ["not_run", "failed"] as const) {
    updateMigration(first, targets[0]!, [warnings[0]!], { validationBeforeArchive });
    await expectStatus(expectedWarnings, []);
  }
  updateMigration(first, targets[0]!, [warnings[0]!], { validationBeforeArchive: "passed" });

  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1_000);
  const retry = createMigration(process.env, [targets[0]!]);
  await expectStatus(expectedWarnings.slice(1), expectedWarnings.slice(0, 1));
  retry.manifest.completedAt = new Date().toISOString();
  updateMigration(retry, targets[0]!, [], {
    validationBeforeArchive: "passed",
  });
  await expectStatus(expectedWarnings.slice(1), []);
});

it("labels historical compaction failures with receipt date and version even when failedAt is recorded", async () => {
  const stateDir = process.env.OPENCLAW_STATE_DIR!;
  const mainTarget = {
    agentId: "main",
    storePath: path.join(stateDir, "agents", "main", "sessions", "sessions.json"),
    sqlitePath: path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite"),
  };
  const otherTarget = {
    agentId: "other",
    storePath: path.join(stateDir, "agents", "other", "sessions", "sessions.json"),
    sqlitePath: path.join(stateDir, "agents", "other", "agent", "openclaw-agent.sqlite"),
  };
  const baseNow = Date.now();
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
  const older = createMigration(process.env, [mainTarget]);
  older.manifest.openClawVersion = "2026.8.1";
  older.manifest.startedAt = "2026-08-31T12:00:00.000Z";
  older.manifest.completedAt = "2026-08-31T12:01:00.000Z";
  older.manifest.failedAt = older.manifest.completedAt;
  updateMigration(
    older,
    mainTarget,
    [
      {
        code: "sqlite_compact_failed",
        message: "SQLite database compact failed: database is locked",
      },
    ],
    { validationBeforeArchive: "passed" },
  );
  nowSpy.mockReturnValue(baseNow + 1_000);
  const newer = createMigration(process.env, [otherTarget]);
  newer.manifest.openClawVersion = VERSION;
  newer.manifest.startedAt = "2026-12-11T19:00:00.000Z";
  newer.manifest.completedAt = "2026-12-11T19:01:00.000Z";
  newer.manifest.failedAt = newer.manifest.completedAt;
  updateMigration(
    newer,
    otherTarget,
    [{ code: "sqlite_compact_failed", message: "SQLite database compact failed: disk full" }],
    { validationBeforeArchive: "passed" },
  );
  const olderBytes = await fs.readFile(older.manifestPath);
  const newerBytes = await fs.readFile(newer.manifestPath);

  const result = await jsonStatus();
  expect(result.migrationWarnings).toEqual([
    expect.stringContaining(`${otherTarget.storePath}: [sqlite_compact_failed]`),
    expect.stringContaining(`${mainTarget.storePath}: [sqlite_compact_failed]`),
  ]);
  const [newerWarning, olderWarning] = result.migrationWarnings ?? [];
  expect(olderWarning).toContain("Historical");
  expect(olderWarning).toContain("2026-08-31T12:01:00.000Z");
  expect(olderWarning).toContain("2026.8.1");
  expect(olderWarning).toContain("not confirmed resolved");
  expect(olderWarning).toContain("database is locked");
  expect(newerWarning).not.toContain("Historical");
  expect(newerWarning).toContain("2026-12-11T19:01:00.000Z");
  expect(newerWarning).toContain(VERSION);
  expect(newerWarning).toContain("disk full");

  const output = await textStatus();
  expect(output).toContain("Warning:");
  expect(output).toContain("2026-08-31T12:01:00.000Z");
  expect(output).toContain("2026.8.1");
  expect(output).toContain("disk full");
  expect(await fs.readFile(older.manifestPath)).toEqual(olderBytes);
  expect(await fs.readFile(newer.manifestPath)).toEqual(newerBytes);
});

it("preserves readable history when reconciliation is refused", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now - 25 * 60 * 60_000);
  const run = createUpdateRun({ trigger: "cli" });
  clock.mockReturnValue(now);
  claimOpenClawStateOwnership("test-supervisor", {
    env: { ...process.env, OPENCLAW_SUPERVISOR_MODE: "external" },
  });
  vi.stubEnv("OPENCLAW_SUPERVISOR_MODE", "");
  await textStatus();
  expectOutput(run.runId, "Update run reconciliation failed:");
  expect(outputText()).not.toContain("Update run status unavailable:");
  expect(getUpdateRun(run.runId)).toEqual(run);
});

it.each(["none", "active"])(
  "keeps expired admission history with a later %s run",
  async (laterRun) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now - 25 * 60 * 60_000);
    const legacy = createUpdateRun({ trigger: "cli", before: { version: "2026.9.2" } });
    clock.mockReturnValue(now);
    if (laterRun === "active") {
      await updateStatus({ json: true });
      expect(getUpdateRun(legacy.runId)?.reason).toBe("legacy-driver-expired");
      runtime.writeJson.mockClear();
    }
    let currentRunId = legacy.runId;
    if (laterRun !== "none") {
      clock.mockReturnValue(now + 1);
      currentRunId = createUpdateRun({ trigger: "cli" }).runId;
    }
    const output = await textStatus();
    const expired = getUpdateRun(legacy.runId);
    expect(expired).toMatchObject({
      phase: "finished",
      status: "failed",
      reason: "legacy-driver-expired",
    });
    expect(output).toContain("treated as abandoned after 24 h");
    expect(output.includes("Historical update:")).toBe(laterRun !== "none");
    expect(output.includes("Last recorded update (")).toBe(laterRun !== "active");
    expect(output.includes("run `openclaw update` to retry.")).toBe(laterRun === "none");
    expect(findActiveUpdateRun()?.runId).toBe(laterRun === "active" ? currentRunId : undefined);
    const result = await jsonStatus();
    expect((result.activeRun ?? result.lastRun)?.runId).toBe(currentRunId);
    expect(result.advisories).toEqual([
      {
        runId: legacy.runId,
        reason: "legacy-driver-expired",
        message: expect.stringContaining("treated as abandoned after 24 h"),
      },
    ]);
    expect(getUpdateRun(legacy.runId)).toEqual(expired);
  },
);

it("reports temporarily unavailable progress during offline maintenance", async () => {
  vi.spyOn(updateCheck, "checkUpdateStatus").mockResolvedValue({
    root: "/fixture/openclaw",
    installKind: "package",
    packageManager: "npm",
    registry: { latestVersion: "9999.0.0" },
  });
  const selected = path.join(process.env.OPENCLAW_STATE_DIR!, "git-install", "openclaw");
  await fs.mkdir(selected, { recursive: true });
  await fs.writeFile(
    path.join(selected, "package.json"),
    JSON.stringify({ name: "openclaw", version: "9999.0.1" }),
  );
  const run = createUpdateRun({ trigger: "cli" });
  recordUpdateRunPhase(run.runId, "validating");
  const databasePath = statePathFor();
  expect((await jsonStatus()).activeRun).toMatchObject({ runId: run.runId, phase: "validating" });
  await closeState();
  const owner = await captureRetainedNativeWorkerSource({
    runtimeGeneration: undefined,
  }).captureIndependentResource(
    new URL("../../state/openclaw-state-read-maintenance.test-support.ts", import.meta.url),
    { databasePath, kind: "offline" },
  );
  let report;
  let output;
  try {
    const ready = once(owner.port, "message");
    owner.port.postMessage("pid", []);
    const [pid] = await ready;
    expect(pid).not.toBe(process.pid);
    const ownerPath = resolveGatewayStateOwnerPath(databasePath);
    const before = await fs.readFile(databasePath);
    report = await jsonStatus();
    output = await textStatus();
    expect(report.runStatusError).toContain(`holder PID ${pid}`);
    expect(output).toContain(`holder PID ${pid}`);
    expect(JSON.parse(await fs.readFile(ownerPath, "utf8")).pid).toBe(pid);
    expect((await fs.readFile(databasePath)).equals(before)).toBe(true);
  } finally {
    await owner.close();
  }
  const released = await jsonStatus();
  expect(released.activeRun).toMatchObject({ runId: run.runId, phase: "validating" });
  expect(released.releaseStatus.notice).toContain("update --tag");
  expect(report).toMatchObject({
    runStatusPending: "offline-maintenance",
    availability: { available: true },
  });
  expect(report.releaseStatus.notice).toContain("not downgraded");
  expect(output).toContain("not downgraded");
  expect(report.releaseStatus.notice).not.toContain("update --tag");
  expect(output).not.toContain("update --tag");
  expect(output).not.toContain("Update available");
  expect(report).not.toHaveProperty("activeRun");
  expect(report).not.toHaveProperty("lastRun");
  expect(output).toMatch(/retry after .*finishes/i);
  expect(JSON.stringify(report) + output).not.toMatch(/stop it first|for update progress, run/i);
});

it("does not publish partial history when the latest terminal row is unreadable", async () => {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const active = createUpdateRun({ trigger: "cli" });
  vi.mocked(Date.now).mockReturnValue(now + 1);
  const latest = createUpdateRun({ trigger: "cli" });
  finishUpdateRun(latest.runId, { status: "succeeded" });
  closeStateForTest();
  {
    using database = new DatabaseSync(statePathFor());
    database
      .prepare("UPDATE update_runs SET origin_json = ? WHERE run_id = ?")
      .run("not-json", latest.runId);
  }
  await updateStatus({ json: true });

  const result = jsonResult();
  expect(result?.runStatusError).toEqual(expect.any(String));
  expect(result).toHaveProperty("availability");
  for (const field of ["activeRun", "lastRun", "staleRun", "abandonedRun"]) {
    expect(result).not.toHaveProperty(field);
  }
  expect(getUpdateRun(active.runId)).toEqual(active);
  expect(() => listUpdateRuns({ limit: 1 })).toThrow();
});

it.each([undefined, "work"])("abandoned history stays read-only (profile=%s)", async (profile) => {
  vi.stubEnv("OPENCLAW_PROFILE", profile);
  const now = Date.now();
  const lastActivity = now - ABANDONED_UPDATE_RUN_MS - 10;
  const driver = readUpdateRunDriver();
  if (!driver) {
    throw new Error("Test process identity is unavailable");
  }
  vi.spyOn(Date, "now").mockReturnValue(lastActivity);
  const created = createUpdateRun({
    trigger: "control-ui",
    before: { version: "2026.9.2" },
    origin: {
      driver: { ...driver, startIdentity: String(Number(driver.startIdentity) + 1) },
    },
  });
  const recorded = recordUpdateRunPhase(created.runId, "staging");
  vi.mocked(Date.now).mockReturnValue(now);
  await updateStatus({});
  expect(getUpdateRun(created.runId)).toEqual(recorded);
  const cli = `openclaw${profile ? " --profile work" : ""}`;
  expectOutput(
    "Abandoned update detected;",
    `Stop the Gateway first (${cli} gateway stop --force)`,
    `${cli} update repair`,
  );
  expect(outputText()).not.toContain("update in progress:");
  expect(outputText()).not.toContain("update failed:");
});
