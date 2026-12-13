import { note } from "../../packages/terminal-core/src/note.js";
import type { DoctorMaintenancePending } from "../commands/doctor-maintenance-pending.js";
import { shouldManageGatewayService } from "../commands/doctor-service-repair-policy.js";
import { isDefaultInstallIdentity } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { NON_DEFAULT_INSTALL_SERVICE_SKIP_REASON } from "../infra/gateway-supervision.js";
import { runWriteConfigHealth } from "./doctor-health-contribution-runners.config.js";
import type { DoctorHealthFlowContext } from "./doctor-health-contribution-types.js";
import { isUpdateDoctorRun, resolveDoctorMode } from "./doctor-health-contribution-utils.js";
import {
  renderStructuredHealthFindings,
  recordDoctorHealthWarnings,
  reportDoctorHealthFinding,
} from "./doctor-health-contribution.js";
import { resolveDoctorWorkspaceSuggestionScopes } from "./doctor-workspace-suggestion-scopes.js";

export async function runCommandOwnerHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { noteCommandOwnerHealth } = await import("../commands/doctor-command-owner.js");
  noteCommandOwnerHealth(ctx.cfg);
}

export async function runClaudeCliHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { noteClaudeCliHealth } = await import("../commands/doctor-claude-cli.js");
  noteClaudeCliHealth(ctx.cfg);
}

export async function writeDoctorGatewayConfig(
  ctx: DoctorHealthFlowContext,
  nextConfig: OpenClawConfig,
): Promise<OpenClawConfig> {
  const previous = ctx.cfg;
  ctx.cfg = nextConfig;
  try {
    // Service installation needs the token persisted and Doctor's saved baseline
    // advanced. A normal-return refusal must not authorize the service change.
    if (!(await runWriteConfigHealth(ctx, { runPostWriteRepairs: false }))) {
      throw new Error("Doctor did not persist the gateway token; service repair was skipped.");
    }
    return ctx.cfg;
  } catch (error) {
    ctx.cfg = previous;
    throw error;
  }
}

/**
 * Under maintenance Doctor can repair stray jobs and the separate node service.
 * The managed Gateway itself is repaired only when Doctor restores it.
 */
export async function checkGatewayServicesRepairPending(
  ctx: DoctorHealthFlowContext,
): Promise<DoctorMaintenancePending> {
  if (!ctx.gatewayMaintenanceActive) {
    return "work";
  }
  const { checkMacForeignLaunchdJobRepairPending } =
    await import("../commands/doctor-foreign-launchd-jobs.js");
  const env = ctx.env ?? process.env;
  const strayJobs = await checkMacForeignLaunchdJobRepairPending(ctx.options, env);
  if (strayJobs !== "none" || !(ctx.prompter.shouldRepair || ctx.prompter.repairMode.canPrompt)) {
    return strayJobs;
  }
  const { checkNodeServiceRepairPending } = await import("../commands/doctor-node-services.js");
  const { pending, warning } = await checkNodeServiceRepairPending(env);
  if (warning) {
    recordDoctorHealthWarnings(ctx, [], [warning]);
  }
  return pending;
}

export async function runGatewayServicesHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const updateDoctorRun = isUpdateDoctorRun(ctx.env ?? process.env);
  if (!updateDoctorRun) {
    // Stray jobs can disrupt admitted maintenance; the Gateway launcher stays fenced.
    const { noteMacForeignLaunchdJobs } =
      await import("../commands/doctor-foreign-launchd-jobs.js");
    await noteMacForeignLaunchdJobs(ctx.options, ctx.runtime, ctx.env ?? process.env);
  }
  if (!isDefaultInstallIdentity(ctx.env ?? process.env)) {
    note(NON_DEFAULT_INSTALL_SERVICE_SKIP_REASON, "Gateway");
    return;
  }
  if (!updateDoctorRun) {
    const { noteMacGatewayPlatformWarnings } = await import("../commands/doctor-platform-notes.js");
    // Maintenance pins the Gateway launcher fingerprint; its platform check stays read-only.
    await noteMacGatewayPlatformWarnings(ctx.cfg, undefined, ctx.env ?? process.env);
  }
  const { maybeRepairNodeServiceConfig } = await import("../commands/doctor-node-services.js");
  const nodeWarning = await maybeRepairNodeServiceConfig(
    ctx.runtime,
    ctx.prompter,
    ctx.env ?? process.env,
  );
  if (nodeWarning) {
    recordDoctorHealthWarnings(ctx, [], [nodeWarning]);
  }
  if (ctx.gatewayMaintenanceActive || !(await shouldManageGatewayService(ctx.env ?? process.env))) {
    return;
  }
  const {
    maybeRepairGatewayServiceConfig,
    maybeResolveDuelingSystemdGatewayScopes,
    maybeScanExtraGatewayServices,
  } = await import("../commands/doctor-gateway-services.js");
  await maybeScanExtraGatewayServices(ctx.options, ctx.runtime, ctx.prompter);
  await maybeResolveDuelingSystemdGatewayScopes(ctx.runtime, ctx.prompter);
  ctx.cfg = await maybeRepairGatewayServiceConfig(
    ctx.cfg,
    resolveDoctorMode(ctx.cfg),
    ctx.runtime,
    ctx.prompter,
    {
      allowExecSecretRefs: ctx.options.allowExec === true,
      onFinding: (finding) => reportDoctorHealthFinding(ctx, finding),
      writeConfig: (nextConfig) => writeDoctorGatewayConfig(ctx, nextConfig),
    },
  );
}

