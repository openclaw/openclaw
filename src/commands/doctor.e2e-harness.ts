/** Shared Vitest harness mocks and helpers for doctor command e2e-style tests. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { afterEach, beforeEach, vi } from "vitest";
import type { LegacyStateDetection } from "../infra/state-migrations.types.js";
import type * as DoctorContractRegistry from "../plugins/doctor-contract-registry.js";
import { createPluginDoctorConfigContractsFixture } from "../plugins/doctor-contract-registry.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import type { MockFn } from "../test-utils/vitest-mock-fn.js";
import {
  readEmbeddedGatewayTokenForTest,
  testServiceAuditCodes,
} from "./doctor-service-audit.test-helpers.js";
import {
  applyMockDoctorConfigSnapshot,
  arrangeLegacyStateMigrationFixture,
  createCommandWithTimeoutResult,
  createDoctorConfigTransform,
  createDoctorServiceMocks,
  createDoctorRuntime as createDoctorRuntimeFixture,
  createLegacyConfigSnapshot,
  type DoctorConfigSnapshotFixtureParams,
  setDoctorStdinTty,
} from "./doctor.e2e-harness.test-helpers.js";

let originalIsTTY: boolean | undefined;
let originalStateDir: string | undefined;
let originalUpdateInProgress: string | undefined;
let tempStateDir: string | undefined;

export const readConfigFileSnapshot =
  vi.fn<typeof import("../config/config.js").readConfigFileSnapshot>();
export const confirm = vi.fn().mockResolvedValue(true);
const select = vi.fn().mockResolvedValue("node");
const note = vi.fn();
export const transformConfigFile =
  vi.fn<typeof import("../config/config.js").transformConfigFile>();
export const resolveOpenClawPackageRoot = vi.fn().mockResolvedValue(null);
export const updateCommand =
  vi.fn<typeof import("../cli/update-cli/update-command.js").updateCommand>();
const listPluginDoctorLegacyConfigRules = vi.fn(() => []);
const runDoctorHealthContributions = vi.fn(defaultRunDoctorHealthContributions);
const maybeRepairMemoryRecallHealth = vi.fn().mockResolvedValue(undefined);
const noteMemorySearchHealth = vi.fn().mockResolvedValue(undefined);
const noteMemoryRecallHealth = vi.fn().mockResolvedValue(undefined);
const migrateLegacyConfig = vi.fn((raw: unknown) => ({
  config: raw as Record<string, unknown>,
  changes: ["Moved routing.allowFrom → channels.whatsapp.allowFrom."],
}));

const runExec = vi.fn().mockResolvedValue({
  stdout: "",
  stderr: "",
});
export const runCommandWithTimeout = vi.fn().mockResolvedValue(createCommandWithTimeoutResult());

export const ensureAuthProfileStore = vi.fn().mockReturnValue({ version: 1, profiles: {} });

const legacyReadConfigFileSnapshot = vi.fn().mockResolvedValue(createLegacyConfigSnapshot());
const createConfigIO = vi.fn(() => ({
  configPath: "/tmp/openclaw.json",
  readConfigFileSnapshot: legacyReadConfigFileSnapshot,
}));

const {
  auditGatewayServiceConfig,
  buildGatewayInstallPlan,
  callGateway,
  findExtraGatewayServices,
  findLegacyGatewayServices,
  findSystemGatewayServices,
  renderGatewayServiceCleanupHints,
  resolveGatewayAuthTokenForService,
  resolveGatewayProgramArguments,
  serviceInstall,
  serviceIsLoaded,
  serviceReadCommand,
  serviceRestart,
  serviceStop,
  serviceUninstall,
  uninstallLegacyGatewayServices,
} = createDoctorServiceMocks();
export { callGateway };

export const autoMigrateLegacyStateDir = vi.fn().mockResolvedValue({
  migrated: false,
  skipped: false,
  changes: [],
  warnings: [],
});
const autoMigrateLegacyState = vi.fn().mockResolvedValue({
  migrated: false,
  skipped: false,
  changes: [],
  warnings: [],
});
const autoMigrateLegacyPluginDoctorState = vi.fn().mockResolvedValue({
  migrated: false,
  skipped: false,
  changes: [],
  warnings: [],
});
const runChannelPluginStartupMaintenance = vi.fn().mockResolvedValue(undefined);

function defaultRunDoctorHealthContributions(ctx: {
  cfg: Record<string, unknown>;
  runtime: { log: (message: string) => void; error: (message: string) => void };
  prompter?: { shouldRepair?: boolean };
}) {
  if (ctx.prompter?.shouldRepair !== true) {
    return Promise.resolve();
  }
  const channels =
    ctx.cfg.channels && typeof ctx.cfg.channels === "object" && !Array.isArray(ctx.cfg.channels)
      ? Object.fromEntries(
          Object.entries(ctx.cfg.channels).map(([channelId, value]) => {
            if (!value || typeof value !== "object" || Array.isArray(value)) {
              return [channelId, value];
            }
            const channelConfig = { ...(value as Record<string, unknown>) };
            if (channelConfig.enabled === true) {
              delete channelConfig.enabled;
            }
            return [channelId, channelConfig];
          }),
        )
      : ctx.cfg.channels;
  return runChannelPluginStartupMaintenance({
    cfg: {
      ...ctx.cfg,
      ...(channels !== undefined ? { channels } : {}),
    },
    env: process.env,
    log: {
      info: (message: string) => ctx.runtime.log(message),
      warn: (message: string) => ctx.runtime.error(message),
    },
    trigger: "doctor-fix",
    logPrefix: "doctor",
  });
}

function createLegacyStateMigrationDetectionResult(params?: {
  hasLegacySessions?: boolean;
  preview?: string[];
}): LegacyStateDetection {
  return {
    targetAgentId: "main",
    targetMainKey: "main",
    stateDir: "/tmp/state",
    oauthDir: "/tmp/oauth",
    pluginSessionStoreAgentIds: [],
    pairingStores: { sourcePaths: [], hasLegacy: false },
    deviceAuth: {
      sourcePath: "/tmp/state/identity/device-auth.json",
      sourcePresent: false,
      hasLegacy: false,
    },
    deviceIdentity: {
      sources: [
        {
          identityKey: "primary",
          sourcePath: "/tmp/state/identity/device.json",
          claimPath: "/tmp/state/identity/device.json.doctor-importing",
          nativeClaimPath: "/tmp/state/identity/device.json.native-importing",
          hasLegacy: false,
          hasInvalidCanonical: false,
        },
      ],
      hasLegacy: false,
      hasInvalidCanonical: false,
    },
    mcpOauth: {
      sourceDir: "/tmp/state/mcp-oauth",
      sourcePaths: [],
      hasLegacy: false,
    },
    execApprovals: {
      sourcePath: "/tmp/state/exec-approvals.json",
      hasLegacy: false,
      preview: "",
    },
    sessions: {
      targetDir: "/tmp/state/agents/main/sessions",
      targetStorePath: "/tmp/state/agents/main/sessions/sessions.json",
      hasLegacy: params?.hasLegacySessions ?? false,
      legacyKeys: [],
      preserveAmbiguousKeys: false,
      preserveForeignMainAliases: false,
      targetStoreAliases: {
        hasDistinctAliases: false,
        hasFinalSymlink: false,
        hasUnresolvedIdentity: false,
      },
    },
    agentDir: {
      sources: [{ legacyDir: "/tmp/state/agent", standalone: false, boundaryRoot: "/tmp/state" }],
      targetDir: "/tmp/state/agents/main/agent",
      hasLegacy: false,
    },
    pluginInstallIndex: {
      sourcePath: "/tmp/state/plugins/installs.json",
      hasLegacy: false,
    },
    debugProxyCaptureSidecar: {
      sourcePath: "/tmp/state/debug-proxy/capture.sqlite",
      blobDir: "/tmp/state/debug-proxy/blobs",
      hasLegacy: false,
    },
    stateSchema: {
      hasLegacy: false,
      preview: [],
    },
    sharedAuthStore: {
      sourcePath: "/tmp/state/agents/main/agent/openclaw-agent.sqlite",
      hasLegacy: false,
    },
    worktrees: { hasLegacy: false, legacyIds: [], pathRewrites: [] },
    configHealth: {
      sourcePath: "/tmp/state/logs/config-health.json",
      hasLegacy: false,
    },
    tuiLastSessions: {
      sourcePath: "/tmp/state/tui/last-session.json",
      hasLegacy: false,
    },
    auditLogs: {
      sources: [],
      hasLegacy: false,
    },
    managedOutgoingImages: {
      sourceDir: "/tmp/state/media/outgoing/records",
      hasLegacy: false,
    },
    apns: {
      sourcePath: "/tmp/state/push/apns-registrations.json",
      hasLegacy: false,
    },
    workspace: {
      sources: [],
      hasLegacy: false,
    },
    webPush: {
      subscriptionsPath: "/tmp/state/push/web-push-subscriptions.json",
      vapidKeysPath: "/tmp/state/push/vapid-keys.json",
      hasLegacy: false,
    },
    nodeHost: {
      sourcePath: "/tmp/state/node.json",
      hasLegacy: false,
    },
    rescuePending: {
      sourcePaths: ["/tmp/state/crestodian/rescue-pending", "/tmp/state/openclaw/rescue-pending"],
      hasLegacy: false,
    },
    channelPairing: {
      sourceDir: "/tmp/oauth",
      files: [],
      knownChannelIds: [],
      defaultAccountIds: {},
      accountIds: {},
      accountDiscoveryDeferred: false,
      hasLegacy: false,
    },
    warnings: [],
    notices: [],
    preview: params?.preview ?? [],
  };
}

const detectLegacyStateMigrations = vi
  .fn()
  .mockResolvedValue(createLegacyStateMigrationDetectionResult());

const runLegacyStateMigrations = vi.fn().mockResolvedValue({
  changes: [],
  warnings: [],
  stepReceipts: [],
});

vi.mock("@clack/prompts", () => ({
  confirm,
  intro: vi.fn(),
  note,
  outro: vi.fn(),
  select,
}));

vi.mock("../skills/discovery/status.js", () => ({
  buildWorkspaceSkillStatus: () => ({ skills: [] }),
}));

vi.mock("../plugins/loader.js", () => ({
  isPluginRegistryLoadInFlight: () => false,
  loadOpenClawPlugins: () => createEmptyPluginRegistry(),
  loadPluginRegistryHandle: () => createEmptyPluginRegistry(),
  resolveCompatibleRuntimePluginRegistry: () => null,
  resolveRuntimePluginRegistry: () => null,
}));

vi.mock("../config/config.js", async () => {
  const actual = await vi.importActual<typeof import("../config/config.js")>("../config/config.js");
  return {
    ...actual,
    CONFIG_PATH: "/tmp/openclaw.json",
    createConfigIO,
    readConfigFileSnapshot,
    transformConfigFile,
    migrateLegacyConfig,
  };
});

vi.mock("../config/io.js", async () => {
  const actual = await vi.importActual<typeof import("../config/io.js")>("../config/io.js");
  return {
    ...actual,
    createConfigIO,
    readConfigFileSnapshot,
  };
});

vi.mock("../daemon/legacy.js", () => ({
  findLegacyGatewayServices,
  uninstallLegacyGatewayServices,
}));

vi.mock("../daemon/inspect.js", () => ({
  findExtraGatewayServices,
  findSystemGatewayServices,
  renderGatewayServiceCleanupHints,
}));

// mock-isolation: The service audit reads host unit files; only its pure report decision stays real.
vi.mock("../daemon/service-audit.js", async (importOriginal) => ({
  reportableDefinitionError: (await importOriginal<typeof import("../daemon/service-audit.js")>())
    .reportableDefinitionError,
  auditGatewayServiceConfig,
  needsNodeRuntimeMigration: vi.fn(() => false),
  readEmbeddedGatewayToken: readEmbeddedGatewayTokenForTest,
  SERVICE_AUDIT_CODES: testServiceAuditCodes,
}));

vi.mock("../daemon/program-args.js", () => ({
  resolveGatewayProgramArguments,
}));

vi.mock("./daemon-install-helpers.js", () => ({
  buildGatewayInstallPlan,
  gatewayInstallErrorHint: vi.fn(() => "hint"),
}));

vi.mock("./doctor-gateway-auth-token.js", () => ({
  resolveGatewayAuthTokenForService,
}));

vi.mock("../gateway/call.js", async () => {
  const actual = await vi.importActual<typeof import("../gateway/call.js")>("../gateway/call.js");
  return {
    ...actual,
    callGateway,
  };
});

vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/exec.js")>()),
  runExec,
  runCommandWithTimeout,
}));

vi.mock("openclaw/plugin-sdk/provider-auth", () => ({
  isNonSecretApiKeyMarker: () => false,
}));

vi.mock("openclaw/plugin-sdk/provider-model-shared", () => ({
  DEFAULT_CONTEXT_TOKENS: 32768,
  normalizeProviderId: (value: string) => normalizeLowercaseStringOrEmpty(value),
}));

vi.mock("openclaw/plugin-sdk/provider-stream-shared", () => ({
  createMoonshotThinkingWrapper: () => undefined,
  resolveMoonshotThinkingType: () => undefined,
  streamWithPayloadPatch: () => undefined,
}));

vi.mock("openclaw/plugin-sdk/runtime-env", () => ({
  createSubsystemLogger: () => ({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  }),
}));

vi.mock("../infra/openclaw-root.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/openclaw-root.js")>();
  return {
    ...actual,
    resolveOpenClawPackageRoot,
  };
});

vi.mock("../cli/update-cli/update-command.js", () => ({
  updateCommand,
}));

vi.mock("../flows/doctor-health-contributions.js", () => ({
  runDoctorHealthContributions,
}));

vi.mock("../flows/doctor-core-checks.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flows/doctor-core-checks.runtime.js")>()),
  collectProviderCatalogProjectionFindings: vi.fn().mockResolvedValue([]),
}));

vi.mock("../flows/doctor-tool-schema-runtime.js", () => ({
  collectRuntimeToolSchemaFindings: vi.fn().mockResolvedValue([]),
}));

// Physical-store inspection has its own suites; these fixtures exercise command/config routing.
vi.mock("./doctor-database-engine.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-database-engine.js")>()),
  noteDatabaseEngines: vi.fn().mockResolvedValue([]),
}));

// mock-isolation: Doctor fixtures isolate host browser probes; the real browser owner has its production-path permission proof.
vi.mock("./doctor-browser.js", () => ({
  collectBrowserReadinessFindings: vi.fn().mockResolvedValue([]),
}));

vi.mock("./doctor-memory-recall.js", () => ({
  maybeRepairMemoryRecallHealth,
  noteMemoryRecallHealth,
}));

vi.mock("./doctor-memory-search.js", () => ({
  noteMemorySearchHealth,
}));

// mock-isolation: Isolate config repair discovery; recovery inventory remains real.
vi.mock("../plugins/doctor-contract-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DoctorContractRegistry>();
  return {
    ...actual,
    withDeferredPluginDoctorMigrations: (_pluginIds: readonly string[], run: () => unknown) =>
      run(),
    collectDoctorConfigRepairPluginIds: () => [],
    readPluginDoctorContracts: async (
      params: Parameters<typeof actual.readPluginDoctorContracts>[0],
    ) =>
      params.surface === "configRepair"
        ? createPluginDoctorConfigContractsFixture({
            legacyConfigRules: listPluginDoctorLegacyConfigRules,
          })
        : actual.readPluginDoctorContracts(params),
  };
});

vi.mock("../channels/plugins/doctor-contract-api.js", () => ({
  loadBundledChannelDoctorContractApi: vi.fn(() => undefined),
}));

vi.mock("../channels/plugins/bootstrap-registry.js", () => ({
  getBootstrapChannelPlugin: vi.fn(() => undefined),
}));

vi.mock("../agents/auth-profiles.js", async () => {
  const actual = await vi.importActual<typeof import("../agents/auth-profiles.js")>(
    "../agents/auth-profiles.js",
  );
  return {
    ...actual,
    ensureAuthProfileStore,
  };
});

vi.mock("../agents/auth-profiles/store-runtime.js", async () => {
  const actual = await vi.importActual<typeof import("../agents/auth-profiles/store-runtime.js")>(
    "../agents/auth-profiles/store-runtime.js",
  );
  return {
    ...actual,
    ensureAuthProfileStore,
    ensureAuthProfileStoreWithoutExternalProfiles: ensureAuthProfileStore,
  };
});

vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({
    label: "LaunchAgent",
    loadedText: "loaded",
    notLoadedText: "not loaded",
    install: serviceInstall,
    uninstall: serviceUninstall,
    stop: serviceStop,
    restart: serviceRestart,
    isLoaded: serviceIsLoaded,
    readCommand: serviceReadCommand,
    readRuntime: vi.fn().mockResolvedValue({ status: "running" }),
  }),
}));

vi.mock("../pairing/pairing-store.js", () => ({
  readChannelAllowFromStore: vi.fn().mockResolvedValue([]),
  upsertChannelPairingRequest: vi.fn().mockResolvedValue({ code: "000000", created: false }),
}));

vi.mock("../runtime.js", async () => {
  const actual = await vi.importActual<typeof import("../runtime.js")>("../runtime.js");
  return {
    ...actual,
    defaultRuntime: {
      log: () => {},
      error: () => {},
      exit: () => {
        throw new Error("exit");
      },
    },
  };
});

vi.mock("../utils.js", async () => {
  const actual = await vi.importActual<typeof import("../utils.js")>("../utils.js");
  return {
    ...actual,
    resolveUserPath: (value: string) => value,
    sleep: vi.fn(),
  };
});

vi.mock("./health.js", () => ({
  healthCommand: vi.fn().mockResolvedValue(undefined),
  healthCommandNonExiting: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./onboard-helpers.js", () => ({
  applyWizardMetadata: (cfg: Record<string, unknown>) => cfg,
  DEFAULT_WORKSPACE: "/tmp",
  guardCancel: (value: unknown) => value,
  printWizardHeader: vi.fn(),
  randomToken: vi.fn(() => "test-gateway-token"),
}));

vi.mock("../infra/state-migrations.doctor.js", () => ({
  autoMigrateLegacyState,
  detectLegacyStateMigrations,
  prepareLegacyStateDatabaseSchema: vi.fn(async () => ({
    outcome: "skipped",
    changes: [],
    warnings: [],
  })),
  runLegacyStateMigrations,
}));

vi.mock("../infra/state-migrations.plugin-doctor.js", () => ({
  autoMigrateLegacyPluginDoctorState,
}));

vi.mock("../infra/state-migrations.state-dir.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/state-migrations.state-dir.js")>()),
  autoMigrateLegacyStateDir,
  resolvePendingLegacyStateDirMigrationPaths: vi.fn().mockReturnValue(null),
  prepareLegacyStateDirMigration: vi.fn(),
}));

vi.mock("../infra/state-migrations.config-machine-state.js", () => ({
  migrateLegacyConfigMachineState: vi.fn(() => ({ changes: [], warnings: [] })),
}));

vi.mock("../channels/plugins/lifecycle-startup.js", () => ({
  runChannelPluginStartupMaintenance,
}));

/** Configures the mocked doctor config snapshot with a partial snapshot override. */
export function mockDoctorConfigSnapshot(params: DoctorConfigSnapshotFixtureParams = {}): void {
  applyMockDoctorConfigSnapshot(readConfigFileSnapshot, params);
}

