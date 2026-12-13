import fs from "node:fs";
import path from "node:path";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { assertConfigWriteAllowedInCurrentMode } from "../config/config-write-guard.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseClawHubPluginSpec } from "../infra/clawhub-spec.js";
import { withTimeout } from "../infra/fs-safe.js";
import { parseRegistryNpmSpec } from "../infra/npm-registry-spec.js";
import { isPathInside } from "../infra/path-guards.js";
import { normalizeUpdateChannel, resolveRegistryUpdateChannel } from "../infra/update-channels.js";
import { redactSensitiveText } from "../logging/redact.js";
import {
  findBundledPluginSourceInMap,
  resolveBundledPluginSources,
} from "../plugins/bundled-sources.js";
import {
  capturePluginCapabilityConsentHandlerErrors,
  prepareManagedPluginArtifactConsentHandler,
  type PluginCapabilityConsentHandler,
} from "../plugins/capability-consent.js";
import { isUnavailableClawHubTarget } from "../plugins/clawhub-error-codes.js";
import { buildClawHubPluginInstallRecordFields } from "../plugins/clawhub-install-records.js";
import { resolveBundledPluginSourceRoot } from "../plugins/dev-source-root.js";
import { enableExplicitlySelectedPluginInConfig } from "../plugins/enable.js";
import {
  installWithSourceFallback,
  NpmChannelResolutionError,
  resolvePluginInstallSources,
  isUnavailablePluginSource,
  installWithChannelFallback,
  resolveClawHubInstallSpecsForUpdateChannel,
  resolveNpmInstallSpecsForUpdateChannel,
} from "../plugins/install-channel-specs.js";
import {
  type PluginInstallOverride,
  resolvePluginInstallOverride,
  PLUGIN_INSTALL_OVERRIDES_ENV,
  ALLOW_PLUGIN_INSTALL_OVERRIDES_ENV,
} from "../plugins/install-overrides.js";
import { resolveDefaultPluginExtensionsDir } from "../plugins/install-paths.js";
import { resolveBundledInstallPlanForCatalogEntry } from "../plugins/install-source-plan.js";
import {
  installPluginFromNpmSpec,
  installPluginFromNpmPackArchive,
  type InstallPluginResult,
} from "../plugins/install.js";
import { clearLoadInstalledPluginIndexInstallRecordsCache } from "../plugins/installed-plugin-index-records.js";
import { buildNpmResolutionInstallFields, recordPluginInstall } from "../plugins/installs.js";
import { ManagedPluginLifecycleError } from "../plugins/management-lifecycle-error.js";
import { withPluginLifecycleLeaseAsync } from "../plugins/plugin-lifecycle-lease.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { invalidatePluginRuntimeDiscoveryAfterConfigMutation } from "../plugins/registry-refresh.js";
import { VERSION } from "../version.js";
import { t } from "../wizard/i18n/index.js";
import { createPluginCapabilityConsentPrompter } from "../wizard/plugin-capability-consent.js";
import { WizardCancelledError, WizardNavigationError } from "../wizard/prompts.js";
import type {
  OnboardingPluginInstallEntry,
  OnboardingPluginInstallOptions,
  OnboardingPluginInstallResult,
} from "./onboarding-plugin-install.types.js";

export type { OnboardingPluginInstallEntry } from "./onboarding-plugin-install.types.js";

type InstallChoice = "clawhub" | "npm" | "local" | "skip";
type InstallPluginFromClawHubResult = Awaited<
  ReturnType<(typeof import("../plugins/clawhub.js"))["installPluginFromClawHub"]>
>;
type ArtifactConsent = Awaited<ReturnType<typeof prepareManagedPluginArtifactConsentHandler>>;
type NpmInstallResult = InstallPluginResult & { npmTarballName?: string };
type RemoteInstallResult = NpmInstallResult | InstallPluginFromClawHubResult;
type RemoteInstallSource = PluginInstallOverride | { kind: "clawhub"; spec: string };
type InstallOutcome<T> =
  | { status: "timed_out" }
  | { status: "completed"; result: T; capabilityConsent: ArtifactConsent };
const ONBOARDING_PLUGIN_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const ONBOARDING_PLUGIN_INSTALL_WATCHDOG_TIMEOUT_MS = ONBOARDING_PLUGIN_INSTALL_TIMEOUT_MS + 5_000;

type OnboardingPluginInstallParams = OnboardingPluginInstallOptions & {
  onCapabilityConsent: PluginCapabilityConsentHandler;
};

