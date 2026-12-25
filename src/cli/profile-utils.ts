import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { isValidProfileName } from "./profile-name.js";

export { isValidProfileName, normalizeProfileName } from "./profile-name.js";

export function resolveProfileGatewayPort(profile: string): number {
  if (profile === "dev") {
    return 19001;
  }
  let hash = 2_166_136_261;
  for (const byte of Buffer.from(profile, "utf8")) {
    hash = Math.imul(hash ^ byte, 16_777_619) >>> 0;
  }
  return 20_000 + (hash % 40_000);
}

export function resolveProfileStateDir(
  profile: string,
  env: NodeJS.ProcessEnv,
  homedir: () => string,
): string {
  const trimmed = profile.trim();
  if (!isValidProfileName(trimmed)) {
    throw new Error(`Invalid profile name: ${JSON.stringify(profile)}`);
  }
  const suffix = normalizeLowercaseStringOrEmpty(trimmed) === "default" ? "" : `-${trimmed}`;
  return path.join(resolveRequiredHomeDir(env, homedir), `.openclaw${suffix}`);
}
