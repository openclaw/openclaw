import type { CloudWorkerProfileConfig } from "../../config/types.cloud-workers.js";
import { resolveOpenClawPackageRootSync } from "../../infra/openclaw-root.js";
import {
  collectNodeBootstrapDependencyTargets,
  includesNodeBootstrapTarget,
} from "./node-bootstrap-dependencies.js";
import { readPackageManifest } from "./node-bootstrap-package.js";

type BundledRuntimeTargets = readonly { platform: string; arch: string }[] | undefined;

export async function readBundledRuntimeTargets(): Promise<BundledRuntimeTargets> {
  const packageRoot = resolveOpenClawPackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  return packageRoot
    ? await collectNodeBootstrapDependencyTargets(
        packageRoot,
        await readPackageManifest(packageRoot),
      )
    : undefined;
}

export async function lacksBundledRuntime(
  profile: Pick<CloudWorkerProfileConfig, "install">,
  target: { platform: string; arch?: string } | undefined,
  readTargets = readBundledRuntimeTargets,
): Promise<boolean> {
  if ((profile.install ?? "bundle") !== "bundle" || !target) {
    return false;
  }
  const prepared = await readTargets();
  return prepared !== undefined && !includesNodeBootstrapTarget(prepared, target);
}

export async function resolveSuggestedProfileInstall(
  profile: CloudWorkerProfileConfig,
  target: { platform: string; arch?: string } | undefined,
): Promise<CloudWorkerProfileConfig> {
  return (await lacksBundledRuntime(profile, target)) ? { ...profile, install: "npm" } : profile;
}
