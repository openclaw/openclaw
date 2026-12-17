import { formatUnsupportedNodeVersionMessage } from "../../node-version.mjs";
import { tryResolveSoleAgentId } from "../agents/agent-scope.js";
import { shouldManageGatewayService } from "../commands/doctor-service-repair-policy.js";
import { collectUnavailableAgentSkills } from "../commands/doctor-skills-core.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isNodeRuntime } from "../daemon/runtime-binary.js";
import { resolveNodeRuntimeInfo } from "../daemon/runtime-paths.js";
import { summarizeGatewayServiceLayout } from "../daemon/service-layout.js";
import { getSystemdCgroupHygieneSummary } from "../daemon/service-runtime.js";
import { resolveGatewayService, readGatewayServiceState } from "../daemon/service.js";
import { formatErrorMessage } from "../infra/errors.js";
import { formatInstallOwnerMessage, readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import {
  formatLocalAudioSelection,
  inspectLocalAudioSelection,
} from "../media-understanding/local-audio.js";
import type { ProviderCatalogOrder, ProviderPlugin } from "../plugins/types.js";
import { buildWorkspaceSkillStatus } from "../skills/discovery/status.js";
import type { HealthCheckContext, HealthFinding } from "./health-checks.js";

const PROVIDER_CATALOG_ORDERS = ["simple", "profile", "paired", "late"] as const;
const PROVIDER_CATALOG_ORDER_SET = new Set<ProviderCatalogOrder>(PROVIDER_CATALOG_ORDERS);

export function detectUnavailableSkills(cfg: OpenClawConfig, workspaceDir: string) {
  const report = buildWorkspaceSkillStatus(workspaceDir, {
    config: cfg,
    agentId: tryResolveSoleAgentId(cfg),
  });
  return collectUnavailableAgentSkills(report);
}

export async function collectLocalAudioAccelerationFindings(): Promise<readonly HealthFinding[]> {
  const selection = await inspectLocalAudioSelection();
  const available = selection.candidates.filter((candidate) => candidate.available);
  if (available.length === 0) {
    return [];
  }
  const summary = formatLocalAudioSelection(selection);
  if (summary) {
    return [
      {
        checkId: "core/doctor/local-audio-acceleration",
        severity: "info",
        message: `Local STT auto-selection: ${summary}.`,
        path: "tools.media.models",
      },
    ];
  }
  const blockers = available
    .map((candidate) => `${candidate.command}: ${candidate.reason}`)
    .join("; ");
  return [
    {
      checkId: "core/doctor/local-audio-acceleration",
      severity: "info",
      message: `Local STT commands were found but none are ready for auto-selection: ${blockers}.`,
      path: "tools.media.models",
      fixHint:
        "Install the matching local model/runtime, or configure an audio-capable tools.media.models CLI entry.",
    },
  ];
}

export async function collectGatewayDaemonFindings(
  ctx: Pick<HealthCheckContext, "cfg">,
): Promise<readonly HealthFinding[]> {
  if (ctx.cfg.gateway?.mode === "remote" || !(await shouldManageGatewayService())) {
    return [];
  }
  const service = resolveGatewayService();
  const state = await readGatewayServiceState(service, { env: process.env });
  const layout = await summarizeGatewayServiceLayout(state.command);
  const serviceOwner = await readInstallOwner(
    layout?.packageRootReal ?? layout?.packageRoot ?? null,
  );
  const ownerHint = serviceOwner ? formatInstallOwnerMessage(serviceOwner) : undefined;
  const findings: HealthFinding[] = [];
  const warn = (message: string, fixHint: string, path = state.command?.sourcePath) => {
    findings.push({
      checkId: "core/doctor/gateway-daemon",
      severity: "warning",
      message,
      path,
      target: service.label,
      fixHint,
    });
  };
  if (state.loadState.status === "unknown") {
    warn(
      `Gateway service status could not be determined: ${state.loadState.detail}`,
      ownerHint ??
        service.unsupportedReason ??
        "Run `openclaw gateway status --deep`, restore service-manager access, and retry.",
    );
    return findings;
  }
  if (!state.installed) {
    const owner = await readInstallOwner(
      await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url, argv1: process.argv[1] }),
    );
    if (owner) {
      return [
        {
          checkId: "core/doctor/gateway-daemon",
          severity: "info",
          message: formatInstallOwnerMessage(owner),
          target: owner.displayName,
        },
      ];
    }
    warn(
      "Gateway service is not installed.",
      "Run `openclaw gateway install` to install the service.",
      "gateway.mode",
    );
    return findings;
  }
  const nodePath = state.command?.programArguments[0];
  if (nodePath && isNodeRuntime(nodePath)) {
    const runtime = await resolveNodeRuntimeInfo(nodePath, state.env);
    const message =
      runtime.status === "probe-failed" ? runtime.error.message : runtime.capabilityError;
    if (message) {
      findings.push({
        checkId: "core/doctor/gateway-daemon",
        severity: runtime.status === "supported" ? "info" : "warning",
        message,
        path: state.command?.sourcePath,
        target: nodePath,
        ...(runtime.status !== "supported"
          ? {
              fixHint:
                ownerHint ??
                [
                  ...(runtime.status === "unsupported"
                    ? [formatUnsupportedNodeVersionMessage(runtime.version)]
                    : []),
                  "Repair the Node runtime, then run `openclaw gateway install`.",
                ].join("\n"),
            }
          : {}),
      });
    }
  }
  if (state.loadState.status === "not-loaded") {
    warn(
      "Gateway service is installed but not loaded.",
      ownerHint ?? "Start the installed service with `openclaw gateway start`.",
    );
  }
  const runtime = state.runtime;
  const status = runtime?.status ?? runtime?.state ?? runtime?.subState;
  if (state.loadState.status === "loaded" && !state.running) {
    warn(
      status
        ? `Gateway service runtime is ${status}, not running.`
        : "Gateway service is loaded but runtime status could not confirm it is running.",
      "Run `openclaw gateway status --deep` to inspect the service before choosing a recovery action.",
    );
  }
  if (state.runtime?.missingGuiSession) {
    warn(
      "Gateway service cannot attach to the user GUI session.",
      state.runtime.detail ?? "Log into a GUI session, then rerun doctor.",
    );
  }
  if (state.runtime?.missingUnit) {
    warn(
      "Gateway service supervision metadata is missing.",
      ownerHint ?? state.runtime.detail ?? "Reinstall or reload the Gateway service.",
    );
  }
  const hygiene = getSystemdCgroupHygieneSummary(state.runtime?.systemd);
  if (hygiene) {
    warn(
      `Gateway systemd service has risky ${hygiene}.`,
      "Repair the systemd unit so stale child processes are cleaned up reliably.",
    );
  }
  return findings;
}

