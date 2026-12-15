import type { CloudWorkerProfileConfig } from "../../config/types.cloud-workers.js";
import { resolveOpenClawPackageRootSync } from "../../infra/openclaw-root.js";
import type { SuggestedWorkerProfile } from "../../plugins/worker-profile-suggestion.types.js";
import {
  collectNodeBootstrapDependencyTargets,
  includesNodeBootstrapTarget,
} from "./node-bootstrap-dependencies.js";
import { readPackageManifest } from "./node-bootstrap-package.js";

export async function resolveSuggestedProfileInstall(
  suggestion: Pick<SuggestedWorkerProfile, "profile" | "nodeRuntimeTarget">,
): Promise<CloudWorkerProfileConfig> {
  const { profile, nodeRuntimeTarget: target } = suggestion;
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
