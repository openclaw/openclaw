import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { parse as parseSemver, type SemVer } from "semver";
import { compareSemverStrings } from "./npm-registry-spec.js";
import { normalizeLegacyDotBetaVersion } from "./semver.js";
import type { UpdateInstallKind } from "./update-install-kind.js";
import { UpdatePreMutationError } from "./update-pre-mutation-error.js";

const UPDATE_CHANNELS = ["stable", "extended-stable", "beta", "dev"] as const;

/** Release stream used to choose registry tags and update policy defaults. */
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];
/** Evidence source that decided the effective update channel. */
type UpdateChannelSource =
  | "config"
  | "git-tag"
  | "git-branch"
  | "installed-version"
  | "target"
  | "default";

/** Default channel for npm/package installs when no config or version signal overrides it. */
export const DEFAULT_PACKAGE_CHANNEL: UpdateChannel = "stable";
/** Default channel for source installs where branch metadata is unavailable. */
export const DEFAULT_GIT_CHANNEL: UpdateChannel = "dev";
/**
 * Env var carrying the *effective* update channel into `openclaw update finalize`
 * (e.g. the git/dev channel a source update actually ran on) without making it a
 * *requested* channel. Convergence uses it as a fallback; it is never persisted
 * to `update.channel`. Mirrors the CLI post-core resume's effective/requested
 * channel split (`OPENCLAW_UPDATE_POST_CORE_CHANNEL` vs `…_REQUESTED_CHANNEL`).
 */
export const UPDATE_EFFECTIVE_CHANNEL_ENV = "OPENCLAW_UPDATE_EFFECTIVE_CHANNEL";
/** Git branch that represents the development update stream. */
export const DEV_BRANCH = "main";

/** Explicit Git targets already define the acquisition path without checkout inference. */
export function getGitTargetChannel(target: {
  sha?: string;
  tag?: string;
}): UpdateChannel | undefined {
  return target.sha ? "dev" : target.tag ? "stable" : undefined;
}

/** Normalizes config or CLI channel input to a supported update channel. */
export function normalizeUpdateChannel(value?: string | null): UpdateChannel | null {
  const normalized = normalizeOptionalLowercaseString(value);
  return UPDATE_CHANNELS.find((channel) => channel === normalized) ?? null;
}

/** Maps an OpenClaw update channel to the npm dist-tag used for package lookups. */
export function channelToNpmTag(channel: UpdateChannel): string {
  return channel === "extended-stable" || channel === "beta" || channel === "dev"
    ? channel
    : "latest";
}

/** Beta follows the newest published beta or stable version, including plugin packages. */
export function selectNpmChannelVersion<T extends { version: string | null }>(
  beta: T,
  latest: T,
): T {
  if (!latest.version) {
    return beta;
  }
  if (!beta.version) {
    return latest;
  }
  const comparison = compareSemverStrings(beta.version, latest.version);
  return comparison !== null && comparison < 0 ? latest : beta;
}

/** Returns whether a version/tag explicitly targets the beta stream. */
export function isBetaTag(tag: string): boolean {
  return /(?:^|[.-])beta(?:[.-]|$)/i.test(tag);
}

/** Monthly patches 33+ are reserved, including unsupported correction/build variants. */
function hasExtendedStablePatch(parsed: SemVer | null): parsed is SemVer {
  return (
    parsed !== null &&
    parsed.major >= 1000 &&
    parsed.major <= 9999 &&
    parsed.minor >= 1 &&
    parsed.minor <= 12 &&
    parsed.patch >= 33
  );
}

/** Returns whether a final monthly release belongs to the extended-stable line. */
function isExtendedStableReleaseVersion(version: string): boolean {
  const parsed = parseSemver(version.trim());
  return (
    hasExtendedStablePatch(parsed) && parsed.build.length === 0 && parsed.prerelease.length === 0
  );
}

/** Detects prerelease tags, including legacy dot-beta tags and named prerelease channels. */
function isPrereleaseTag(tag: string): boolean {
  const parsed = parseSemver(normalizeLegacyDotBetaVersion(tag));
  if (parsed) {
    return parsed.prerelease.some((part) => typeof part === "string");
  }
  return /(?:^|[.-])(alpha|beta|rc|pre|preview|canary|dev|next|nightly|experimental)(?:[.-]|$)/i.test(
    tag,
  );
}

/** Returns whether a tag should be treated as a stable release candidate for updates. */
export function isStableTag(tag: string): boolean {
  return !hasExtendedStablePatch(parseSemver(tag.trim())) && !isPrereleaseTag(tag);
}

