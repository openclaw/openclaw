import { existsSync } from "node:fs";
import path from "node:path";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveModelRuntimePolicy } from "../agents/model-runtime-policy.js";
import {
  modelSelectionShouldEnsureCodexPlugin,
  parseModelRefProvider,
} from "../agents/openai-routing.js";
import { registerSignalExitGate } from "../cli/signal-exit-barrier.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { redactToolPayloadText } from "../logging/redact.js";
import type { PluginCapabilityConsentHandler } from "../plugins/capability-consent.js";
import { enablePluginWithCapabilityConsent } from "../plugins/enable.js";
import { loadInstalledPluginIndexInstallRecords } from "../plugins/installed-plugin-index-records.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import type { RuntimeEnv } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveUserPath } from "../utils.js";
import { createPluginCapabilityConsentPrompter } from "../wizard/plugin-capability-consent.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { createNonInteractiveLoggingPrompter } from "./non-interactive-prompter.js";

const GITHUB_COPILOT_PROVIDER_ID = "github-copilot";

const COPILOT_RUNTIME_ID = "copilot";

function parseModelRefId(model: string | undefined): string | undefined {
  if (typeof model !== "string") {
    return undefined;
  }
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    return undefined;
  }
  return trimmed.slice(slash + 1);
}

function modelSelectionShouldEnsureCopilotRuntimePlugin(params: {
  model?: string;
  config?: OpenClawConfig;
}): boolean {
  if (parseModelRefProvider(params.model) !== GITHUB_COPILOT_PROVIDER_ID) {
    return false;
  }
  const modelId = parseModelRefId(params.model);
  const resolved = resolveModelRuntimePolicy({
    config: params.config,
    provider: GITHUB_COPILOT_PROVIDER_ID,
    modelId,
  });
  const runtimeId = resolved.policy?.id?.trim().toLowerCase();
  return runtimeId === COPILOT_RUNTIME_ID;
}

type RuntimePluginInstallDescriptor = {
  pluginId: string;
  label: string;
  npmSpec: string;
  warningLabel: string;
  shouldEnsure: (params: RuntimePluginRepairParams) => boolean;
  versionBoundToOpenClaw?: boolean;
};

type RuntimePluginInstallResult =
  | { ok: true; cfg: OpenClawConfig; required: boolean }
  | { ok: false; status: "skipped" | "failed" | "timed_out"; message: string };

type ModelSelectionRuntimePluginsResult =
  | { ok: true; cfg: OpenClawConfig; codexInstalled: boolean }
  | { ok: false; message: string };

type RuntimePluginEnsureParams = {
  cfg: OpenClawConfig;
  model?: string;
  agentId?: string;
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  workspaceDir?: string;
  output?: "interactive" | "silent";
  beforePersistentEffect?: () => void | Promise<void>;
  beforePersistentApply?: () => void;
  onCapabilityConsent?: PluginCapabilityConsentHandler;
  recordOfficialCapabilities?: boolean;
};

type RuntimePluginRepairParams = {
  cfg: OpenClawConfig;
  model?: string;
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  onCapabilityConsent?: PluginCapabilityConsentHandler;
};

export const CODEX_RUNTIME_PLUGIN_ID = "codex";
const CODEX_RUNTIME_PLUGIN_DESCRIPTOR: RuntimePluginInstallDescriptor = {
  pluginId: CODEX_RUNTIME_PLUGIN_ID,
  label: "Codex",
  npmSpec: "@openclaw/codex",
  warningLabel: "Codex",
  versionBoundToOpenClaw: true,
  shouldEnsure: ({ cfg, model, agentId }) =>
    modelSelectionShouldEnsureCodexPlugin({ config: cfg, model, agentId }),
};
const COPILOT_RUNTIME_PLUGIN_DESCRIPTOR: RuntimePluginInstallDescriptor = {
  pluginId: "copilot",
  label: "GitHub Copilot agent runtime",
  npmSpec: "@openclaw/copilot",
  warningLabel: "GitHub Copilot",
  shouldEnsure: ({ cfg, model }) =>
    modelSelectionShouldEnsureCopilotRuntimePlugin({ config: cfg, model }),
};
const MUSE_RUNTIME_PLUGIN_DESCRIPTOR: RuntimePluginInstallDescriptor = {
  pluginId: "muse",
  label: "Muse Code",
  npmSpec: "@openclaw/muse",
  warningLabel: "Muse Code",
  shouldEnsure: ({ cfg, model, agentId }) =>
    Boolean(
      model &&
      resolveModelRuntimePolicy({ config: cfg, modelId: model, agentId }).policy?.id === "muse",
    ),
};