function incompletePluginInstall(
  cfg: OpenClawConfig,
  pluginId: string,
  status: Exclude<OnboardingPluginInstallResult["status"], "installed">,
  error?: string,
): OnboardingPluginInstallResult {
  return { cfg, installed: false, pluginId, status, ...(error === undefined ? {} : { error }) };
}

function resolveRealDirectory(dir: string): string | null {
  try {
    const resolved = fs.realpathSync(dir);
    return fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function resolveGitDirectoryMarker(dir: string): string | null {
  const marker = path.join(dir, ".git");
  try {
    const stat = fs.statSync(marker);
    if (stat.isDirectory()) {
      return resolveRealDirectory(marker);
    }
    if (!stat.isFile()) {
      return null;
    }
    const content = fs.readFileSync(marker, "utf8").trim();
    const gitDir = /^gitdir:\s*(.+)$/i.exec(content)?.[1]?.trim();
    if (!gitDir) {
      return null;
    }
    return resolveRealDirectory(path.isAbsolute(gitDir) ? gitDir : path.resolve(dir, gitDir));
  } catch {
    return null;
  }
}

function hasGitWorkspace(root: string): boolean {
  const realRoot = resolveRealDirectory(root);
  if (!realRoot) {
    return false;
  }
  for (let dir = realRoot; ; dir = path.dirname(dir)) {
    if (resolveGitDirectoryMarker(dir)) {
      return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return false;
    }
  }
}

function resolveLocalPluginRoots(workspaceDir?: string): string[] {
  const roots = [process.cwd()];
  if (workspaceDir && workspaceDir !== process.cwd()) {
    roots.push(workspaceDir);
  }
  return roots;
}

function addPluginLoadPath(cfg: OpenClawConfig, pluginPath: string): OpenClawConfig {
  const existing = cfg.plugins?.load?.paths ?? [];
  const merged = uniqueStrings([...existing, pluginPath]);
  return {
    ...cfg,
    plugins: {
      ...cfg.plugins,
      load: {
        ...cfg.plugins?.load,
        paths: merged,
      },
    },
  };
}

function pathsReferToSameDirectory(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }
  const realLeft = resolveRealDirectory(left);
  const realRight = resolveRealDirectory(right);
  return Boolean(realLeft && realRight && realLeft === realRight);
}

function formatPortableLocalPath(localPath: string, workspaceDir?: string): string | undefined {
  const bases = [workspaceDir, process.cwd()].filter((entry): entry is string => Boolean(entry));
  for (const base of bases) {
    const realBase = resolveRealDirectory(base);
    if (!realBase) {
      continue;
    }
    if (isPathInside(realBase, localPath)) {
      const relative = path.relative(realBase, localPath);
      const portable = relative.split(path.sep).join("/");
      return portable ? `./${portable}` : ".";
    }
  }
  return undefined;
}

function resolveLocalPath(params: {
  entry: OnboardingPluginInstallEntry;
  roots: readonly string[];
}): string | null {
  const raw = params.entry.install.localPath?.trim();
  if (!raw) {
    return null;
  }
  const bases = params.roots
    .map(resolveRealDirectory)
    .filter((base): base is string => base !== null);
  for (const base of bases) {
    const resolved = resolveRealDirectory(path.resolve(base, raw));
    // Catalog metadata cannot escape the current repo/workspace through symlinks.
    if (resolved && bases.some((root) => isPathInside(root, resolved))) {
      return resolved;
    }
  }
  return null;
}

function resolveBundledLocalPath(params: {
  entry: OnboardingPluginInstallEntry;
  workspaceDir?: string;
}): string | null {
  const bundledSources = resolveBundledPluginSources({ workspaceDir: params.workspaceDir });
  const npmSpec = params.entry.install.npmSpec?.trim();
  if (npmSpec) {
    return (
      resolveBundledInstallPlanForCatalogEntry({
        pluginId: params.entry.pluginId,
        npmSpec,
        findBundledSource: (lookup) =>
          findBundledPluginSourceInMap({
            bundled: bundledSources,
            lookup,
          }),
      })?.bundledSource.localPath ?? null
    );
  }
  return (
    findBundledPluginSourceInMap({
      bundled: bundledSources,
      lookup: {
        kind: "pluginId",
        value: params.entry.pluginId,
      },
    })?.localPath ?? null
  );
}

async function reportPluginInstallTimeout(
  params: Pick<
    OnboardingPluginInstallOptions,
    "cfg" | "entry" | "prompter" | "runtime" | "failureOutput"
  >,
  spec: string,
): Promise<OnboardingPluginInstallResult> {
  if (params.failureOutput === "caller") {
    return incompletePluginInstall(params.cfg, params.entry.pluginId, "timed_out");
  }
  const safeSpec = sanitizeTerminalText(spec);
  await params.prompter.note(
    [
      t("wizard.plugins.installTimedOut", {
        spec: safeSpec,
        duration: t("common.minutes", { count: ONBOARDING_PLUGIN_INSTALL_TIMEOUT_MS / 60_000 }),
      }),
      t("wizard.plugins.returningToSelection"),
    ].join("\n"),
    t("wizard.plugins.installTitle"),
  );
  params.runtime.error?.(
    `Plugin install timed out after ${ONBOARDING_PLUGIN_INSTALL_TIMEOUT_MS}ms: ${safeSpec}`,
  );
  return incompletePluginInstall(params.cfg, params.entry.pluginId, "timed_out");
}

function summarizeInstallError(message: string): string {
  const cleaned = sanitizeTerminalText(message)
    .replace(/^Install failed(?:\s*\([^)]*\))?\s*:?\s*/i, "")
    .trim();
  if (!cleaned) {
    return "Unknown install failure";
  }
  return cleaned.length > 180 ? `${truncateUtf16Safe(cleaned, 179)}…` : cleaned;
}