function providerCatalogProjectionFinding(
  params: { providerId: string; pluginId?: string },
  message: string,
  error: unknown,
): HealthFinding {
  const path = params.pluginId ? `plugins.entries.${params.pluginId}` : undefined;
  return {
    checkId: "core/doctor/provider-catalog-projection",
    severity: "error",
    message,
    ...(path ? { path } : {}),
    target: params.providerId,
    requirement: formatErrorMessage(error),
    fixHint:
      "Fix the plugin provider catalog hook or disable the plugin, then rerun doctor before relying on model discovery.",
  };
}

function isReadableRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isTrimmedNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0;
}

function groupProviderCatalogsForDoctor(providers: readonly ProviderPlugin[]): {
  findings: HealthFinding[];
  byOrder: Record<ProviderCatalogOrder, ProviderPlugin[]>;
} {
  const findings: HealthFinding[] = [];
  const byOrder: Record<ProviderCatalogOrder, ProviderPlugin[]> = {
    simple: [],
    profile: [],
    paired: [],
    late: [],
  };
  for (const provider of providers) {
    let order: ProviderCatalogOrder = "late";
    try {
      const declaredOrder = provider.staticCatalog?.order ?? "late";
      if (PROVIDER_CATALOG_ORDER_SET.has(declaredOrder)) {
        order = declaredOrder;
      } else {
        findings.push(
          providerCatalogProjectionFinding(
            { providerId: provider.id, pluginId: provider.pluginId },
            `Provider catalog ${provider.id} order is invalid during doctor validation.`,
            new Error("order must be simple, profile, paired, or late"),
          ),
        );
      }
    } catch (error) {
      findings.push(
        providerCatalogProjectionFinding(
          { providerId: provider.id, pluginId: provider.pluginId },
          `Provider catalog ${provider.id} order cannot be read during doctor validation.`,
          error,
        ),
      );
    }
    byOrder[order].push(provider);
  }
  for (const order of PROVIDER_CATALOG_ORDERS) {
    byOrder[order].sort((a, b) => a.label.localeCompare(b.label));
  }
  return { findings, byOrder };
}

