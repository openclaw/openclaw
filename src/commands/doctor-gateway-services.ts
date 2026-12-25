import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { SUPPORTED_NODE_VERSIONS } from "../../node-version.mjs";
import { note } from "../../packages/terminal-core/src/note.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatGatewayServiceInstallationDrift } from "../cli/daemon-cli/shared.js";
import type { OpenClawConfig } from "../config/config.js";
import { ConfigWritePostCommitError } from "../config/io.write-errors.js";
import { isDefaultInstallIdentity, resolveGatewayPort, resolveIsNixMode } from "../config/paths.js";
import { resolveSecretInputRef } from "../config/types.secrets.js";
import { formatGatewayHeapLimitReport, inspectGatewayHeapLimit } from "../daemon/gateway-heap.js";
import {
  findExtraGatewayServices,
  renderGatewayServiceCleanupHints,
  type ExtraGatewayService,
  type GatewayServiceInventory,
} from "../daemon/inspect.js";
import { execLaunchctl, isLaunchctlNotLoaded } from "../daemon/launchd-exec.js";
import { removeBootedOutLaunchAgentPlist } from "../daemon/launchd-service-files.js";
import { OPENCLAW_WRAPPER_ENV_KEY } from "../daemon/program-args.js";
import { renderSystemNodeWarning, resolveSystemNodeInfo } from "../daemon/runtime-paths.js";
import {
  readDaemonRuntimePin,
  withDaemonRuntimePinMigration,
} from "../daemon/runtime-pin-state.js";
import {
  auditGatewayServiceConfig,
  needsNodeRuntimeMigration,
  readEmbeddedGatewayToken,
  SERVICE_AUDIT_CODES,
} from "../daemon/service-audit.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import {
  assertServiceInspectionFallbackAllowed,
  sanitizeServiceInspectionError,
} from "../daemon/service-inspection-error.js";
import {
  inspectGatewayServiceInstallationDrift,
  summarizeGatewayServiceLayout,
} from "../daemon/service-layout.js";
import { readManagedServiceEnvKeysFromEnvironment } from "../daemon/service-managed-env.js";
import {
  assertServiceDefinitionWritable,
  hasGatewayServiceLauncherOverride,
  resolveManagedGatewayServiceCommand,
} from "../daemon/service-types.js";
import { resolveGatewayService } from "../daemon/service.js";
import { isSystemdUnitActive } from "../daemon/systemd.js";
import type { HealthFinding } from "../flows/health-checks.js";
import { NON_DEFAULT_INSTALL_SERVICE_SKIP_REASON } from "../infra/gateway-supervision.js";
import { formatInstallOwnerMessage, readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { parseTcpPortFromArgs } from "../infra/tcp-port.js";
import type { RuntimeEnv } from "../runtime.js";
import { sleep } from "../utils/sleep.js";
import { resolveGatewayDaemonRuntime } from "./daemon-runtime.js";
import {
  preserveGatewayAuthTokenForService,
  resolveGatewayAuthTokenForService,
} from "./doctor-gateway-auth-token.js";
import {
  assertGatewayServiceInstallationRepairAllowed,
  canRepairRunningGatewayDefinition,
  installDoctorGatewayService,
  isExecStartRepairIssue,
  resolveSystemdScopeFromServicePath,
  resolveSystemdServiceRewriteBlock,
  resolveSystemdUnitNameFromServicePath,
  type DoctorGatewayInstallationMaintenance,
} from "./doctor-gateway-installation.js";
import {
  classifyLegacyServices,
  cleanupLegacyLinuxUserServices,
  matchesLegacyLaunchAgent,
  type DoctorGatewayService,
} from "./doctor-gateway-legacy-services.js";
import { buildExpectedGatewayServicePlan } from "./doctor-gateway-runtime-plan.js";
import type { DoctorOptions, DoctorPrompter } from "./doctor-prompter.js";
import * as auditUi from "./doctor-service-audit.js";
import {
  confirmDoctorServiceRepair,
  formatServiceRepairDeferredNote,
  hasOperatorDisabledGateway,
  isServiceRepairDeferred,
  resolveServiceRepairPolicy,
  shouldManageGatewayService,
} from "./doctor-service-repair-policy.js";

export { maybeResolveDuelingSystemdGatewayScopes } from "./doctor-gateway-dueling.js";

type GatewayServiceConfigRepairOptions = {
  onFinding?: (finding: HealthFinding) => void;
  allowExecSecretRefs?: boolean;
  writeConfig: (nextConfig: OpenClawConfig) => Promise<OpenClawConfig>;
  serviceMaintenance?: DoctorGatewayInstallationMaintenance;
};

const DOCTOR_LAUNCHCTL_TIMEOUT_MS = 5_000;
const DOCTOR_LAUNCHCTL_CONFIRM_POLL_MS = 100;
async function confirmLegacyLaunchdServiceUnloaded(serviceTarget: string): Promise<boolean> {
  const deadline = Date.now() + DOCTOR_LAUNCHCTL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const remainingMs = Math.max(1, deadline - Date.now());
    const probe = await execLaunchctl(
      ["print", serviceTarget],
      Math.min(DOCTOR_LAUNCHCTL_TIMEOUT_MS, remainingMs),
    );
    if (probe.code !== 0) {
      return isLaunchctlNotLoaded(probe);
    }
    const delayMs = Math.min(DOCTOR_LAUNCHCTL_CONFIRM_POLL_MS, deadline - Date.now());
    if (delayMs <= 0) {
      break;
    }
    await sleep(delayMs);
  }
  return false;
}

