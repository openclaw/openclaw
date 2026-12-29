import fs from "node:fs/promises";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import { sha256Hex } from "./crypto-digest.js";
import { tryReadJson } from "./json-files.js";
import { readPackageVersion } from "./package-json.js";
import type { UpdateRecovery } from "./update-recovery.js";

export type GitRuntimeIdentity = { root: string; sha: string | null };

export type GitRuntimeArtifactIdentity = { commit: string | null; distDigest: string };

export async function readGitRuntimeArtifactIdentity(
  root: string,
): Promise<GitRuntimeArtifactIdentity> {
  const { collectPackageDistContentInventory, collectPackageDistInventory } =
    await import("./package-dist-inventory.js");
  const inventory = await collectPackageDistInventory(root, { includePackageExcludedFiles: true });
  const contents = await collectPackageDistContentInventory(root, inventory);
  return {
    commit: await readBuiltRuntimeCommit(root),
    distDigest: sha256Hex(JSON.stringify(contents)),
  };
}

export async function collectGitRuntimeErrors(params: GitRuntimeIdentity): Promise<string[]> {
  const { resolveControlUiAssetHealth } = await import("./control-ui-assets.js");
  const distRoot = path.join(params.root, "dist");
  const [buildInfo, buildStamp, runtimeStamp, entryExists, uiHealth] = await Promise.all([
    tryReadJson(path.join(distRoot, "build-info.json")),
    tryReadJson(path.join(distRoot, ".buildstamp")),
    tryReadJson(path.join(distRoot, ".runtime-postbuildstamp")),
    Promise.any([
      fs.stat(path.join(distRoot, "entry.js")),
      fs.stat(path.join(distRoot, "entry.mjs")),
    ]).then(
      () => true,
      () => false,
    ),
    resolveControlUiAssetHealth({ root: params.root }),
  ]);
  const commit = normalizeNullableString(asNullableRecord(buildInfo)?.commit);
  const buildHead = normalizeNullableString(asNullableRecord(buildStamp)?.head);
  const runtimeHead = normalizeNullableString(asNullableRecord(runtimeStamp)?.head);
  const verified =
    Boolean(params.sha) &&
    commit === params.sha &&
    buildHead === params.sha &&
    runtimeHead === params.sha &&
    entryExists &&
    uiHealth.kind === "ready";
  return verified
    ? []
    : [
        `git runtime mismatch (build=${commit ?? "missing"}, buildStamp=${buildHead ?? "missing"}, runtimeStamp=${runtimeHead ?? "missing"}, entry=${entryExists}, ui=${uiHealth.kind}, expected=${params.sha ?? "missing"})`,
      ];
}

export async function readBuiltRuntimeCommit(root: string): Promise<string | null> {
  const buildInfo = await tryReadJson(path.join(root, "dist", "build-info.json"));
  return normalizeNullableString(asNullableRecord(buildInfo)?.commit);
}

export async function readServingBuildVersion(root: string): Promise<string | null> {
  const buildInfo = await tryReadJson(path.join(root, "dist", "build-info.json"));
  return (
    normalizeNullableString(asNullableRecord(buildInfo)?.version) ??
    (await readPackageVersion(root))
  );
}

export async function readBuiltRuntimeIsolation(
  root: string,
): Promise<
  | { builtBy: "operator"; isolation: "none"; account?: string; uid?: number; gid?: number }
  | undefined
> {
  const buildInfo = await tryReadJson(path.join(root, "dist", "build-info.json"));
  const immutableBuild = asNullableRecord(asNullableRecord(buildInfo)?.immutableBuild);
  return immutableBuild?.builtBy === "operator" && immutableBuild.isolation === "none"
    ? {
        builtBy: "operator",
        isolation: "none",
        ...(typeof immutableBuild.account === "string" &&
        Number.isSafeInteger(immutableBuild.uid) &&
        Number.isSafeInteger(immutableBuild.gid)
          ? {
              account: immutableBuild.account,
              uid: Number(immutableBuild.uid),
              gid: Number(immutableBuild.gid),
            }
          : {}),
      }
    : undefined;
}

export async function readBuiltGatewayBuildId(root: string): Promise<string | null> {
  const buildInfo = await tryReadJson(path.join(root, "dist", "build-info.json"));
  const buildId = normalizeNullableString(asNullableRecord(buildInfo)?.buildId);
  return buildId && buildId.length <= 96 ? buildId : null;
}

export async function verifyGitUpdateRecovery(params: GitRuntimeIdentity): Promise<UpdateRecovery> {
  const [version, buildId, errors] = await Promise.all([
    readPackageVersion(params.root),
    readBuiltGatewayBuildId(params.root),
    collectGitRuntimeErrors(params),
  ]);
  return version && buildId && errors.length === 0
    ? { serviceRestartSafe: true, version, buildId }
    : { serviceRestartSafe: false, reason: "runtime-verification-failed" };
}

export async function readGitRuntimeArtifactStatus(
  params: GitRuntimeIdentity,
): Promise<{ ready: true; version: string; buildId: string } | { ready: false }> {
  const recovery = await verifyGitUpdateRecovery(params);
  if (!recovery.serviceRestartSafe || !recovery.buildId) {
    return { ready: false };
  }
  const buildInfo = await tryReadJson(path.join(params.root, "dist", "build-info.json"));
  const version = normalizeNullableString(asNullableRecord(buildInfo)?.version) ?? recovery.version;
  return { ready: true, version, buildId: recovery.buildId };
}