const ONBOARDING_PLUGIN_INSTALL_ERROR_MAX_CHARS = 12_000;

function formatInstallErrorDetail(
  message: string,
  params: Pick<OnboardingPluginInstallOptions, "failureOutput">,
): string {
  const sanitized = message
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => sanitizeTerminalText(line))
    .join("\n")
    .trim();
  const cleaned = redactCallerInstallOutput(sanitized, params);
  if (cleaned.length <= ONBOARDING_PLUGIN_INSTALL_ERROR_MAX_CHARS) {
    return cleaned;
  }
  const marker = "\n… (installer output truncated)";
  return `${truncateUtf16Safe(cleaned, ONBOARDING_PLUGIN_INSTALL_ERROR_MAX_CHARS - marker.length).trimEnd()}${marker}`;
}

async function notePluginInstallFailure(
  params: Pick<OnboardingPluginInstallOptions, "prompter" | "failureOutput">,
  spec: string,
  error: string,
): Promise<void> {
  if (params.failureOutput === "caller") {
    return;
  }
  await params.prompter.note(
    [
      t("wizard.plugins.installFailed", {
        spec: sanitizeTerminalText(spec),
        error: summarizeInstallError(error),
      }),
      t("wizard.plugins.returningToSelection"),
    ].join("\n"),
    t("wizard.plugins.installTitle"),
  );
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.message === "timeout";
}

async function finishOnboardingPluginInstall(
  params: Pick<
    OnboardingPluginInstallOptions,
    "cfg" | "entry" | "prompter" | "runtime" | "failureOutput"
  >,
  options: {
    pluginId: string;
    install?: Parameters<typeof recordPluginInstall>[1];
    prepareConfig?: (cfg: OpenClawConfig) => OpenClawConfig | Promise<OpenClawConfig>;
  },
): Promise<OnboardingPluginInstallResult> {
  const enableResult = enableExplicitlySelectedPluginInConfig(params.cfg, options.pluginId);
  if (!enableResult.enabled) {
    const reason = enableResult.reason ?? "plugin disabled";
    const detail = `${sanitizeTerminalText(options.pluginId)} is disabled (${reason}).`;
    if (params.failureOutput === "caller") {
      return incompletePluginInstall(
        enableResult.config,
        options.pluginId,
        "failed",
        formatInstallErrorDetail(`Plugin ${detail}`, params),
      );
    }
    const safeLabel = sanitizeTerminalText(params.entry.label);
    await params.prompter.note(
      t("wizard.plugins.enableFailed", { plugin: safeLabel, reason }),
      t("wizard.plugins.installTitle"),
    );
    params.runtime.error?.(`Plugin install failed: ${detail}`);
    return incompletePluginInstall(enableResult.config, options.pluginId, "failed");
  }
  const cfg = options.install
    ? recordPluginInstall(enableResult.config, options.install)
    : ((await options.prepareConfig?.(enableResult.config)) ?? enableResult.config);
  // Onboarding has not committed config yet, so invalidate only process-local
  // discovery. The next lookup recovers the new package alongside persisted records.
  clearLoadInstalledPluginIndexInstallRecordsCache();
  clearPluginMetadataLifecycleCaches();
  await invalidatePluginRuntimeDiscoveryAfterConfigMutation({
    logger: { warn: (message) => params.runtime.log(message) },
  });
  return { cfg, installed: true, pluginId: options.pluginId, status: "installed" };
}