async function filterInactiveExtraGatewayServices(
  services: ExtraGatewayService[],
): Promise<ExtraGatewayService[]> {
  if (process.platform !== "linux") {
    return services;
  }
  const activeOrLegacy: ExtraGatewayService[] = [];
  for (const svc of services) {
    if (svc.platform !== "linux" || svc.legacy === true) {
      activeOrLegacy.push(svc);
      continue;
    }
    if (svc.marker === "openclaw") {
      const candidate: DoctorGatewayService = { ...svc, legacy: true };
      const { linuxUserServices } = await classifyLegacyServices([candidate]);
      if (linuxUserServices[0]?.action === "service") {
        candidate.verifiedAction = linuxUserServices[0].action;
        activeOrLegacy.push(candidate);
        continue;
      }
    }
    const active = await isSystemdUnitActive(process.env, svc.label, svc.scope);
    if (!active.ok || active.value) {
      activeOrLegacy.push(svc);
    }
  }
  return activeOrLegacy;
}

export async function detectExtraGatewayServiceIssues(
  options: Pick<DoctorOptions, "deep"> = {},
): Promise<GatewayServiceInventory> {
  if (!isDefaultInstallIdentity(process.env) || !(await shouldManageGatewayService())) {
    return { services: [], errors: [] };
  }
  const detectedExtraServices = await findExtraGatewayServices(process.env, {
    deep: options.deep,
  });
  return {
    services: await filterInactiveExtraGatewayServices(detectedExtraServices.services),
    errors: detectedExtraServices.errors,
  };
}

async function cleanupLegacyLaunchdService(params: {
  label: string;
  plistPath: string;
}): Promise<{ status: "removed"; destination?: string } | { status: "failed"; reason: string }> {
  const domain = typeof process.getuid === "function" ? `gui/${process.getuid()}` : "gui/501";
  await execLaunchctl(["bootout", domain, params.plistPath], DOCTOR_LAUNCHCTL_TIMEOUT_MS);
  await execLaunchctl(["unload", params.plistPath], DOCTOR_LAUNCHCTL_TIMEOUT_MS);

  if (!(await confirmLegacyLaunchdServiceUnloaded(`${domain}/${params.label}`))) {
    return { status: "failed", reason: "launchctl could not confirm unload" };
  }

  try {
    await fs.access(params.plistPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "removed" };
    }
    return { status: "failed", reason: "could not inspect plist" };
  }

  const dest = path.join(os.homedir(), ".Trash", `${params.label}-${Date.now()}.plist`);
  try {
    const { trashed } = await removeBootedOutLaunchAgentPlist(params.plistPath, dest);
    return trashed ? { status: "removed", destination: dest } : { status: "removed" };
  } catch {
    return { status: "failed", reason: "could not move plist" };
  }
}

