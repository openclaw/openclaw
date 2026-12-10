import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { coerceConfig, resolveConfigForRead } from "../config/io.read-helpers.js";
import { setConfigResolutionFacts } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readMcpHeaderSecretValue } from "../secrets/mcp-secret-values.js";
import { looksLikeSecretSentinel } from "../secrets/sentinel.js";
import { resolveCommandSecretRefsViaGateway } from "./command-secret-gateway.js";

const { callGateway } = vi.hoisted(() => ({ callGateway: vi.fn() }));
// mock-isolation: Replace external Gateway RPC, retaining command resolution and local providers.
vi.mock("../gateway/call.js", () => ({ callGateway }));

const pathSegments = ["mcp", "servers", "docs", "headers", "Authorization"];
const path = pathSegments.join(".");
const targetIds = new Set(["mcp.servers.*.headers.*"]);
const ref = { source: "env", provider: "default", id: "OPENCLAW_TEST_MCP_HEADER" } as const;
const sourceConfig = (): OpenClawConfig => ({
  mcp: { servers: { docs: { url: "https://mcp.example.test", headers: { Authorization: ref } } } },
});

beforeEach(() => {
  callGateway.mockReset();
  vi.stubEnv(ref.id, undefined);
});
afterEach(() => vi.unstubAllEnvs());

it.each(["gateway", "local"])(
  "seals %s credentials without interpreting their bytes",
  async (route) => {
    const value = "Bearer ${UNEXPANDED} $UNCHANGED";
    if (route === "gateway") {
      callGateway.mockResolvedValue({
        assignments: [{ path, pathSegments, value }],
        diagnostics: [],
      });
    } else {
      callGateway.mockRejectedValue(new Error("Gateway unavailable"));
      vi.stubEnv(ref.id, value);
    }
    const config = sourceConfig();
    const result = await resolveCommandSecretRefsViaGateway({
      config,
      commandName: "mcp probe",
      targetIds,
    });
    const header = result.resolvedConfig.mcp?.servers?.docs?.headers?.Authorization;
    expect(typeof header === "string" && looksLikeSecretSentinel(header)).toBe(true);
    expect(readMcpHeaderSecretValue(header)).toBe(value);
    expect(result.targetStatesByPath[path]).toBe(`resolved_${route}`);
    expect(config.mcp?.servers?.docs?.headers?.Authorization).toEqual(ref);
    expect(JSON.stringify(result.resolvedConfig)).not.toContain(value);
  },
);

it("does not let Gateway assignments replace source literal MCP headers", async () => {
  const config = sourceConfig();
  config.mcp!.servers!.docs!.headers!["X-Region"] = "us-west";
  callGateway.mockResolvedValue({
    assignments: [
      { path, pathSegments, value: "synthetic-key" },
      {
        path: "mcp.servers.docs.headers.X-Region",
        pathSegments: [...pathSegments.slice(0, 4), "X-Region"],
        value: "overwritten",
      },
    ],
    diagnostics: [],
  });
  const result = await resolveCommandSecretRefsViaGateway({
    config,
    commandName: "mcp probe",
    targetIds,
  });
  expect(result.targetStatesByPath[path]).toBe("resolved_gateway");
  expect(result.resolvedConfig.mcp?.servers?.docs?.headers?.["X-Region"]).toBe("us-west");
});

it.each(["literal $NAME", "$${ESCAPED}", "${SOURCE}"])(
  "does not resolve scalar header %s through secrets.resolve",
  async (value) => {
    const config: OpenClawConfig = {
      mcp: {
        servers: { docs: { url: "https://mcp.example.test", headers: { Authorization: value } } },
      },
    };
    const read = resolveConfigForRead(config, { SOURCE: "${LITERAL_RESULT}" });
    const loaded = coerceConfig(read.resolvedConfigRaw);
    setConfigResolutionFacts(loaded, read.resolutionFacts);
    const result = await resolveCommandSecretRefsViaGateway({
      config: loaded,
      commandName: "mcp probe",
      targetIds,
    });
    expect(result.resolvedConfig).toBe(loaded);
    expect(callGateway).not.toHaveBeenCalled();
  },
);

it.each(["gateway", "local"])(
  "resolves recorded pending shorthand through %s without reinterpreting literals",
  async (route) => {
    const config: OpenClawConfig = {
      mcp: {
        servers: {
          docs: {
            url: "https://mcp.example.test",
            headers: {
              Authorization:
                route === "gateway" ? "$OPENCLAW_TEST_MCP_HEADER" : "${OPENCLAW_TEST_MCP_HEADER}",
            },
          },
        },
      },
    };
    const read = resolveConfigForRead(config, {});
    setConfigResolutionFacts(config, read.resolutionFacts);
    if (route === "gateway") {
      callGateway.mockResolvedValue({
        assignments: [{ path, pathSegments, value: "Bearer ${TERMINAL}" }],
        diagnostics: [],
      });
    } else {
      callGateway.mockRejectedValue(new Error("Gateway unavailable"));
      vi.stubEnv(ref.id, "Bearer ${TERMINAL}");
    }
    const result = await resolveCommandSecretRefsViaGateway({
      config,
      commandName: "mcp probe",
      targetIds,
    });
    expect(
      readMcpHeaderSecretValue(result.resolvedConfig.mcp?.servers?.docs?.headers?.Authorization),
    ).toBe("Bearer ${TERMINAL}");
    expect(result.targetStatesByPath[path]).toBe(`resolved_${route}`);
  },
);
