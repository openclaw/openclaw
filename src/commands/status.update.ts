import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import { isAbortError } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { formatTimeAgo } from "../infra/format-time/format-relative.js";
import { gitCommitPrefixesMatch } from "../infra/git-commit.js";
import { formatInstallOwnerMessage } from "../infra/install-owner.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import {
  normalizeUpdateChannel,
  resolveEffectiveUpdateChannel,
  type UpdateChannel,
} from "../infra/update-channels.js";
import {
  checkUpdateStatus,
  type UpdateCheckResult,
  type UpdateInstallIdentity,
} from "../infra/update-check.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import {
  hasCommandProcessCleanupError,
  readCommandProcessFailure,
} from "../process/exec-result.js";
import { VERSION } from "../version.js";

/** Keep internal identity authority out of public status JSON. */
export function toPublicUpdateCheckResult<T extends UpdateCheckResult>(update: T) {
  if (!update.git) {
    return update;
  }
  const { identityKnown: _identityKnown, ...git } = update.git;
  return { ...update, git };
}

/** Chooses a registry tag only after the status check has identified the install. */
export function resolveStatusRegistryUpdateChannel(
  params: UpdateInstallIdentity & {
    configChannel?: UpdateChannel | null;
    currentVersion?: string | null;
  },
): UpdateChannel | null {
  try {
    return resolveEffectiveUpdateChannel({
      configChannel: params.configChannel,
      currentVersion: params.currentVersion === undefined ? VERSION : params.currentVersion,
      installKind: params.installKind,
      git: params.git,
    }).channel;
  } catch (error) {
    if (error instanceof UpdatePreMutationError) {
      return null;
    }
    throw error;
  }
}