export async function maybeRepairGatewayServiceConfig(
  cfg: OpenClawConfig,
  mode: "local" | "remote",
  runtime: RuntimeEnv,
  prompter: DoctorPrompter,
  options: GatewayServiceConfigRepairOptions,
): Promise<OpenClawConfig> {
  if (!isDefaultInstallIdentity(process.env)) {
    note(NON_DEFAULT_INSTALL_SERVICE_SKIP_REASON, "Gateway");
    return cfg;
  }
  if (resolveIsNixMode(process.env)) {
    note("Nix mode detected; skip service updates.", "Gateway");
    return cfg;
  }

  if (mode === "remote") {
    note("Gateway mode is remote; skipped local service audit.", "Gateway");
    return cfg;
  }

  const root = await resolveOpenClawPackageRoot({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
  });
  const installOwner = await readInstallOwner(root);
  if (installOwner) {
    note(formatInstallOwnerMessage(installOwner), "Gateway runtime");
    return cfg;
  }

  if (!options.serviceMaintenance && (await hasOperatorDisabledGateway(process.env))) {
    return cfg;
  }
  const serviceRepairDeferred = isServiceRepairDeferred();

  const platform = process.platform;
  const service = resolveGatewayService();
  const inspectionFailed = (error: unknown) => {
    if (platform === "win32") {
      assertServiceInspectionFallbackAllowed(error);
      note(sanitizeServiceInspectionError(error).message, "Gateway service config");
    }
    return null;
  };
  const ownershipCommand = await service
    .readCommand(
      process.env,
      platform === "win32" ? { requireEffective: true, requireLoaded: true } : undefined,
    )
    .catch(inspectionFailed);
  const command =
    platform === "win32"
      ? await service.readCommand(process.env).catch(inspectionFailed)
      : ownershipCommand;
  if (command) {
    note(
      formatGatewayHeapLimitReport(
        inspectGatewayHeapLimit(command.environment?.NODE_OPTIONS, command.programArguments),
      ),
      "Gateway heap",
    );
  }
  if (!command || !ownershipCommand) {
    const audit = await auditGatewayServiceConfig({
      env: process.env,
      command,
      platform,
    });
    auditUi.reportServiceDefinitionDrift(audit);
    if (audit.issues.length > 0) {
      note(auditUi.formatServiceConfigIssues(audit.issues).join("\n"), "Gateway service config");
    }
    return cfg;
  }
  const managedDefinition = resolveManagedGatewayServiceCommand(command) ?? command;
  const managedWrapperPath = managedDefinition.environment?.[OPENCLAW_WRAPPER_ENV_KEY]?.trim();
  const pinSnapshot = await withDaemonRuntimePinMigration(process.env, () =>
    readDaemonRuntimePin({ kind: "gateway", env: process.env }, command),
  );
  const serviceInstallEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(managedWrapperPath && !Object.hasOwn(process.env, OPENCLAW_WRAPPER_ENV_KEY)
      ? { [OPENCLAW_WRAPPER_ENV_KEY]: managedWrapperPath }
      : {}),
  };
  const serviceWrapperPath = normalizeOptionalString(
    command.environment?.[OPENCLAW_WRAPPER_ENV_KEY],
  );
  if (serviceWrapperPath) {
    note(`Gateway service invokes ${OPENCLAW_WRAPPER_ENV_KEY}: ${serviceWrapperPath}`, "Gateway");
  }
  const serviceLayout = await summarizeGatewayServiceLayout(command);
  const serviceOwner = await readInstallOwner(
    serviceLayout?.packageRootReal ?? serviceLayout?.packageRoot ?? null,
  );
  if (serviceOwner) {
    note(formatInstallOwnerMessage(serviceOwner), "Gateway runtime");
    return cfg;
  }

  const tokenRefConfigured = Boolean(
    resolveSecretInputRef({
      value: cfg.gateway?.auth?.token,
      defaults: cfg.secrets?.defaults,
    }).ref,
  );
  const gatewayTokenResolution = await resolveGatewayAuthTokenForService(cfg, process.env, {
    allowExecSecretRefs: options.allowExecSecretRefs === true,
  });
  if (gatewayTokenResolution.unavailableReason) {
    note(
      `Unable to verify gateway service token drift: ${gatewayTokenResolution.unavailableReason}`,
      "Gateway service config",
    );
  }
  const expectedGatewayToken = tokenRefConfigured ? undefined : gatewayTokenResolution.token;
  const port = resolveGatewayPort(cfg, process.env);
  const hasInstallWrapper = Boolean(serviceInstallEnv[OPENCLAW_WRAPPER_ENV_KEY]?.trim());
  const runtimeChoice = hasInstallWrapper
    ? "node"
    : (pinSnapshot.pin?.runtime ?? resolveGatewayDaemonRuntime(managedDefinition.programArguments));
  const installedRuntimePath =
    runtimeChoice === "bun" || runtimeChoice === "standalone"
      ? (pinSnapshot.pin?.path ?? managedDefinition.programArguments[0])
      : undefined;
  const expectedPlan = await buildExpectedGatewayServicePlan({
    cfg,
    command,
    serviceInstallEnv,
    port,
    runtime: runtimeChoice,
    runtimePath: installedRuntimePath,
    pinnedRuntimePath: pinSnapshot.pin?.path,
  });
  const expectedLayout = await summarizeGatewayServiceLayout(expectedPlan);
  const expectedRoot = expectedLayout?.packageRootReal;
  const installationDrift = expectedRoot
    ? await inspectGatewayServiceInstallationDrift(serviceLayout, expectedRoot)
    : undefined;
  const repairPort =
    installationDrift &&
    cfg.gateway?.port === undefined &&
    !process.env.OPENCLAW_GATEWAY_PORT?.trim()
      ? (parseTcpPortFromArgs(command.programArguments) ?? port)
      : port;
  const audit = await auditGatewayServiceConfig({
    platform,
    env: process.env,
    command,
    windowsTaskAutoStartSuspended: options.serviceMaintenance?.windowsTaskAutoStartSuspended,
    expectedGatewayToken,
    expectedManagedServiceEnvKeys: readManagedServiceEnvKeysFromEnvironment(
      expectedPlan.environment,
    ),
    expectedServicePath: expectedPlan.environment.PATH,
    expectedDurableEnvironment: expectedPlan.environment,
    expectedPort: repairPort,
    ...(installationDrift ? { expectedCommand: expectedPlan } : { plannedCommand: expectedPlan }),
  });
  auditUi.reportServiceDefinitionDrift(audit);
  if (audit.runtimeNote) {
    note(audit.runtimeNote, "Gateway runtime");
  }
  const serviceToken = readEmbeddedGatewayToken(command);
  if (tokenRefConfigured && serviceToken) {
    audit.issues.push({
      code: SERVICE_AUDIT_CODES.gatewayTokenMismatch,
      message:
        "Gateway service OPENCLAW_GATEWAY_TOKEN should be unset when gateway.auth.token is SecretRef-managed",
      detail: "service token is stale",
      level: "recommended",
    });
  }
  const needsNodeRuntime =
    !hasInstallWrapper && !pinSnapshot.pin && needsNodeRuntimeMigration(audit.issues);
  const systemNodeInfo = needsNodeRuntime
    ? await resolveSystemNodeInfo({ env: process.env, platform })
    : null;
  const systemNodePath = systemNodeInfo?.status === "supported" ? systemNodeInfo.path : null;
  if (needsNodeRuntime && !systemNodePath && runtimeChoice !== "node") {
    note(
      renderSystemNodeWarning(systemNodeInfo) ||
        `System Node ${SUPPORTED_NODE_VERSIONS} not found. Install via Homebrew/apt/choco and rerun doctor to migrate off Bun/version managers.`,
      "Gateway runtime",
    );
  }

  const rawRepairPlan =
    needsNodeRuntime && systemNodePath
      ? await buildExpectedGatewayServicePlan({
          cfg,
          command,
          serviceInstallEnv,
          port: repairPort,
          runtime: "node",
          runtimePath: systemNodePath,
        })
      : expectedPlan;
  const repairPlan = auditUi.applyServiceAuditToInstallPlan(rawRepairPlan, audit);
  const runtimeLayout =
    rawRepairPlan === expectedPlan
      ? expectedLayout
      : await summarizeGatewayServiceLayout(repairPlan);
  if (
    runtimeLayout?.entrypointReal &&
    serviceLayout?.entrypointReal &&
    runtimeLayout.entrypointReal !== serviceLayout.entrypointReal
  ) {
    audit.issues.push({
      code: SERVICE_AUDIT_CODES.gatewayEntrypointMismatch,
      message:
        "Gateway service entrypoint does not match the current install." +
        (installationDrift
          ? ` ${formatGatewayServiceInstallationDrift(installationDrift, serviceInstallEnv, { command })}`
          : ""),
      detail: `${serviceLayout?.entrypoint} -> ${runtimeLayout?.entrypoint}`,
      level: "recommended",
    });
  }

  const runtimeRepair = await auditUi.canRepairRuntime(
    audit,
    command,
    repairPlan,
    expectedLayout,
    platform,
  );
  const definitionRepair =
    !runtimeRepair &&
    !installationDrift &&
    Boolean(expectedRoot) &&
    !expectedLayout?.entrypointSourceCheckout &&
    auditUi.hasRepairableServiceDefinitionDrift(audit);

  const serviceRewriteBlock = installationDrift
    ? undefined
    : await resolveSystemdServiceRewriteBlock(command, audit.issues, {
        entrypointPath: runtimeLayout?.entrypointReal,
        plannedNodePath: repairPlan.programArguments[0],
        pinnedRuntimePath: pinSnapshot.pin?.path,
      });
  if (serviceRewriteBlock) {
    note(serviceRewriteBlock, "Gateway service config");
  }

  const sourceCheckoutWarningToShow = auditUi.reportGatewayServiceConfigAudit(
    audit,
    serviceLayout,
    definitionRepair,
  );
  audit.issues = audit.issues.filter((issue) => issue.repair !== "host");
  if (audit.issues.length === 0 && !definitionRepair) {
    return cfg;
  }
  if (
    !definitionRepair &&
    !installationDrift &&
    (auditUi.isPreservedLaunchdTimeoutWarning(audit) ||
      auditUi.isBlockedMallocArenaMaxWarning(audit))
  ) {
    return cfg;
  }
  if (
    audit.issues.length > 0 &&
    audit.issues.every((issue) => issue.code === SERVICE_AUDIT_CODES.gatewayRuntimeProbeFailed)
  ) {
    return cfg;
  }

  const hasReplacedUnknownEdit =
    audit.definitionDrift?.some((finding) =>
      auditUi.isReplacedServiceUnknownEdit(finding, command, platform),
    ) === true;
  const needsAggressive =
    audit.issues.some((issue) => issue.level === "aggressive") ||
    hasReplacedUnknownEdit ||
    (installationDrift !== undefined &&
      (audit.definitionDriftError !== undefined ||
        audit.definitionDrift?.some((finding) => finding.kind === "unknown-edit") === true));

  if (needsAggressive && !prompter.shouldForce && !runtimeRepair) {
    note(
      "Custom or unexpected service edits detected. Rerun with --force to overwrite.",
      "Gateway service config",
    );
  }

  if (serviceRepairDeferred) {
    note(formatServiceRepairDeferredNote(), "Gateway service config");
    return cfg;
  }

  if (
    definitionRepair &&
    !options.serviceMaintenance &&
    !(await canRepairRunningGatewayDefinition({ service, command, env: serviceInstallEnv }))
  ) {
    return cfg;
  }

  if (serviceRewriteBlock) {
    return cfg;
  }

  if (
    platform === "linux" &&
    audit.issues.some(
      (issue) =>
        (isExecStartRepairIssue(issue) && hasGatewayServiceLauncherOverride(command)) ||
        (issue.code === SERVICE_AUDIT_CODES.gatewayPortMismatch &&
          hasGatewayServiceLauncherOverride(command, { includeWorkingDirectory: false })) ||
        auditUi.isOperatorOwnedServiceIssue(issue, command, expectedPlan.environmentValueSources),
    )
  ) {
    const unitName = resolveSystemdUnitNameFromServicePath(command.sourcePath);
    const scope = resolveSystemdScopeFromServicePath(command.sourcePath);
    const inspectCommand = `systemctl${scope === "user" ? " --user" : ""} cat ${unitName}`;
    note(
      `Gateway service command, working directory, or environment comes from an operator-owned systemd drop-in; rewriting the managed unit cannot repair it. Inspect with \`${inspectCommand}\`, then update or remove the drop-in and rerun doctor.`,
      "Gateway service config",
    );
    return cfg;
  }

  if (installationDrift && expectedRoot) {
    try {
      await assertGatewayServiceInstallationRepairAllowed({
        service,
        command: ownershipCommand,
        activeRoot: expectedRoot,
        maintenance: options.serviceMaintenance,
      });
    } catch (error) {
      note(String(error), "Gateway service installation");
      return cfg;
    }
  }

  const gatewayTokenForRepair = expectedGatewayToken ?? readEmbeddedGatewayToken(managedDefinition);
  const configuredGatewayToken =
    typeof cfg.gateway?.auth?.token === "string"
      ? normalizeOptionalString(cfg.gateway.auth.token)
      : undefined;
  const needsConfigWrite =
    !tokenRefConfigured && !configuredGatewayToken && Boolean(gatewayTokenForRepair);
  const { preview, unresolvedFindings: unresolvedRepairFindings } =
    auditUi.formatGatewayServiceRepairPreview({
      command,
      managedDefinition,
      plan: repairPlan,
      currentLayout: serviceLayout,
      plannedLayout: runtimeLayout,
      missingSystemNode: needsNodeRuntime && !systemNodePath && !runtimeRepair,
      runtimeIssues: audit.issues,
      definitionDrift: audit.definitionDrift,
      pinnedRuntimePath: pinSnapshot.pin?.path,
      platform,
    });
  note(preview, "Gateway service repair preview");
  const repair = await prompter.confirmRuntimeRepair({
    message: needsConfigWrite
      ? "Preserve the Gateway token in the secret store, write its SecretRef to config, and reinstall the service now?"
      : needsAggressive && !runtimeRepair
        ? "Overwrite gateway service config with the repair shown above now?"
        : "Apply the gateway service repair shown above now?",
    initialValue: needsConfigWrite ? false : needsAggressive ? prompter.shouldForce : true,
    requiresInteractiveConfirmation:
      needsConfigWrite ||
      (!(installationDrift && auditUi.isServiceInstallationOnlyRepair(audit)) &&
        !runtimeRepair &&
        !(definitionRepair && auditUi.isServiceDefinitionOnlyRepair(audit))),
  });
  if (!repair) {
    auditUi.noteDeclinedGatewayServiceRepair(needsConfigWrite, sourceCheckoutWarningToShow);
    return cfg;
  }
  try {
    for (const environment of [
      mergeGatewayServiceEnv(serviceInstallEnv, command),
      repairPlan.environment,
    ]) {
      const capability = await service
        .readDefinitionMutationCapability?.({ env: serviceInstallEnv, environment })
        .catch(() => ({ kind: "unknown", reason: "inspection-failed" }) as const);
      if (capability) {
        assertServiceDefinitionWritable(capability);
      }
    }
  } catch (err) {
    auditUi.reportGatewayServiceFailure(
      `Gateway service repair blocked: ${String(err)}`,
      runtime,
      options.onFinding,
    );
    return cfg;
  }
  let cfgForServiceInstall = cfg;
  if (needsConfigWrite && gatewayTokenForRepair) {
    try {
      await options.serviceMaintenance?.beforeMutation?.();
      const { ref, reused, backupPath } = await preserveGatewayAuthTokenForService({
        cfg,
        env: serviceInstallEnv,
        token: gatewayTokenForRepair,
        assertCurrent: options.serviceMaintenance?.assertCurrent,
      });
      note(
        reused
          ? `Gateway token already exists in secret store entry "${ref.id}"; the store was left unchanged.`
          : `Saved Gateway token in secret store entry "${ref.id}".${backupPath ? ` Backup: ${backupPath}` : ""} If config publication fails, the entry is retained and reused on the next repair.`,
        "Gateway",
      );
      options.serviceMaintenance?.assertCurrent();
      cfgForServiceInstall = await options.writeConfig({
        ...cfg,
        gateway: {
          ...cfg.gateway,
          auth: { ...cfg.gateway?.auth, mode: cfg.gateway?.auth?.mode ?? "token", token: ref },
        },
      });
      note(
        "Configured gateway.auth.token as a store SecretRef before reinstalling service.",
        "Gateway",
      );
    } catch (err) {
      if (err instanceof ConfigWritePostCommitError) {
        throw err;
      }
      auditUi.reportGatewayServiceFailure(
        `Failed to persist gateway.auth.token before service repair: ${String(err)}`,
        runtime,
        options.onFinding,
      );
      return cfg;
    }
  }

  const updatedPlan = auditUi.applyServiceAuditToInstallPlan(
    await buildExpectedGatewayServicePlan({
      cfg: cfgForServiceInstall,
      command,
      serviceInstallEnv,
      port: repairPort,
      runtime: needsNodeRuntime && systemNodePath ? "node" : runtimeChoice,
      runtimePath: needsNodeRuntime && systemNodePath ? systemNodePath : installedRuntimePath,
      pinnedRuntimePath: pinSnapshot.pin?.path,
    }),
    audit,
  );
  await installDoctorGatewayService({
    onFinding: options.onFinding,
    service,
    command: installationDrift ? ownershipCommand : command,
    maintenance: options.serviceMaintenance,
    runtime,
    repair:
      installationDrift && expectedRoot
        ? { kind: "installation", root: expectedRoot }
        : definitionRepair && expectedRoot
          ? { kind: "definition", root: expectedRoot }
          : {
              kind: "config",
              ...(expectedRoot &&
              !expectedLayout?.entrypointSourceCheckout &&
              (runtimeRepair ||
                (!hasReplacedUnknownEdit &&
                  audit.definitionDrift?.some((finding) => finding.kind === "preserved")))
                ? { root: expectedRoot }
                : {}),
            },
    args: {
      ...updatedPlan,
      runtimePinUpdate: { expected: pinSnapshot, pin: pinSnapshot.pin },
      env: serviceInstallEnv,
      stdout: process.stdout,
      warn: (message) => note(message, "Gateway"),
    },
  });
  if (unresolvedRepairFindings.length > 0) {
    auditUi.reportUnresolvedGatewayServiceFindings(unresolvedRepairFindings, options.onFinding);
  }
  return cfgForServiceInstall;
}