function redactCallerInstallOutput(
  message: string,
  params: Pick<OnboardingPluginInstallOptions, "failureOutput">,
): string {
  return params.failureOutput === "caller"
    ? redactSensitiveText(message, { mode: "tools" })
    : message;
}

function logInstallWarning(
  params: OnboardingPluginInstallParams,
  message: string,
  preserveLineBreaks = false,
): void {
  const sanitized = (preserveLineBreaks ? message.split("\n") : [message])
    .map((line) => sanitizeTerminalText(line))
    .join("\n")
    .trim();
  if (!sanitized) {
    return;
  }
  params.runtime.log?.(`${redactCallerInstallOutput(sanitized, params)}\n`);
}

function startPluginInstallProgress(params: RemoteInstallParams, safeLabel: string) {
  const progress = params.prompter.progress(
    t("wizard.plugins.installingPlugin", { plugin: safeLabel }),
  );
  progress.update(t("wizard.plugins.preparingInstall"));
  return {
    progress,
    updateProgress: (message: string) => {
      const sanitized = sanitizeTerminalText(message).trim();
      if (sanitized) {
        progress.update(redactCallerInstallOutput(sanitized, params));
      }
    },
  };
}

async function runInstallWatchdog<T>(install: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const ownedInstallPromise = install(controller.signal);
  try {
    return await withTimeout(ownedInstallPromise, ONBOARDING_PLUGIN_INSTALL_WATCHDOG_TIMEOUT_MS);
  } catch (error) {
    if (isTimeoutError(error)) {
      // Cancel owned child processes, then retain the lifecycle lease through rollback.
      controller.abort();
      await ownedInstallPromise.catch(() => undefined);
    }
    throw error;
  }
}

type RemoteInstallParams = OnboardingPluginInstallParams & {
  source: RemoteInstallSource;
  trustedSourceLinkedOfficialInstall?: boolean;
};