export async function runHostDesktopHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { noteHostDesktopHealth } = await import("../commands/doctor-host-desktop.js");
  await noteHostDesktopHealth(ctx.cfg, { prompter: ctx.prompter });
}

export async function runStartupChannelMaintenanceHealth(
  ctx: DoctorHealthFlowContext,
): Promise<void> {
  const { maybeRunDoctorStartupChannelMaintenance } =
    await import("./doctor-startup-channel-maintenance.js");
  await maybeRunDoctorStartupChannelMaintenance({
    cfg: ctx.cfg,
    runtime: ctx.runtime,
    shouldRepair: ctx.prompter.shouldRepair,
  });
}

export async function runSecurityHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { noteInstallPolicyHealth } = await import("../commands/doctor-install-policy.js");
  const { noteSecurityWarnings } = await import("../commands/doctor-security.js");
  const { securityAuditFindingToHealthFinding } = await import("./health-check-adapter.js");
  const findings = await noteSecurityWarnings(ctx.cfg);
  recordDoctorHealthWarnings(ctx, findings.map(securityAuditFindingToHealthFinding));
  await noteInstallPolicyHealth(ctx.cfg, {
    deep: ctx.options.deep === true,
    env: ctx.env,
    onFinding: (finding) => reportDoctorHealthFinding(ctx, finding),
  });
}

export async function runWebFetchProxyHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  if (!isDefaultInstallIdentity(ctx.env ?? process.env)) {
    return;
  }
  const { noteWebFetchProxyDiagnostic } = await import("../commands/doctor-web-fetch-proxy.js");
  await noteWebFetchProxyDiagnostic({ cfg: ctx.cfg, env: ctx.env ?? process.env });
}

export async function runBundleLspEnvHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { noteBundleLspEnvPassthrough } = await import("../commands/doctor-bundle-lsp-env.js");
  await noteBundleLspEnvPassthrough({
    cfg: ctx.cfg,
    workspaceDirs: resolveDoctorWorkspaceSuggestionScopes(ctx.cfg).map(
      (scope) => scope.workspaceDir,
    ),
    env: ctx.env ?? process.env,
    ...(ctx.runWithPluginMetadataSnapshot
      ? { runWithPluginMetadataSnapshot: ctx.runWithPluginMetadataSnapshot }
      : {}),
  });
}

export async function runGitHubProjectHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { hasConfiguredGitHubApiCredential } = await import("../gateway/github-public-api.js");
  if (!hasConfiguredGitHubApiCredential(ctx.env ?? process.env, ctx.cfg)) {
    note(
      "Set gateway.controlUi.github.token with gateway.controlUi.github.host matching gateway.github.host for private project access. Public github.com can also use GH_TOKEN/GITHUB_TOKEN; otherwise search is public-only.",
      "GitHub projects",
    );
  }
}

export async function runBrowserHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { collectBrowserReadinessFindings } = await import("../commands/doctor-browser.js");
  const findings = await collectBrowserReadinessFindings(ctx.cfg);
  // General Doctor stays problem-focused; lint still exposes informational browser guidance.
  renderStructuredHealthFindings(
    ctx,
    findings.filter((finding) => finding.severity !== "info"),
  );
}

export async function runOpenAIOAuthTlsHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { noteOpenAIOAuthTlsPrerequisites } =
    await import("../plugins/provider-openai-chatgpt-oauth-tls.js");
  await noteOpenAIOAuthTlsPrerequisites({ cfg: ctx.cfg, deep: ctx.options.deep === true });
}

export async function runWhatsappResponsivenessHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { collectWhatsappResponsivenessHealthFindings } =
    await import("../commands/doctor-whatsapp-responsiveness.js");
  renderStructuredHealthFindings(
    ctx,
    collectWhatsappResponsivenessHealthFindings({
      cfg: ctx.cfg,
      status: ctx.gatewayStatus,
    }),
  );
}

export async function runDevicePairingHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { collectDevicePairingHealthFindings } =
    await import("../commands/doctor-device-pairing.js");
  renderStructuredHealthFindings(
    ctx,
    await collectDevicePairingHealthFindings({
      cfg: ctx.cfg,
      healthOk: ctx.healthOk ?? false,
      env: ctx.env,
    }),
  );
}

/** Under Gateway maintenance the daemon is repaired when Doctor restores the service. */
export function repairsGatewayDaemon(ctx: DoctorHealthFlowContext): boolean {
  return isDefaultInstallIdentity(ctx.env ?? process.env) && ctx.gatewayMaintenanceActive !== true;
}

export async function runGatewayDaemonHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  if (!isDefaultInstallIdentity(ctx.env ?? process.env)) {
    return;
  }
  if (ctx.cfg.gateway?.mode !== "remote") {
    const { noteMacDisabledGatewayLaunchAgent } =
      await import("../commands/doctor-platform-notes.js");
    await noteMacDisabledGatewayLaunchAgent(ctx.env ?? process.env);
  }
  if (!repairsGatewayDaemon(ctx)) {
    return;
  }
  const { maybeRepairGatewayDaemon } = await import("../commands/doctor-gateway-daemon-flow.js");
  await maybeRepairGatewayDaemon({
    cfg: ctx.cfg,
    runtime: ctx.runtime,
    prompter: ctx.prompter,
    options: ctx.options,
    gatewayDetailsMessage: ctx.gatewayDetails?.message ?? "",
    // A skipped exec-backed token probe is unknown, not unhealthy. Do not let
    // doctor --fix restart services only because probing would require exec.
    healthOk: ctx.healthOk ?? false,
    healthSkipped: ctx.gatewayHealthSkipped === true,
  });
}
