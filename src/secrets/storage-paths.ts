import path from "node:path";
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
  return Object.entries(config.secrets?.providers ?? {}).flatMap(([name, provider]) => {
    const field = formatConcreteConfigPath(["secrets", "providers", name]);
    // Inspect authored discriminators even when the CLI materializes another kind.
    // Gateway-specific substitutions cannot establish retained file ownership.
    if (containsEnvVarReference(provider.source)) {
      throw new Error(
        `Cannot verify retained secret provider ${field}.source with environment substitutions. Use a literal provider source before removing a workspace.`,
      );
    }
    if (provider.source !== "file") {
      return [];
    }
    // HOME, cwd and substitution values belong to the retained runtime. Only
    // literal fully qualified paths are independent of the cleanup process.
    const pathname = containsEnvVarReference(provider.path)
      ? undefined
      : resolveConfigEnvVars(provider.path, {});
    if (typeof pathname !== "string" || !isAnchoredSecretFileProviderPath(pathname)) {
      throw new Error(
        `Cannot verify retained file provider ${field}.path without a literal fully qualified path. Set a literal fully qualified path before removing a workspace.`,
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