export async function maybeScanExtraGatewayServices(
  options: DoctorOptions,
  runtime: RuntimeEnv,
  prompter: DoctorPrompter,
) {
  if (!isDefaultInstallIdentity(process.env)) {
    note(NON_DEFAULT_INSTALL_SERVICE_SKIP_REASON, "Gateway");
    return;
  }
  const { services: extraServices, errors } = await detectExtraGatewayServiceIssues(options);
  if (errors.length > 0) {
    note(
      errors.map((error) => `- ${error.source}: ${error.message}`).join("\n"),
      "Gateway service inspection incomplete",
    );
  }
  if (extraServices.length === 0) {
    return;
  }

  note(
    extraServices.map((svc) => `- ${svc.label} (${svc.scope}, ${svc.detail})`).join("\n"),
    "Other gateway-like services detected",
  );

  const { darwinUserServices, linuxUserServices, names, unitFiles, backups, failed } =
    await classifyLegacyServices(extraServices);
  const targets = [
    ...names,
    ...[...unitFiles, ...backups].map(
      (file) => `the ${file.endsWith(".bak") ? "backup" : "service"} file ${path.basename(file)}`,
    ),
  ];
  if (targets.length > 0) {
    const policy = resolveServiceRepairPolicy();
    const action =
      names.length > 0
        ? "Stop and remove"
        : unitFiles.length > 0
          ? "The service may keep running. Remove"
          : "Remove";
    if (isServiceRepairDeferred(policy)) {
      note(formatServiceRepairDeferredNote(policy), "Legacy gateway cleanup skipped");
    } else if (
      await confirmDoctorServiceRepair(
        prompter,
        {
          message: terminalText`${action} ${new Intl.ListFormat("en").format(targets)}?`,
          initialValue: false,
          requiresInteractiveConfirmation: true,
        },
        policy,
      )
    ) {
      const removed: string[] = [];
      const current =
        darwinUserServices.length || backups.length
          ? (await findExtraGatewayServices(process.env)).services.filter(
              (svc) => svc.legacy && svc.scope === "user",
            )
          : [];
      for (const service of darwinUserServices) {
        if (
          !current.some(
            (svc) => svc.label === service.label && svc.sourcePath === service.plistPath,
          ) ||
          !(await matchesLegacyLaunchAgent(service))
        ) {
          failed.push(`${service.label} (could not verify the service after confirmation)`);
          continue;
        }
        const result = await cleanupLegacyLaunchdService(service);
        if (result.status === "removed") {
          const { label } = service;
          removed.push(result.destination ? `${label} -> ${result.destination}` : label);
        } else {
          failed.push(`${service.label} (${result.reason})`);
        }
      }
      const linux = await cleanupLegacyLinuxUserServices(linuxUserServices, runtime);
      removed.push(...linux.removed);
      failed.push(...linux.failed);
      for (const file of backups) {
        if (!current.some((svc) => svc.sourcePath === file)) {
          failed.push(`${file} (could not confirm the service is still absent)`);
          continue;
        }
        try {
          await fs.unlink(file);
          removed.push(file);
        } catch {
          failed.push(`${file} (could not remove backup)`);
        }
      }
      if (removed.length > 0) {
        note(
          removed.map((line) => `- ${line}`).join("\n"),
          names.length ? "Legacy gateway removed" : "Legacy gateway files removed",
        );
      }
    }
  }
  if (failed.length > 0) {
    note(failed.map((line) => `- ${line}`).join("\n"), "Legacy gateway cleanup skipped");
  }

  const cleanupHints = renderGatewayServiceCleanupHints(
    extraServices.filter((service) => service.legacy !== true),
  );
  if (cleanupHints.length > 0) {
    note(
      cleanupHints.map((hint) => `- ${hint}`).join("\n"),
      process.platform === "darwin" ? "Cleanup hints" : "Inspection hints",
    );
  }

  note(
    [
      "Recommendation: run a single gateway per machine for most setups.",
      "One gateway supports multiple agents.",
      "If you need multiple gateways (e.g., a rescue bot on the same host), isolate ports + config/state (see docs: /gateway#multiple-gateways-same-host).",
    ].join("\n"),
    "Gateway recommendation",
  );
}