/** Resolves registry update channel for package checks, preserving beta installs by default. */
export function resolveRegistryUpdateChannel(params: {
  configChannel?: UpdateChannel | null;
  currentVersion?: string | null;
}): UpdateChannel {
  if (
    params.currentVersion &&
    isBetaTag(params.currentVersion) &&
    params.configChannel !== "extended-stable" &&
    params.configChannel !== "beta" &&
    params.configChannel !== "dev"
  ) {
    return "beta";
  }
  return params.configChannel ?? DEFAULT_PACKAGE_CHANNEL;
}

/** Resolves the effective channel and the signal that selected it. */
export function resolveEffectiveUpdateChannel(params: {
  configChannel?: UpdateChannel | null;
  currentVersion?: string | null;
  installKind: UpdateInstallKind;
  git?: {
    tag?: string | null;
    branch?: string | null;
    identityKnown?: true;
    error?: string | null;
  };
  gitTarget?: Parameters<typeof getGitTargetChannel>[0];
}): { channel: UpdateChannel; source: UpdateChannelSource } {
  // A one-off package tag does not replace the operator's saved update policy.
  if (params.configChannel) {
    return { channel: params.configChannel, source: "config" };
  }

  if (params.installKind === "immutable") {
    return { channel: DEFAULT_GIT_CHANNEL, source: "default" };
  }

  if (params.currentVersion && isBetaTag(params.currentVersion)) {
    return { channel: "beta", source: "installed-version" };
  }

  if (params.installKind === "package" && params.currentVersion) {
    if (isExtendedStableReleaseVersion(params.currentVersion)) {
      return { channel: "extended-stable", source: "installed-version" };
    }
  }

  if (params.installKind === "git") {
    if (params.git?.error && !params.git.identityKnown) {
      const targetChannel = params.gitTarget && getGitTargetChannel(params.gitTarget);
      if (targetChannel) {
        return { channel: targetChannel, source: "target" };
      }
      throw new UpdatePreMutationError(
        "git-target-lookup-failed",
        `The Git update channel could not be determined: ${params.git.error}. Retry Git inspection or select an explicit update channel.`,
      );
    }
    const tag = params.git?.tag;
    if (tag) {
      if (isExtendedStableReleaseVersion(tag)) {
        return { channel: "extended-stable", source: "git-tag" };
      }
      return {
        channel: isBetaTag(tag) ? "beta" : isStableTag(tag) ? "stable" : "dev",
        source: "git-tag",
      };
    }
    const branch = params.git?.branch;
    if (branch && branch !== "HEAD") {
      return { channel: "dev", source: "git-branch" };
    }
    return { channel: DEFAULT_GIT_CHANNEL, source: "default" };
  }

  return { channel: DEFAULT_PACKAGE_CHANNEL, source: "default" };
}

/** Resolves channel metadata plus display label for status and update UIs. */
export function resolveUpdateChannelDisplay(params: {
  configChannel?: UpdateChannel | null;
  currentVersion?: string | null;
  installKind: UpdateInstallKind;
  installError?: string | null;
  gitTag?: string | null;
  gitBranch?: string | null;
  gitError?: string | null;
  gitIdentityKnown?: true;
}): { channel: UpdateChannel | null; source: UpdateChannelSource | "unknown"; label: string } {
  let channelInfo: ReturnType<typeof resolveEffectiveUpdateChannel>;
  try {
    channelInfo = resolveEffectiveUpdateChannel({
      configChannel: params.configChannel,
      currentVersion: params.currentVersion,
      installKind: params.installKind,
      git:
        params.gitTag || params.gitBranch || params.gitError
          ? {
              tag: params.gitTag ?? null,
              branch: params.gitBranch ?? null,
              identityKnown: params.gitIdentityKnown,
              error: params.gitError,
            }
          : undefined,
    });
  } catch (error) {
    if (error instanceof UpdatePreMutationError) {
      return { channel: null, source: "unknown", label: `unknown (${error.message})` };
    }
    throw error;
  }
  if (channelInfo.source === "default" && params.installKind === "unknown" && params.installError) {
    return { channel: null, source: "unknown", label: `unknown (${params.installError})` };
  }
  const sourceLabel =
    channelInfo.source === "git-tag"
      ? params.gitTag || "tag"
      : channelInfo.source === "git-branch"
        ? params.gitBranch || "branch"
        : channelInfo.source === "installed-version"
          ? "installed version"
          : channelInfo.source;
  return {
    ...channelInfo,
    label: `${channelInfo.channel} (${sourceLabel})`,
  };
}
