import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { resolveConfiguredMcpTransport } from "../config/mcp-config-normalize.js";
import { getConfigResolutionFacts } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSecretRef } from "../config/types.secrets.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { sealMcpHeaderSecretValue } from "./mcp-secret-values.js";
import {
  collectCanonicalSecretInputAssignment,
  type ResolverContext,
  type SecretDefaults,
} from "./runtime-shared.js";
import { isRecord } from "./shared.js";

export function collectMcpHeaderAssignments(params: {
  config: OpenClawConfig;
  defaults: SecretDefaults | undefined;
  context: ResolverContext;
}): void {
  for (const [name, server] of Object.entries(params.config.mcp?.servers ?? {})) {
    const headers = isRecord(server.headers) ? server.headers : undefined;
    if (!headers) {
      continue;
    }
    const transport = resolveConfiguredMcpTransport(server);
    const http =
      !readNonBlankString(server.command) &&
      Boolean(readNonBlankString(server.url)) &&
      (transport === undefined || transport === "sse" || transport === "streamable-http");
    const prefix = appendConfigPathSegment("mcp.servers", name);
    for (const [header, value] of Object.entries(headers)) {
      if (
        typeof value === "string" &&
        getConfigResolutionFacts(params.context.sourceConfig) === null
      ) {
        continue;
      }
      const path = appendConfigPathSegment(`${prefix}.headers`, header);
      collectCanonicalSecretInputAssignment({
        value,
        path,
        expected: "string",
        defaults: params.defaults,
        context: params.context,
        active:
          server.enabled !== false &&
          http &&
          !(server.auth === "oauth" && header.toLowerCase() === "authorization"),
        inactiveReason: "MCP server, transport, or static authentication header is inactive.",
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
              throw new Error(`${path}: MCP header secret value could not be prepared.`);
            }
            headers[header] = resolved;
            return;
          }
          headers[header] = sealMcpHeaderSecretValue({
            pathSegments: ["mcp", "servers", name, "headers", header],
            value: resolved,
          });
        },
      });
    }
  }
}
