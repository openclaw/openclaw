import fs, { writeSync } from "node:fs";
import { intro as clackIntro, outro as clackOutro } from "@clack/prompts";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { stylePromptTitle } from "../../packages/terminal-core/src/prompt-style.js";
import { exitCliAfterOutput, watchCliExitAfterOutput } from "../cli/one-shot-exit.js";
import { getPendingCliDisposers } from "../cli/runtime-cleanup.js";
import { measureGatewayBootstrapStep } from "../cli/startup-trace.js";
import type { DoctorDatabasePreflight } from "../commands/doctor-database-preflight.js";
import type {
  DoctorMaintenancePending,
  DoctorMaintenancePendingCheck,
} from "../commands/doctor-maintenance-pending.js";
import type { DoctorOptions, DoctorPrompter } from "../commands/doctor-prompter.js";
import { resolveDoctorRepairMode } from "../commands/doctor-repair-mode.js";
import { isDefaultInstallIdentity, resolveIsNixMode, resolveStateDir } from "../config/paths.js";
import {
  formatDoctorProgressPhase,
  writeDoctorProgress,
  type DoctorProgressMeasure,
} from "../infra/doctor-progress.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { MigrationMessages } from "../infra/state-migrations.types.js";
import type { UpdatePostInstallDoctorResult } from "../infra/update-doctor-result.js";
import { createUpdateFailureFact } from "../infra/update-failure-facts.js";
import { resolveCommandProcessSignal, withCommandProcessScope } from "../process/exec-spawn.js";
import { createNonExitingRuntime, defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import type { DoctorHealthFlowContext } from "./doctor-health-contribution-types.js";
import { showDoctorHealthSummary } from "./doctor-health-contribution.js";

export const showDoctorIntro = (message: string) =>
  clackIntro(stylePromptTitle(message) ?? message);
export const showDoctorOutro = (message: string) =>
  clackOutro(stylePromptTitle(message) ?? message);

export function showDoctorComplete(params: { watchExit: boolean }): void {
  showDoctorOutro("Doctor complete.");
  if (params.watchExit) {
    watchCliExitAfterOutput(() => {
      writeSync(
        2,
        `Doctor finished but the process is still alive: ${JSON.stringify({
          activeResources: [...new Set(process.getActiveResourcesInfo())].toSorted(),
          unsettledDisposers: getPendingCliDisposers(),
        })}\n`,
      );
    });
  }
}

export async function withDoctorProgress<T>(
  label: string,
  run: () => T | Promise<T>,
  enabled: boolean,
): Promise<T> {
  if (!enabled) {
    return await run();
  }
  const started = performance.now();
  writeDoctorProgress(label, "");
  const timer = setInterval(() => {
    writeDoctorProgress(label, ` (${Math.floor((performance.now() - started) / 1000)}s elapsed)`);
  }, 10_000);
  timer.unref();
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

export function createDoctorProgressMeasure(options: DoctorOptions): DoctorProgressMeasure {
  return (name, run) =>
    withDoctorProgress(
      formatDoctorProgressPhase(name),
      () => measureGatewayBootstrapStep(name, run),
      options.json !== true,
    );
}

export function exitDoctorHealthFlow(runtime: RuntimeEnv, code: number): void {
  if (runtime === defaultRuntime) {
    exitCliAfterOutput(runtime, code);
  }
  runtime.exit(code);
}

function stateDirectoryExistsAtDoctorStart(): boolean {
  try {
    return fs.statSync(resolveStateDir()).isDirectory();
  } catch {
    return false;
  }
}

function readDoctorStartup<T>(
  phase: string,
  read: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  return withCommandProcessScope(async () => {
    const signal = resolveCommandProcessSignal();
    return raceWithTimeout(
      () => read(signal),
      60_000,
      () => {
        throw new Error(
          `Doctor startup timed out after 60000ms (${phase}). Retry with OPENCLAW_DEBUG=1 openclaw doctor --lint; if it still stalls, capture a Node diagnostic report before retrying repairs.`,
        );
      },
      { signal },
    );
  }, getAsyncWorkSignal());
}

export async function prepareDoctorHealthFlow(
  runtime: RuntimeEnv | undefined,
  options: DoctorOptions,
  showIntro: (message: string) => void,
) {
  const effectiveRuntime = runtime ?? (await import("../runtime.js")).defaultRuntime;
  const repairRuntime: RuntimeEnv = {
    ...effectiveRuntime,
    exit: createNonExitingRuntime().exit,
  };
  const stateDirExistedAtStart = stateDirectoryExistsAtDoctorStart();
  showIntro("OpenClaw doctor");
  const root = await readDoctorStartup("package root", async (signal) => {
    const { resolveOpenClawPackageRoot } = await import("../infra/openclaw-root.js");
    return resolveOpenClawPackageRoot({
      moduleUrl: import.meta.url,
      argv1: process.argv[1],
      cwd: process.cwd(),
      signal,
    });
  });
  if (
    options.externallyManaged !== true &&
    resolveIsNixMode() &&
    (options.repair === true || options.yes === true || options.generateGatewayToken === true)
  ) {
    const { assertConfigWriteAllowedInCurrentMode } =
      await import("../config/config-write-guard.js");
    assertConfigWriteAllowedInCurrentMode();
  }
  if (!resolveDoctorRepairMode(options).updateInProgress) {
    const config = await readDoctorStartup("source config", async () => {
      const { readSourceConfigBestEffort } = await import("../config/io.runtime.js");
      return readSourceConfigBestEffort();
    });
    const prerequisite = await readDoctorStartup("Tailscale prerequisite", async () => {
      const { inspectDoctorTailscalePrerequisite } =
        await import("../commands/doctor-tailscale.js");
      return inspectDoctorTailscalePrerequisite(config);
    });
    if (prerequisite) {
      const { note } = await import("../../packages/terminal-core/src/note.js");
      note(prerequisite, "Gateway startup prerequisite");
    }
  }
  return { effectiveRuntime, repairRuntime, stateDirExistedAtStart, root };
}

export async function prepareDoctorInteractiveMaintenance(params: {
  runtime: RuntimeEnv;
  options: DoctorOptions;
  databasePreflight: DoctorDatabasePreflight | undefined;
  root: string | null;
  outro: (message: string) => void;
}): Promise<"handled" | "accepted" | { diagnosticExitCode: number }> {
  const { createDoctorPrompter } = await import("../commands/doctor-prompter.js");
  const { prepareDoctorDatabasePreflight } =
    await import("../commands/doctor-database-preflight.js");
  const prompter = createDoctorPrompter({ runtime: params.runtime, options: params.options });
  if (!params.databasePreflight) {
    await prepareDoctorDatabasePreflight({ scope: "state" });
  }
  const { maybeOfferUpdateBeforeDoctor } = await import("../commands/doctor-update.js");
  const offeredUpdate = await maybeOfferUpdateBeforeDoctor({
    options: params.options,
    root: params.root,
    confirm: (p) => prompter.confirm(p),
    outro: params.outro,
  });
  if (offeredUpdate) {
    return "handled";
  }
  if (!params.databasePreflight) {
    await prepareDoctorDatabasePreflight();
  }
  if (process.platform === "darwin" && isDefaultInstallIdentity()) {
    const [{ readSourceConfigBestEffort }, { noteMacGatewayPlatformWarnings }] = await Promise.all([
      import("../config/io.runtime.js"),
      import("../commands/doctor-platform-notes.js"),
    ]);
    await noteMacGatewayPlatformWarnings(await readSourceConfigBestEffort(), prompter);
  }
  const accepted = await prompter.confirmRuntimeRepair({
    message:
      "Pause the managed Gateway while you review repairs? Doctor restores its prior service state when finished.",
    initialValue: true,
    requiresInteractiveConfirmation: true,
  });
  if (accepted) {
    return "accepted";
  }
  params.runtime.log("Doctor repairs skipped. Continuing read-only diagnosis.");
  const { runDoctorLintCli } = await import("../commands/doctor-lint.js");
  return {
    diagnosticExitCode: await runDoctorLintCli(params.runtime, {
      allowExec: params.options.allowExec,
      deep: params.options.deep,
    }),
  };
}

export function isDoctorRepairRefused(ctx: DoctorHealthFlowContext): boolean {
  return Boolean(ctx.configWriteRefusal) || ctx.postInstallDoctorResult?.status === "error";
}

export function showDoctorRepairRefusal(
  ctx: DoctorHealthFlowContext,
): UpdatePostInstallDoctorResult | undefined {
  if (!isDoctorRepairRefused(ctx)) {
    return undefined;
  }
  if (!ctx.configWriteRefusal) {
    showDoctorHealthSummary(ctx);
    showDoctorOutro("Doctor blocked; required repairs remain incomplete.");
    return ctx.postInstallDoctorResult;
  }
  showDoctorHealthSummary(ctx);
  showDoctorOutro(
    ctx.configResultWriteCommitted === true
      ? "Doctor finished, but some config fixes were not applied."
      : "Doctor finished, but config fixes were not applied.",
  );
  return {
    status: "error",
    failureFacts: [
      createUpdateFailureFact({
        check: "config-write",
        code: ctx.configWriteRefusal,
        message: "Doctor config fixes were not applied.",
      }),
    ],
  };
}

export async function prepareDoctorMaintenanceArchives(
  databasePreflight: DoctorDatabasePreflight | undefined,
  runtime: RuntimeEnv,
  preflightOptions: { preserveSourceArtifacts?: true } = {},
): Promise<DoctorDatabasePreflight["agentDatabaseMigrationDiscovery"]> {
  const signal = resolveCommandProcessSignal(getAsyncWorkSignal());
  let discovery: DoctorDatabasePreflight["agentDatabaseMigrationDiscovery"];
  try {
    const { prepareDoctorDatabasePreflight } =
      await import("../commands/doctor-database-preflight.js");
    discovery = (databasePreflight ?? (await prepareDoctorDatabasePreflight(preflightOptions)))
      .agentDatabaseMigrationDiscovery;
    if (discovery) {
      const { prepareCanonicalTranscriptArchiveMigrations } =
        await import("../infra/state-migrations.transcript-directives-archives.js");
      await prepareCanonicalTranscriptArchiveMigrations(discovery);
    }
  } catch (error) {
    runtime.log(`Archive verification preparation deferred: ${String(error)}`);
  }
  signal?.throwIfAborted();
  return discovery;
}

export function checkDoctorStateSchemaPending(
  schemas: DoctorDatabasePreflight,
): DoctorMaintenancePending {
  return schemas.pendingMigrations?.some((entry) => entry.kind === "state") ? "work" : "none";
}

export async function traceDoctorConfigFlowPending(
  trace: (step: string, check?: DoctorMaintenancePendingCheck) => Promise<boolean> | undefined,
  options: DoctorOptions,
  schemas: DoctorDatabasePreflight,
): Promise<void> {
  const { traceConfigFlowPendingInputs } =
    await import("../commands/doctor-config-flow-pending.js");
  await traceConfigFlowPendingInputs(trace, {
    env: process.env,
    integrityCheck: options.integrityCheck,
    agentDatabaseMigrationDiscovery: schemas.agentDatabaseMigrationDiscovery,
  });
}

export async function prepareDoctorStateSchema(
  schemas: DoctorDatabasePreflight,
  shouldRepair: boolean,
  integrityCheck?: "quick" | "full",
) {
  if (!shouldRepair || checkDoctorStateSchemaPending(schemas) === "none") {
    return undefined;
  }
  const { prepareLegacyStateDatabaseSchema } = await import("../infra/state-migrations.doctor.js");
  const { throwIfDoctorStateMigrationRefused } =
    await import("../infra/state-migrations.messages.js");
  const receipt = await prepareLegacyStateDatabaseSchema(process.env, integrityCheck);
  throwIfDoctorStateMigrationRefused([receipt]);
  return receipt;
}

export async function checkDoctorStateDatabaseRepairPending(
  integrityCheck: "quick" | "full" | undefined,
): Promise<DoctorMaintenancePending> {
  const { checkOpenClawStateDatabaseRepairPending } =
    await import("../state/openclaw-state-db-repair-pending.js");
  return checkOpenClawStateDatabaseRepairPending({ env: process.env, integrityCheck });
}

export async function repairDoctorStateDatabase(
  runtime: RuntimeEnv,
  integrityCheck: "quick" | "full" | undefined,
  onMigration?: (result: MigrationMessages) => void,
) {
  const {
    repairOpenClawStateDatabaseIndexesForDoctor,
    repairOpenClawStateDatabaseReadabilityForDoctor,
  } = await import("../state/openclaw-state-db.js");
  let repairedState = false;
  for (const repair of [
    repairOpenClawStateDatabaseIndexesForDoctor,
    repairOpenClawStateDatabaseReadabilityForDoctor,
  ]) {
    const result = await repair({ env: process.env, integrityCheck });
    onMigration?.(result);
    repairedState ||= result.changes.length > 0;
    if (result.warnings.length > 0) {
      throw new Error(result.warnings.join("\n"));
    }
    for (const change of result.changes) {
      runtime.log(change);
    }
  }
  return repairedState;
}

export async function checkDoctorRuntimeChecksPending(
  preflight: DoctorDatabasePreflight,
  root: string | null,
  prompter: Pick<DoctorPrompter, "repairMode">,
): Promise<DoctorMaintenancePending> {
  const [{ getOpenClawDatabaseMaintenanceScope }, { hasUpdateDoctorMigrationCapture }] =
    await Promise.all([
      import("../state/openclaw-state-maintenance-context.js"),
      import("../infra/update-doctor-migration-context.js"),
    ]);
  if (
    getOpenClawDatabaseMaintenanceScope()?.ownsSchemaMaintenance &&
    hasUpdateDoctorMigrationCapture()
  ) {
    return "undecidable";
  }
  const [
    { checkDoctorAgentDeletionJournalPending },
    { checkUiProtocolFreshnessPending },
    { checkBunCliLauncherPending },
    { hasPublishedPnpmLauncherRepairWork },
  ] = await Promise.all([
    import("../commands/doctor-agent-deletion-journal.js"),
    import("../commands/doctor-ui.js"),
    import("../commands/doctor-bun-cli-launcher.js"),
    import("../infra/update-launcher-repair.js"),
  ]);
  const answers = new Set<DoctorMaintenancePending>([
    checkDoctorAgentDeletionJournalPending({ preflight, env: process.env }),
    await checkUiProtocolFreshnessPending(prompter.repairMode),
    checkBunCliLauncherPending({ root, prompter }),
    root && (await hasPublishedPnpmLauncherRepairWork({ root })) ? "work" : "none",
  ]);
  return answers.has("work") ? "work" : answers.has("undecidable") ? "undecidable" : "none";
}

export async function prepareDoctorRuntimeChecks(
  preflight: DoctorDatabasePreflight,
  root: string | null,
  runtime: RuntimeEnv,
  prompter: DoctorPrompter,
  options: DoctorOptions,
  onDeletionJournal?: (result: MigrationMessages) => void,
) {
  const measure: DoctorProgressMeasure = (label, run) =>
    withDoctorProgress(formatDoctorProgressPhase(label), run, options.json !== true);
  const { getOpenClawDatabaseMaintenanceScope } =
    await import("../state/openclaw-state-maintenance-context.js");
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (maintenance?.ownsSchemaMaintenance) {
    const { hasUpdateDoctorMigrationCapture } =
      await import("../infra/update-doctor-migration-context.js");
    const { resolveOpenClawStateSqlitePath } = await import("../state/openclaw-state-db.paths.js");
    if (hasUpdateDoctorMigrationCapture() && fs.existsSync(resolveOpenClawStateSqlitePath())) {
      const { openOpenClawStateDatabaseForDoctor } = await import("../state/openclaw-state-db.js");
      await openOpenClawStateDatabaseForDoctor();
      maintenance.assertAdmission();
    }
  }
  const deletionJournal = await repairDoctorDeletionJournal({
    preflight,
    runtime,
    shouldRepair: prompter.shouldRepair,
    options,
    deferUnverifiedOwnership: true,
    onDeletionJournal,
  });
  const schemas = deletionJournal.schemas;
  const { checkDoctorSqliteNoCowPending, inspectDoctorSqliteNoCow } =
    await import("../commands/doctor-sqlite-nocow.js");
  const { resolveOpenClawStateSqlitePath } = await import("../state/openclaw-state-db.paths.js");
  const nocow = inspectDoctorSqliteNoCow([
    resolveOpenClawStateSqlitePath(),
    ...(schemas.agentDatabaseMigrationDiscovery?.discovery.targets.map((target) => target.path) ??
      []),
  ]);
  for (const message of nocow.notes) {
    runtime.log(message);
  }
  const { maybeRepairUiProtocolFreshness } = await import("../commands/doctor-ui.js");
  const { noteSourceInstallIssues } = await import("../commands/doctor-install.js");
  const { noteBunCliLauncherIssues } = await import("../commands/doctor-bun-cli-launcher.js");
  const { noteStalePluginRuntimeSymlinks } =
    await import("../commands/doctor/shared/plugin-runtime-symlinks.js");
  const { noteStartupOptimizationHints } = await import("../commands/doctor-platform-notes.js");
  await measure("UI protocol", () => maybeRepairUiProtocolFreshness(runtime, prompter));
  await measure("Source install", () => noteSourceInstallIssues(root));
  let restartNotice: string | undefined;
  await measure("CLI launcher", async () => {
    await noteBunCliLauncherIssues({ root, prompter });
    if (root) {
      const { repairPublishedPnpmLaunchers } = await import("../infra/update-launcher-repair.js");
      const { repaired, failed } = await repairPublishedPnpmLaunchers({ root });
      for (const repair of repaired) {
        runtime.log(
          `Repaired the openclaw launcher ${repair.file}: it still pointed at the removed update stage ${repair.stage}.`,
        );
      }
      for (const { file, error } of failed) {
        runtime.log(
          `The openclaw launcher ${file} still points at a removed update stage and could not be repaired (${formatErrorMessage(error)}). Recreate it with \`pnpm add -g --allow-build=openclaw openclaw@<installed-version>\` as the account that owns the pnpm install.`,
        );
      }
      if (repaired.length > 0 && isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS)) {
        const { resolveShippedRestartNotice } =
          await import("../cli/update-cli/update-refused-restart-recovery.js");
        restartNotice = await resolveShippedRestartNotice({
          root,
          diagnose: (message) => runtime.error(message),
        });
      }
    }
  });
  await measure("Plugin runtime links", () => noteStalePluginRuntimeSymlinks(root));
  noteStartupOptimizationHints();
  return {
    schemas,
    nocow: { paths: nocow.paths, pending: checkDoctorSqliteNoCowPending(nocow) },
    warnings: restartNotice
      ? [...deletionJournal.warnings, restartNotice]
      : deletionJournal.warnings,
    deletionJournalDeferred: deletionJournal.deferred,
  };
}

export async function retryDeferredDoctorDeletionJournal(
  deferred: {
    schemas: DoctorDatabasePreflight;
    nocow: { paths: string[]; pending: DoctorMaintenancePending };
  },
  preflightOptions: { preserveSourceArtifacts?: true },
  runtime: RuntimeEnv,
  options: DoctorOptions,
  onDeletionJournal?: (result: MigrationMessages) => void,
) {
  const { prepareDoctorDatabasePreflight } =
    await import("../commands/doctor-database-preflight.js");
  const preflight = await withDoctorProgress(
    formatDoctorProgressPhase("Database preflight"),
    () => prepareDoctorDatabasePreflight(preflightOptions),
    options.json !== true,
  );
  const retried = await repairDoctorDeletionJournal({
    preflight,
    runtime,
    shouldRepair: true,
    options,
    onDeletionJournal,
  });
  const { checkDoctorSqliteNoCowPending, inspectDoctorSqliteNoCow } =
    await import("../commands/doctor-sqlite-nocow.js");
  const inspected = new Set(
    deferred.schemas.agentDatabaseMigrationDiscovery?.discovery.targets.map(({ path }) => path),
  );
  const added = inspectDoctorSqliteNoCow(
    (retried.schemas.agentDatabaseMigrationDiscovery?.discovery.targets ?? [])
      .map(({ path }) => path)
      .filter((pathname) => !inspected.has(pathname)),
  );
  for (const message of added.notes) {
    runtime.log(message);
  }
  const addedPending = checkDoctorSqliteNoCowPending(added);
  return {
    ...retried,
    nocow: {
      paths: [...deferred.nocow.paths, ...added.paths],
      pending:
        addedPending === "work" || deferred.nocow.pending === "none"
          ? addedPending
          : deferred.nocow.pending,
    },
  };
}

async function repairDoctorDeletionJournal(params: {
  preflight: DoctorDatabasePreflight;
  runtime: RuntimeEnv;
  shouldRepair: boolean;
  options: DoctorOptions;
  deferUnverifiedOwnership?: boolean;
  onDeletionJournal?: (result: MigrationMessages) => void;
}): Promise<{ schemas: DoctorDatabasePreflight; warnings: string[]; deferred: boolean }> {
  const measure: DoctorProgressMeasure = (label, run) =>
    withDoctorProgress(formatDoctorProgressPhase(label), run, params.options.json !== true);
  const { repairDoctorAgentDeletionJournal } =
    await import("../commands/doctor-agent-deletion-journal.js");
  const deletionJournal = await measure("Agent deletion journal", () =>
    repairDoctorAgentDeletionJournal({
      preflight: params.preflight,
      shouldRepair: params.shouldRepair,
      env: process.env,
    }),
  );
  if (
    params.deferUnverifiedOwnership &&
    params.shouldRepair &&
    deletionJournal.ownershipUnverified
  ) {
    return { schemas: params.preflight, warnings: [], deferred: true };
  }
  params.onDeletionJournal?.(deletionJournal);
  for (const message of [...deletionJournal.changes, ...deletionJournal.warnings]) {
    params.runtime.log(message);
  }
  const schemas =
    deletionJournal.changes.length > 0
      ? await measure("Database preflight", async () =>
          (
            await import("../commands/doctor-database-preflight.js")
          ).prepareDoctorDatabasePreflight(),
        )
      : params.preflight;
  return { schemas, warnings: deletionJournal.warnings, deferred: false };
}
