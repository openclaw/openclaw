import { SdkError, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { McpPaginationTimeoutError } from "./mcp-catalog-listing.js";
import { isMcpServiceAvailabilityError } from "./mcp-error.js";

const coded = (code: string) => Object.assign(new Error("fixture"), { code });
const network = new AggregateError([coded("ECONNREFUSED"), coded("ECONNRESET")]);

it.each([
  ["request deadline", new SdkError(SdkErrorCode.RequestTimeout, "Request timed out"), true],
  ["listing deadline", new McpPaginationTimeoutError("MCP tool listing", 10_000), true],
  ["connect deadline", new Error("failed", { cause: coded("MCP_CONNECT_TIMEOUT") }), true],
  ["network failure", new Error("fetch failed", { cause: network }), true],
  ["untyped timeout text", new Error("Request timed out"), false],
  ["connection closure", new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed"), false],
  ["status-shaped value", { status: 503 }, false],
  ...[401, 403, 408, 429, 500, 503, 400, 404, 405].map((status) => {
    const details = { status, statusText: "fixture" };
    const error = new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "refused", details);
    return [`HTTP ${status}`, error, ![400, 404, 405].includes(status)] as const;
  }),
] as const)("classifies a remote %s", (_name, error, unavailable) => {
  expect(isMcpServiceAvailabilityError(error, "sse")).toBe(unavailable);
  expect(isMcpServiceAvailabilityError(error, "streamable-http")).toBe(unavailable);
  expect(isMcpServiceAvailabilityError(error, "stdio")).toBe(false);
});
