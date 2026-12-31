import { constants, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizePathForComparison } from "../config/paths.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import {
  GIT_RELEASE_LAUNCHER,
  gitReleaseSlot,
  resolveGitReleasePrefix,
} from "../infra/git-release-paths.js";
import { resolveCliArgvInvocation } from "./argv-invocation.js";
import { rewriteUpdateFlagArgv } from "./argv.js";
import { resolveCliContainerTarget } from "./container-target.js";
import { normalizeProfileName } from "./profile-name.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";

async function readBuildId(root: string) {
  const info = await readFile(path.join(root, "dist", "build-info.json"), "utf8").catch(() => "");
  return normalizeOptionalString(safeParseJsonRecord(info)?.buildId);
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

export async function resolveProfileLauncher(root: string, marker: string | null) {
  const parsed = parseCliProfileArgs(process.argv);
  if (!parsed.ok) {
    return null;
  }
  const profile = normalizeProfileName(parsed.profile ?? process.env.OPENCLAW_PROFILE);
  if (!profile || resolveCliContainerTarget(process.argv)) {
    return null;
  }
  const argv = rewriteUpdateFlagArgv(parsed.argv);
  const invocation = resolveCliArgvInvocation(argv);
  const [command, action] = invocation.commandPath;
  const gatewayAction =
    command === "gateway" || command === "daemon" ? (action ?? "run") : undefined;
  if (command === "update" || ["run", "status", "install"].includes(gatewayAction ?? "")) {
    return null;
  }
  const startsService = gatewayAction === "start" || gatewayAction === "restart";
  const env = { ...process.env };
  if (parsed.profile) {
    applyCliProfileEnv({ env, profile });
  } else if (!invocation.hasHelpOrVersion) {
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
  const prefix = resolveGitReleasePrefix(env);
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  const slot = gitReleaseSlot(prefix);
  const entry = path.join(slot, "dist", "entry.js");
  if (marker === launcher || !statSync(entry, { throwIfNoEntry: false })?.isFile()) {
    return null;
  }
  await access(entry, constants.R_OK);
  if (startsService || resolveShellPackageRoot() !== normalizePathForComparison(root)) {
    if (!(await isOlderPackage(root, slot))) {
      return null;
    }
  } else if (!marker) {
    const [installed, selected] = await Promise.all([readBuildId(root), readBuildId(slot)]);
    if (installed && installed === selected) {
      return null;
    }
  }
  const { usesProfileLauncher } = await import("../update/attach-launcher.js");
  if (!(await usesProfileLauncher(launcher, env))) {
    return null;
  }
  const { isManagedReleaseLauncher } = await import("../update/launcher.js");
  return (await isManagedReleaseLauncher(launcher, env)) ? launcher : null;
}
