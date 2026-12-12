import type { DoctorOptions } from "../commands/doctor-prompter.js";
import { shouldManageGatewayService } from "../commands/doctor-service-repair-policy.js";
import { shouldDeferConfiguredPluginInstallRepair } from "../commands/doctor/shared/update-phase.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runFinalConfigValidationHealth } from "./doctor-config-validation-findings.js";
import { hasActiveGatewayExecCredential } from "./doctor-gateway-exec-credential.js";
import {
  prepareCoreHealthFindingNote,
  runBundledHealthFindingNote,
  runCoreHealthFindingNote,
} from "./doctor-health-contribution-core.js";
import { checkWriteConfigHealthPending } from "./doctor-health-contribution-runners.config-plan.js";
import {
  collectWriteConfigHealthFindings,
  runWriteConfigHealth,
} from "./doctor-health-contribution-runners.config.js";
import {
  checkGatewayServicesRepairPending,
  repairsGatewayDaemon,
  runBrowserHealth,
  runBundleLspEnvHealth,
  runDevicePairingHealth,
  runGatewayDaemonHealth,
  runGatewayServicesHealth,
  runHostDesktopHealth,
  runGitHubProjectHealth,
  runOpenAIOAuthTlsHealth,
  runSecurityHealth,
  runStartupChannelMaintenanceHealth,
  runWebFetchProxyHealth,
  runWhatsappResponsivenessHealth,
} from "./doctor-health-contribution-runners.gateway.js";
import { runMemorySearchHealthContribution } from "./doctor-health-contribution-runners.workspace.js";
import type {
  DoctorHealthCheckContext,
  DoctorHealthContribution,
  DoctorHealthFlowContext,
} from "./doctor-health-contribution-types.js";
import {
  recordDoctorHealthWarnings,
  renderStructuredHealthFindings,
  createDoctorHealthContribution,
  createDoctorReportContribution,
} from "./doctor-health-contribution.js";
import {
  checkSystemdLingerRepairPending,
  detectSystemdLingerFindings,
  runSystemdLingerHealth,
} from "./doctor-systemd-linger.js";
import { resolveDoctorWorkspaceSuggestionScopes } from "./doctor-workspace-suggestion-scopes.js";

type PluginVersionRestartReadiness =
  import("../plugins/plugin-version-drift.js").PluginVersionRestartReadiness;

async function collectWorkspaceStatusPluginVersionReadiness(params: {
  cfg: OpenClawConfig;
  options?: Pick<DoctorOptions, "allowExec" | "deep" | "nonInteractive">;
}): Promise<PluginVersionRestartReadiness | undefined> {
  if (params.cfg.gateway?.mode === "remote" || !(await shouldManageGatewayService())) {
    return undefined;
  }
  try {
    const { gatherDaemonStatus } = await import("../cli/daemon-cli/status.gather.js");
    const status = await gatherDaemonStatus({
      rpc: { timeout: params.options?.nonInteractive === true ? "3000" : "10000", json: true },
      probe: true,
      requireRpc: false,
      deep: params.options?.deep === true,
      allowExecSecretRefs: params.options?.allowExec === true,
      pluginVersionTarget: "restart",
    });
    if (status.pluginVersionRestartReadiness?.status === "resolved") {
      const { resolvePluginVersionDriftTargets } =
        await import("../plugins/plugin-version-drift.js");
      return {
        ...status.pluginVersionRestartReadiness,
        report: await resolvePluginVersionDriftTargets(status.pluginVersionRestartReadiness.report),
      };
    }
    return status.pluginVersionRestartReadiness;
  } catch {
    // The core Gateway health check owns general collection failures. Without status we
    // cannot establish that a managed service and version-bound plugin make this check apply.
    return undefined;
  }
}

const CHANNEL_PACKAGE_STATE_CAPABILITIES_CHECK_ID =
  "core/doctor/channel-package-state-capabilities";

function heartbeatRetirementInputs(ctx: DoctorHealthFlowContext) {
  return {
    cfg: ctx.configResult.heartbeatMigrationSource ?? ctx.cfg,
    shouldRepair: ctx.prompter.shouldRepair,
    env: ctx.env,
  };
}

