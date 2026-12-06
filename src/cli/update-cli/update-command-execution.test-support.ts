import { afterEach, beforeEach, vi } from "vitest";
import { createTestConfigSnapshot } from "../../commands/test-runtime-config-helpers.js";
import * as gatewayBindings from "../../daemon/managed-gateway-bindings.js";
import { createNpmTarget } from "../../infra/package-update-steps.test-support.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import type * as schema from "./schema-preflight.js";
import type { executeMutableUpdate } from "./update-command-execution.js";
import { resultFixture } from "./update-command-fixtures.test-support.js";
import type * as managed from "./update-command-managed-context.js";
import type * as serviceCommand from "./update-command-service-command.js";
import type { PreManagedServiceStop } from "./update-command-service.js";

type ExecutionParams = Parameters<typeof executeMutableUpdate>[0];
type UnguardedExecutionParams<Params = ExecutionParams> = Params extends ExecutionParams
  ? Omit<Params, "executionGuards">
  : never;
const mocks = vi.hoisted(() => ({
  captureManagedContext: vi.fn(),
  captureManagedPreflight: vi.fn<typeof managed.captureOwnedManagedUpdatePreflightContext>(),
  captureSchemaContext: vi.fn<typeof schema.captureTargetDatabaseSchemaContext>(),
  checkTargetSchemas: vi.fn<typeof schema.checkTargetDatabaseSchemasForContexts>(),
  formatSchemaRefusalLines: vi.fn(),
  hasSchemaRefusal: vi.fn(),
  maybeRestartService: vi.fn(),
  maybeStopService: vi.fn(),
  prepareMutableUpdate: vi.fn<ExecutionParams["prepareMutableUpdate"]>(),
  pluginPreflight: vi.fn(),
  pluginTargets: vi.fn(),
  pluginRecords: vi.fn(),
  npmMetadata: vi.fn(),
  readGitRecovery: vi.fn(),
  runGitUpdate: vi.fn(),
  runPackageUpdate: vi.fn(),
  runtimeError: vi.fn(),
  checkCandidate: vi.fn(),
  activatedCheck:
    vi.fn<
      typeof import("../../infra/update-activated-gateway-check.js").checkActivatedGatewayStartup
    >(),
  nativeSupport: vi.fn<typeof serviceCommand.isUpdatedInstallGatewayExecutorSupported>(),
  nodeServiceCommand: vi.fn(),
  nodeServiceStop: vi.fn(),
  nodeServiceStart: vi.fn(),
  nodeServiceRuntime: vi.fn(),
  serviceStopped: false,
  shouldBlockServiceUpdate: vi.fn(),
  verifyPackageRecovery: vi.fn(),
}));

export { mocks };

export function readyCandidate(steps: UpdateStepResult[]) {
  return { status: "ok" as const, steps };
}

export function packageCandidate(root: string) {
  return async (
    params: Parameters<typeof import("./update-command-package.js").runPackageInstallUpdate>[0],
  ) => {
    await params.validateCandidate(root);
    await params.beforeActivate();
    return successfulUpdate;
  };
}

vi.mock(import("./update-command-service-command.js"), async (original) => ({
  ...(await original()),
  isUpdatedInstallGatewayExecutorSupported: mocks.nativeSupport,
}));

afterEach(() => vi.restoreAllMocks());

vi.mock(import("../../infra/update-global.js"), async (original) => ({
  ...(await original()),
  verifyPackageUpdateRecovery: mocks.verifyPackageRecovery,
}));
// mock-isolation: the candidate check spawns a staged package worker these fixtures do not build.
vi.mock("../../infra/update-candidate-check.js", () => ({
  checkUpdateCandidate: mocks.checkCandidate,
}));

