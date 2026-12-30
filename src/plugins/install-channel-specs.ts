import { parseClawHubPluginSpec } from "../infra/clawhub-spec.js";
import type { NpmMetadataLookupOptions } from "../infra/install-source-utils.js";
import {
  isExactSemverVersion,
  isPrereleaseSemverVersion,
  parseRegistryNpmSpec,
  resolveOpenClawReleaseCohortVersion,
  type NpmSpecResolution,
  type ParsedRegistryNpmSpec,
} from "../infra/npm-registry-spec.js";
import { selectNpmChannelVersion, type UpdateChannel } from "../infra/update-channels.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { CLAWHUB_INSTALL_ERROR_CODE, isUnavailableClawHubTarget } from "./clawhub-error-codes.js";
import { isUnavailableNpmTarget, PLUGIN_INSTALL_ERROR_CODE } from "./install-types.js";
import type { PluginPackageInstall } from "./package-manifest.types.js";

const log = createSubsystemLogger("plugins");

export type PluginInstallSource = {
  source: "npm" | "clawhub";
  spec: string;
  expectedIntegrity?: string;
};

export function resolvePluginInstallSources(
  install: PluginPackageInstall,
  explicitSource?: PluginInstallSource["source"],
): PluginInstallSource[] {
  const sources: PluginInstallSource[] = [];
  for (const source of ["npm", "clawhub"] as const) {
    const spec = (source === "npm" ? install.npmSpec : install.clawhubSpec)?.trim();
    if (!spec || (explicitSource && source !== explicitSource)) {
      continue;
    }
    const integritySource = install.npmSpec?.trim() ? "npm" : "clawhub";
    sources.push({
      source,
      spec,
      ...(source === integritySource && install.expectedIntegrity
        ? { expectedIntegrity: install.expectedIntegrity }
        : {}),
    });
  }
  return sources;
}

export function isUnavailablePluginSource(
  source: PluginInstallSource["source"],
  result: { ok: boolean; code?: string },
): boolean {
  if (result.ok) {
    return false;
  }
  return source === "npm"
    ? result.code === PLUGIN_INSTALL_ERROR_CODE.RELEASE_COHORT_UNAVAILABLE ||
        isUnavailableNpmTarget({ ok: false, code: result.code })
    : isUnavailableClawHubTarget({ ok: false, code: result.code }) ||
        result.code === CLAWHUB_INSTALL_ERROR_CODE.ARTIFACT_UNAVAILABLE ||
        result.code === CLAWHUB_INSTALL_ERROR_CODE.ARTIFACT_DOWNLOAD_UNAVAILABLE;
}

export async function installWithSourceFallback<T>(params: {
  sources: readonly PluginInstallSource[];
  install: (source: PluginInstallSource) => Promise<T>;
  result: (attempt: T) => { ok: boolean; code?: string };
  onFallback: (message: string) => void | Promise<void>;
}): Promise<{ attempt: T; source: PluginInstallSource }> {
  for (const [index, source] of params.sources.entries()) {
    const attempt = await params.install(source);
    const secondary = params.sources[index + 1];
    if (!secondary || !isUnavailablePluginSource(source.source, params.result(attempt))) {
      return { attempt, source };
    }
    await params.onFallback(`${source.spec} unavailable; using ${secondary.spec} instead.`);
  }
  throw new Error("Plugin has no declared remote install source.");
}

type NpmChannelInstallSpecs = {
  installSpec: string;
  recordSpec: string;
  npmResolution?: NpmSpecResolution;
  channelTag?: "beta" | "latest";
  channelReason?: "tag-behind-latest";
  minimumStableVersion?: string;
};

type ClawHubChannelInstallSpecs = {
  installSpec: string;
  recordSpec: string;
  fallbackSpec?: string;
  channelSelectedTag?: "beta";
  minimumStableVersion?: string;
};

export class NpmChannelResolutionError extends Error {
  readonly code = PLUGIN_INSTALL_ERROR_CODE.NPM_METADATA_FAILURE;
}

export function resolveDefaultNpmSpec(spec: string): ParsedRegistryNpmSpec | null {
  const parsed = parseRegistryNpmSpec(spec);
  if (!parsed) {
    return null;
  }
  if (
    parsed.selectorKind === "none" ||
    (parsed.selectorKind === "tag" && parsed.selector?.toLowerCase() === "latest")
  ) {
    return parsed;
  }
  return null;
}

export function resolveStableOfficialPluginSpec(params: {
  spec: string;
  officialPackageName?: string;
  updateChannel?: UpdateChannel;
}): string | undefined {
  const parsed = parseRegistryNpmSpec(params.spec);
  return params.updateChannel === "stable" &&
    parsed?.name === params.officialPackageName &&
    parsed?.name.startsWith("@openclaw/") &&
    parsed?.selectorKind === "tag" &&
    /^(latest|alpha|beta|next|rc|canary|nightly|dev)$/i.test(parsed.selector ?? "")
    ? `${parsed.name}@latest`
    : undefined;
}