async function runHeartbeatRetirementHealth(ctx: DoctorHealthFlowContext): Promise<void> {
  const { maybeMigrateHeartbeatCadenceToCron } =
    await import("../commands/doctor-heartbeat-retirement.js");
  await maybeMigrateHeartbeatCadenceToCron(heartbeatRetirementInputs(ctx));
}

/** Both heartbeat contributions run the same retirement; the second finds the first's result. */
async function checkHeartbeatRetirementContributionPending(ctx: DoctorHealthFlowContext) {
  const { checkHeartbeatRetirementPending } =
    await import("../commands/doctor-heartbeat-retirement.js");
  return checkHeartbeatRetirementPending(heartbeatRetirementInputs(ctx));
}

export function resolveFinalDoctorHealthContributions(params: {
  runShellCompletionHealth: (ctx: DoctorHealthFlowContext) => Promise<void>;
  runGatewayHealthChecks: (ctx: DoctorHealthFlowContext) => Promise<void>;
}): DoctorHealthContribution[] {
  return [
    createDoctorHealthContribution("doctor:gateway-services", "Gateway services", {
      healthCheckIds: [
        "core/doctor/gateway-services/extra",
        "core/doctor/gateway-services/platform-notes",
      ],
      pending: checkGatewayServicesRepairPending,
      run: runGatewayServicesHealth,
    }),
    createDoctorHealthContribution("doctor:host-desktop", "Host desktop", {
      updateWork: { kind: "standalone" },
      healthChecks: {
        description: "Gateway-host desktop enablement, reachability, and RFB security state.",
        defaultEnabled: false,
        async detect(ctx) {
          const { collectHostDesktopHealthFindings } =
            await import("../commands/doctor-host-desktop.js");
          return collectHostDesktopHealthFindings(ctx.cfg);
        },
      },
      async pending(ctx) {
        const { checkHostDesktopRepairPending } =
          await import("../commands/doctor-host-desktop.js");
        return checkHostDesktopRepairPending(ctx.cfg, ctx.prompter);
      },
      run: runHostDesktopHealth,
    }),
    createDoctorHealthContribution("doctor:default-account-routing", "Default account routing", {
      updateWork: { kind: "inspection", scope: "run" },
      healthChecks: {
        description: "Multi-account channels have explicit default routing or complete bindings.",
        defaultEnabled: false,
        async detect(ctx) {
          const {
            collectMissingDefaultAccountBindingWarnings,
            collectMissingExplicitDefaultAccountWarnings,
          } = await import("../commands/doctor/shared/default-account-warnings.js");
          return [
            ...collectMissingDefaultAccountBindingWarnings(ctx.cfg),
            ...collectMissingExplicitDefaultAccountWarnings(ctx.cfg),
          ].map((message) => ({
            checkId: "core/doctor/default-account-routing",
            severity: "warning" as const,
            message: message.replace(/^- /, "").trim(),
          }));
        },
      },
    }),
    createDoctorHealthContribution(
      "doctor:channel-package-state-capabilities",
      "Channel package-state capabilities",
      {
        healthChecks: {
          id: CHANNEL_PACKAGE_STATE_CAPABILITIES_CHECK_ID,
          description: "Declared channel package-state checker modules must load.",
          defaultEnabled: true,
          async detect(ctx) {
            if (shouldDeferConfiguredPluginInstallRepair(ctx.env ?? process.env)) {
              return [];
            }
            const { collectBundledChannelPackageStateLoadFailures } =
              await import("../channels/plugins/package-state-probes.js");
            return collectBundledChannelPackageStateLoadFailures().map((failure) => ({
              checkId: CHANNEL_PACKAGE_STATE_CAPABILITIES_CHECK_ID,
              severity: "warning" as const,
              message: `Plugin ${failure.pluginId} declared ${failure.metadataKey}, but its checker failed to load: ${failure.detail}`,
              target: failure.pluginId,
              requirement: "declared-channel-package-state-capability-loadable",
              fixHint: `Rebuild or reinstall plugin ${failure.pluginId}, then rerun \`openclaw doctor\`.`,
            }));
          },
        },
      },
    ),
    createDoctorHealthContribution(
      "doctor:startup-channel-maintenance",
      "Startup channel maintenance",
      {
        healthChecks: [
          {
            id: "core/doctor/channel-plugin-blockers",
            description: "Configured channels must have loadable backing channel plugins.",
            defaultEnabled: false,
            async detect(ctx) {
              const {
                channelPluginBlockerHitToHealthFinding,
                scanConfiguredChannelPluginBlockers,
              } = await import("../commands/doctor/shared/channel-plugin-blockers.js");
              return scanConfiguredChannelPluginBlockers(ctx.cfg, process.env).map(
                channelPluginBlockerHitToHealthFinding,
              );
            },
          },
          {
            id: "core/doctor/channel-preview-warnings",
            description: "Channel doctor preview warnings are captured as structured findings.",
            defaultEnabled: false,
            async detect(ctx) {
              const { collectChannelPreviewWarningHealthFindings } =
                await import("./doctor-startup-channel-maintenance.js");
              return collectChannelPreviewWarningHealthFindings({
                cfg: ctx.cfg,
                allowExec: ctx.allowExecSecretRefs === true,
              });
            },
          },
        ],
        async pending(ctx) {
          const { listChannelPluginStartupMaintenance } =
            await import("../channels/plugins/lifecycle-startup.js");
          return ctx.prompter.shouldRepair && listChannelPluginStartupMaintenance().length > 0
            ? "work"
            : "none";
        },
        run: runStartupChannelMaintenanceHealth,
      },
    ),
    createDoctorHealthContribution("doctor:security", "Security", {
      pending: "diagnostic-only",
      placement: "after-restart",
      updateWork: { kind: "inspection", scope: "agent" },
      healthCheckIds: ["core/doctor/security"],
      run: runSecurityHealth,
    }),
    createDoctorHealthContribution("doctor:web-fetch-proxy", "Web fetch proxy", {
      pending: "diagnostic-only",
      placement: "after-restart",
      updateWork: { kind: "inspection", scope: "run" },
      run: runWebFetchProxyHealth,
    }),
    createDoctorHealthContribution("doctor:bundle-lsp-env", "Bundle LSP environment", {
      pending: "diagnostic-only",
      placement: "after-restart",
      updateWork: { kind: "inspection", scope: "agent" },
      run: runBundleLspEnvHealth,
    }),
    createDoctorHealthContribution("doctor:github-projects", "GitHub projects", {
      pending: "diagnostic-only",
      placement: "after-restart",
      updateWork: { kind: "standalone" },
      run: runGitHubProjectHealth,
    }),
    createDoctorHealthContribution("doctor:browser", "Browser", {
      pending: "diagnostic-only",
      placement: "after-restart",
      healthCheckIds: ["core/doctor/browser"],
      run: runBrowserHealth,
    }),
    createDoctorHealthContribution("doctor:oauth-tls", "OAuth TLS", {
      pending: "diagnostic-only",
      placement: "after-restart",
      updateWork: { kind: "inspection", scope: "run" },
      healthCheckIds: ["core/doctor/oauth-tls"],
      run: runOpenAIOAuthTlsHealth,
    }),
    createDoctorHealthContribution("doctor:hooks-model", "Hooks model", {
      pending: "diagnostic-only",
      placement: "after-restart",
      updateWork: { kind: "inspection", scope: "run" },
      healthCheckIds: ["core/doctor/hooks-model"],
      async run(ctx) {
        const { collectHooksModelIssues } = await import("../commands/doctor-hooks-model.js");
        const issues = await collectHooksModelIssues(ctx.cfg);
        if (issues.length === 0) {
          return;
        }
        const { note } = await import("../../packages/terminal-core/src/note.js");
        const warnings = issues.map(({ kind, model }) =>
          kind === "unresolved"
            ? `- hooks.gmail.model "${model}" could not be resolved`
            : kind === "not-allowed"
              ? `- hooks.gmail.model "${model}" not allowed by agents.defaults.modelPolicy.allow (will use primary instead)`
              : `- hooks.gmail.model "${model}" not in the model catalog (may fail at runtime)`,
        );
        note(warnings.join("\n"), "Hooks");
      },
    }),
    createDoctorHealthContribution("doctor:legacy-output-cap", "Saved model output caps", {
      pending: "diagnostic-only",
      placement: "after-restart",
      updateWork: { kind: "inspection", scope: "run" },
      healthCheckIds: ["core/doctor/legacy-output-cap"],
      run: (ctx) =>
        runCoreHealthFindingNote(ctx, "core/doctor/legacy-output-cap", {
          infoNoteTitle: "Model output caps",
        }),
    }),
    ...(
      [
        ["model-references", "Model references", "agent"],
        ["acp-agent-model", "ACP agent model", "agent"],
        [
          "provider-catalog-projection",
          "Provider catalog projection",
          "run",
          "doctor:database-engine",
        ],
        ["local-audio-acceleration", "Local audio acceleration", "run"],
        ["runtime-tool-schemas", "Runtime tool schemas", "agent", "doctor:database-engine"],
      ] as const
    ).map(([name, label, scope, during]) =>
      createDoctorReportContribution(
        `doctor:${name}`,
        label,
        {
          updateWork: { kind: "inspection", scope },
          healthCheckIds: [`core/doctor/${name}`],
        },
        during,
        (ctx) => prepareCoreHealthFindingNote(ctx, `core/doctor/${name}`),
      ),
    ),
    createDoctorHealthContribution(
      "doctor:skill-workshop-tool-policy",
      "Skill Workshop tool policy",
      {
        pending: "diagnostic-only",
        placement: "after-restart",
        updateWork: { kind: "inspection", scope: "agent" },
        run: (ctx) => runBundledHealthFindingNote(ctx, "skill-workshop/tool-policy"),
      },
    ),
    createDoctorHealthContribution("doctor:systemd-linger", "systemd linger", {
      healthChecks: {
        description: "Disabled systemd user lingering is reported as a finding.",
        defaultEnabled: false,
        detect: detectSystemdLingerFindings,
      },
      pending: checkSystemdLingerRepairPending,
      run: runSystemdLingerHealth,
    }),
    createDoctorReportContribution(
      "doctor:workspace-status",
      "Workspace status",
      {
        updateWork: { kind: "inspection", scope: "agent" },
        healthChecks: {
          description: "Workspace plugin/status diagnostics are exposed as findings.",
          defaultEnabled: false,
          async detect(ctx) {
            const { collectWorkspaceStatusHealthFindings } =
              await import("../commands/doctor-workspace-status.js");
            const pluginVersionReadiness = await collectWorkspaceStatusPluginVersionReadiness({
              cfg: ctx.cfg,
              options: { nonInteractive: true, allowExec: ctx.allowExecSecretRefs === true },
            });
            const runWithPluginMetadataSnapshot = (ctx as DoctorHealthCheckContext)
              .runWithPluginMetadataSnapshot;
            return collectWorkspaceStatusHealthFindings(ctx.cfg, {
              pluginVersionReadiness,
              ...(ctx.env ? { env: ctx.env } : {}),
              ...(runWithPluginMetadataSnapshot ? { runWithPluginMetadataSnapshot } : {}),
            });
          },
        },
      },
      "doctor:db-bloat",
      async (ctx) => {
        const pluginVersionReadiness = await collectWorkspaceStatusPluginVersionReadiness({
          cfg: ctx.cfg,
          options: ctx.options,
        });
        const { collectWorkspaceStatusHealthFindings } =
          await import("../commands/doctor-workspace-status.js");
        const findings = collectWorkspaceStatusHealthFindings(ctx.cfg, {
          pluginVersionReadiness,
          ...(ctx.env ? { env: ctx.env } : {}),
          ...(ctx.runWithPluginMetadataSnapshot
            ? { runWithPluginMetadataSnapshot: ctx.runWithPluginMetadataSnapshot }
            : {}),
        });
        return () => {
          recordDoctorHealthWarnings(ctx, findings);
          renderStructuredHealthFindings(ctx, findings);
        };
      },
    ),
    createDoctorHealthContribution("doctor:workspace-alias", "Workspace alias", {
      pending: "diagnostic-only",
      placement: "after-restart",
      healthChecks: {
        description:
          "Persisted workspace aliases must resolve to the resolved target that owns their stored state.",
        defaultEnabled: true,
        async detect(ctx) {
          const { collectRepointedWorkspaceAliasFindings } =
            await import("../commands/doctor-workspace-alias.js");
          return collectRepointedWorkspaceAliasFindings(ctx.cfg);
        },
      },
      async run(ctx) {
        const { collectRepointedWorkspaceAliasFindings } =
          await import("../commands/doctor-workspace-alias.js");
        const findings = await collectRepointedWorkspaceAliasFindings(ctx.cfg);
        renderStructuredHealthFindings(ctx, findings);
      },
    }),
    createDoctorHealthContribution("doctor:skills", "Skills", {
      updateWork: { kind: "inspection", scope: "agent", repairs: true },
      healthCheckIds: ["core/doctor/skills-readiness"],
      async run(ctx) {
        const { maybeRepairSkillReadiness } = await import("../commands/doctor-skills.js");
        ctx.cfg = await maybeRepairSkillReadiness({
          cfg: ctx.cfg,
          prompter: ctx.prompter,
          ...(ctx.runWithPluginMetadataSnapshot
            ? { runWithPluginMetadataSnapshot: ctx.runWithPluginMetadataSnapshot }
            : {}),
        });
      },
    }),
    createDoctorHealthContribution("doctor:model-allowlist-wildcards", "Model allowlist", {
      updateWork: { kind: "standalone" },
      async pending(ctx) {
        const { checkModelAllowlistWildcardsPending } =
          await import("../commands/doctor/shared/legacy-runtime-model-policy.js");
        return checkModelAllowlistWildcardsPending({ cfg: ctx.cfg, prompter: ctx.prompter });
      },
      async run(ctx) {
        const { maybeOfferModelAllowlistWildcards } =
          await import("../commands/doctor/shared/legacy-runtime-model-policy.js");
        const { config, changes } = await maybeOfferModelAllowlistWildcards({
          cfg: ctx.cfg,
          prompter: ctx.prompter,
        });
        ctx.cfg = config;
        if (changes.length > 0) {
          ctx.configResult.pendingChangePanels = [
            ...(ctx.configResult.pendingChangePanels ?? []),
            changes.join("\n"),
          ];
        }
      },
    }),
    createDoctorHealthContribution("doctor:bootstrap-size", "Bootstrap size", {
      pending: "diagnostic-only",
      placement: "after-restart",
      updateWork: { kind: "standalone" },
      healthCheckIds: ["core/doctor/bootstrap-size"],
      async run(ctx) {
        const { noteBootstrapFileSize } = await import("../commands/doctor-bootstrap-size.js");
        await noteBootstrapFileSize(ctx.cfg);
      },
    }),
    createDoctorHealthContribution("doctor:memory-provenance", "Memory provenance", {
      pending: "diagnostic-only",
      placement: "after-restart",
      healthChecks: {
        description:
          "Root MEMORY.md and USER.md with untrusted provenance are excluded from automatic context.",
        defaultEnabled: true,
        async detect(ctx) {
          const { collectMemoryProvenanceExclusionFindings } =
            await import("../commands/doctor-memory-provenance.js");
          return collectMemoryProvenanceExclusionFindings(ctx.cfg);
        },
      },
      async run(ctx) {
        const { collectMemoryProvenanceExclusionFindings } =
          await import("../commands/doctor-memory-provenance.js");
        renderStructuredHealthFindings(
          ctx,
          await collectMemoryProvenanceExclusionFindings(ctx.cfg),
        );
      },
    }),
    createDoctorHealthContribution(
      "doctor:heartbeat-cadence-migration",
      "Heartbeat cadence migration",
      {
        healthChecks: {
          description: "Heartbeat cadence config must be materialized in cron monitor rows.",
          defaultEnabled: true,
          async detect(ctx) {
            const { collectHeartbeatCadenceMigrationFindings } =
              await import("../commands/doctor-heartbeat-cadence-migration.js");
            return collectHeartbeatCadenceMigrationFindings(ctx.cfg, ctx.env);
          },
        },
        pending: checkHeartbeatRetirementContributionPending,
        run: runHeartbeatRetirementHealth,
      },
    ),
    createDoctorHealthContribution(
      "doctor:heartbeat-scratch-migration",
      "Heartbeat scratch migration",
      {
        healthChecks: {
          description: "Workspace HEARTBEAT.md files must migrate into cron-owned scratch.",
          defaultEnabled: true,
          async detect(ctx) {
            const { collectHeartbeatScratchMigrationFindings } =
              await import("../commands/doctor-heartbeat-scratch-migration.js");
            return collectHeartbeatScratchMigrationFindings(ctx.cfg, ctx.env);
          },
        },
        pending: checkHeartbeatRetirementContributionPending,
        run: runHeartbeatRetirementHealth,
      },
    ),
    createDoctorHealthContribution("doctor:tools-md-migration", "TOOLS.md migration", {
      healthChecks: {
        description: "Workspace TOOLS.md notes must migrate into the AGENTS.md Tools section.",
        defaultEnabled: true,
        async detect(ctx) {
          const { collectToolsMdMigrationFindings } =
            await import("../commands/doctor-tools-md-migration.js");
          return collectToolsMdMigrationFindings(ctx.cfg);
        },
      },
      async pending(ctx) {
        const { checkToolsMdMigrationPending } =
          await import("../commands/doctor-tools-md-migration.js");
        return ctx.prompter.shouldRepair ? checkToolsMdMigrationPending(ctx.cfg) : "none";
      },
      async run(ctx) {
        const { maybeMigrateToolsMd } = await import("../commands/doctor-tools-md-migration.js");
        await maybeMigrateToolsMd({
          cfg: ctx.cfg,
          shouldRepair: ctx.prompter.shouldRepair,
          env: ctx.env,
        });
      },
    }),
    createDoctorHealthContribution(
      "doctor:heartbeat-task-cron-migration",
      "Heartbeat task cron migration",
      {
        healthChecks: {
          description: "Heartbeat scratch task blocks must migrate into automations.",
          defaultEnabled: true,
          async detect(ctx) {
            const { collectHeartbeatTaskMigrationFindings } =
              await import("../commands/doctor-heartbeat-task-migration.js");
            return collectHeartbeatTaskMigrationFindings(ctx.cfg, ctx.env);
          },
        },
        async pending(ctx) {
          const { checkHeartbeatTaskMigrationPending } =
            await import("../commands/doctor-heartbeat-task-migration.js");
          return checkHeartbeatTaskMigrationPending({
            cfg: ctx.cfg,
            shouldRepair: ctx.prompter.shouldRepair,
            env: ctx.env,
          });
        },
        async run(ctx) {
          const { maybeMigrateHeartbeatTasksToCron } =
            await import("../commands/doctor-heartbeat-task-migration.js");
          await maybeMigrateHeartbeatTasksToCron({
            cfg: ctx.cfg,
            shouldRepair: ctx.prompter.shouldRepair,
            env: ctx.env,
          });
        },
      },
    ),
    createDoctorHealthContribution("doctor:shell-completion", "Shell completion", {
      updateWork: { kind: "standalone" },
      healthCheckIds: ["core/doctor/shell-completion"],
      async pending(ctx) {
        const { checkShellCompletionRepairPending } =
          await import("../commands/doctor-completion.js");
        return checkShellCompletionRepairPending({ nonInteractive: ctx.options.nonInteractive });
      },
      run: params.runShellCompletionHealth,
    }),
    createDoctorHealthContribution("doctor:gateway-health", "Gateway health", {
      // Stays inside the stop: memory search and the Gateway daemon repair read its probe.
      pending: "diagnostic-only",
      healthCheckIds: ["core/doctor/gateway-health"],
      run: params.runGatewayHealthChecks,
    }),
    createDoctorHealthContribution("doctor:whatsapp-responsiveness", "WhatsApp responsiveness", {
      pending: "diagnostic-only",
      placement: "after-restart",
      updateWork: { kind: "inspection", scope: "run" },
      healthChecks: {
        description: "Gateway pressure and local TUI observations when WhatsApp is enabled.",
        defaultEnabled: false,
        async detect(ctx) {
          const { collectWhatsappResponsivenessHealthFindings } =
            await import("../commands/doctor-whatsapp-responsiveness.js");
          const { bindAgentToolGatewayRequest } =
            await import("../agents/tools/in-process-gateway.js");
          const requestGateway = bindAgentToolGatewayRequest({ hostedOnly: true });
          let status: import("../status/summary.js").StatusSummary | undefined;
          if (
            !(
              (await hasActiveGatewayExecCredential({ cfg: ctx.cfg })) &&
              ctx.allowExecSecretRefs !== true
            )
          ) {
            const request = {
              method: "status",
              params: { includeChannelSummary: false },
              timeoutMs: 3000,
              config: ctx.cfg,
              deviceIdentity: null,
            };
            status = await requestGateway<import("../status/summary.js").StatusSummary>(
              request,
            ).catch(() => undefined);
          }
          return collectWhatsappResponsivenessHealthFindings({ cfg: ctx.cfg, status });
        },
      },
      run: runWhatsappResponsivenessHealth,
    }),
    createDoctorHealthContribution("doctor:memory-search", "Memory search", {
      updateWork: { kind: "inspection", scope: "agent", repairs: true },
      healthChecks: {
        description: "Memory search provider and backend readiness are captured as findings.",
        defaultEnabled: false,
        async detect(ctx) {
          const { collectMemorySearchHealthFindings } =
            await import("../commands/doctor-memory-search.js");
          return collectMemorySearchHealthFindings(ctx);
        },
      },
      run: runMemorySearchHealthContribution,
    }),
    createDoctorHealthContribution("doctor:device-pairing", "Device pairing", {
      pending: "diagnostic-only",
      placement: "after-restart",
      healthChecks: {
        description: "Device pairing requests and stale device-auth records are findings.",
        defaultEnabled: false,
        async detect(ctx) {
          const { collectDevicePairingHealthFindings } =
            await import("../commands/doctor-device-pairing.js");
          return collectDevicePairingHealthFindings({
            cfg: ctx.cfg,
            healthOk: false,
            env: ctx.env,
          });
        },
      },
      run: runDevicePairingHealth,
    }),
    createDoctorHealthContribution("doctor:gateway-daemon", "Gateway daemon", {
      updateWork: { kind: "standalone" },
      healthCheckIds: ["core/doctor/gateway-daemon"],
      pending: (ctx) => (repairsGatewayDaemon(ctx) ? "work" : "none"),
      run: runGatewayDaemonHealth,
    }),
    createDoctorHealthContribution("doctor:write-config", "Write config", {
      updateWork: { kind: "finalize" },
      healthChecks: {
        description: "Config write blockers are findings before doctor repair writes.",
        defaultEnabled: false,
        detect: collectWriteConfigHealthFindings,
      },
      pending: (ctx) => checkWriteConfigHealthPending(ctx),
      async run(ctx) {
        await runWriteConfigHealth(ctx);
      },
    }),
    createDoctorHealthContribution("doctor:workspace-suggestions", "Workspace suggestions", {
      pending: "diagnostic-only",
      placement: "after-restart",
      updateWork: { kind: "standalone" },
      healthCheckIds: ["core/doctor/workspace-suggestions"],
      async run(ctx) {
        if (ctx.options.workspaceSuggestions === false) {
          return;
        }
        const { collectWorkspaceSuggestionNotes } =
          await import("../commands/doctor-workspace-suggestions.js");
        const { note } = await import("../../packages/terminal-core/src/note.js");
        for (const { agentId, workspaceDir, labelAgent } of resolveDoctorWorkspaceSuggestionScopes(
          ctx.cfg,
        )) {
          const prefix = labelAgent ? `Agent "${agentId}": ` : "";
          for await (const suggestion of collectWorkspaceSuggestionNotes(workspaceDir)) {
            note(`${prefix}${suggestion}`, "Workspace");
          }
        }
      },
    }),
    createDoctorHealthContribution("doctor:final-config-validation", "Final config validation", {
      updateWork: { kind: "finalize" },
      healthCheckIds: ["core/doctor/final-config-validation"],
      run: runFinalConfigValidationHealth,
    }),
  ];
}
