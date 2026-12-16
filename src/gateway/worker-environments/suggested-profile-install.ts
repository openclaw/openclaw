import type { CloudWorkerProfileConfig } from "../../config/types.cloud-workers.js";
import { resolveOpenClawPackageRootSync } from "../../infra/openclaw-root.js";
import {
  collectNodeBootstrapDependencyTargets,
  includesNodeBootstrapTarget,
} from "./node-bootstrap-dependencies.js";
import { readPackageManifest } from "./node-bootstrap-package.js";

export async function resolveSuggestedProfileInstall(
  profile: CloudWorkerProfileConfig,
  target: { platform: string; arch?: string } | undefined,
): Promise<CloudWorkerProfileConfig> {
  if ((profile.install ?? "bundle") !== "bundle" || !target) {
    return profile;
  }
  const packageRoot = resolveOpenClawPackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!packageRoot) {
    return profile;
  }
  const prepared = await collectNodeBootstrapDependencyTargets(
    packageRoot,
    await readPackageManifest(packageRoot),
  );
  return includesNodeBootstrapTarget(prepared, target) ? profile : { ...profile, install: "npm" };
}
