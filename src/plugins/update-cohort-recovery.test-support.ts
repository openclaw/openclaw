import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import type { UpdateRecoveryRecord } from "../infra/update-run-recovery-schema.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  resolvePluginNpmGenerationProjectDir,
  resolvePluginNpmProjectDir,
} from "./install-paths.js";
import { hashJson } from "./installed-plugin-index-hash.js";
import { normalizeInstallRecordMap } from "./installed-plugin-index-install-records.js";
import type { PluginSourceSnapshotDescriptor } from "./plugin-source-snapshot.types.js";
import { writeManagedNpmPlugin } from "./test-helpers/managed-npm-plugin.js";
import { readPluginCohortPublishedArtifactIdentity } from "./update-cohort-artifacts.js";

export const fence = { assertCurrent() {} };
export const config = { plugins: { enabled: false } };
const packageName = "@example/cohort-fixture";

export function generation(state: OpenClawTestState, version: string, pluginId = "fixture") {
  writeManagedNpmPlugin({ stateDir: state.stateDir, packageName, pluginId, version });
  const npmDir = state.statePath("npm");
  const npmRoot = resolvePluginNpmGenerationProjectDir({
    npmDir,
    packageName,
    generationKey: version,
  });
  fs.renameSync(resolvePluginNpmProjectDir({ npmDir, packageName }), npmRoot);
  const packageDir = path.join(npmRoot, "node_modules", ...packageName.split("/"));
  const record: PluginInstallRecord = {
    source: "npm",
    spec: `${packageName}@${version}`,
    version,
    installPath: packageDir,
  };
  return {
    npmRoot,
    packageDir,
    record,
    identity: readPluginCohortPublishedArtifactIdentity(packageDir),
  };
}

export type Generation = ReturnType<typeof generation>;

export function recoveryReservation(
  state: OpenClawTestState,
  runId: string,
  versions: Pick<UpdateRecoveryRecord, "from" | "to">,
  installation: Pick<OpenClawTestState, "stateDir" | "configPath"> = state,
): UpdateRecoveryRecord {
  return {
    runId,
    transactionId: randomUUID(),
    revision: 0,
    claimId: randomUUID(),
    claimKind: "initial",
    handoff: null,
    source: { stateDir: installation.stateDir, configPath: installation.configPath },
    ...versions,
    createdAtMs: 1,
    updatedAtMs: 1,
    effects: [],
    restore: null,
    verification: null,
    primaryFailure: null,
  };
}

export function stagedArtifact(pluginId: string, installed: Generation) {
  return {
    pluginId,
    packageName,
    targetNpmRoot: installed.npmRoot,
    targetPackageDir: installed.packageDir,
    stagedIdentity: installed.identity,
    identity: installed.identity,
  };
}

export function syntheticSnapshots(state: OpenClawTestState, owner: "package-owner" | "fixture") {
  const digests = { contentDigest: "c".repeat(64), dependencyClosureDigest: "d".repeat(64) };
  function descriptor(
    { record }: Generation,
    installedRevision = 1,
    generationLabel = record.version!,
  ): PluginSourceSnapshotDescriptor {
    const artifactName = owner === "fixture" ? String(installedRevision) : generationLabel;
    return {
      formatVersion: 1,
      generation: generationLabel,
      installedRevision,
      installRecordHash: hashJson(normalizeInstallRecordMap({ [owner]: record })[owner]),
      ...digests,
      buildResolutionDigest: "b".repeat(64),
      platform: process.platform,
      arch: process.arch,
      abi: process.versions.modules,
      artifact: {
        path: state.statePath("snapshot", artifactName),
        identity: "identity",
        manifestIdentity: "manifest",
        manifestDigest: "f".repeat(64),
        tokenIdentity: "token-identity",
      },
    };
  }
  return { digests, descriptor };
}
