import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { containsEnvVarReference, resolveConfigEnvVars } from "../config/env-substitution.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveUserPath } from "../infra/home-dir.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";

export function isAnchoredSecretFileProviderPath(
  pathname: string,
  pathApi: Pick<typeof path, "isAbsolute" | "parse" | "sep"> = path,
): boolean {
  const value = pathname.trim();
  return (
    pathApi.isAbsolute(value) &&
    // A Windows root separator still borrows its drive from the caller.
    (pathApi.sep !== "\\" || pathApi.parse(value).root.length > 1)
  );
}

export function listSecretsFileProviderPaths(config: Pick<OpenClawConfig, "secrets">): string[] {
  const invalid = (field: string, expected: string): never => {
    throw new Error(
      `Cannot verify retained secret provider field ${field}: expected ${expected}. Fix this configuration field before removing a workspace.`,
    );
  };
  if (config.secrets === undefined) {
    return [];
  }
  if (!isRecord(config.secrets)) {
    return invalid("secrets", "an object");
  }
  const providers = config.secrets.providers;
  if (providers === undefined) {
    return [];
  }
  if (!isRecord(providers)) {
    return invalid("secrets.providers", "an object");
  }
  return Object.entries(providers).flatMap(([name, provider]) => {
    const field = formatConcreteConfigPath(["secrets", "providers", name]);
    if (!isRecord(provider)) {
      return invalid(field, "a provider object");
    }
    if (typeof provider.source !== "string") {
      return invalid(`${field}.source`, "a provider source string");
    }
    // Inspect authored discriminators even when the CLI materializes another kind.
    // Gateway-specific substitutions cannot establish retained file ownership.
    if (containsEnvVarReference(provider.source)) {
      throw new Error(
        `Cannot verify retained secret provider ${field}.source with environment substitutions. Use a literal provider source matching the same type in the Gateway's actual service or launch environment; for a file provider, pin the same existing file too. Do not infer either from this shell. Stop if the Gateway context is unknown.`,
      );
    }
    if (provider.source === "env" || provider.source === "exec" || provider.source === "store") {
      return [];
    }
    if (provider.source !== "file") {
      return invalid(`${field}.source`, "file, env, exec, or store");
    }
    if (typeof provider.path !== "string") {
      return invalid(`${field}.path`, "a file path string");
    }
    // HOME, cwd and substitution values belong to the retained runtime. Only
    // literal fully qualified paths are independent of the cleanup process.
    const pathname = containsEnvVarReference(provider.path)
      ? undefined
      : resolveConfigEnvVars(provider.path, {});
    if (typeof pathname !== "string" || !isAnchoredSecretFileProviderPath(pathname)) {
      throw new Error(
        `Cannot verify retained file provider ${field}.path without a literal fully qualified path. Set a literal fully qualified path to the same existing file used by the Gateway's actual service or launch environment, keeping the same provider type. Do not use this shell's expansion or create a replacement. Stop if the Gateway context is unknown.`,
      );
    }
    return [resolveUserPath(pathname)];
  });
}

export function listSecretsDotEnvPaths(params: { configPath: string; stateDir: string }): string[] {
  const candidates = [
    path.join(params.stateDir, ".env"),
    path.join(path.dirname(params.configPath), ".env"),
  ];
  return [...new Map(candidates.map((candidate) => [path.resolve(candidate), candidate])).values()];
}