function installPluginWithProgress(
  params: RemoteInstallParams & { source: PluginInstallOverride },
): Promise<InstallOutcome<NpmInstallResult>>;
function installPluginWithProgress(
  params: RemoteInstallParams,
): Promise<InstallOutcome<RemoteInstallResult>>;
async function installPluginWithProgress(
  params: RemoteInstallParams,
): Promise<InstallOutcome<RemoteInstallResult>> {
  const { source } = params;
  const consent = capturePluginCapabilityConsentHandlerErrors(params.onCapabilityConsent);
  const capabilityConsent = await prepareManagedPluginArtifactConsentHandler({
    config: params.cfg,
    source: source.kind === "clawhub" ? "clawhub" : "npm",
    spec: source.kind === "npm-pack" ? `npm-pack:${source.archivePath}` : source.spec,
    expectedIntegrity: params.entry.install.expectedIntegrity,
    onCapabilityConsent: consent.onCapabilityConsent,
    recordOfficialCapabilities: params.recordOfficialCapabilities,
    beforePersistentEffect: params.beforePersistentEffect,
  });
  const safeLabel = sanitizeTerminalText(params.entry.label);
  const { progress, updateProgress } = startPluginInstallProgress(params, safeLabel);
  const callerReportsFailure = params.failureOutput === "caller";
  let renderedTrustWarning = false;
  const renderTrustWarning = (message: string) => {
    logInstallWarning(params, message, true);
    renderedTrustWarning = true;
  };
  const installOptions = () => ({
    config: params.cfg,
    timeoutMs: ONBOARDING_PLUGIN_INSTALL_TIMEOUT_MS,
    expectedPluginId: params.entry.pluginId,
    expectedIntegrity: params.entry.install.expectedIntegrity,
    extensionsDir: resolveDefaultPluginExtensionsDir(),
    onPluginArtifactAccept: capabilityConsent.onPluginArtifactAccept,
    onBeforePluginArtifactCommit: capabilityConsent.onBeforePluginArtifactCommit,
    beforePersistentApply: params.beforePersistentApply,
    logger: {
      info: updateProgress,
      warn: (message: string) => {
        updateProgress(message);
        if (source.kind === "clawhub") {
          const plain = stripAnsi(message);
          if (plain.startsWith("Warning\n")) {
            return;
          }
          if (plain.startsWith("Blocked\n") || plain.startsWith("Review\n")) {
            renderTrustWarning(message);
            return;
          }
        }
        logInstallWarning(params, message);
      },
    },
  });

  try {
    let result: RemoteInstallResult;
    if (source.kind === "clawhub") {
      const { installPluginFromClawHub } = await import("../plugins/clawhub.js");
      result = await installPluginFromClawHub({
        ...installOptions(),
        spec: source.spec,
        mode: "install",
      });
      const failureWarning = !result.ok && "warning" in result ? result.warning : undefined;
      if (failureWarning && !renderedTrustWarning) {
        progress.stop("Review ClawHub warning");
        renderTrustWarning(failureWarning);
      }
    } else {
      result = await runInstallWatchdog((signal) => {
        const options = { ...installOptions(), signal };
        return source.kind === "npm-pack"
          ? installPluginFromNpmPackArchive({ ...options, archivePath: source.archivePath })
          : installPluginFromNpmSpec({
              ...options,
              spec: source.spec,
              mode: "update",
              ...((params.trustedSourceLinkedOfficialInstall ??
              params.entry.trustedSourceLinkedOfficialInstall)
                ? { trustedSourceLinkedOfficialInstall: true }
                : {}),
            });
      });
    }
    progress.stop(
      !result.ok && callerReportsFailure
        ? undefined
        : t(result.ok ? "wizard.plugins.installedPlugin" : "wizard.plugins.installFailedShort", {
            plugin: safeLabel,
          }),
    );
    consent.rethrowCallbackError();
    return { status: "completed", result, capabilityConsent };
  } catch (error) {
    const timedOut = source.kind !== "clawhub" && isTimeoutError(error);
    progress.stop(
      callerReportsFailure
        ? undefined
        : t(
            timedOut ? "wizard.plugins.installTimedOutShort" : "wizard.plugins.installFailedShort",
            {
              plugin: safeLabel,
            },
          ),
    );
    consent.rethrowCallbackError();
    if (timedOut) {
      return { status: "timed_out" };
    }
    // Archives propagate unexpected errors; ClawHub also owns wizard navigation.
    if (
      (source.kind === "npm-pack" && !(error instanceof ManagedPluginLifecycleError)) ||
      (source.kind === "clawhub" &&
        (error instanceof WizardCancelledError || error instanceof WizardNavigationError))
    ) {
      throw error;
    }
    return {
      status: "completed",
      capabilityConsent,
      result: { ok: false, error: error instanceof Error ? error.message : String(error) },
    };
  }
}

async function installPluginFromOverride(
  params: OnboardingPluginInstallParams & {
    override: PluginInstallOverride;
  },
): Promise<OnboardingPluginInstallResult> {
  const { entry, runtime } = params;
  runtime.log?.(
    `Using plugin install override for ${sanitizeTerminalText(entry.pluginId)} from ${PLUGIN_INSTALL_OVERRIDES_ENV} (${ALLOW_PLUGIN_INSTALL_OVERRIDES_ENV}=1).`,
  );
  // Overrides are explicit operator/developer input and intentionally bypass
  // catalog trust defaults while still recording the resulting install source.
  const installOutcome = await installPluginWithProgress({
    ...params,
    source: params.override,
    trustedSourceLinkedOfficialInstall: false,
  });

  const displaySpec =
    params.override.kind === "npm"
      ? params.override.spec
      : `npm-pack:${params.override.archivePath}`;
  if (installOutcome.status === "timed_out") {
    return await reportPluginInstallTimeout(params, displaySpec);
  }

  const { result } = installOutcome;
  if (!result.ok) {
    await notePluginInstallFailure(params, displaySpec, result.error);
    if (params.failureOutput !== "caller") {
      runtime.error?.(`Plugin install failed: ${summarizeInstallError(result.error)}`);
    }
    const errorDetail = formatInstallErrorDetail(result.error, params);
    return incompletePluginInstall(params.cfg, entry.pluginId, "failed", errorDetail);
  }

  const npmTarballName = params.override.kind === "npm-pack" ? result.npmTarballName : undefined;
  const install = {
    pluginId: result.pluginId,
    source: "npm" as const,
    spec:
      params.override.kind === "npm-pack"
        ? (result.npmResolution?.resolvedSpec ?? result.manifestName ?? result.pluginId)
        : params.override.spec,
    ...(params.override.kind === "npm-pack" ? { sourcePath: params.override.archivePath } : {}),
    installPath: result.targetDir,
    ...(result.version ? { version: result.version } : {}),
    ...buildNpmResolutionInstallFields(result.npmResolution),
    ...(params.override.kind === "npm-pack"
      ? {
          artifactKind: "npm-pack" as const,
          artifactFormat: "tgz" as const,
          ...(result.npmResolution?.integrity
            ? { npmIntegrity: result.npmResolution.integrity }
            : {}),
          ...(result.npmResolution?.shasum ? { npmShasum: result.npmResolution.shasum } : {}),
          ...(npmTarballName ? { npmTarballName } : {}),
        }
      : {}),
  };
  return await finishOnboardingPluginInstall(params, {
    pluginId: result.pluginId,
    install: installOutcome.capabilityConsent.applyAcceptedSurface(result.pluginId, install),
  });
}

