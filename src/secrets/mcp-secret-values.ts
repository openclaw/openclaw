import { validateHeaderValue } from "node:http";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { isDangerousMcpStdioEnvVarName } from "../agents/mcp-config-shared.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";
import { isLikelySensitiveModelProviderHeaderName } from "./model-provider-header-policy.js";
import { isSensitiveEnvName } from "./secret-env-name.js";
import { looksLikeSecretSentinel, resolveSecretSentinel, sealSecretSentinel } from "./sentinel.js";

export function isMcpSecretPath(pathSegments: readonly string[]): boolean {
  return (
    pathSegments.length === 5 &&
    pathSegments[0] === "mcp" &&
    pathSegments[1] === "servers" &&
    (pathSegments[3] === "headers" || pathSegments[3] === "env")
  );
}

export function sealMcpSecretValue(params: {
  pathSegments: readonly string[];
  value: string;
}): string;
export function sealMcpSecretValue(params: {
  pathSegments: readonly string[];
  value: unknown;
}): unknown;
export function sealMcpSecretValue(params: {
  pathSegments: readonly string[];
  value: unknown;
}): unknown {
  if (!isMcpSecretPath(params.pathSegments) || typeof params.value !== "string") {
    return params.value;
  }
  const path = formatConcreteConfigPath(params.pathSegments);
  if (params.pathSegments[3] === "env") {
    if (params.value.includes("\0")) {
      throw new Error(`${path} resolved to an invalid environment value.`);
    }
  } else {
    try {
      validateHeaderValue(params.pathSegments[4] ?? "", params.value);
    } catch {
      throw new Error(`${path} resolved to an invalid HTTP header value.`);
    }
  }
  return sealSecretSentinel(params.value, { label: path });
}

export function readMcpSecretValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return looksLikeSecretSentinel(value) ? resolveSecretSentinel(value) : value;
}

export function isMcpSecretTargetEligible(
  config: OpenClawConfig,
  pathSegments: readonly string[],
): boolean {
  return (
    !isMcpSecretPath(pathSegments) ||
    pathSegments[3] !== "env" ||
    (Boolean(readNonBlankString(config.mcp?.servers?.[pathSegments[2]!]?.command)) &&
      !isDangerousMcpStdioEnvVarName(pathSegments[4]!))
  );
}

export function isSensitiveMcpSecretPath(pathSegments: readonly string[]): boolean {
  const name = pathSegments[4] ?? "";
  return pathSegments[3] === "env"
    ? isSensitiveEnvName(name) || isLikelySensitiveModelProviderHeaderName(name)
    : isLikelySensitiveModelProviderHeaderName(name);
}