export async function collectProviderCatalogProjectionFindings(
  cfg: OpenClawConfig,
  workspaceDir?: string,
): Promise<readonly HealthFinding[]> {
  const { runProviderStaticCatalog } = await import("../plugins/provider-discovery.js");
  const { withPluginProviders } = await import("../plugins/providers.runtime.js");
  try {
    return await withPluginProviders(
      {
        config: cfg,
        workspaceDir,
        env: process.env,
        includeUntrustedWorkspacePlugins: false,
        mode: "runtime",
      },
      async (providers) =>
        collectProviderCatalogProjectionFindingsFromProviders(providers, runProviderStaticCatalog),
    );
  } catch (error) {
    return [
      {
        checkId: "core/doctor/provider-catalog-projection",
        severity: "error",
        message: "Provider catalog hooks could not be loaded for doctor validation.",
        requirement: formatErrorMessage(error),
        fixHint: "Fix plugin provider discovery loading, then rerun doctor.",
      },
    ];
  }
}

type ProviderCatalogTarget = { providerId: string; pluginId?: string };
type CatalogStepResult<T> = { ok: true; value: T } | { ok: false; finding: HealthFinding };

function tryCatalogStep<T>(
  target: ProviderCatalogTarget,
  message: string,
  run: () => T,
): CatalogStepResult<T> {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    return { ok: false, finding: providerCatalogProjectionFinding(target, message, error) };
  }
}

function readCatalogField(
  value: unknown,
  key: string,
  target: ProviderCatalogTarget,
): CatalogStepResult<unknown> {
  if (!isReadableRecord(value)) {
    return { ok: true, value: undefined };
  }
  return tryCatalogStep(
    target,
    `Provider catalog ${target.providerId} entry cannot be read during doctor validation.`,
    () => value[key],
  );
}

function collectProviderCatalogModelFindings(
  value: unknown,
  target: ProviderCatalogTarget,
): HealthFinding[] {
  const { providerId } = target;
  const readModels = readCatalogField(value, "models", target);
  if (!readModels.ok) {
    return [readModels.finding];
  }
  const checkedModels = tryCatalogStep(
    target,
    `Provider catalog ${providerId} models value cannot be checked during doctor validation.`,
    () => (Array.isArray(readModels.value) ? readModels.value : null),
  );
  if (!checkedModels.ok) {
    return [checkedModels.finding];
  }
  if (!checkedModels.value) {
    return [
      providerCatalogProjectionFinding(
        target,
        `Provider catalog ${providerId} models value is invalid during doctor validation.`,
        new Error("models must be an array"),
      ),
    ];
  }
  const models = checkedModels.value;
  const enumerated = tryCatalogStep(
    target,
    `Provider catalog ${providerId} model rows cannot be enumerated during doctor validation.`,
    () => [...models],
  );
  if (!enumerated.ok) {
    return [enumerated.finding];
  }
  const modelFindings: HealthFinding[] = [];
  for (const [index, model] of enumerated.value.entries()) {
    try {
      const modelId = isReadableRecord(model) ? model.id : undefined;
      if (!isTrimmedNonEmptyString(modelId)) {
        modelFindings.push(
          providerCatalogProjectionFinding(
            target,
            `Provider catalog ${providerId} model row ${index} has an invalid model id.`,
            new Error("model id must be a non-empty trimmed string"),
          ),
        );
      }
      const modelName = isReadableRecord(model) ? model.name : undefined;
      if (modelName !== undefined && typeof modelName !== "string") {
        modelFindings.push(
          providerCatalogProjectionFinding(
            target,
            `Provider catalog ${providerId} model row ${index} has an invalid model name.`,
            new Error("model name must be a string when present"),
          ),
        );
      }
    } catch (error) {
      modelFindings.push(
        providerCatalogProjectionFinding(
          target,
          `Provider catalog ${providerId} entry cannot be read during doctor validation.`,
          error,
        ),
      );
    }
  }
  return modelFindings;
}

