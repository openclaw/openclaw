import type { DoctorMaintenancePending } from "../commands/doctor-maintenance-pending.js";
import type { DoctorHealthFlowContext } from "./doctor-health-contribution-types.js";
import {
  noteDoctorRepairResult,
  resolveDoctorWorkspaceDir,
} from "./doctor-health-contribution-utils.js";
import {
  checkDoctorHealthRepairsPending,
  recordDoctorHealthWarnings,
  renderStructuredHealthFindings,
} from "./doctor-health-contribution.js";
import type { DoctorHealthCheck } from "./health-check-runner-types.js";
import { isHealthCheckEnabledByDefault, type HealthFinding } from "./health-checks.js";

function reportDoctorRepairResult(
  ctx: DoctorHealthFlowContext,
  result: Awaited<ReturnType<typeof import("./doctor-repair-flow.js").runDoctorHealthRepairs>>,
  findings: readonly HealthFinding[],
): void {
  ctx.cfg = result.config;
  renderStructuredHealthFindings(ctx, findings);
  recordDoctorHealthWarnings(ctx, findings, result.warnings);
  noteDoctorRepairResult(result);
}

function createDoctorHealthCheckContext<T extends object>(ctx: DoctorHealthFlowContext, input: T) {
  return {
    runtime: ctx.runtime,
    cfg: ctx.cfg,
    configPath: ctx.configPath,
    ...input,
    agentDatabaseRefusals: ctx.agentDatabaseRefusals,
    ...(ctx.runWithPluginMetadataSnapshot
      ? { runWithPluginMetadataSnapshot: ctx.runWithPluginMetadataSnapshot }
      : {}),
  };
}

/** The bundled and plugin checks `runStructuredHealthRepairs` runs in repair mode. */
async function resolveStructuredHealthRepairChecks(
  ctx: DoctorHealthFlowContext,
  resolveCoreChecks: () => Promise<readonly DoctorHealthCheck[]>,
) {
  const { registerBundledHealthChecks } = await import("./bundled-health-checks.js");
  const { listExtensionHealthChecksForDoctor } = await import("./health-check-registry.js");
  const workspaceDir = resolveDoctorWorkspaceDir(ctx.cfg, ctx.env);
  const availabilityFindings = registerBundledHealthChecks({
    cfg: ctx.cfg,
    cwd: workspaceDir,
    env: ctx.env,
  });
  const checks = listExtensionHealthChecksForDoctor(
    await resolveCoreChecks(),
    availabilityFindings,
  ).filter(isHealthCheckEnabledByDefault);
  const context = createDoctorHealthCheckContext(ctx, {
    mode: "fix" as const,
    env: ctx.env,
    cwd: workspaceDir,
  });
  return { availabilityFindings, checks, context };
}

/**
 * Read-only: whether `runStructuredHealthRepairs` would repair, i.e. a plugin check with a
 * repair reports a finding. It runs those checks' detects, which `doctor --lint` also runs
 * read-only, so each such detect runs twice under `--fix`.
 */
async function checkStructuredHealthRepairsPending(
  ctx: DoctorHealthFlowContext,
  resolveCoreChecks: () => Promise<readonly DoctorHealthCheck[]>,
): Promise<DoctorMaintenancePending> {
  if (!ctx.prompter.shouldRepair) {
    return "none";
  }
  const { checks, context } = await resolveStructuredHealthRepairChecks(ctx, resolveCoreChecks);
  return checkDoctorHealthRepairsPending(context, checks);
}

export async function checkStructuredHealthRepairsContributionPending(
  ctx: DoctorHealthFlowContext,
): Promise<DoctorMaintenancePending> {
  // The contribution list owns the core check inventory the plugin checks must not claim.
  const { resolveDoctorContributionHealthChecks } =
    await import("./doctor-health-contributions.js");
  return checkStructuredHealthRepairsPending(ctx, resolveDoctorContributionHealthChecks);
}

export async function runStructuredHealthRepairs(
  ctx: DoctorHealthFlowContext,
  resolveCoreChecks: () => Promise<readonly DoctorHealthCheck[]>,
): Promise<void> {
  if (!ctx.prompter.shouldRepair) {
    return;
  }
  const { runDoctorHealthRepairs } = await import("./doctor-repair-flow.js");
  const { availabilityFindings, checks, context } = await resolveStructuredHealthRepairChecks(
    ctx,
    resolveCoreChecks,
  );
  const result = await runDoctorHealthRepairs(context, {
    checks,
    progress: ctx.options.json !== true,
  });
  reportDoctorRepairResult(ctx, result, [...availabilityFindings, ...result.remainingFindings]);
}

