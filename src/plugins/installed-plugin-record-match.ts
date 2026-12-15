import { realpathSync } from "node:fs";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { redactSensitiveText } from "../logging/redact.js";
import { resolveUserPath } from "../utils.js";
import {
  isPluginCandidateInstallOwnerAmbiguous,
  resolvePluginCandidateInstallOwner,
} from "./candidate-install-owner.js";
import { isConversationAccessAccepted } from "./declared-surface-hash.js";
import { getDeploymentVerifier, type DeploymentVerifier } from "./deployment-verifier.js";
import type { PluginCandidate } from "./discovery.js";
import { isImmutableGitCommitRef, parseGitPluginSpec } from "./git-source-spec.js";
import {
  isThirdPartyNpmInstallRecord,
  isTrustedOfficialPluginInstallRecord,
} from "./official-external-install-records.js";
import {
  getOfficialExternalPluginCatalogEntryForPackage,
  resolveOfficialExternalPluginId,
} from "./official-external-plugin-catalog.js";
import { isPathInside } from "./path-safety.js";
import { pluginCacheRealpathSync } from "./plugin-cache-files.js";
import type { PluginTrust } from "./plugin-trust.js";
import type { PluginRecord } from "./registry-types.js";

function resolveCandidateInstallOwner(params: {
  candidate: PluginCandidate;
  installRecords: Record<string, PluginInstallRecord>;
}): string | undefined {
  if (isPluginCandidateInstallOwnerAmbiguous(params.candidate)) {
    return undefined;
  }
  const owner = resolvePluginCandidateInstallOwner(params.candidate);
  return owner && Object.hasOwn(params.installRecords, owner) ? owner : undefined;
}

export function matchesInstalledPluginRecord(params: {
  candidate: PluginCandidate;
  env: NodeJS.ProcessEnv;
  installRecords: Record<string, PluginInstallRecord>;
  installPathOnly?: boolean;
}): boolean {
  if (params.candidate.origin !== "global" && params.candidate.origin !== "config") {
    return false;
  }
  const installOwner = resolveCandidateInstallOwner(params);
  const record = installOwner ? params.installRecords[installOwner] : undefined;
  if (!record) {
    return false;
  }
  const candidatePaths = [
    params.candidate.rootDir,
    params.candidate.packageDir,
    params.candidate.source,
    params.candidate.setupSource,
  ]
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => {
      const resolved = resolveUserPath(entry, params.env);
      return pluginCacheRealpathSync(resolved) ?? resolved;
    });
  const trackedPaths = (
    params.installPathOnly ? [record.installPath] : [record.installPath, record.sourcePath]
  )
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => {
      const resolved = resolveUserPath(entry, params.env);
      return pluginCacheRealpathSync(resolved) ?? resolved;
    });
  if (candidatePaths.length === 0 || trackedPaths.length === 0) {
    return false;
  }
  return trackedPaths.some((trackedPath) =>
    candidatePaths.some(
      (candidatePath) =>
        candidatePath === trackedPath ||
        isPathInside(trackedPath, candidatePath) ||
        isPathInside(candidatePath, trackedPath),
    ),
  );
}

const codexDeployments = new WeakMap<
  PluginTrust,
  { root: string; entry: string; version: string }
>();

export function ownsDeployedCodex(record: PluginRecord): boolean {
  const proof = record.trust && codexDeployments.get(record.trust);
  return Boolean(
    proof &&
    record.origin === "config" &&
    record.id === "codex" &&
    record.packageName === "@openclaw/codex" &&
    record.packageVersion === proof.version &&
    record.rootDir === proof.root &&
    record.source === proof.entry,
  );
}

function matchesDeployment(
  candidate: PluginCandidate,
  pluginId: string,
  verifier: DeploymentVerifier,
): boolean {
  const { rootDir, source, packageName, packageVersion } = candidate;
  if (
    !packageName ||
    !packageVersion ||
    candidate.packageDir !== rootDir ||
    candidate.setupSource !== undefined ||
    (candidate.effectivePluginId ?? pluginId) !== pluginId ||
    resolvePluginCandidateInstallOwner(candidate)
  ) {
    return false;
  }
  const catalog = getOfficialExternalPluginCatalogEntryForPackage(packageName);
  if (
    !catalog ||
    catalog.name !== packageName ||
    resolveOfficialExternalPluginId(catalog) !== pluginId
  ) {
    return false;
  }
  try {
    const approval = verifier.readAuthenticatedApproval(pluginId);
    if (
      !approval ||
      approval.pluginId !== pluginId ||
      approval.packageName !== packageName ||
      approval.version !== packageVersion ||
      approval.root !== rootDir ||
      approval.entry !== source ||
      realpathSync(rootDir) !== rootDir ||
      realpathSync(source) !== source ||
      source === rootDir ||
      !isPathInside(rootDir, source) ||
      !(approval.closureSha256 instanceof Uint8Array) ||
      approval.closureSha256.length !== 32
    ) {
      return false;
    }
    const measured = verifier.measureImmutableClosureSha256(rootDir);
    return measured instanceof Uint8Array && Buffer.from(approval.closureSha256).equals(measured);
  } catch {
    return false;
  }
}