function validateProviderCatalogProjectionResult(
  result: unknown,
  catalogTarget: ProviderCatalogTarget,
): HealthFinding[] {
  const { providerId: catalogProviderId, pluginId: catalogPluginId } = catalogTarget;
  if (result == null) {
    return [];
  }
  if (!isReadableRecord(result)) {
    return [
      providerCatalogProjectionFinding(
        catalogTarget,
        `Provider catalog ${catalogProviderId} result is invalid during doctor validation.`,
        new Error("result must be an object"),
      ),
    ];
  }
  const hasProvider = tryCatalogStep(
    catalogTarget,
    `Provider catalog ${catalogProviderId} result keys cannot be checked during doctor validation.`,
    () => "provider" in result,
  );
  if (!hasProvider.ok) {
    return [hasProvider.finding];
  }
  const projectedProvider = readCatalogField(result, "provider", catalogTarget);
  if (!projectedProvider.ok) {
    return [projectedProvider.finding];
  }
  if (hasProvider.value && !isReadableRecord(projectedProvider.value)) {
    return [
      providerCatalogProjectionFinding(
        catalogTarget,
        `Provider catalog ${catalogProviderId} provider value is invalid during doctor validation.`,
        new Error("provider must be an object"),
      ),
    ];
  }
  if (isReadableRecord(projectedProvider.value)) {
    return collectProviderCatalogModelFindings(projectedProvider.value, catalogTarget);
  }

  const projectedProviders = readCatalogField(result, "providers", catalogTarget);
  if (!projectedProviders.ok) {
    return [projectedProviders.finding];
  }
  if (!isReadableRecord(projectedProviders.value)) {
    return [
      providerCatalogProjectionFinding(
        catalogTarget,
        `Provider catalog ${catalogProviderId} result is invalid during doctor validation.`,
        new Error("result must include provider or providers object"),
      ),
    ];
  }
  const providersRecord = projectedProviders.value;
  const providerIds = tryCatalogStep(
    catalogTarget,
    `Provider catalog ${catalogProviderId} provider entries cannot be enumerated during doctor validation.`,
    () => Object.keys(providersRecord),
  );
  if (!providerIds.ok) {
    return [providerIds.finding];
  }
  const catalogFindings: HealthFinding[] = [];
  for (const providerId of providerIds.value) {
    if (!isTrimmedNonEmptyString(providerId)) {
      catalogFindings.push(
        providerCatalogProjectionFinding(
          catalogTarget,
          `Provider catalog ${catalogProviderId} provider key is invalid during doctor validation.`,
          new Error("provider key must be a non-empty trimmed string"),
        ),
      );
      continue;
    }
    const entryTarget = { providerId, pluginId: catalogPluginId };
    const providerConfig = readCatalogField(providersRecord, providerId, entryTarget);
    if (!providerConfig.ok) {
      catalogFindings.push(providerConfig.finding);
      continue;
    }
    if (!isReadableRecord(providerConfig.value)) {
      catalogFindings.push(
        providerCatalogProjectionFinding(
          entryTarget,
          `Provider catalog ${providerId} provider entry is invalid during doctor validation.`,
          new Error("provider entry must be an object"),
        ),
      );
      continue;
    }
    catalogFindings.push(...collectProviderCatalogModelFindings(providerConfig.value, entryTarget));
  }
  return catalogFindings;
}

async function collectProviderCatalogProjectionFindingsFromProviders(
  providers: ProviderPlugin[],
  runProviderStaticCatalog: typeof import("../plugins/provider-discovery.js").runProviderStaticCatalog,
): Promise<readonly HealthFinding[]> {
  const findings: HealthFinding[] = [];
  const grouped = groupProviderCatalogsForDoctor(providers);
  findings.push(...grouped.findings);
  for (const order of PROVIDER_CATALOG_ORDERS) {
    for (const provider of grouped.byOrder[order]) {
      const target = { providerId: provider.id, pluginId: provider.pluginId };
      const hookRead = tryCatalogStep(
        target,
        `Provider catalog ${provider.id} static catalog hook cannot be read during doctor validation.`,
        () => {
          const staticCatalog = provider.staticCatalog;
          return {
            staticCatalog,
            staticCatalogRun: isReadableRecord(staticCatalog) ? staticCatalog.run : undefined,
          };
        },
      );
      if (!hookRead.ok) {
        findings.push(hookRead.finding);
        continue;
      }
      if (hookRead.value.staticCatalog === undefined) {
        continue;
      }
      if (typeof hookRead.value.staticCatalogRun !== "function") {
        findings.push(
          providerCatalogProjectionFinding(
            target,
            `Provider catalog ${provider.id} static catalog hook is invalid during doctor validation.`,
            new Error("static catalog run must be a function"),
          ),
        );
        continue;
      }
      let result: Awaited<ReturnType<typeof runProviderStaticCatalog>>;
      try {
        result = await runProviderStaticCatalog({ provider });
      } catch (error) {
        findings.push(
          providerCatalogProjectionFinding(
            target,
            `Provider catalog ${provider.id} failed during doctor validation.`,
            error,
          ),
        );
        continue;
      }
      findings.push(...validateProviderCatalogProjectionResult(result, target));
    }
  }
  return findings;
}
