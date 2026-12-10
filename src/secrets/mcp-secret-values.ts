import { validateHeaderValue } from "node:http";
import { formatConcreteConfigPath } from "../shared/dot-path.js";
import { looksLikeSecretSentinel, resolveSecretSentinel, sealSecretSentinel } from "./sentinel.js";

export function isMcpHeaderSecretPath(pathSegments: readonly string[]): boolean {
  return (
    pathSegments.length === 5 &&
    pathSegments[0] === "mcp" &&
    pathSegments[1] === "servers" &&
    pathSegments[3] === "headers"
  );
}

export function sealMcpHeaderSecretValue(params: {
  pathSegments: readonly string[];
  value: string;
}): string;
export function sealMcpHeaderSecretValue(params: {
  pathSegments: readonly string[];
  value: unknown;
}): unknown;
export function sealMcpHeaderSecretValue(params: {
  pathSegments: readonly string[];
  value: unknown;
}): unknown {
  if (!isMcpHeaderSecretPath(params.pathSegments) || typeof params.value !== "string") {
    return params.value;
  }
  const path = formatConcreteConfigPath(params.pathSegments);
  try {
    validateHeaderValue(params.pathSegments[4] ?? "", params.value);
  } catch {
    throw new Error(`${path} resolved to an invalid HTTP header value.`);
  }
  return sealSecretSentinel(params.value, { label: path });
}

export function readMcpHeaderSecretValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  return looksLikeSecretSentinel(value) ? resolveSecretSentinel(value) : value;
}