function finalizeRequiredRuntimePluginInstall(
  descriptor: RuntimePluginInstallDescriptor,
  result: {
    cfg: OpenClawConfig;
    installed: boolean;
    status: "installed" | "skipped" | "failed" | "timed_out";
    reason?: string;
  },
): RuntimePluginInstallResult {
  if (result.installed) {
    return { ok: true, cfg: result.cfg, required: true };
  }
  const status = result.status === "installed" ? "failed" : result.status;
  const runtimeLabel = `${descriptor.label}${/runtime$/iu.test(descriptor.label) ? "" : " runtime"}`;
  const reason =
    redactToolPayloadText(sanitizeTerminalText(result.reason ?? "")).trim() ||
    "The installer did not return a failure reason.";
  return {
    ok: false,
    status,
    message: `${runtimeLabel} is required but unavailable (status: ${status}). Reason: ${reason} ${
      status === "failed" || status === "timed_out"
        ? `Retry setup after checking npm connectivity and the configured registry; install ${descriptor.npmSpec} first if it is still unavailable.`
        : `Retry setup and allow ${runtimeLabel} to install, or select a model that does not require it.`
    }`,
  };
}

async function ensureRuntimePluginForModelSelection(
  params: RuntimePluginEnsureParams,
  descriptor: RuntimePluginInstallDescriptor,
): Promise<RuntimePluginInstallResult> {
  if (!descriptor.shouldEnsure(params)) {
    return { ok: true, cfg: params.cfg, required: false };
  }
  const silent = params.output === "silent";
  const runtime = {
    ...params.runtime,
    error: () => {},
    ...(silent ? { log: () => {} } : {}),
  };
  const prompter = silent
    ? createNonInteractiveLoggingPrompter(
        runtime,
        (message) => `Runtime plugin install unexpectedly prompted: ${message}`,
      )
    : { ...params.prompter, note: async () => {} };
  const onCapabilityConsent =
    params.onCapabilityConsent ??
    (params.output === "silent"
      ? async () => undefined
      : createPluginCapabilityConsentPrompter(params.prompter));
  const existingRecords = await loadInstalledPluginIndexInstallRecords({ env: process.env });
  const installPath = existingRecords[descriptor.pluginId]?.installPath?.trim();
  if (
    installPath &&
    existsSync(path.join(resolveUserPath(installPath, process.env), "package.json"))
  ) {
    const repair = await repairRequiredRuntimePluginInstall(
      {
        cfg: params.cfg,
        env: process.env,
        onCapabilityConsent,
        beforePersistentEffect: params.beforePersistentEffect,
      },
      descriptor.pluginId,
    );
    for (const change of repair.changes) {
      runtime.log?.(change);
    }
    for (const warning of repair.warnings) {
      runtime.log?.(`${descriptor.warningLabel} update warning: ${warning}`);
    }
    const enableResult = await enablePluginWithCapabilityConsent(params.cfg, descriptor.pluginId, {
      workspaceDir: params.workspaceDir,
      onCapabilityConsent,
      recordOfficialCapabilities: params.recordOfficialCapabilities,
      beforePersistentEffect: params.beforePersistentEffect,
      beforePersistentApply: params.beforePersistentApply,
    });
    return finalizeRequiredRuntimePluginInstall(descriptor, {
      cfg: enableResult.config,
      installed: enableResult.enabled,
      status: enableResult.enabled ? "installed" : "failed",
      ...(enableResult.reason ? { reason: enableResult.reason } : {}),
    });
  }
  const { ensureOnboardingPluginInstalled } = await import("./onboarding-plugin-install.js");
  const result = await ensureOnboardingPluginInstalled({
    cfg: params.cfg,
    entry: {
      pluginId: descriptor.pluginId,
      label: descriptor.label,
      install: {
        npmSpec: descriptor.npmSpec,
        defaultChoice: "npm",
      },
      trustedSourceLinkedOfficialInstall: true,
      ...(descriptor.versionBoundToOpenClaw ? { versionBoundToOpenClaw: true } : {}),
    },
    prompter,
    runtime,
    ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
    promptInstall: false,
    autoConfirmSingleSource: true,
    onCapabilityConsent,
    recordOfficialCapabilities: params.recordOfficialCapabilities,
    beforePersistentEffect: params.beforePersistentEffect,
    beforePersistentApply: params.beforePersistentApply,
  });
  return finalizeRequiredRuntimePluginInstall(descriptor, {
    cfg: result.cfg,
    installed: result.installed,
    status: result.status,
    ...(result.error ? { reason: result.error } : {}),
  });
}