export function resolvePluginTrust(
  params: {
    manifestId?: string;
    candidate: PluginCandidate;
    env: NodeJS.ProcessEnv;
    installRecords: Record<string, PluginInstallRecord>;
    registryPath: string;
  },
  verifier?: DeploymentVerifier,
): PluginTrust {
  const installOwner = resolveCandidateInstallOwner(params);
  const record = installOwner ? params.installRecords[installOwner] : undefined;
  const origin = params.candidate.origin;
  let reason: PluginTrust["reason"];
  if (origin === "bundled") {
    reason = "bundled";
  } else if (isPluginCandidateInstallOwnerAmbiguous(params.candidate)) {
    reason = "owner-ambiguous";
  } else if (
    origin === "workspace" ||
    record?.source === "path" ||
    (record?.source === "npm" &&
      (record.artifactKind !== undefined || record.sourcePath !== undefined))
  ) {
    reason = "origin-path";
  } else if (!record || !installOwner) {
    const { candidate, manifestId } = params;
    reason = "record-missing";
    if (origin === "config" && manifestId && !Object.hasOwn(params.installRecords, manifestId)) {
      if (manifestId === "codex") {
        const host = getDeploymentVerifier();
        if (
          host &&
          candidate.packageName === "@openclaw/codex" &&
          candidate.packageVersion &&
          matchesDeployment(candidate, manifestId, host)
        ) {
          const trust: PluginTrust = {
            origin,
            registryPath: params.registryPath,
            reason: "verified-codex-deployment",
          };
          codexDeployments.set(trust, {
            root: candidate.rootDir,
            entry: candidate.source,
            version: candidate.packageVersion,
          });
          return trust;
        }
      } else if (verifier && matchesDeployment(candidate, manifestId, verifier)) {
        reason = "trusted-official";
      }
    }
  } else if (!matchesInstalledPluginRecord({ ...params, installPathOnly: true })) {
    reason = "install-path-mismatch";
  } else if (record.source === "archive") {
    reason = "origin-path";
  } else if (
    isTrustedOfficialPluginInstallRecord({
      pluginId: installOwner,
      packageName: params.candidate.packageName,
      record,
    })
  ) {
    reason = "trusted-official";
  } else if (
    (record.source === "npm" &&
      record.spec === undefined &&
      record.resolvedName === undefined &&
      record.resolvedSpec === undefined) ||
    (record.source === "clawhub" &&
      record.clawhubUrl === undefined &&
      record.clawhubChannel === undefined)
  ) {
    reason = "provenance-missing";
  } else if (isThirdPartyNpmInstallRecord(installOwner, params.candidate.packageName, record)) {
    reason = "third-party-npm";
  } else if (record.source === "git") {
    const spec = record.spec ? parseGitPluginSpec(record.spec) : null;
    reason =
      spec &&
      spec.url === record.gitUrl &&
      spec.ref === record.gitRef &&
      isImmutableGitCommitRef(record.gitCommit) &&
      (!isImmutableGitCommitRef(spec.ref) ||
        spec.ref?.toLowerCase() === record.gitCommit?.toLowerCase())
        ? "third-party-git"
        : "provenance-invalid";
  } else {
    reason = "provenance-invalid";
  }
  const conversationAccessAccepted =
    record !== undefined &&
    reason !== "owner-ambiguous" &&
    origin !== "workspace" &&
    matchesInstalledPluginRecord({ ...params, installPathOnly: true }) &&
    isConversationAccessAccepted(record);
  return {
    reason,
    registryPath: params.registryPath,
    origin,
    installSource: record?.source,
    installSpec:
      record?.spec === undefined ? undefined : redactSensitiveText(record.spec, { mode: "tools" }),
    ...(conversationAccessAccepted ? { conversationAccessAccepted: true } : {}),
  };
}