// Like the candidate check above, the activated-release boot is a process boundary.
vi.mock(import("../../infra/update-activated-gateway-check.js"), async (original) => ({
  ...(await original()),
  checkActivatedGatewayStartup: mocks.activatedCheck,
}));
vi.mock("./update-command-plugin-preflight.js", () => ({
  preflightConfiguredNpmPluginTargets: mocks.pluginPreflight,
}));

vi.mock("../../commands/doctor/shared/missing-configured-plugin-install.targets.js", () => ({
  collectConfiguredNpmPluginTargets: mocks.pluginTargets,
}));
vi.mock(import("../../plugins/installed-plugin-index-records.js"), async (original) => ({
  ...(await original()),
  loadInstalledPluginIndexInstallRecords: mocks.pluginRecords,
}));
vi.mock(import("../../infra/install-source-utils.js"), async (original) => ({
  ...(await original()),
  resolveNpmSpecMetadata: mocks.npmMetadata,
}));

vi.mock(import("../../infra/update-runner-git-recovery.js"), async (original) => ({
  ...(await original()),
  readCurrentGitUpdateRecovery: mocks.readGitRecovery,
}));

vi.mock(import("../../runtime.js"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    defaultRuntime: { ...actual.defaultRuntime, error: mocks.runtimeError },
  };
});

vi.mock(import("./schema-preflight.js"), async (original) => ({
  ...(await original()),
  captureTargetDatabaseSchemaContext: mocks.captureSchemaContext,
  checkTargetDatabaseSchemasForContexts: mocks.checkTargetSchemas,
  formatSchemaRefusalLines: mocks.formatSchemaRefusalLines,
  hasSchemaRefusal: mocks.hasSchemaRefusal,
}));

vi.mock(import("./update-command-git.js"), async (original) => ({
  ...(await original()),
  updateGitInstall: mocks.runGitUpdate,
}));

vi.mock(import("./update-command-handoff.js"), async (original) => ({
  ...(await original()),
  formatUpdateAncestryBlockMessage: (message: string) => message,
  handoffUpdateFromGateway: vi.fn(),
}));

vi.mock(import("./update-command-managed-context.js"), async (original) => ({
  ...(await original()),
  captureOwnedManagedUpdateContext: mocks.captureManagedContext,
  captureOwnedManagedUpdatePreflightContext: mocks.captureManagedPreflight,
}));

vi.mock(import("./update-command-package.js"), async (original) => ({
  ...(await original()),
  runPackageInstallUpdate: mocks.runPackageUpdate,
}));

// Execution never inspects the host's real node service manager.
vi.mock(import("../../daemon/node-service.js"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    resolveNodeService: () => ({
      ...actual.resolveNodeService(),
      readCommand: mocks.nodeServiceCommand,
      stop: mocks.nodeServiceStop,
      start: mocks.nodeServiceStart,
      readRuntime: mocks.nodeServiceRuntime,
    }),
  };
});

vi.mock("./update-command-service.js", async () => {
  const actual = await vi.importActual<typeof import("./update-command-service-maintenance.js")>(
    "./update-command-service-maintenance.js",
  );
  const { resolveUpdatedGatewayRestartPort } = await import("./update-command-service-plan.js");
  return {
    maybeRestartServiceAfterFailedMutableUpdate: mocks.maybeRestartService,
    maybeStopManagedServiceBeforeMutableUpdate: mocks.maybeStopService,
    mutableUpdateGatewayServiceBlock: mocks.shouldBlockServiceUpdate,
    UpdateCommandAbort: actual.UpdateCommandAbort,
    resolveUpdatedGatewayRestartPort,
  };
});

export const successfulUpdate: UpdateRunResult = resultFixture("/opt/openclaw", {
  before: { version: "1.0.0" },
  after: { version: "1.0.1" },
  durationMs: 1,
});