/** Ensures an onboarding plugin is installed, enabled, and recorded in config. */
export async function ensureOnboardingPluginInstalled(
  params: OnboardingPluginInstallOptions,
): Promise<OnboardingPluginInstallResult> {
  const { entry, prompter, runtime, workspaceDir } = params;
  const next = params.cfg;
  const onCapabilityConsent =
    params.onCapabilityConsent ?? createPluginCapabilityConsentPrompter(prompter);
  const installOverride = resolvePluginInstallOverride({ pluginId: entry.pluginId });
  if (installOverride) {
    // Any install override mutates config/install records, so guard it with the
    // same write-mode check as normal installs.
    assertConfigWriteAllowedInCurrentMode();
    return await withPluginLifecycleLeaseAsync({}, async () =>
      installPluginFromOverride({
        ...params,
        override: installOverride,
        onCapabilityConsent,
      }),
    );
  }
  const localRoots = resolveLocalPluginRoots(workspaceDir);
  const bundledLocalPath = resolveBundledLocalPath({ entry, workspaceDir });
  const sourceRoot = entry.trustedSourceLinkedOfficialInstall
    ? resolveBundledPluginSourceRoot()
    : null;
  const sourceLinkedLocalPath = sourceRoot
    ? resolveLocalPath({ entry, roots: [sourceRoot] })
    : null;
  const localPath =
    bundledLocalPath ??
    sourceLinkedLocalPath ??
    (localRoots.some(hasGitWorkspace) ? resolveLocalPath({ entry, roots: localRoots }) : null);
  // A Git checkout offers a local choice, but cannot silently replace an official install.
  const allowDefaultLocal =
    !entry.trustedSourceLinkedOfficialInstall || Boolean(bundledLocalPath || sourceLinkedLocalPath);
  const rawClawHubSpec = entry.install.clawhubSpec?.trim();
  const clawhubSpec =
    rawClawHubSpec && parseClawHubPluginSpec(rawClawHubSpec) ? rawClawHubSpec : null;
  const rawNpmSpec = entry.install.npmSpec?.trim();
  const npmSpec = rawNpmSpec && parseRegistryNpmSpec(rawNpmSpec) ? rawNpmSpec : null;
  const updateChannel = resolveRegistryUpdateChannel({
    configChannel: normalizeUpdateChannel(next.update?.channel),
    currentVersion: VERSION,
  });
  let npmSpecs: Awaited<ReturnType<typeof resolveNpmInstallSpecsForUpdateChannel>> | undefined;
  const defaultChoice = ((): InstallChoice => {
    const hasRemoteSpec = Boolean(clawhubSpec) || Boolean(npmSpec);
    const remoteDefault = (): InstallChoice =>
      resolvePluginInstallSources(entry.install)[0]?.source ?? "skip";
    if (!hasRemoteSpec) {
      return localPath && allowDefaultLocal ? "local" : "skip";
    }
    if (!localPath || !allowDefaultLocal) {
      return remoteDefault();
    }
    if (bundledLocalPath) {
      return "local";
    }
    // Dev builds prefer checked-out local plugins; stable/beta prefer published
    // artifacts so installed records match the user's release channel.
    switch (next.update?.channel) {
      case "dev":
        return "local";
      case "stable":
      case "extended-stable":
      case "beta":
        return remoteDefault();
      default:
        return entry.install.defaultChoice === "local" ? "local" : remoteDefault();
    }
  })();
  const choice =
    params.promptInstall === false
      ? defaultChoice
      : await (async (): Promise<InstallChoice> => {
          const label = entry.label;
          const autoConfirmSingleSource = params.autoConfirmSingleSource;
          // Bundled plugins are version-locked; remote specs are fallback metadata only.
          const promptClawHubSpec = bundledLocalPath ? null : clawhubSpec;
          const promptNpmSpec = bundledLocalPath ? null : npmSpec;
          const safeLabel = sanitizeTerminalText(label);
          const safeClawHubSpec = promptClawHubSpec
            ? sanitizeTerminalText(promptClawHubSpec)
            : null;
          const safeNpmSpec = promptNpmSpec ? sanitizeTerminalText(promptNpmSpec) : null;
          const safeLocalPath = localPath ? sanitizeTerminalText(localPath) : null;
          const options: Array<{ value: InstallChoice; label: string; hint?: string }> = [];
          if (safeNpmSpec) {
            options.push({
              value: "npm",
              label: t("wizard.plugins.downloadFromNpm", { spec: safeNpmSpec }),
            });
          }
          if (safeClawHubSpec) {
            options.push({
              value: "clawhub",
              label: t("wizard.plugins.downloadFromClawHub", { spec: safeClawHubSpec }),
            });
          }
          if (localPath) {
            options.push({
              value: "local",
              label: t("wizard.plugins.useLocalPluginPath"),
              ...(safeLocalPath ? { hint: safeLocalPath } : {}),
            });
          }
          if (
            autoConfirmSingleSource &&
            options.length === 1 &&
            (options[0]!.value !== "local" || allowDefaultLocal)
          ) {
            return options[0]!.value;
          }
          options.push({ value: "skip", label: t("common.skipForNow") });
          const initialValue = ([defaultChoice, "clawhub", "npm", "local", "skip"] as const).find(
            (candidateChoice) => options.some((option) => option.value === candidateChoice),
          );
          return await prompter.select<InstallChoice>({
            message: t("wizard.plugins.installPluginPrompt", { plugin: safeLabel }),
            options,
            initialValue,
          });
        })();

  if (choice === "skip") {
    return incompletePluginInstall(next, entry.pluginId, "skipped");
  }
  assertConfigWriteAllowedInCurrentMode();

  return await withPluginLifecycleLeaseAsync({}, async () => {
    const installLocal = async (selectedPath: string): Promise<OnboardingPluginInstallResult> => {
      const cfg = params.cfg;
      const installEntry = params.entry;
      const installWorkspaceDir = params.workspaceDir;
      const beforePersistentEffect = params.beforePersistentEffect;
      const consent = capturePluginCapabilityConsentHandlerErrors(onCapabilityConsent);
      try {
        return await finishOnboardingPluginInstall(params, {
          pluginId: installEntry.pluginId,
          prepareConfig: async (enabledConfig) => {
            // Bundled sources already belong to the release; linked artifacts still require review.
            if (pathsReferToSameDirectory(selectedPath, bundledLocalPath)) {
              return enabledConfig;
            }
            const capabilityConsent = await prepareManagedPluginArtifactConsentHandler({
              config: cfg,
              source: "path",
              spec: selectedPath,
              onCapabilityConsent: consent.onCapabilityConsent,
              beforePersistentEffect,
            });
            await capabilityConsent.onBeforePluginArtifactCommit({
              pluginId: installEntry.pluginId,
              stagedArtifactDir: selectedPath,
              mode: "install",
            });
            const sourcePath = formatPortableLocalPath(selectedPath, installWorkspaceDir);
            return recordPluginInstall(
              addPluginLoadPath(enabledConfig, selectedPath),
              capabilityConsent.applyAcceptedSurface(installEntry.pluginId, {
                pluginId: installEntry.pluginId,
                source: "path",
                installPath: selectedPath,
                ...(sourcePath ? { sourcePath } : {}),
                ...(npmSpec ? { spec: npmSpec } : {}),
              }),
            );
          },
        });
      } catch (error) {
        consent.rethrowCallbackError();
        const detail = error instanceof Error ? error.message : String(error);
        await notePluginInstallFailure(params, selectedPath, detail);
        return incompletePluginInstall(
          cfg,
          installEntry.pluginId,
          "failed",
          formatInstallErrorDetail(detail, params),
        );
      }
    };
    if (choice === "local" && localPath) {
      return await installLocal(localPath);
    }

    const sources = resolvePluginInstallSources(
      entry.install,
      params.promptInstall === false
        ? undefined
        : choice === "npm" || choice === "clawhub"
          ? choice
          : undefined,
    );
    if (sources.length === 0) {
      return incompletePluginInstall(
        next,
        entry.pluginId,
        "failed",
        "No declared remote install source.",
      );
    }
    if (npmSpec && sources.some((source) => source.source === "npm")) {
      try {
        npmSpecs = await resolveNpmInstallSpecsForUpdateChannel({
          spec: npmSpec,
          updateChannel,
          officialPackageName: entry.trustedSourceLinkedOfficialInstall
            ? parseRegistryNpmSpec(npmSpec)?.name
            : undefined,
          coreVersion: VERSION,
          versionBoundToCore: entry.versionBoundToOpenClaw,
        });
      } catch (error) {
        if (!(error instanceof NpmChannelResolutionError)) {
          throw error;
        }
        await notePluginInstallFailure(params, npmSpec, error.message);
        return incompletePluginInstall(
          next,
          entry.pluginId,
          "failed",
          formatInstallErrorDetail(error.message, params),
        );
      }
    }
    let clawhubSpecs:
      | Awaited<ReturnType<typeof resolveClawHubInstallSpecsForUpdateChannel>>
      | undefined;
    const onFallback = async (message: string) => {
      await prompter.note(message, t("wizard.plugins.installTitle"));
    };
    const { attempt: installOutcome, source: installedSource } = await installWithSourceFallback({
      sources,
      install: async (
        source,
      ): Promise<InstallOutcome<InstallPluginResult | InstallPluginFromClawHubResult>> => {
        const attemptEntry = {
          ...entry,
          install: { ...entry.install, expectedIntegrity: source.expectedIntegrity },
        };
        const install = (spec: string) =>
          installPluginWithProgress({
            ...params,
            entry: attemptEntry,
            source: { kind: source.source, spec },
            onCapabilityConsent,
          });
        if (source.source === "npm") {
          return await install(npmSpecs?.installSpec ?? source.spec);
        }
        // Reads ClawHub's release tags, so only when ClawHub is the source being tried.
        clawhubSpecs = await resolveClawHubInstallSpecsForUpdateChannel({
          spec: source.spec,
          updateChannel,
          officialPackageName: entry.trustedSourceLinkedOfficialInstall
            ? parseClawHubPluginSpec(source.spec)?.name
            : undefined,
          coreVersion: VERSION,
          versionBoundToCore: entry.versionBoundToOpenClaw,
        });
        return await installWithChannelFallback({
          installSpec: clawhubSpecs.installSpec,
          ...(source.expectedIntegrity ? {} : { fallbackSpec: clawhubSpecs.fallbackSpec }),
          install,
          isRetryable: (attempt) =>
            attempt.status === "completed" &&
            !attempt.result.ok &&
            isUnavailableClawHubTarget(attempt.result),
          onFallback,
        });
      },
      result: (attempt) => (attempt.status === "completed" ? attempt.result : { ok: false }),
      onFallback,
    });
    if (installOutcome.status === "timed_out") {
      return await reportPluginInstallTimeout(params, installedSource.spec);
    }
    const { result, capabilityConsent } = installOutcome;
    if (result.ok) {
      const spec =
        (installedSource.source === "npm" ? npmSpecs : clawhubSpecs)?.recordSpec ??
        installedSource.spec;
      const install =
        "clawhub" in result
          ? {
              ...buildClawHubPluginInstallRecordFields(result.clawhub),
              spec,
              installPath: result.targetDir,
            }
          : {
              source: "npm" as const,
              spec,
              installPath: result.targetDir,
              version: result.version,
              ...buildNpmResolutionInstallFields(result.npmResolution),
            };
      return await finishOnboardingPluginInstall(
        { ...params, cfg: next },
        {
          pluginId: result.pluginId,
          install: capabilityConsent.applyAcceptedSurface(result.pluginId, {
            pluginId: result.pluginId,
            ...install,
          }),
        },
      );
    }
    await notePluginInstallFailure(params, installedSource.spec, result.error);
    if (
      localPath &&
      params.promptLocalFallback !== false &&
      isUnavailablePluginSource(installedSource.source, result)
    ) {
      const fallback = await prompter.confirm({
        message: t("wizard.plugins.useLocalPluginPathInstead", {
          path: sanitizeTerminalText(localPath),
        }),
        initialValue: true,
      });
      if (fallback) {
        return await installLocal(localPath);
      }
    }
    if (params.failureOutput !== "caller") {
      runtime.error?.(`Plugin install failed: ${summarizeInstallError(result.error)}`);
    }
    return incompletePluginInstall(
      next,
      entry.pluginId,
      "failed",
      formatInstallErrorDetail(result.error, params),
    );
  });
}
