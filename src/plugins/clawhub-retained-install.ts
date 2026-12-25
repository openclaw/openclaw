import path from "node:path";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { normalizeClawHubSha256Integrity } from "../infra/clawhub-integrity.js";
import { readInstalledPackageManifest } from "../infra/package-update-utils.js";
import { installPluginFromSourceDir } from "./install-package.js";
import type {
  InstallPluginResult,
  PackageInstallCommonParams,
  PluginInstallPolicyRequest,
} from "./install-types.js";
import { auditDeclaredOpenClawHostDependency } from "./plugin-peer-link.js";
import {
  buildManagedPluginDependencyStatus,
  normalizePluginDependencySpecs,
} from "./status-dependencies-core.js";
import type { PluginDependencySpecMap } from "./status-dependencies.types.js";

export async function prepareClawHubInstalledRetention(params: {
  install: PackageInstallCommonParams & {
    spec: string;
    retainInstalled?: { record: PluginInstallRecord; installPath: string };
  };
  officialClawHubPackage: boolean;
  clawhubAuthority: "openclaw" | "third-party";
  canonicalPackageName: string;
  version: string;
  artifactKind: "npm-pack" | "legacy-zip";
  hasAttestedDigest: boolean;
  integrity: string;
}) {
  const installPolicyRequest: PluginInstallPolicyRequest = {
    kind: "plugin-archive",
    requestedSpecifier: params.install.spec,
    source: {
      kind: "clawhub",
      authority: params.officialClawHubPackage ? "official" : params.clawhubAuthority,
      mutable: false,
      network: true,
    },
  };
  let retainedResult: Extract<InstallPluginResult, { ok: true }> | undefined;
  let repairDependencies: PluginDependencySpecMap | undefined;
  const retained = params.install.retainInstalled;
  if (
    params.install.mode === "update" &&
    !params.install.dryRun &&
    retained &&
    params.hasAttestedDigest &&
    retained.record.source === "clawhub" &&
    retained.record.clawhubPackage === params.canonicalPackageName &&
    retained.record.version === params.version &&
    retained.record.artifactKind === params.artifactKind &&
    normalizeClawHubSha256Integrity(retained.record.integrity ?? "") === params.integrity &&
    !(await auditDeclaredOpenClawHostDependency({
      packageDir: retained.installPath,
      packageName: params.canonicalPackageName,
    }))
  ) {
    const validated = await installPluginFromSourceDir({
      ...params.install,
      sourceDir: retained.installPath,
      dryRun: true,
      requirePluginManifest: true,
      trustedSourceLinkedOfficialInstall: params.officialClawHubPackage,
      installPolicyRequest,
      logger: params.install.logger ?? {},
    });
    const expectedVersion =
      retained.record.clawhubFamily === "bundle-plugin" &&
      retained.record.clawhubBundleManifestVersion !== undefined
        ? (retained.record.clawhubBundleManifestVersion ?? undefined)
        : params.version;
    if (validated.ok && validated.version === expectedVersion) {
      const { dependencies } = normalizePluginDependencySpecs(
        readInstalledPackageManifest(retained.installPath) ?? {},
      );
      if (
        validated.artifactInspection?.format === "openclaw" &&
        !buildManagedPluginDependencyStatus({
          rootDir: retained.installPath,
          dependencyRootDir: retained.installPath,
          dependencies,
        }).requiredInstalled
      ) {
        if (path.resolve(validated.targetDir) === path.resolve(retained.installPath)) {
          repairDependencies = dependencies;
        }
      } else {
        retainedResult = { ...validated, targetDir: retained.installPath };
      }
    }
  }
  return { retainedResult, repairDependencies, installPolicyRequest };
}