export async function getUpdateCheckResult(params: {
  timeoutMs: number;
  fetchGit: boolean;
  includeRegistry: boolean;
  updateConfigChannel?: string | null;
}): Promise<UpdateCheckResult> {
  const configChannel = normalizeUpdateChannel(params.updateConfigChannel);
  const root = await resolveOpenClawPackageRoot({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  let gitProbeTimeoutMs: number | undefined;
  let retainedControlFailure = false;
  const update = await checkUpdateStatus({
    root,
    timeoutMs: params.timeoutMs,
    fetchGit: params.fetchGit,
    includeRegistry: params.includeRegistry,
    onGitProbeTimeout: (timeoutMs) => {
      gitProbeTimeoutMs ??= timeoutMs;
    },
    resolveRegistryChannel: ({ installKind, git }) =>
      resolveStatusRegistryUpdateChannel({
        configChannel,
        installKind,
        git,
      }),
  }).catch((error: unknown): UpdateCheckResult => {
    retainedControlFailure =
      hasCommandProcessCleanupError(error) ||
      isAbortError(error) ||
      readCommandProcessFailure(error)?.termination === "signal";
    return {
      root,
      installKind: "unknown",
      packageManager: "unknown",
      error: { status: "failed", message: sanitizeTerminalText(formatErrorMessage(error)) },
    };
  });
  if (gitProbeTimeoutMs !== undefined && !retainedControlFailure) {
    update.error = {
      status: "unknown",
      timeoutMs: gitProbeTimeoutMs,
      message: `git check did not finish within ${gitProbeTimeoutMs / 1000} s (slow host)`,
    };
  } else if (update.git?.error && !retainedControlFailure) {
    update.error = { status: "failed", message: sanitizeTerminalText(update.git.error) };
  }
  if (update.installKind === "git" && update.git && !params.fetchGit) {
    const stale = await import("../infra/update-run-ledger.js")
      .then(({ getLatestUpdateFetchFailure }) => getLatestUpdateFetchFailure())
      .catch(() => undefined);
    if (stale) {
      update.git = { ...update.git, stale, countsCached: true };
    }
  }
  return update;
}

export type GitUpdatePreference = {
  target: { channel: "stable" | "beta"; tag: string; sha: string };
  eligible: boolean;
  /** Null means a live owner whose build is unverified; undefined keeps source freshness. */
  comparisonSha?: string | null;
};
/** Undefined keeps legacy lookup; null has no release; dev uses its fetched source counts. */
export type GitUpdateAvailabilitySource = GitUpdatePreference | "dev" | null;

export function resolveUpdateAvailability(
  update: UpdateCheckResult,
  currentVersion: string | null = VERSION,
  gitSource?: GitUpdateAvailabilitySource,
) {
  const latestVersion =
    update.installKind === "host" || update.installKind === "immutable"
      ? null
      : (update.registry?.latestVersion ?? null);
  const registryCmp = latestVersion ? compareSemverStrings(currentVersion, latestVersion) : null;
  const hasRegistryUpdate =
    gitSource === undefined && !update.error && registryCmp != null && registryCmp < 0;
  const gitBehind =
    !update.error && update.installKind === "git" && typeof update.git?.behind === "number"
      ? update.git.behind
      : null;
  // A selected release owns channel availability; branch counts and npm cannot
  // replace it. Prefer recorded build identity over the existing HEAD freshness fallback.
  const release = gitSource && gitSource !== "dev" ? gitSource : undefined;
  const hasGitUpdate = release
    ? !update.error &&
      update.installKind === "git" &&
      update.git?.dirty === false &&
      (release.comparisonSha === null ||
        (Boolean(release.comparisonSha ?? update.git.builtSha ?? update.git.sha) &&
          !gitCommitPrefixesMatch(
            release.comparisonSha ?? update.git.builtSha ?? update.git.sha ?? "",
            release.target.sha,
          ))) &&
      release.eligible
    : (gitSource === undefined || gitSource === "dev") && gitBehind != null && gitBehind > 0;

  return {
    available: hasGitUpdate || hasRegistryUpdate,
    hasGitUpdate,
    hasRegistryUpdate,
    latestVersion: hasRegistryUpdate ? latestVersion : null,
    gitBehind,
  };
}

export function formatUpdateAvailableHint(
  update: UpdateCheckResult,
  currentVersion: string | null = VERSION,
  gitSource?: GitUpdateAvailabilitySource,
): string | null {
  const availability = resolveUpdateAvailability(update, currentVersion, gitSource);
  if (!availability.available) {
    return null;
  }

  const details: string[] = [];
  if (availability.hasGitUpdate && gitSource && gitSource !== "dev") {
    details.push(`git ${gitSource.target.tag}`);
  }
  if (availability.hasGitUpdate && availability.gitBehind != null) {
    details.push(
      `git behind ${availability.gitBehind}${update.git?.countsCached ? " (cached)" : ""}`,
    );
  }
  if (availability.hasRegistryUpdate && availability.latestVersion) {
    details.push(`npm ${availability.latestVersion}`);
  }
  const suffix = details.length > 0 ? ` (${details.join(" · ")})` : "";
  return `Update available${suffix}. Run: ${formatCliCommand("openclaw update")}`;
}

export function formatUpdateOneLiner(
  update: UpdateCheckResult,
  currentVersion: string | null = VERSION,
  gitSource?: GitUpdateAvailabilitySource,
): string {
  if (update.installKind === "host" && update.installOwner) {
    return `Update: ${formatInstallOwnerMessage(update.installOwner)}`;
  }
  if (update.error) {
    return `Update: update status ${update.error.status}: ${update.error.message}; run ${formatCliCommand("openclaw update status")}`;
  }
  if (update.installKind === "immutable") {
    const install = update.immutable;
    return install
      ? `Update: immutable ${install.currentSha.slice(0, 12)}${install.prepared ? ` · prepared ${install.prepared.sha.slice(0, 12)}` : ""} · activation unavailable`
      : "Update: immutable · installation facts unavailable";
  }
  const parts: string[] = [];
  // Unbuilt TypeScript checkouts report source freshness; installed JavaScript
  // must verify runtime artifacts even when build metadata is missing.
  const runtimeMissing =
    update.git?.artifacts?.ready === false &&
    !process.env.OPENCLAW_DEV_SOURCE_ROOT &&
    (Boolean(update.git.builtSha) || !import.meta.url.endsWith(".ts"));

  if (update.installKind === "git" && update.git) {
    const branch = update.git.branch ? `git ${update.git.branch}` : "git";
    parts.push(branch);
    if (gitSource && gitSource !== "dev") {
      parts.push(
        resolveUpdateAvailability(update, currentVersion, gitSource).hasGitUpdate
          ? `update ${gitSource.target.tag}`
          : `release ${gitSource.target.tag}`,
      );
    }
    if (update.git.upstream) {
      parts.push(`↔ ${update.git.upstream}`);
    }
    if (update.git.dirty === true) {
      parts.push("dirty");
    }
    if (update.git.stale) {
      const { failedAtMs, detail } = update.git.stale;
      parts.push(
        `update check stale: last update fetch failed ${formatTimeAgo(Math.max(0, Date.now() - failedAtMs))} (${detail})`,
      );
      if (update.git.behind != null && update.git.ahead != null) {
        parts.push(`cached: ahead ${update.git.ahead}, behind ${update.git.behind}`);
      }
    } else if (update.git.behind != null && update.git.ahead != null) {
      if (update.git.behind === 0 && update.git.ahead === 0 && !runtimeMissing) {
        parts.push("up to date");
      } else if (update.git.behind > 0 && update.git.ahead === 0) {
        parts.push(`behind ${update.git.behind}`);
      } else if (update.git.behind === 0 && update.git.ahead > 0) {
        parts.push(`ahead ${update.git.ahead}`);
      } else if (update.git.behind > 0 && update.git.ahead > 0) {
        parts.push(`diverged (ahead ${update.git.ahead}, behind ${update.git.behind})`);
      }
    }
    if (update.git.fetchOk === false) {
      parts.push("fetch failed");
    }
    if (runtimeMissing) {
      parts.push(
        `runtime artifacts missing or unverified; run ${formatCliCommand("openclaw update")}`,
      );
    } else if (
      update.git.builtSha &&
      update.git.sha &&
      !gitCommitPrefixesMatch(update.git.builtSha, update.git.sha)
    ) {
      parts.push(`stale build (running ${update.git.builtSha.slice(0, 8)}, run pnpm build)`);
    }
  } else {
    parts.push(update.packageManager !== "unknown" ? update.packageManager : "pkg");
  }

  const registryLabel =
    update.registry?.tag && update.registry.tag !== "latest"
      ? `npm ${update.registry.tag}`
      : "npm latest";
  if (update.registry?.latestVersion) {
    const cmp = compareSemverStrings(currentVersion, update.registry.latestVersion);
    if (gitSource !== undefined) {
      parts.push(`${registryLabel} ${update.registry.latestVersion}`);
    } else if (cmp === null) {
      parts.push(`${registryLabel} ${update.registry.latestVersion} (current version unknown)`);
    } else if (cmp === 0) {
      if (update.installKind !== "git") {
        parts.push("up to date");
      }
      // Git installs still show registry latest, but git ahead/behind remains the primary state.
      parts.push(`${registryLabel} ${update.registry.latestVersion}`);
    } else if (cmp != null && cmp < 0) {
      parts.push(
        update.registry.tag && update.registry.tag !== "latest"
          ? `${registryLabel} update ${update.registry.latestVersion}`
          : `npm update ${update.registry.latestVersion}`,
      );
    } else {
      parts.push(
        update.registry.tag === "extended-stable"
          ? `ahead of extended-stable (${update.registry.latestVersion})`
          : `${registryLabel} ${update.registry.latestVersion} (local newer)`,
      );
    }
  } else if (
    update.registry?.error &&
    !(update.installKind === "git" && update.registry.tag === "dev")
  ) {
    const errors = new Map([
      ["unsupported_git_channel", "extended-stable requires a package install"],
      ["selector_missing", "npm extended-stable selector missing"],
      ["selector_query_failed", "npm extended-stable query failed"],
      ["exact_package_mismatch", "npm extended-stable exact package verification failed"],
    ]);
    parts.push(errors.get(update.registry.reason ?? "") ?? `${registryLabel} unknown`);
  }

  if (update.deps && update.deps.status !== "ok") {
    parts.push(`deps ${update.deps.status}`);
  }
  return `Update: ${parts.join(" · ")}`;
}