export function executionParams(updateInstallKind: "git" | "package"): UnguardedExecutionParams {
  const params = {
    root: "/opt/openclaw",
    installKind: updateInstallKind,
    switchToGit: false,
    timeoutMs: 30_000,
    updateStepTimeoutMs: 30_000,
    startedAt: 1,
    progress: {},
    stop: vi.fn(),
    channel: "stable" as const,
    tag: "1.0.1",
    opts: { json: true },
    shouldRestart: true,
    packageInstallSpec: "openclaw@1.0.1",
    packageTargetVersion: "1.0.1",
    managedServiceRootRedirect: null,
    invocationCwd: "/work",
    recoveryState: { triageTarget: { env: {} } },
    prepareMutableUpdate: mocks.prepareMutableUpdate,
    packageTargetSchemaVersions: { state: 15, agent: 19 },
  };
  return updateInstallKind === "package"
    ? { ...params, updateInstallKind, packageInstallTarget: createNpmTarget("/opt") }
    : { ...params, updateInstallKind };
}

export async function bindExecutionGuards(
  params: UnguardedExecutionParams,
): Promise<ExecutionParams> {
  const { createUpdateCommandExecutionGuards: createGuards } =
    await import("./update-command-execution-guards.js");
  return {
    ...params,
    executionGuards: createGuards(params.opts, params.root),
  };
}

export function schemaContext(
  profile: string,
): Awaited<ReturnType<typeof schema.captureTargetDatabaseSchemaContext>> {
  const env = { OPENCLAW_PROFILE: profile };
  return {
    env,
    readEnv: { ...env },
    config: {},
    configSnapshot: createTestConfigSnapshot({}, {}, `/fixture/${profile}/openclaw.json`),
  };
}

export function inspectOrStopService(
  phase: "inspect" | "prepare" = "prepare",
): PreManagedServiceStop {
  const running = !mocks.serviceStopped;
  if (phase === "prepare") {
    mocks.serviceStopped = true;
  }
  return {
    stopped: phase === "prepare",
    inspected: true,
    runtimeInspected: true,
    running,
    serviceEnv: { OPENCLAW_PROFILE: "default" },
    serviceUpdateVerdict: {
      kind: "owned",
      root: "/opt/openclaw",
      fingerprint: "service-fingerprint",
      refreshDefinition: false,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  successfulUpdate.steps = [];
  vi.spyOn(gatewayBindings, "discoverManagedGatewayBindings").mockResolvedValue([]);
  mocks.serviceStopped = false;
  mocks.checkCandidate.mockResolvedValue(readyCandidate([]));
  mocks.activatedCheck.mockImplementation(async ({ result }) => result);
  mocks.captureManagedContext.mockResolvedValue(undefined);
  mocks.captureManagedPreflight.mockResolvedValue(schemaContext("default"));
  mocks.captureSchemaContext.mockResolvedValue(schemaContext("invoker"));
  mocks.checkTargetSchemas.mockResolvedValue({ incompatible: [], indeterminate: [] });
  mocks.formatSchemaRefusalLines.mockReturnValue(["schema refused"]);
  mocks.hasSchemaRefusal.mockImplementation(
    (schemas) => schemas.incompatible.length > 0 || schemas.indeterminate.length > 0,
  );
  mocks.maybeRestartService.mockResolvedValue(undefined);
  mocks.nodeServiceCommand.mockResolvedValue(null);
  mocks.nodeServiceRuntime.mockResolvedValue({ status: "stopped" });
  mocks.maybeStopService.mockImplementation(async ({ phase }) => inspectOrStopService(phase));
  mocks.prepareMutableUpdate.mockResolvedValue(undefined);
  mocks.pluginPreflight.mockResolvedValue([]);
  mocks.readGitRecovery.mockResolvedValue({ serviceRestartSafe: true });
  mocks.runGitUpdate.mockResolvedValue({ ...successfulUpdate, mode: "git" });
  mocks.runPackageUpdate.mockResolvedValue(successfulUpdate);
  mocks.shouldBlockServiceUpdate.mockReturnValue(false);
  mocks.verifyPackageRecovery.mockResolvedValue({ serviceRestartSafe: true });
});