async function resolveCoreContributionChecks(checkIds: readonly string[]) {
  const { CORE_HEALTH_CHECKS } = await import("./doctor-core-checks.js");
  const selectedIds = new Set(checkIds);
  return CORE_HEALTH_CHECKS.filter((check) => selectedIds.has(check.id));
}

function createCoreContributionContext(ctx: DoctorHealthFlowContext) {
  return createDoctorHealthCheckContext(ctx, {
    mode: "fix" as const,
    cwd: resolveDoctorWorkspaceDir(ctx.cfg, ctx.env),
    dryRun: !ctx.prompter.shouldRepair,
  });
}

/** Read-only: whether `runCoreContributionHealth` would repair any of these checks. */
export async function checkCoreContributionRepairsPending(
  ctx: DoctorHealthFlowContext,
  checkIds: readonly string[],
): Promise<DoctorMaintenancePending> {
  return checkDoctorHealthRepairsPending(
    createCoreContributionContext(ctx),
    await resolveCoreContributionChecks(checkIds),
  );
}

export async function runCoreContributionHealth(
  ctx: DoctorHealthFlowContext,
  checkIds: readonly string[],
): Promise<void> {
  if (checkIds.length === 0) {
    return;
  }
  const { runDoctorHealthRepairs } = await import("./doctor-repair-flow.js");
  const checks = await resolveCoreContributionChecks(checkIds);
  if (checks.length === 0) {
    return;
  }
  const dryRun = !ctx.prompter.shouldRepair;
  const result = await runDoctorHealthRepairs(createCoreContributionContext(ctx), {
    checks,
    dryRun,
    progress: ctx.options.json !== true,
  });
  reportDoctorRepairResult(ctx, result, dryRun ? result.findings : result.remainingFindings);
}

export async function runCoreHealthFindingNote(
  ctx: DoctorHealthFlowContext,
  checkId: string,
  options?: HealthFindingNoteOptions,
): Promise<void> {
  const report = await prepareCoreHealthFindingNote(ctx, checkId, options);
  await report();
}

export async function prepareCoreHealthFindingNote(
  ctx: DoctorHealthFlowContext,
  checkId: string,
  options?: HealthFindingNoteOptions,
) {
  const { CORE_HEALTH_CHECKS } = await import("./doctor-core-checks.js");
  return prepareHealthFindingNote(
    ctx,
    CORE_HEALTH_CHECKS.find((candidate) => candidate.id === checkId),
    options,
  );
}

type HealthFindingNoteOptions = {
  /** Print info findings as a doctor note under this title; the summary only shows fix-now items. */
  infoNoteTitle?: string;
};

/** Plain `openclaw doctor` note for one bundled plugin check (structured runs cover --lint/--fix). */
export async function runBundledHealthFindingNote(
  ctx: DoctorHealthFlowContext,
  checkId: string,
): Promise<void> {
  const { registerBundledHealthChecks } = await import("./bundled-health-checks.js");
  const { getHealthCheck } = await import("./health-check-registry.js");
  registerBundledHealthChecks({
    cfg: ctx.cfg,
    cwd: resolveDoctorWorkspaceDir(ctx.cfg, ctx.env),
    env: ctx.env,
  });
  const report = await prepareHealthFindingNote(ctx, getHealthCheck(checkId));
  await report();
}

async function prepareHealthFindingNote(
  ctx: DoctorHealthFlowContext,
  check: Pick<DoctorHealthCheck, "detect"> | undefined,
  options?: HealthFindingNoteOptions,
) {
  const findings =
    (await check?.detect(
      createDoctorHealthCheckContext(ctx, {
        mode: "doctor" as const,
        cwd: resolveDoctorWorkspaceDir(ctx.cfg, ctx.env),
        allowExecSecretRefs: ctx.options.allowExec === true,
      }),
    )) ?? [];
  return () => renderHealthFindingNote(ctx, findings, options);
}

async function renderHealthFindingNote(
  ctx: DoctorHealthFlowContext,
  findings: readonly HealthFinding[],
  options?: HealthFindingNoteOptions,
) {
  if (findings.length === 0) {
    return;
  }
  recordDoctorHealthWarnings(ctx, findings);
  renderStructuredHealthFindings(ctx, findings);
  const infoFindings = findings.filter((finding) => finding.severity === "info");
  if (options?.infoNoteTitle && infoFindings.length > 0) {
    const { note } = await import("../../packages/terminal-core/src/note.js");
    note(
      infoFindings
        .map((finding) =>
          finding.fixHint ? `- ${finding.message}\n  ${finding.fixHint}` : `- ${finding.message}`,
        )
        .join("\n"),
      options.infoNoteTitle,
    );
  }
  if (
    findings.some(
      (finding) =>
        finding.severity !== "info" &&
        finding.category !== "recommended" &&
        finding.category !== "historical",
    )
  ) {
    ctx.healthOk = false;
  }
}