type ChannelInstallParams = {
  spec: string;
  installSpecOverride?: string;
  updateChannel?: UpdateChannel;
  officialPackageName?: string;
  coreVersion?: string;
  versionBoundToCore?: boolean;
  timeoutMs?: number;
  config?: NpmMetadataLookupOptions["config"];
  followStableChannel?: boolean;
};

function resolveCoreBoundNpmSpec(
  params: ChannelInstallParams,
  preferCoreVersion = false,
): string | undefined {
  if (
    params.updateChannel === "extended-stable" ||
    (params.updateChannel === "stable" && (params.versionBoundToCore || preferCoreVersion))
  ) {
    const target = resolveDefaultNpmSpec(params.spec);
    if (target && params.officialPackageName === target.name) {
      const coreVersion = params.coreVersion?.trim();
      if (!coreVersion || !isExactSemverVersion(coreVersion)) {
        const policy =
          params.updateChannel === "extended-stable" ? "Extended-stable" : "Version-bound";
        throw new Error(
          `${policy} plugin resolution for ${target.name} requires an exact core version.`,
        );
      }
      const installVersion = params.versionBoundToCore
        ? resolveOpenClawReleaseCohortVersion(coreVersion)
        : coreVersion;
      return `${target.name}@${installVersion}`;
    }
  }
  return undefined;
}

export async function resolveNpmInstallSpecsForUpdateChannel(
  params: ChannelInstallParams,
): Promise<NpmChannelInstallSpecs> {
  const lookup = { installTimeoutMs: params.timeoutMs, config: params.config };
  if (params.followStableChannel) {
    const installSpec = resolveCoreBoundNpmSpec(params, true)!;
    const { resolveNpmSpecMetadata } = await import("../infra/install-source-utils.js");
    const result = await resolveNpmSpecMetadata({ spec: installSpec, ...lookup });
    if (!result.ok && result.category === "metadata-env") {
      throw new NpmChannelResolutionError(`Could not resolve ${installSpec}: ${result.error}`);
    }
    return {
      installSpec: result.ok ? installSpec : params.spec,
      recordSpec: params.spec,
      minimumStableVersion: resolveOpenClawReleaseCohortVersion(params.coreVersion!),
      ...(result.ok ? { npmResolution: result.metadata } : {}),
    };
  }
  const selectedSpec = params.installSpecOverride ?? resolveCoreBoundNpmSpec(params);
  const target = parseRegistryNpmSpec(params.spec);
  const selector = target?.selector?.toLowerCase();
  if (
    selectedSpec ||
    params.updateChannel !== "beta" ||
    !target ||
    (target.selectorKind !== "none" &&
      !(target.selectorKind === "tag" && (selector === "latest" || selector === "beta")))
  ) {
    return {
      installSpec: selectedSpec ?? params.spec,
      recordSpec: params.spec,
    };
  }
  const { resolveNpmSpecMetadata } = await import("../infra/install-source-utils.js");
  const resolveTag = async (tag: "beta" | "latest") => {
    const result = await resolveNpmSpecMetadata({
      spec: `${target.name}@${tag}`,
      ...lookup,
    });
    if (!result.ok) {
      if (result.category === "metadata-env") {
        throw new NpmChannelResolutionError(
          `Could not resolve ${target.name}@${tag}: ${result.error}`,
        );
      }
      return { version: null, metadata: undefined };
    }
    if (
      result.metadata.name !== target.name ||
      !isExactSemverVersion(result.metadata.version ?? "")
    ) {
      throw new NpmChannelResolutionError(
        `Invalid npm channel metadata for ${target.name}@${tag}.`,
      );
    }
    return { version: result.metadata.version ?? null, metadata: result.metadata, tag };
  };
  const [beta, latest] = await Promise.all([resolveTag("beta"), resolveTag("latest")]);
  const selected = selectNpmChannelVersion(beta, latest);
  if (!selected.version || !selected.metadata) {
    return { installSpec: `${target.name}@latest`, recordSpec: params.spec };
  }
  const compatible =
    selector === "beta"
      ? null
      : await resolveNewestCompatibleBetaChannelVersion({
          packageName: target.name,
          selected: selected.metadata,
          coreVersion: params.coreVersion,
          lookup,
        });
  if (compatible?.version) {
    return {
      installSpec: `${target.name}@${compatible.version}`,
      recordSpec: params.spec,
      npmResolution: compatible,
      channelTag: isPrereleaseSemverVersion(compatible.version) ? "beta" : "latest",
    };
  }
  return {
    installSpec: `${target.name}@${selected.version}`,
    recordSpec: params.spec,
    npmResolution: selected.metadata,
    channelTag: selected.tag,
    ...(selected === latest && beta.version ? { channelReason: "tag-behind-latest" } : {}),
  };
}

