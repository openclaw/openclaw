import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveUserPath } from "../infra/home-dir.js";

export function listSecretsFileProviderPaths(config: Pick<OpenClawConfig, "secrets">): string[] {
  return Object.values(config.secrets?.providers ?? {}).flatMap((provider) =>
    provider.source === "file" ? [resolveUserPath(provider.path)] : [],
  );
}

export function listSecretsDotEnvPaths(params: { configPath: string; stateDir: string }): string[] {
  const candidates = [
    path.join(params.stateDir, ".env"),
    path.join(path.dirname(params.configPath), ".env"),
  ];
  return [...new Map(candidates.map((candidate) => [path.resolve(candidate), candidate])).values()];
}
