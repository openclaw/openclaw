import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isValidProfileName, normalizeProfileName } from "../cli/profile-utils.js";
import { resolveConfigPathCandidate, resolveStateDir } from "../config/paths.js";
import { hasErrnoCode } from "../infra/errno.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import type { GatewayServiceEnv } from "./service-types.js";

export async function resolveGatewayServiceInstallationIdentity(
  env: GatewayServiceEnv,
): Promise<string> {
  const profile = env.OPENCLAW_PROFILE?.trim();
  if (profile && !isValidProfileName(profile)) {
    throw new Error("Gateway profile could not be inspected.");
  }
  const home = () => os.userInfo().homedir;
  const paths = await Promise.all(
    [
      resolveRequiredHomeDir(env, home),
      resolveStateDir(env, home),
      resolveConfigPathCandidate(env, home),
    ].map(async (pathname) => {
      try {
        return await fs.realpath(pathname);
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
        return path.resolve(pathname);
      }
    }),
  );
  return JSON.stringify([normalizeProfileName(profile), ...paths]);
}
