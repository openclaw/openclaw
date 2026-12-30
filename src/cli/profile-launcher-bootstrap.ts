import { constants, statSync } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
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
};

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
  const [command, action] = resolveCliArgvInvocation(argv).commandPath;
  const gatewayAction =
    command === "gateway" || command === "daemon" ? (action ?? "run") : undefined;
  if (command === "update" || ["run", "status", "install"].includes(gatewayAction ?? "")) {
    return null;
  }
  const startsService = gatewayAction === "start" || gatewayAction === "restart";
  const env = { ...process.env };
  applyCliProfileEnv({ env, profile });
  const prefix = resolveGitReleasePrefix(env);
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  const slot = gitReleaseSlot(prefix);
  const entry = path.join(slot, "dist", "entry.js");
  if (marker === launcher || !statSync(entry, { throwIfNoEntry: false })?.isFile()) {
    return null;
  }
  await access(entry, constants.R_OK);
  const { resolveProfileLauncherFromCandidate } = await import("./profile-launcher.js");
  return resolveProfileLauncherFromCandidate(root, marker, { env, launcher, slot, startsService });
}
