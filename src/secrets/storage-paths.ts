import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveUserPath } from "../infra/home-dir.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";

export function isAnchoredSecretFileProviderPath(
  pathname: string,
  pathApi: Pick<typeof path, "isAbsolute" | "parse" | "sep"> = path,
): boolean {
  const value = pathname.trim();
  return (
    value === "~" ||
    /^~[\\/]/u.test(value) ||
    (pathApi.isAbsolute(value) &&
      // A Windows root separator still borrows its drive from the caller.
      (pathApi.sep !== "\\" || pathApi.parse(value).root.length > 1))
  );
}

export function listSecretsFileProviderPaths(config: Pick<OpenClawConfig, "secrets">): string[] {
  return Object.entries(config.secrets?.providers ?? {}).flatMap(([name, provider]) => {
    if (provider.source !== "file") {
      return [];
    }
    // Runtime-relative paths depend on the service's working directory, which
    // a separate cleanup process cannot infer from its own path base.
    if (!isAnchoredSecretFileProviderPath(provider.path)) {
      throw new Error(
        `Cannot verify retained file provider ${formatConcreteConfigPath(["secrets", "providers", name, "path"])} with a relative path. Set an absolute or home-relative (~/) path before removing a workspace.`,
      );
    }
    return [resolveUserPath(provider.path)];
  });
}

export function listSecretsDotEnvPaths(params: { configPath: string; stateDir: string }): string[] {
  const candidates = [
    path.join(params.stateDir, ".env"),
    path.join(path.dirname(params.configPath), ".env"),
  ];
  return [...new Map(candidates.map((candidate) => [path.resolve(candidate), candidate])).values()];
}
