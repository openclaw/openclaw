import path from "node:path";
import { resolveStateDir } from "../config/state-dir.js";
import { loadGlobalRuntimeDotEnvFilesCore } from "../infra/dotenv-global-core.js";
import { getPrimaryCommand } from "./argv.js";
import { normalizeProfileName } from "./profile-utils.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";

/** Windows finds a variable in any letter case, and a plain copy of process.env does not. */
function copyEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    copy[process.platform === "win32" ? key.toUpperCase() : key] ??= value;
  }
  return copy;
}

/** The named profile that a command selects and its launcher, or null for the default one. */
export function resolveSelectedProfile(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
) {
  const parsed = parseCliProfileArgs(argv);
  const requested = parsed.ok ? parsed.profile : null;
  let selected = copyEnvironment(env);
  const readsDotEnv = getPrimaryCommand(argv) !== "database";
  if (!requested && selected.OPENCLAW_PROFILE === undefined && readsDotEnv) {
    // Fails on a Node that the package has yet to replace.
    try {
      const stateEnvPath = path.join(resolveStateDir(selected), ".env");
      loadGlobalRuntimeDotEnvFilesCore({ env: selected, stateEnvPath });
    } catch {}
    selected = copyEnvironment(selected);
  }
  const name = normalizeProfileName(requested ?? selected.OPENCLAW_PROFILE);
  if (!name) {
    return null;
  }
  const launcher = () => {
    applyCliProfileEnv({ profile: name, env: selected });
    return path.join(resolveStateDir(selected), "git-install", "openclaw-launcher.mjs");
  };
  return { name, launcher };
}
