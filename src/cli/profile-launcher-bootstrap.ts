import { constants, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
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

export type ProfileLauncherCandidate = {
  env: NodeJS.ProcessEnv;
  launcher: string;
  slot: string;
  startsService: boolean;
  sameBuild: boolean;
};

async function readMetadataString(root: string, file: string, key: "buildId" | "version") {
  const info = await readFile(path.join(root, file), "utf8").catch(() => "");
  return normalizeOptionalString(safeParseJsonRecord(info)?.[key]);
}

const loadProfileLauncher = () => import("./profile-launcher.js");

export async function resolveProfileLauncher(
  root: string,
  marker: string | null,
): Promise<string | null> {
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
    const { loadProfileLauncherDotEnv } = await loadProfileLauncher();
    await loadProfileLauncherDotEnv(invocation, env);
  }
  const prefix = resolveGitReleasePrefix(env);
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  const slot = gitReleaseSlot(prefix);
  const entry = path.join(slot, "dist", "entry.js");
  if (marker === launcher || !statSync(entry, { throwIfNoEntry: false })?.isFile()) {
    return null;
  }
  await access(entry, constants.R_OK);
  let sameBuild = false;
  if (!marker && !startsService) {
    const [installed, selected] = await Promise.all([
      readMetadataString(root, "dist/build-info.json", "buildId"),
      readMetadataString(slot, "dist/build-info.json", "buildId"),
    ]);
    sameBuild = Boolean(installed && installed === selected);
    if (sameBuild) {
      const [installedVersion, selectedVersion] = await Promise.all([
        readMetadataString(root, "package.json", "version"),
        readMetadataString(slot, "package.json", "version"),
      ]);
      if (installedVersion && installedVersion === selectedVersion) {
        return null;
      }
    }
  }
  const { resolveProfileLauncherFromCandidate } = await loadProfileLauncher();
  return resolveProfileLauncherFromCandidate(root, marker, {
    env,
    launcher,
    slot,
    startsService,
    sameBuild,
  });
}
