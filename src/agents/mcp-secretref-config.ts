import { getConfigResolutionFacts, resolveConfigSecretRef } from "../config/resolution-facts.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../config/runtime-source-projection.js";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseSecretRef } from "../config/types.secrets.js";
import type { BundleMcpServerConfig } from "../plugins/bundle-mcp.types.js";
import { containsSecretSentinel } from "../secrets/sentinel.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";

export function resolveMcpSecretRefServerNames(
  config: OpenClawConfig | undefined,
  toolOverrides?: Pick<SessionToolOverrides, "mcpServers">,
): string[] {
  if (!config) {
    return [];
  }
  const source = projectConfigOntoRuntimeSourceSnapshot(config);
  const hasSourceFacts = getConfigResolutionFacts(source) !== null;
  return Object.entries(source.mcp?.servers ?? {}).flatMap(([name, server]) => {
    const overrides = toolOverrides?.mcpServers;
    const override = overrides && Object.hasOwn(overrides, name) ? overrides[name] : undefined;
    if (override === false || (server.enabled === false && override !== true)) {
      return [];
    }
    const protectedServer = (["env", "headers"] as const).some((field) =>
      Object.entries(server[field] ?? {}).some(
        ([key, value]) =>
          (typeof value !== "string" || hasSourceFacts) &&
          resolveConfigSecretRef({
            config: source,
            path: formatConcreteConfigPath(["mcp", "servers", name, field, key]),
            value,
            defaults: source.secrets?.defaults,
            includeResolved: true,
          }),
      ),
    );
    return protectedServer ? [name] : [];
  });
}

export function assertMcpServerNativeExportable(name: string, server: BundleMcpServerConfig): void {
  for (const field of ["env", "headers"] as const) {
    if (
      Object.values(server[field] ?? {}).some((value) =>
        typeof value === "string" ? containsSecretSentinel(value) : parseSecretRef(value),
      )
    ) {
      throw new Error(
        `MCP server ${name} requires Gateway-managed secret delivery; native MCP configuration export is not supported. Use a Gateway-mediated MCP tool.`,
      );
    }
  }
}