async function repairRequiredRuntimePluginInstall(
  params: RuntimePluginRepairParams & { beforePersistentEffect?: () => void | Promise<void> },
  pluginId: string,
): Promise<{ changes: string[]; warnings: string[] }> {
  const { repairMissingPluginInstallsForIds } =
    await import("./doctor/shared/missing-configured-plugin-install.js");
  const result = await repairMissingPluginInstallsForIds({
    cfg: params.cfg,
    pluginIds: [pluginId],
    ...(params.env !== undefined ? { env: params.env } : {}),
    ...(params.onCapabilityConsent ? { onCapabilityConsent: params.onCapabilityConsent } : {}),
    beforePersistentEffect: params.beforePersistentEffect,
  });
  return {
    changes: result.changes,
    warnings: [...result.warnings, ...(result.notices ?? [])],
  };
}

export const ensureCodexRuntimePluginForModelSelection = (params: RuntimePluginEnsureParams) =>
  ensureRuntimePluginForModelSelection(params, CODEX_RUNTIME_PLUGIN_DESCRIPTOR);
export const ensureCodexRuntimePluginForSupervision = (params: RuntimePluginEnsureParams) =>
  ensureRuntimePluginForModelSelection(params, {
    ...CODEX_RUNTIME_PLUGIN_DESCRIPTOR,
    shouldEnsure: () => true,
  });

export async function repairModelSelectionRuntimePlugins(
  params: RuntimePluginRepairParams,
): Promise<string[]> {
  const warnings: string[] = [];
  // The repair install can spend a minute or more in npm on an unreachable registry. Running the
  // install inside a command process scope lets a Ctrl-C/SIGTERM abort the child instead of
  // leaving the signal-exit barrier waiting on it forever.
  const finished = createDeferredCore();
  let stopInstall: (() => void) | undefined;
  const releaseExitGate = registerSignalExitGate(finished.promise, () => stopInstall?.());
  try {
    return await withCommandProcessScope(async (stop) => {
      stopInstall = stop;
      for (const descriptor of [
        CODEX_RUNTIME_PLUGIN_DESCRIPTOR,
        COPILOT_RUNTIME_PLUGIN_DESCRIPTOR,
        MUSE_RUNTIME_PLUGIN_DESCRIPTOR,
      ]) {
        if (descriptor.shouldEnsure(params)) {
          const repaired = await repairRequiredRuntimePluginInstall(params, descriptor.pluginId);
          warnings.push(...repaired.warnings);
        }
      }
      return warnings;
    });
  } finally {
    finished.resolve();
    releaseExitGate();
  }
}

export async function ensureModelSelectionRuntimePlugins(
  params: RuntimePluginEnsureParams,
): Promise<ModelSelectionRuntimePluginsResult> {
  const codex = await ensureCodexRuntimePluginForModelSelection(params);
  if (!codex.ok) {
    return { ok: false, message: codex.message };
  }
  const copilot = await ensureRuntimePluginForModelSelection(
    { ...params, cfg: codex.cfg },
    COPILOT_RUNTIME_PLUGIN_DESCRIPTOR,
  );
  if (!copilot.ok) {
    return { ok: false, message: copilot.message };
  }
  const muse = await ensureRuntimePluginForModelSelection(
    { ...params, cfg: copilot.cfg },
    MUSE_RUNTIME_PLUGIN_DESCRIPTOR,
  );
  return muse.ok
    ? { ok: true, cfg: muse.cfg, codexInstalled: codex.required }
    : { ok: false, message: muse.message };
}
