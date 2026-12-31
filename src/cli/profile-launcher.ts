import path from "node:path";
import { normalizePathForComparison } from "../config/paths.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import type { resolveCliArgvInvocation } from "./argv-invocation.js";
import type { ProfileLauncherCandidate } from "./profile-launcher-bootstrap.js";

export async function loadProfileLauncherDotEnv(
  invocation: ReturnType<typeof resolveCliArgvInvocation>,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const [{ isOfflineSetupExplanation }, { shouldLoadCliStartupDotEnv }] = await Promise.all([
    import("./run-main-options.js"),
    import("./run-main-policy.js"),
  ]);
  if (
    shouldLoadCliStartupDotEnv(invocation, {
      loadGlobalEnv: true,
      offlineSetup: await isOfflineSetupExplanation(invocation),
      env,
    })
  ) {
    const { loadCliDotEnv } = await import("./dotenv.js");
    loadCliDotEnv({ env });
  }
}

function resolveShellPackageRoot(): string | undefined {
  const cli = resolveExecutablePath("openclaw");
  const entry = cli && normalizePathForComparison(cli);
  return entry && path.basename(entry) === "openclaw.mjs" ? path.dirname(entry) : undefined;
}

export function isOtherShellPackage(root: string): boolean {
  const shellRoot = resolveShellPackageRoot();
  return shellRoot !== undefined && shellRoot !== normalizePathForComparison(root);
}

async function isOlderPackage(root: string, slot: string) {
  const [{ readPackageVersion }, { compareSemverStrings }] = await Promise.all([
    import("../infra/package-json.js"),
    import("../infra/npm-registry-spec.js"),
  ]);
  const [installed, selected] = await Promise.all([
    readPackageVersion(root),
    readPackageVersion(slot),
  ]);
  return compareSemverStrings(installed, selected) === -1;
}

export async function resolveProfileLauncher(
  root: string,
  marker: string | null,
): Promise<string | null> {
  const bootstrap = await import("./profile-launcher-bootstrap.js");
  return bootstrap.resolveProfileLauncher(root, marker);
}

export async function resolveProfileLauncherFromCandidate(
  root: string,
  marker: string | null,
  { env, launcher, slot, startsService, sameBuild }: ProfileLauncherCandidate,
): Promise<string | null> {
  if (startsService || resolveShellPackageRoot() !== normalizePathForComparison(root)) {
    if (!(await isOlderPackage(root, slot))) {
      return null;
    }
  } else if (!marker && sameBuild) {
    return null;
  }
  const { usesProfileLauncher } = await import("../update/attach-launcher.js");
  if (!(await usesProfileLauncher(launcher, env))) {
    return null;
  }
  const { isManagedReleaseLauncher } = await import("../update/launcher.js");
  return (await isManagedReleaseLauncher(launcher, env)) ? launcher : null;
}