async function resolveNewestCompatibleBetaChannelVersion(params: {
  packageName: string;
  selected: NpmSpecResolution;
  coreVersion?: string;
  lookup: NpmMetadataLookupOptions;
}): Promise<NpmSpecResolution | null> {
  const hostVersion = params.coreVersion?.trim();
  if (!hostVersion || !params.selected.version) {
    return null;
  }
  const [
    {
      canResolveAroundCompatibilityError,
      findNewestCompatibleNpmResolution,
      resolvePrereleaseChannel,
    },
    { validateOpenClawPackageInstallCompatibility },
  ] = await Promise.all([import("./install-npm-metadata.js"), import("./package-compat.js")]);
  const validate = (resolution: NpmSpecResolution) =>
    validateOpenClawPackageInstallCompatibility({
      currentHostVersion: hostVersion,
      pluginId: params.packageName,
      packageMetadata: resolution.packageOpenClaw,
    });
  const selectedError = validate(params.selected);
  if (!selectedError || !canResolveAroundCompatibilityError(selectedError)) {
    return null;
  }
  return await findNewestCompatibleNpmResolution({
    packageName: params.packageName,
    belowVersion: params.selected.version,
    isCandidate: (version) =>
      !isPrereleaseSemverVersion(version) || resolvePrereleaseChannel(version) === "beta",
    isCompatible: (resolution) => !validate(resolution),
    lookup: params.lookup,
    onInspectFailure: (spec, error, category) => {
      if (category === "metadata-env") {
        throw new NpmChannelResolutionError(`Could not resolve ${spec}: ${error}`);
      }
    },
    onListFailure: () => {
      throw new NpmChannelResolutionError(`Could not list ${params.packageName} versions.`);
    },
  });
}

export async function resolveClawHubInstallSpecsForUpdateChannel(params: {
  spec: string;
  updateChannel?: UpdateChannel;
  baseUrl?: string;
  timeoutMs?: number;
  officialPackageName?: string;
  coreVersion?: string;
  versionBoundToCore?: boolean;
  preferCoreVersion?: boolean;
  followStableChannel?: boolean;
}): Promise<ClawHubChannelInstallSpecs> {
  const parsed = parseClawHubPluginSpec(params.spec);
  if (
    parsed &&
    params.officialPackageName === parsed.name &&
    (params.updateChannel === "extended-stable" ||
      (params.updateChannel === "stable" &&
        (params.versionBoundToCore || params.preferCoreVersion || params.followStableChannel)))
  ) {
    const npmSpec = resolveCoreBoundNpmSpec(
      {
        ...params,
        spec: `${parsed.name}${parsed.version ? `@${parsed.version}` : ""}`,
      },
      params.preferCoreVersion || params.followStableChannel,
    );
    const installSpec = npmSpec ? `clawhub:${npmSpec}` : params.spec;
    return {
      installSpec,
      recordSpec: params.spec,
      ...(params.followStableChannel
        ? { minimumStableVersion: resolveOpenClawReleaseCohortVersion(params.coreVersion!) }
        : {}),
      ...(npmSpec &&
      params.updateChannel === "stable" &&
      (params.preferCoreVersion || params.followStableChannel)
        ? { fallbackSpec: params.spec }
        : {}),
    };
  }
  if (
    params.updateChannel !== "beta" ||
    !parsed ||
    (parsed.version && parsed.version.toLowerCase() !== "latest")
  ) {
    return {
      installSpec: params.spec,
      recordSpec: params.spec,
    };
  }
  const { fetchClawHubPackageDetail, resolveLatestVersionFromPackage } =
    await import("../infra/clawhub-packages.js");
  try {
    const detail = await fetchClawHubPackageDetail({
      name: parsed.name,
      baseUrl: params.baseUrl,
      timeoutMs: params.timeoutMs,
    });
    const latest = { version: resolveLatestVersionFromPackage(detail) };
    const beta = { version: detail.package?.tags?.beta ?? null };
    if (selectNpmChannelVersion(beta, latest) === latest) {
      return { installSpec: params.spec, recordSpec: params.spec };
    }
  } catch {}
  const betaSpec = `clawhub:${parsed.name}@beta`;
  return {
    installSpec: betaSpec,
    recordSpec: params.spec,
    fallbackSpec: params.spec,
    channelSelectedTag: "beta",
  };
}

export async function installWithChannelFallback<T>(params: {
  installSpec: string;
  fallbackSpec?: string;
  install: (spec: string) => Promise<T>;
  isRetryable: (result: T) => boolean;
}): Promise<T> {
  const result = await params.install(params.installSpec);
  const { fallbackSpec } = params;
  if (!fallbackSpec || fallbackSpec === params.installSpec || !params.isRetryable(result)) {
    return result;
  }
  log.debug(`No ${params.installSpec} release is published; trying ${fallbackSpec} instead.`);
  return await params.install(fallbackSpec);
}
