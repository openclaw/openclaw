import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPathInside } from "../infra/path-guards.js";
import { resolveRuntimeServiceBuildProvenance } from "../version.js";
import { retainedNativeEsmOwners } from "./plugin-instance-module-resolver.js";
import {
  getPluginInstance,
  getPluginInstanceIncarnation,
  getPluginInstanceSourceDigest,
} from "./plugin-instance-scope.js";
import type { PluginRecord } from "./registry-types.js";

const BUNDLED_CODE_IDENTITY_PREFIX = "bundled-build:";

function realpathOrUndefined(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch {
    return undefined;
  }
}

export async function readRetainedPluginSourceSnapshotDigests(record: PluginRecord) {
  const instance = getPluginInstance(record);
  const retained = instance && retainedNativeEsmOwners.get(instance);
  const artifact = retained?.artifact;
  if (!instance || !artifact?.sourceSnapshotFacts || !retained?.owners.has(instance)) {
    return undefined;
  }
  const { pluginSourceSnapshotClosureDigest } =
    await import("./plugin-source-snapshot-artifact.js");
  if (
    retained.artifact !== artifact ||
    !retained.owners.has(instance) ||
    getPluginInstanceSourceDigest(record) !== artifact.sourceDigest
  ) {
    return undefined;
  }
  return {
    contentDigest: artifact.sourceDigest,
    dependencyClosureDigest: pluginSourceSnapshotClosureDigest(artifact),
  };
}

export function getPluginInstanceCodeIdentity(record: PluginRecord): string | undefined {
  const sourceDigest = getPluginInstanceSourceDigest(record);
  if (sourceDigest) {
    return sourceDigest;
  }
  if (record.origin !== "bundled" || !getPluginInstanceIncarnation(record)) {
    return undefined;
  }
  const build = resolveRuntimeServiceBuildProvenance();
  if (!build?.buildInfoPath || !build.builtAt || !record.rootDir) {
    return undefined;
  }
  const distDir = path.dirname(build.buildInfoPath);
  if (path.basename(distDir) !== "dist") {
    return undefined;
  }
  const packageRoot = path.dirname(distDir);
  const root = realpathOrUndefined(record.rootDir);
  const entry = realpathOrUndefined(record.source);
  if (!root || !entry || !isPathInside(root, entry)) {
    return undefined;
  }
  const builtExtensions = ["dist", "dist-runtime"]
    .map((output) => realpathOrUndefined(path.join(packageRoot, output, "extensions")))
    .filter((dir): dir is string => dir !== undefined);
  if (!builtExtensions.some((dir) => root !== dir && isPathInside(dir, root))) {
    return undefined;
  }
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "openclaw-bundled-plugin-code-v1",
        build.buildId,
        build.version ?? null,
        build.commit ?? null,
        build.builtAt,
        record.id,
        root,
        entry,
      ]),
    )
    .digest("hex");
  return BUNDLED_CODE_IDENTITY_PREFIX + digest;
}
