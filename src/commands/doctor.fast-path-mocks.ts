import { vi } from "vitest";

vi.mock("./doctor-completion.js", () => ({
  doctorShellCompletion: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-bootstrap-size.js", () => ({
  noteBootstrapFileSize: vi.fn().mockResolvedValue(undefined),
}));

// mock-isolation: Scenario fixtures own credential state and migration outcomes; isolate filesystem writes and provider login effects proved by their owner suites.
vi.mock("./doctor-auth-flat-profiles.js", () => ({
  maybeRepairLegacyAuthProfileStores: ({
    profileIdMap,
  }: {
    profileIdMap: Map<string, string>;
  }) => ({
    changes: [],
    warnings: [],
    findings: [],
    profileIdMap,
  }),
  collectOpenAICodexAuthProfileStoreIdMap: vi.fn(() => new Map()),
  maybeMigrateAuthProfileJsonStoresToSqlite: vi.fn().mockResolvedValue({
    detected: [],
    changes: [],
    migratedProfileIds: new Set<string>(),
    blockedProfileIds: new Set<string>(),
    findings: [],
    aliasFindings: [],
    warnings: [],
  }),
  maybeRepairOpenAICodexAuthConfig: vi.fn((cfg: unknown) => ({
    config: cfg,
    changes: [],
    warnings: [],
  })),
}));

// mock-isolation: Scenario fixtures own credential state and migration outcomes; isolate filesystem writes and provider login effects proved by their owner suites.
vi.mock("./doctor-auth-legacy-oauth.js", () => ({
  maybeRepairLegacyOAuthProfileIds: vi.fn(async (cfg: unknown) => ({
    config: cfg,
    findings: [],
    retiredProfileCleanupPlans: [],
  })),
}));

// mock-isolation: Fast-path fixtures isolate host browser probes and keep unrelated browser runtime outside this test graph.
vi.mock("./doctor-browser.js", () => ({
  collectBrowserReadinessFindings: vi.fn().mockResolvedValue([]),
}));

// mock-isolation: Fast-path Doctor fixtures isolate host Claude CLI executable and auth probes.
vi.mock("./doctor-claude-cli.js", () => ({
  collectClaudeCliHealthReport: vi.fn(() => undefined),
  noteClaudeCliHealth: vi.fn(),
}));

vi.mock("./doctor-command-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-command-owner.js")>()),
  noteCommandOwnerHealth: vi.fn(),
}));

vi.mock("./doctor-config-audit-scrub.js", () => ({
  maybeScrubConfigAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-usage-cost-cache.js", () => ({
  maybeRepairLegacyRuntimeFiles: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor/cron/index.js", () => ({
  maybeRepairLegacyCronStore: vi.fn().mockResolvedValue(undefined),
  noteLegacyWhatsAppCrontabHealthCheck: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor/cron/legacy-repair.js", () => ({
  collectCronCodexRuntimePolicyTargetsReadOnly: vi
    .fn()
    .mockResolvedValue({ targets: [], warnings: [] }),
  repairLegacyCronStoreWithoutPrompt: vi.fn().mockResolvedValue({ changes: [], warnings: [] }),
}));

// mock-isolation: Fast-path Doctor fixtures exclude device identity and pairing-store reads.
vi.mock("./doctor-device-pairing.js", () => ({
  collectDevicePairingHealthFindings: vi.fn().mockResolvedValue([]),
}));

vi.mock("./doctor-gateway-daemon-flow.js", () => ({
  maybeRepairGatewayDaemon: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-foreign-launchd-jobs.js", () => ({
  noteMacForeignLaunchdJobs: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-gateway-health.js", () => ({
  checkGatewayHealth: vi.fn().mockResolvedValue({ healthOk: false }),
  probeGatewayMemoryStatus: vi
    .fn()
    .mockResolvedValue({ checked: false, ready: false, skipped: false }),
}));

vi.mock("./doctor-memory-recall.js", () => ({
  maybeRepairMemoryRecallHealth: vi.fn().mockResolvedValue(undefined),
  noteMemoryRecallHealth: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-memory-search.js", () => ({
  noteMemorySearchHealth: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-plugin-manifests.js", () => ({
  maybeRepairLegacyPluginManifestContracts: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-plugin-registry.js", () => ({
  maybeRepairPluginRegistryState: vi.fn(async ({ config }: { config: unknown }) => ({ config })),
  maybeRepairStaleManagedNpmBundledPlugins: vi.fn(() => null),
}));

vi.mock("./doctor-platform-notes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-platform-notes.js")>()),
  noteStartupOptimizationHints: vi.fn(),
  noteMacGatewayPlatformWarnings: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-sandbox.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-sandbox.js")>()),
  maybeRepairSandboxImages: vi.fn(async () => []),
  noteCodexBwrapNamespaceWarnings: vi.fn(),
  maybeRepairSandboxRegistryFiles: vi.fn().mockResolvedValue(undefined),
  noteSandboxScopeWarnings: vi.fn(),
}));

vi.mock("./doctor-security.js", () => ({
  noteSecurityWarnings: vi.fn().mockResolvedValue([]),
}));

vi.mock("./doctor-install-policy.js", () => ({
  noteInstallPolicyHealth: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-session-transcripts.js", () => ({
  noteSessionTranscriptHealth: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-session-snapshots.js", () => ({
  noteSessionSnapshotHealth: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-skills.js", () => ({
  maybeRepairSkillReadiness: vi.fn(async ({ cfg }: { cfg: unknown }) => cfg),
}));

vi.mock("./doctor-state-integrity.js", () => ({
  noteStateIntegrity: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-workspace.js")>()),
  collectWorkspaceBackupTip: vi.fn(() => null),
}));

vi.mock("./doctor-ui.js", () => ({
  maybeRepairUiProtocolFreshness: vi.fn().mockResolvedValue(undefined),
}));

// mock-isolation: Fast-path Doctor fixtures exclude host process enumeration.
vi.mock("./doctor-whatsapp-responsiveness.js", () => ({
  collectWhatsappResponsivenessHealthFindings: vi.fn().mockReturnValue([]),
}));

vi.mock("./doctor-workspace-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-workspace-status.js")>()),
  collectWorkspaceStatusHealthFindings: vi.fn().mockReturnValue([]),
}));

vi.mock("../flows/doctor-startup-channel-maintenance.js", () => ({
  maybeRunDoctorStartupChannelMaintenance: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./doctor-heartbeat-cadence-migration.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-heartbeat-cadence-migration.js")>()),
  collectHeartbeatCadenceMigrationFindings: vi.fn().mockResolvedValue([]),
}));

vi.mock("./doctor-heartbeat-retirement.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./doctor-heartbeat-retirement.js")>()),
  maybeMigrateHeartbeatCadenceToCron: vi.fn().mockResolvedValue({ changes: [], warnings: [] }),
}));

vi.mock("./doctor-heartbeat-scratch-migration.js", () => ({
  collectHeartbeatScratchMigrationFindings: vi.fn().mockResolvedValue([]),
  maybeMigrateHeartbeatFilesToScratch: vi.fn().mockResolvedValue({ changes: [], warnings: [] }),
}));

vi.mock("./doctor-heartbeat-task-migration.js", () => ({
  collectHeartbeatTaskMigrationFindings: vi.fn().mockResolvedValue([]),
  maybeMigrateHeartbeatTasksToCron: vi.fn().mockResolvedValue({ changes: [], warnings: [] }),
}));

vi.mock("../plugins/provider-openai-chatgpt-oauth-tls.js", () => ({
  noteOpenAIOAuthTlsPrerequisites: vi.fn().mockResolvedValue(undefined),
}));
