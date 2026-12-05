import path from "node:path";
import { listAgentEntries } from "../../agents/agent-scope-config.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { formatCliJsonFailure } from "../../cli/failure-output.js";
import { resolveGatewayPort } from "../../config/config.js";
import { logConfigUpdated } from "../../config/logging.js";
import { isDefaultStateDir, resolveStateDir } from "../../config/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GatewayServiceLoadState } from "../../daemon/service-types.js";
import { resolveGatewayAuthToken } from "../../gateway/auth-token-resolution.js";
import { resolveCanonicalConfiguredSecretInputWithFallback } from "../../gateway/resolve-configured-secret-input-string.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { redactSecrets } from "../../logging/redact.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { ExitError, type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { resolveUserPath } from "../../utils.js";
import { DEFAULT_GATEWAY_DAEMON_RUNTIME } from "../daemon-runtime.js";
import { resolveGatewayStartupTiming } from "../gateway-startup-timing.js";
import {
  ensureOnboardingAgentWorkspace,
  resolveOnboardingAgentTarget,
  resolveOnboardingSetupTarget,
} from "../onboard-agent-target.js";
import {
  applyLocalSetupWorkspaceConfig,
  applySkipBootstrapConfig,
  describeSetupToolProfile,
  resolveOnboardingWorkspaceConflict,
} from "../onboard-config.js";
import {
  applyWizardMetadata,
  DEFAULT_WORKSPACE,
  probeGatewayReachable,
  resolveLocalControlUiProbeLinks,
  waitForGatewayReachable,
} from "../onboard-helpers.js";
import { enableDefaultOnboardingInternalHooks } from "../onboard-hooks.js";
import { rejectOnboardingOption } from "../onboard-options.js";
import type { OnboardOptions } from "../onboard-types.js";
import { commitNonInteractiveOnboardConfig } from "./config-write.js";
import { applyNonInteractiveGatewayConfig } from "./local/gateway-config.js";

type GatewayHealthFailureDiagnostics = {
  service?: {
    label: string;
    loaded: boolean | null;
    loadState: GatewayServiceLoadState;
    loadedText: string;
    runtimeStatus?: string;
    state?: string;
    pid?: number;
    lastExitStatus?: number;
    lastExitReason?: string;
  };
  lastGatewayError?: string;
  inspectError?: string;
};

type GatewayHealthFailureClassification =
  | "not-listening"
  | "auth-mismatch"
  | "service-missing"
  | "service-stopped"
  | "startup-blocked"
  | "module-missing";

function formatGatewayRuntimeSummary(
  diagnostics: GatewayHealthFailureDiagnostics | undefined,
): string | undefined {
  const service = diagnostics?.service;
  if (!service?.runtimeStatus) {
    return undefined;
  }
  const parts = [service.runtimeStatus];
  if (typeof service.pid === "number") {
    parts.push(`pid ${service.pid}`);
  }
  if (service.state) {
    parts.push(`state ${service.state}`);
  }
  if (typeof service.lastExitStatus === "number") {
    parts.push(`last exit ${service.lastExitStatus}`);
  }
  if (service.lastExitReason) {
    parts.push(`reason ${service.lastExitReason}`);
  }
  return parts.join(", ");
}

function classifyGatewayHealthFailure(params: {
  detail?: string;
  diagnostics?: GatewayHealthFailureDiagnostics;
}): GatewayHealthFailureClassification | undefined {
  const detail = params.detail ?? "";
  const connectionRefused = /\b(?:econnrefused|connection refused|connect refused)\b/i.test(detail);
  const lastGatewayError = params.diagnostics?.lastGatewayError ?? "";
  const combined = `${detail}\n${lastGatewayError}`;
  // Classify from both the active probe and the daemon's last error so a fast
  // restart failure still gets the same recovery hint as a direct probe error.
  if (
    /\b(?:unauthorized|forbidden|invalid token|invalid password|auth mismatch)\b/i.test(combined)
  ) {
    return "auth-mismatch";
  }
  if (
    /\b(?:runtime[- ]deps?|runtime dependencies|cannot find (?:module|package)|(?:err_)?module_not_found|sqlite-vec|loadextension)\b/i.test(
      combined,
    )
  ) {
    return "module-missing";
  }
  if (params.diagnostics?.service?.loadState.status === "not-loaded" && connectionRefused) {
    return "service-missing";
  }
  const runtimeStatus = params.diagnostics?.service?.runtimeStatus;
  if (
    runtimeStatus &&
    runtimeStatus !== "running" &&
    runtimeStatus !== "active" &&
    connectionRefused
  ) {
    return "service-stopped";
  }
  if (lastGatewayError.trim()) {
    return "startup-blocked";
  }
  if (connectionRefused) {
    return "not-listening";
  }
  return undefined;
}

function recoveryHintForGatewayHealthFailure(
  classification: GatewayHealthFailureClassification | undefined,
): string | undefined {
  switch (classification) {
    case "auth-mismatch":
    case "module-missing":
      return `Fix: run \`${formatCliCommand("openclaw doctor --fix")}\`.`;
    case "service-missing":
      return `Fix: run \`${formatCliCommand("openclaw gateway install --force")}\`.`;
    case "service-stopped":
      return `Fix: run \`${formatCliCommand("openclaw gateway restart")}\`.`;
    case "startup-blocked":
      return `Fix: run \`${formatCliCommand("openclaw gateway status --deep")}\`.`;
    case "not-listening":
      return `Fix: start \`${formatCliCommand("openclaw gateway run")}\`, or run \`${formatCliCommand("openclaw gateway restart")}\` for a managed gateway.`;
    default:
      return undefined;
  }
}

function logNonInteractiveOnboardingFailure(params: {
  opts: OnboardOptions;
  runtime: RuntimeEnv;
  mode: "local" | "remote";
  phase: string;
  message: string;
  detail?: string;
  hints?: string[];
  gateway?: {
    wsUrl?: string;
    httpUrl?: string;
  };
  installDaemon?: boolean;
  daemonInstall?: {
    requested: boolean;
    installed: boolean;
    skippedReason?: string;
  };
  daemonRuntime?: string;
  diagnostics?: GatewayHealthFailureDiagnostics;
  informational?: boolean;
}) {
  const classification = classifyGatewayHealthFailure({
    detail: params.detail,
    diagnostics: params.diagnostics,
  });
  const callerHints = params.hints?.filter(Boolean) ?? [];
  // A caller-supplied Fix has phase context that the generic classification cannot know.
  const recoveryHint = callerHints.some((hint) => hint.startsWith("Fix:"))
    ? undefined
    : recoveryHintForGatewayHealthFailure(classification);
  const hints = [...(recoveryHint ? [recoveryHint] : []), ...callerHints];
  const output = redactSecrets({
    message: params.message,
    detail: params.detail,
    hints,
    gateway: params.gateway,
    daemonInstall: params.daemonInstall,
    daemonRuntime: params.daemonRuntime,
    diagnostics: params.diagnostics,
  });
  const gatewayRuntime = formatGatewayRuntimeSummary(output.diagnostics);
  const service = output.diagnostics?.service;
  const serviceLoadText = service
    ? service.loadState.status === "loaded"
      ? service.loadedText
      : service.loadState.status.replace("-", " ")
    : undefined;

  if (params.opts.json) {
    writeRuntimeJson(params.runtime, {
      ...formatCliJsonFailure(output.message),
      mode: params.mode,
      phase: params.phase,
      message: output.message,
      classification,
      detail: output.detail,
      gateway: output.gateway,
      installDaemon: Boolean(params.installDaemon),
      daemonInstall: output.daemonInstall,
      daemonRuntime: output.daemonRuntime,
      diagnostics: output.diagnostics,
      hints: output.hints.length > 0 ? output.hints : undefined,
    });
    return;
  }

  const lines = [
    output.message,
    classification ? `Classification: ${classification}` : undefined,
    output.detail ? `Last check: ${output.detail}` : undefined,
    service ? `Service: ${service.label} (${serviceLoadText})` : undefined,
    gatewayRuntime ? `Runtime: ${gatewayRuntime}` : undefined,
    output.diagnostics?.lastGatewayError
      ? `Recent Gateway log error (may be from an earlier run): ${output.diagnostics.lastGatewayError}`
      : undefined,
    output.diagnostics?.inspectError
      ? `Diagnostics warning: ${output.diagnostics.inspectError}`
      : undefined,
    output.hints.length > 0 ? output.hints.join("\n") : undefined,
  ]
    .filter(Boolean)
    .join("\n");

  if (params.informational) {
    params.runtime.log(lines);
  } else {
    params.runtime.error(lines);
  }
}

async function collectGatewayHealthFailureDiagnostics(): Promise<
  GatewayHealthFailureDiagnostics | undefined
> {
  const diagnostics: GatewayHealthFailureDiagnostics = {};

  try {
    // Load daemon diagnostics only on failure; successful setup should not pay
    // the service/log inspection cost or import daemon-specific modules.
    const { readGatewayServiceState, resolveGatewayService } =
      await import("../../daemon/service.js");
    const service = resolveGatewayService();
    const state = await readGatewayServiceState(service, { env: process.env });
    const runtime = state.runtime;
    const loaded =
      state.loadState.status === "unknown" ? null : state.loadState.status === "loaded";
    diagnostics.service = {
      label: service.label,
      loaded,
      loadState: state.loadState,
      loadedText: service.loadedText,
      runtimeStatus: runtime?.status,
      state: runtime?.state,
      pid: runtime?.pid,
      lastExitStatus: runtime?.lastExitStatus,
      lastExitReason: runtime?.lastExitReason,
    };
  } catch (err) {
    diagnostics.inspectError = `service diagnostics failed: ${String(err)}`;
  }

  try {
    const { readLastGatewayErrorLine } = await import("../../daemon/diagnostics.js");
    diagnostics.lastGatewayError = (await readLastGatewayErrorLine(process.env)) ?? undefined;
  } catch (err) {
    diagnostics.inspectError = diagnostics.inspectError
      ? `${diagnostics.inspectError}; log diagnostics failed: ${String(err)}`
      : `log diagnostics failed: ${String(err)}`;
  }

  return diagnostics.service || diagnostics.lastGatewayError || diagnostics.inspectError
    ? diagnostics
    : undefined;
}

/** Resolves the auth material used by the post-setup gateway health probe. */
async function resolveGatewayHealthProbeAuth(
  nextConfig: OpenClawConfig,
): Promise<{ token?: string; password?: string; unresolvedRefReason?: string }> {
  if (
    nextConfig.gateway?.auth?.mode === "password" ||
    nextConfig.gateway?.auth?.mode === "trusted-proxy"
  ) {
    // Proxy mode's local password uses the same resolver as password mode;
    // unresolved configured refs must not fall back to ambient credentials.
    const resolved = await resolveCanonicalConfiguredSecretInputWithFallback({
      config: nextConfig,
      env: process.env,
      value: nextConfig.gateway.auth.password,
      path: "gateway.auth.password",
      unresolvedReasonStyle: "detailed",
      readFallback: () => process.env.OPENCLAW_GATEWAY_PASSWORD,
    });
    return {
      password: resolved.value,
      unresolvedRefReason: resolved.unresolvedRefReason,
    };
  }

  const resolved = await resolveGatewayAuthToken({
    cfg: nextConfig,
    env: process.env,
    unresolvedReasonStyle: "detailed",
  });
  const probeAuth: { token?: string; unresolvedRefReason?: string } = {};
  if (resolved.token) {
    probeAuth.token = resolved.token;
  }
  if (resolved.unresolvedRefReason) {
    probeAuth.unresolvedRefReason = resolved.unresolvedRefReason;
  }
  return probeAuth;
}

/** Commits setup while onboarding owns the plugin lifecycle lease. */
export async function prepareNonInteractiveLocalSetup(params: {
  opts: OnboardOptions;
  runtime: RuntimeEnv;
  baseConfig: OpenClawConfig;
  sourceConfigBeforeMigrations: OpenClawConfig;
  baseHash?: string;
}) {
  const { opts, runtime, baseConfig, sourceConfigBeforeMigrations, baseHash } = params;
  const mode = "local" as const;

  const implicitWorkspaceDir = isDefaultStateDir(process.env)
    ? DEFAULT_WORKSPACE
    : path.join(resolveStateDir(process.env), "workspace");
  const requestedWorkspaceDir = resolveUserPath(
    (
      opts.workspace?.trim() ||
      baseConfig.agents?.defaults?.workspace?.trim() ||
      process.env.OPENCLAW_WORKSPACE_DIR?.trim() ||
      implicitWorkspaceDir
    ).trim(),
  );
  // Injected main is not authored membership; legacy workspace state still owns its guard.
  const hasAuthoredRoster = listAgentEntries(sourceConfigBeforeMigrations).length > 0;
  if (opts.team && hasAuthoredRoster) {
    rejectOnboardingOption(
      opts,
      runtime,
      "An agent roster already exists. Use `openclaw agents team create` to add a team.",
    );
    return undefined;
  }
  const firstAgentName = opts.agentName ?? (opts.team ? "coordinator" : "main");
  const workspaceConflict = resolveOnboardingWorkspaceConflict(
    sourceConfigBeforeMigrations,
    requestedWorkspaceDir,
  );
  const workspaceDir = workspaceConflict?.currentWorkspaceDir ?? requestedWorkspaceDir;
  if (workspaceConflict) {
    runtime.error(
      [
        "Warning: existing agents keep their current workspace during non-interactive onboarding.",
        `Current workspace: ${workspaceConflict.currentWorkspaceDir}`,
        `Requested workspace: ${workspaceConflict.requestedWorkspaceDir}`,
        `Run \`${formatCliCommand("openclaw onboard --classic")}\` to confirm moving the existing agent fleet.`,
      ].join("\n"),
    );
  }

  let nextConfig: OpenClawConfig = applyLocalSetupWorkspaceConfig(
    baseConfig,
    requestedWorkspaceDir,
    { allowWorkspaceChange: !hasAuthoredRoster && !workspaceConflict },
  );
  if (opts.skipBootstrap) {
    nextConfig = applySkipBootstrapConfig(nextConfig);
  }
  // Workspace defaults are already staged above; provider discovery must use
  // that requested owner before first-agent creation is allowed to write.
  const authTarget = resolveOnboardingSetupTarget(
    nextConfig,
    !hasAuthoredRoster && (opts.agentName || opts.team)
      ? {
          name: firstAgentName,
          workspaceDir: opts.team
            ? path.join(workspaceDir, normalizeAgentId(firstAgentName))
            : workspaceDir,
        }
      : undefined,
  );

  const inferredAuthChoice = opts.authChoice
    ? undefined
    : (await import("./local/auth-choice-inference.js")).inferAuthChoiceFromFlags(opts, {
        config: nextConfig,
        workspaceDir: authTarget.workspaceDir,
        env: process.env,
      });
  if (!opts.authChoice && inferredAuthChoice && inferredAuthChoice.matches.length > 1) {
    // Multiple provider flags make implicit auth selection ambiguous; require a
    // single explicit --auth-choice rather than choosing by flag order.
    const message = [
      "Multiple API key flags were provided for non-interactive setup.",
      "Use a single provider flag or pass --auth-choice explicitly.",
      `Flags: ${inferredAuthChoice.matches.map((match) => match.label).join(", ")}`,
    ].join("\n");
    rejectOnboardingOption(opts, runtime, message);
    return undefined;
  }
  const authChoice = opts.authChoice ?? inferredAuthChoice?.choice ?? "skip";

  // Validate the complete Gateway proposal before provider methods or first-
  // agent creation can write credentials, config, or workspace state.
  const gatewayResult = await applyNonInteractiveGatewayConfig({
    nextConfig,
    opts,
    runtime,
    defaultPort: resolveGatewayPort(baseConfig),
  });
  if (!gatewayResult) {
    return undefined;
  }
  nextConfig = gatewayResult.nextConfig;
  // Preserve existing skill install config when the operator opted out of the
  // skills setup phase for this non-interactive run.
  if (!opts.skipSkills) {
    nextConfig = {
      ...nextConfig,
      skills: {
        ...nextConfig.skills,
        install: {
          ...nextConfig.skills?.install,
          nodeManager: opts.nodeManager ?? nextConfig.skills?.install?.nodeManager ?? "npm",
        },
      },
    };
  }

  if (authChoice !== "skip") {
    // Setup owns legacy recovery; runtime credential reads remain SQLite-only.
    const { repairAuthProfileMigration } = await import("../doctor/auth-profile-repair.js");
    const migration = await repairAuthProfileMigration({
      cfg: nextConfig,
      prompter: { shouldRepair: true, confirmAutoFix: async () => true },
    });
    nextConfig = migration.config;
    for (const change of [...migration.storeChanges, ...migration.changes]) {
      runtime.log(change);
    }
    for (const warning of migration.warnings) {
      runtime.error(`Warning: ${warning}`);
    }
    // Auth-choice handling is loaded only when needed so skip-only onboarding
    // avoids provider plugin discovery and credential helper imports.
    const { applyNonInteractiveAuthChoice } = await import("./local/auth-choice.js");
    const nextConfigAfterAuth = await applyNonInteractiveAuthChoice({
      nextConfig,
      authChoice,
      opts,
      runtime,
      baseConfig,
      target: authTarget,
    });
    if (!nextConfigAfterAuth) {
      return undefined;
    }
    nextConfig = nextConfigAfterAuth;
  }

  if (!opts.skipHooks) {
    nextConfig = enableDefaultOnboardingInternalHooks(nextConfig);
  }

  const { ensureOnboardingAgent } = await import("../onboard-agent.js");
  const created = await ensureOnboardingAgent({
    config: nextConfig,
    workspace: workspaceDir,
    baseConfig,
    firstAgent: { name: firstAgentName, ...(opts.team ? { team: true } : {}) },
    expectedConfigHash: baseHash ?? null,
  });
  for (const warning of created.sessionMigrationWarnings ?? []) {
    runtime.log(`Warning: ${warning}`);
  }
  nextConfig = applyLocalSetupWorkspaceConfig(created.config, requestedWorkspaceDir);
  // First-agent creation is the first permitted config mutation. Preserve its
  // resulting hash so the canonical wizard write still rejects foreign edits.
  const effectiveBaseHash = created.configHash ?? baseHash;
  if (opts.skipBootstrap) {
    nextConfig = applySkipBootstrapConfig(nextConfig);
  }

  const finalTarget = resolveOnboardingAgentTarget(nextConfig, created.agentId);
  await ensureOnboardingAgentWorkspace(finalTarget, runtime, {
    skipBootstrap: Boolean(nextConfig.agents?.defaults?.skipBootstrap),
    skipOptionalBootstrapFiles: nextConfig.agents?.defaults?.skipOptionalBootstrapFiles,
  });

  nextConfig = applyWizardMetadata(nextConfig, { command: "onboard", mode });
  const committed = await commitNonInteractiveOnboardConfig({
    nextConfig,
    baseConfig: created.configBase,
    baseHash: effectiveBaseHash,
    reset: opts.reset,
  });
  logConfigUpdated(runtime);
  const { initializeFreshDaemonRuntimePinMigration } =
    await import("../../infra/state-migrations.daemon-runtime-pins.js");
  initializeFreshDaemonRuntimePinMigration(process.env);

  return { opts, runtime, committed, gatewayResult, finalTarget, authChoice, mode };
}

export async function finishNonInteractiveLocalSetup({
  opts,
  runtime,
  committed,
  gatewayResult,
  finalTarget,
  authChoice,
  mode,
}: NonNullable<Awaited<ReturnType<typeof prepareNonInteractiveLocalSetup>>>) {
  const nextConfig = committed.nextConfig;
  const daemonRuntimeRaw = opts.daemonRuntime ?? DEFAULT_GATEWAY_DAEMON_RUNTIME;
  let daemonInstallStatus: Parameters<
    typeof logNonInteractiveOnboardingFailure
  >[0]["daemonInstall"];
  let gatewayNotRunning = false;
  if (opts.installDaemon) {
    const { installGatewayDaemonNonInteractive } = await import("./local/daemon-install.js");
    const daemonInstall = await installGatewayDaemonNonInteractive({
      nextConfig,
      opts,
      runtime,
      port: gatewayResult.port,
    });
    daemonInstallStatus = {
      requested: true,
      installed: daemonInstall.installed,
      ...(!daemonInstall.installed ? { skippedReason: daemonInstall.skippedReason } : {}),
    };
    if (!daemonInstall.installed) {
      // Skipping the health probe must not turn a requested install failure
      // into successful onboarding.
      logNonInteractiveOnboardingFailure({
        opts,
        runtime,
        mode,
        phase: "daemon-install",
        message:
          daemonInstall.skippedReason === "systemd-user-unavailable"
            ? "Gateway service install is unavailable because systemd user services are not reachable in this Linux session."
            : "Gateway service install did not complete successfully.",
        installDaemon: true,
        daemonInstall: daemonInstallStatus,
        daemonRuntime: daemonRuntimeRaw,
        hints:
          daemonInstall.skippedReason === "systemd-user-unavailable"
            ? [
                "Fix: rerun without `--install-daemon` for one-shot setup, or enable a working user-systemd session and retry.",
                "If your auth profile uses env-backed refs, keep those env vars set in the shell that runs `openclaw gateway run` or `openclaw agent --local`.",
              ]
            : [`Run \`${formatCliCommand("openclaw gateway status --deep")}\` for more detail.`],
      });
      runtime.exit(1);
      return;
    }
  }

  if (!opts.skipHealth) {
    const { healthCommandNonExiting } = await import("../health.js");
    const links = resolveLocalControlUiProbeLinks({
      bind: gatewayResult.bind as "auto" | "lan" | "loopback" | "custom" | "tailnet",
      port: gatewayResult.port,
      customBindHost: nextConfig.gateway?.customBindHost,
      basePath: undefined,
      tlsEnabled: nextConfig.gateway?.tls?.enabled === true,
    });
    const healthFailureContext = {
      opts,
      runtime,
      mode,
      phase: "gateway-health",
      gateway: { wsUrl: links.wsUrl, httpUrl: links.httpUrl },
      installDaemon: Boolean(opts.installDaemon),
      daemonInstall: daemonInstallStatus,
      daemonRuntime: opts.installDaemon ? daemonRuntimeRaw : undefined,
    };
    const startupTiming = opts.installDaemon
      ? resolveGatewayStartupTiming()
      : { deadlineMs: 15_000 };
    const probeAuth = await resolveGatewayHealthProbeAuth(nextConfig);
    // Compare the hello against this write, not a cached pair of Gateway revisions.
    const { loadGatewayConfigRevisionProjector } =
      await import("../../gateway/config-revision-token.js");
    const { hashRuntimeConfigValue } = await import("../../config/runtime-snapshot-value-fact.js");
    const expectedAppliedConfigHash = committed.persistedSourceConfig
      ? (await loadGatewayConfigRevisionProjector()).projectResolvedHash(
          hashRuntimeConfigValue(committed.persistedSourceConfig),
        )
      : null;
    const probeParams = {
      expectedAppliedConfigHash,
      url: links.wsUrl,
      token: probeAuth.token,
      password: probeAuth.password,
    };
    const probe =
      opts.installDaemon === false
        ? await probeGatewayReachable(probeParams)
        : await waitForGatewayReachable({ ...probeParams, ...startupTiming });
    if (!probe.ok) {
      // Non-daemon setup attaches to an existing gateway, so collect expensive
      // daemon diagnostics only when this run was responsible for installing it.
      const detail =
        [probe.detail, probeAuth.unresolvedRefReason].filter(Boolean).join("\n") || undefined;
      const diagnostics = opts.installDaemon
        ? await collectGatewayHealthFailureDiagnostics()
        : undefined;
      const explicitlySkippedAbsentGateway =
        opts.installDaemon === false &&
        classifyGatewayHealthFailure({ detail, diagnostics }) === "not-listening";
      if (explicitlySkippedAbsentGateway && !opts.json) {
        runtime.log(
          "Setup complete; gateway was not installed or started because daemon installation was explicitly skipped.",
        );
      }
      if (!explicitlySkippedAbsentGateway || !opts.json) {
        logNonInteractiveOnboardingFailure({
          ...healthFailureContext,
          message: `Gateway readiness was not confirmed at ${links.wsUrl}.`,
          detail,
          diagnostics,
          hints: !opts.installDaemon
            ? [
                "Non-interactive local setup only waits for an already-running gateway unless you pass `--install-daemon` to `openclaw onboard`.",
                `Fix: start \`${formatCliCommand("openclaw gateway run")}\`, re-run \`${formatCliCommand("openclaw onboard --install-daemon")}\`, or use \`${formatCliCommand("openclaw onboard --skip-health")}\`.`,
                process.platform === "win32"
                  ? "Native Windows managed gateway install tries Scheduled Tasks first and falls back to a per-user Startup-folder login item when task creation is denied."
                  : undefined,
              ].filter((value): value is string => Boolean(value))
            : [`Run \`${formatCliCommand("openclaw gateway status --deep")}\` for more detail.`],
          informational: explicitlySkippedAbsentGateway,
        });
      }
      if (!explicitlySkippedAbsentGateway) {
        runtime.exit(1);
        return;
      }
      gatewayNotRunning = true;
    } else {
      // In --json mode healthCommand's human text must stay off stdout; capture
      // it so a failure still surfaces the printed diagnostic in the payload.
      const capturedHealthLines: string[] = [];
      const healthRuntime: RuntimeEnv = opts.json
        ? {
            ...runtime,
            log: (...args: unknown[]) => {
              capturedHealthLines.push(args.map(String).join(" "));
            },
          }
        : runtime;
      try {
        await healthCommandNonExiting(
          {
            json: false,
            requireReady: true,
            timeoutMs: opts.installDaemon && process.platform === "win32" ? 90_000 : 10_000,
            config: nextConfig,
            // Keep derived credentials on the Gateway configured by this setup run.
            localPortOverride: gatewayResult.port,
            token: probeAuth.token,
            password: probeAuth.password,
          },
          healthRuntime,
        );
      } catch (err) {
        // Route health failures through the flow's failure owner so the JSON
        // contract emits a structured payload instead of dying mid-command.
        const detail =
          err instanceof ExitError
            ? capturedHealthLines.join("\n") || undefined
            : formatErrorMessage(err);
        logNonInteractiveOnboardingFailure({
          ...healthFailureContext,
          message: `Gateway is reachable at ${links.wsUrl}, but the health check failed.`,
          detail,
          hints: [`Run \`${formatCliCommand("openclaw health")}\` for full diagnostics.`],
        });
        runtime.exit(1);
        return;
      }
    }
  }

  if (opts.json) {
    writeRuntimeJson(runtime, {
      ok: true,
      mode,
      workspace: finalTarget.workspaceDir,
      authChoice,
      gateway: {
        port: gatewayResult.port,
        bind: gatewayResult.bind,
        authMode: gatewayResult.authMode,
        tailscaleMode: gatewayResult.tailscaleMode,
        ...(gatewayNotRunning ? { reachable: false } : {}),
      },
      installDaemon: Boolean(opts.installDaemon),
      daemonInstall: daemonInstallStatus,
      daemonRuntime: opts.installDaemon ? daemonRuntimeRaw : undefined,
      skipSkills: Boolean(opts.skipSkills),
      skipHealth: Boolean(opts.skipHealth),
    });
  }

  if (!opts.json) {
    const toolProfileLine = describeSetupToolProfile(nextConfig, finalTarget.agentId);
    if (toolProfileLine) {
      runtime.log(toolProfileLine);
    }
    runtime.log(
      `Tip: run \`${formatCliCommand("openclaw configure --section web")}\` to store your Brave API key for web_search. Docs: https://docs.openclaw.ai/tools/web`,
    );
  }
}