export const createDoctorRuntime = createDoctorRuntimeFixture;

/** Sets up temporary legacy state paths and mocked config for migration tests. */
export async function arrangeLegacyStateMigrationTest(): Promise<{
  doctorCommand: unknown;
  runtime: { log: MockFn; error: MockFn; exit: MockFn };
  detectLegacyStateMigrations: MockFn;
  runLegacyStateMigrations: MockFn;
}> {
  return arrangeLegacyStateMigrationFixture({
    confirm,
    createDetection: createLegacyStateMigrationDetectionResult,
    detectLegacyStateMigrations,
    mockDoctorConfigSnapshot,
    runLegacyStateMigrations,
  });
}

beforeEach(() => {
  confirm.mockReset().mockResolvedValue(true);
  select.mockReset().mockResolvedValue("node");
  note.mockClear();

  readConfigFileSnapshot.mockReset();
  transformConfigFile
    .mockReset()
    .mockImplementation(createDoctorConfigTransform(readConfigFileSnapshot));
  resolveOpenClawPackageRoot.mockReset().mockResolvedValue(null);
  updateCommand.mockReset().mockResolvedValue(undefined);
  listPluginDoctorLegacyConfigRules.mockReset().mockReturnValue([]);
  runDoctorHealthContributions.mockReset().mockImplementation(defaultRunDoctorHealthContributions);
  maybeRepairMemoryRecallHealth.mockReset().mockResolvedValue(undefined);
  noteMemorySearchHealth.mockReset().mockResolvedValue(undefined);
  noteMemoryRecallHealth.mockReset().mockResolvedValue(undefined);
  legacyReadConfigFileSnapshot.mockReset().mockResolvedValue(createLegacyConfigSnapshot());
  createConfigIO.mockReset().mockImplementation(() => ({
    configPath: "/tmp/openclaw.json",
    readConfigFileSnapshot: legacyReadConfigFileSnapshot,
  }));
  runExec.mockReset().mockResolvedValue({ stdout: "", stderr: "" });
  runCommandWithTimeout.mockReset().mockResolvedValue(createCommandWithTimeoutResult());
  ensureAuthProfileStore.mockReset().mockReturnValue({ version: 1, profiles: {} });
  migrateLegacyConfig.mockReset().mockImplementation((raw: unknown) => ({
    config: raw as Record<string, unknown>,
    changes: ["Moved routing.allowFrom → channels.whatsapp.allowFrom."],
  }));
  findLegacyGatewayServices.mockReset().mockResolvedValue([]);
  uninstallLegacyGatewayServices.mockReset().mockResolvedValue([]);
  findExtraGatewayServices.mockReset().mockResolvedValue({ services: [], errors: [] });
  renderGatewayServiceCleanupHints.mockReset().mockReturnValue(["cleanup"]);
  auditGatewayServiceConfig.mockReset().mockResolvedValue({ ok: true, issues: [] });
  buildGatewayInstallPlan.mockReset().mockResolvedValue({
    programArguments: ["node", "cli", "gateway", "--port", "18789"],
    workingDirectory: "/tmp",
    environment: {},
  });
  resolveGatewayAuthTokenForService.mockReset().mockResolvedValue({ token: undefined });
  resolveGatewayProgramArguments.mockReset().mockResolvedValue({
    programArguments: ["node", "cli", "gateway", "--port", "18789"],
  });
  serviceInstall.mockReset().mockResolvedValue(undefined);
  serviceIsLoaded.mockReset().mockResolvedValue(false);
  serviceStop.mockReset().mockResolvedValue(undefined);
  serviceRestart.mockReset().mockResolvedValue(undefined);
  serviceUninstall.mockReset().mockResolvedValue(undefined);
  serviceReadCommand.mockReset().mockResolvedValue(null);
  callGateway.mockReset().mockRejectedValue(new Error("gateway closed"));
  autoMigrateLegacyStateDir.mockReset().mockResolvedValue({
    migrated: false,
    skipped: false,
    changes: [],
    warnings: [],
  });
  autoMigrateLegacyState.mockReset().mockResolvedValue({ changes: [], warnings: [] });
  runChannelPluginStartupMaintenance.mockReset().mockResolvedValue(undefined);

  originalIsTTY = process.stdin.isTTY;
  setDoctorStdinTty(true);
  originalStateDir = process.env.OPENCLAW_STATE_DIR;
  originalUpdateInProgress = process.env.OPENCLAW_UPDATE_IN_PROGRESS;
  process.env.OPENCLAW_UPDATE_IN_PROGRESS = "1";
  tempStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-doctor-state-"));
  process.env.OPENCLAW_STATE_DIR = tempStateDir;
  fs.mkdirSync(path.join(tempStateDir, "agents", "main", "sessions"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(tempStateDir, "credentials"), { recursive: true });
});

afterEach(() => {
  setDoctorStdinTty(originalIsTTY);
  if (originalStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = originalStateDir;
  }
  if (originalUpdateInProgress === undefined) {
    delete process.env.OPENCLAW_UPDATE_IN_PROGRESS;
  } else {
    process.env.OPENCLAW_UPDATE_IN_PROGRESS = originalUpdateInProgress;
  }
  if (tempStateDir) {
    fs.rmSync(tempStateDir, { recursive: true, force: true });
    tempStateDir = undefined;
  }
});
