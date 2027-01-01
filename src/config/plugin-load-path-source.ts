import fs from "node:fs";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { hasErrnoCode } from "../infra/errno.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import { applyConfigEnvVars, cloneEnvWithPlatformSemantics } from "./config-env-vars.js";
import { resolveConfigEnvVars } from "./env-substitution.js";
import { resolveConfigIncludes } from "./includes.js";
import { resolveIncludeRoots } from "./paths.js";
import type { OpenClawConfig } from "./types.openclaw.js";

/**
 * Reads `plugins.load.paths` straight from the config file. Loading the whole config needs plugin
 * install records, so the code that resolves those records cannot go through it.
 */
export function readPluginLoadPathsFromConfig(
  configPath: string,
  env: NodeJS.ProcessEnv,
): string[] {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
  const readEnv = cloneEnvWithPlatformSemantics(env);
  const included = resolveConfigIncludes(parseJsonWithJson5Fallback(raw), configPath, undefined, {
    allowedRoots: resolveIncludeRoots(readEnv),
  });
  // SAFETY: the shape is unchecked; a malformed config throws below or yields no usable paths.
  const config = included as OpenClawConfig;
  if (config.env) {
    applyConfigEnvVars(config, readEnv);
  }
  return normalizeTrimmedStringList(
    resolveConfigEnvVars(config.plugins?.load?.paths, readEnv, { onMissing: () => {} }),
  );
}
