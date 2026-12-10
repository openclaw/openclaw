import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { resolveConfiguredMcpTransport } from "../config/mcp-config-normalize.js";
import { getConfigResolutionFacts } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSecretRef } from "../config/types.secrets.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { isMcpSecretTargetEligible, sealMcpSecretValue } from "./mcp-secret-values.js";
import {
  collectCanonicalSecretInputAssignment,
  type ResolverContext,
  type SecretDefaults,
} from "./runtime-shared.js";
import { isRecord } from "./shared.js";

export function collectMcpSecretAssignments(params: {
  config: OpenClawConfig;
  defaults: SecretDefaults | undefined;
  context: ResolverContext;
}): void {
  for (const [name, server] of Object.entries(params.config.mcp?.servers ?? {})) {
    const transport = resolveConfiguredMcpTransport(server);
    const http =
      !readNonBlankString(server.command) &&
      Boolean(readNonBlankString(server.url)) &&
      (transport === undefined || transport === "sse" || transport === "streamable-http");
    const prefix = appendConfigPathSegment("mcp.servers", name);
    for (const field of ["headers", "env"] as const) {
      const values = server[field];
      if (!isRecord(values)) {
        continue;
      }
      for (const [key, value] of Object.entries(values)) {
        if (
          typeof value === "string" &&
          getConfigResolutionFacts(params.context.sourceConfig) === null
        ) {
          continue;
        }
        const pathSegments = ["mcp", "servers", name, field, key];
        const path = appendConfigPathSegment(`${prefix}.${field}`, key);
        collectCanonicalSecretInputAssignment({
          value,
          path,
          expected: "string",
          defaults: params.defaults,
          context: params.context,
          active:
            server.enabled !== false &&
            (field === "env"
              ? isMcpSecretTargetEligible(params.config, pathSegments)
              : http && !(server.auth === "oauth" && key.toLowerCase() === "authorization")),
          inactiveReason:
            "MCP server, transport, environment key, or static authentication header is inactive.",
          owner: {
            ownerKind: "capability",
            ownerId: `mcp:${name}`,
            requiredForGateway: false,
            disposition: "isolate",
            contract: server,
          },
          apply: (resolved) => {
            if (typeof resolved !== "string") {
              if (!isSecretRef(resolved)) {
                throw new Error(`${path}: MCP secret value could not be prepared.`);
              }
              values[key] = resolved;
              return;
            }
            values[key] = sealMcpSecretValue({
              pathSegments,
              value: resolved,
            });
          },
        });
      }
    }
  }
}
