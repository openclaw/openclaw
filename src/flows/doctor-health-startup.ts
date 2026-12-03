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
import { formatDoctorProgressPhase, type DoctorProgressMeasure } from "../infra/doctor-progress.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { formatErrorMessage } from "../infra/errors.js";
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
    // Cleanup after this line can outlive arming the settled-exit watchdog; name what it holds.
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

/** Keep slow checks visible without writing human progress into machine output. */
export async function withDoctorProgress<T>(
  label: string,
  run: () => T | Promise<T>,
  enabled: boolean,
): Promise<T> {
  if (!enabled) {
    return await run();
  }
  const started = performance.now();
  const report = (suffix = "") => process.stderr.write(`Doctor: ${label}${suffix}\n`);
  report();
  const timer = setInterval(() => {
    report(` (${Math.floor((performance.now() - started) / 1000)}s elapsed)`);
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

// These reads precede maintenance custody; timing out must never abandon a repair.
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
  // Config loading can initialize SQLite-backed state before integrity runs.
  // Preserve the entry fact so doctor can report that automatic initialization.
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
    resolveIsNixMode() &&
    (options.repair === true || options.yes === true || options.generateGatewayToken === true)
  ) {
    const { assertConfigWriteAllowedInCurrentMode } =
      await import("../config/config-write-guard.js");
    assertConfigWriteAllowedInCurrentMode();
  }
  // Shipped updaters expose a restricted config-read bridge which cannot perform
  // this advisory source read. Defer it to ordinary Doctor after update settlement.
  if (!resolveDoctorRepairMode(options).updateInProgress) {
    // Source-only config reads avoid database admission and plugin validation: show
    // configured startup dependencies before offline maintenance and repair prompts.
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
  // Preserve the installed Doctor's update escape hatch before taking service
  // custody. A newer state schema refuses before any prompt or native effect.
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
    // Refuse incompatible agent schemas before consent can pause the service.
    // Maintenance still rediscovers current facts after excluding publishers.
    await prepareDoctorDatabasePreflight();
  }
  if (process.platform === "darwin" && isDefaultInstallIdentity()) {
    const [{ readSourceConfigBestEffort }, { noteMacGatewayPlatformWarnings }] = await Promise.all([
      import("../config/io.runtime.js"),
      import("../commands/doctor-platform-notes.js"),
    ]);
    // Schema admission has passed; repair before maintenance captures its service fingerprint.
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
  // Suppressing repair prompts does not suppress migrations. Lint owns the
  // read-only state scope; return its outcome for settlement after outer custody.
  const { runDoctorLintCli } = await import("../commands/doctor-lint.js");
  return {
    diagnosticExitCode: await runDoctorLintCli(params.runtime, {
      allowExec: params.options.allowExec,
      deep: params.options.deep,
    }),
  };
}

/** The contribution pass ended in a refusal that showDoctorRepairRefusal reports. */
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
    // Offline admission still owns repairable schema and discovery failures.
    runtime.log(`Archive verification preparation deferred: ${String(error)}`);
  }
  // Exit cleanup waits for this command to unwind; never join it from inside the command.
  signal?.throwIfAborted();
  return discovery;
}

/** Reads only the prepared preflight; the preflight refuses an unreadable state database. */
export function checkDoctorStateSchemaPending(
  schemas: DoctorDatabasePreflight,
): DoctorMaintenancePending {
  return schemas.pendingMigrations?.some((entry) => entry.kind === "state") ? "work" : "none";
}

/** Traces each `doctor.config-flow` input, then the step; no work without maintenance. */
export async function traceDoctorConfigFlowPending(
  trace: (step: string, check?: DoctorMaintenancePendingCheck) => Promise<boolean> | undefined,
  options: DoctorOptions,
  schemas: DoctorDatabasePreflight,
): Promise<void> {
  const { traceConfigFlowPendingInputs } =
    await import("../commands/doctor-config-flow-pending.js");
  await traceConfigFlowPendingInputs(trace, {
    env: process.env,
    integrityCheck: options.fullIntegrityCheck ? "full" : "quick",
    modelReplacements: options.modelReplacements,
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

/** Read-only: whether {@link repairDoctorStateDatabase} would change the state database. */
export async function checkDoctorStateDatabaseRepairPending(
  integrityCheck: "quick" | "full",
): Promise<DoctorMaintenancePending> {
  const { checkOpenClawStateDatabaseRepairPending } =
    await import("../state/openclaw-state-db-repair-pending.js");
  return checkOpenClawStateDatabaseRepairPending({ env: process.env, integrityCheck });
}

export async function repairDoctorStateDatabase(
  runtime: RuntimeEnv,
  integrityCheck: "quick" | "full",
) {
  const {
    repairOpenClawStateDatabaseIndexesForDoctor,
    repairOpenClawStateDatabaseReadabilityForDoctor,
  } = await import("../state/openclaw-state-db.js");
  // Restore physical indexes, then legacy catalog readability before config discovery.
  let repairedState = false;
  for (const repair of [
    repairOpenClawStateDatabaseIndexesForDoctor,
    repairOpenClawStateDatabaseReadabilityForDoctor,
  ]) {
    const result = await repair({ env: process.env, integrityCheck });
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

/**
 * Read-only: whether {@link prepareDoctorRuntimeChecks} would write. Its notes (source
 * install, plugin runtime links, NOCOW inspection, startup hints) never write; the
 * deletion journal, Control UI assets and the Bun and pnpm launchers answer for themselves.
 * Under an updater's migration capture it reopens the state database for Doctor.
 */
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
  // Keep side-effect-heavy legacy checks before structured contributions until fully migrated.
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
    // Earlier updaters can publish a pnpm launcher that still names their removed stage.
    // The repair touches only this installation's launcher and is verified before it lands.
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
      // A shipped updater published that staged launcher; report the Gateway recovery it needs.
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

/**
 * Retries deletion history that the repair pass deferred, after config flow wrote Doctor's
 * own config migration: fresh discovery verifies ownership against the saved config, so
 * one `doctor --fix` converges. A config that is still invalid keeps refusing.
 */
export async function retryDeferredDoctorDeletionJournal(
  deferred: {
    schemas: DoctorDatabasePreflight;
    nocow: { paths: string[]; pending: DoctorMaintenancePending };
  },
  preflightOptions: { preserveSourceArtifacts?: true },
  runtime: RuntimeEnv,
  options: DoctorOptions,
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
  });
  // The deferred NOCOW inspection saw restored stores as unverified; inspect them now.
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

/**
 * Reconstructs lost deletion history and refreshes the preflight its writes changed.
 * A repair pass defers ownership it cannot verify yet: Doctor's own config migration
 * can make it verifiable, so the caller retries once that config is written.
 */
async function repairDoctorDeletionJournal(params: {
  preflight: DoctorDatabasePreflight;
  runtime: RuntimeEnv;
  shouldRepair: boolean;
  options: DoctorOptions;
  deferUnverifiedOwnership?: boolean;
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
  for (const message of [...deletionJournal.changes, ...deletionJournal.warnings]) {
    params.runtime.log(message);
  }
  // Quarantine can turn previously active targets into held stores.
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
