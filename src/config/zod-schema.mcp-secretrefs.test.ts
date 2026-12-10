import { describe, expect, it } from "vitest";
import { McpConfigSchema, NodeHostSchema } from "./zod-schema.root-support.js";

const ref = { source: "env", provider: "default", id: "MCP_SECRETREF_TEST_TOKEN" };
const remote = (headers: Record<string, unknown>) => ({
  servers: { docs: { url: "https://mcp.example.test/mcp", headers } },
});

describe("core MCP SecretRefs", () => {
  it("accepts a complete-field reference alongside existing scalar headers", () => {
    const config = remote({ Authorization: ref, "X-Count": 2, "X-Enabled": true });
    expect(McpConfigSchema.parse(config)).toEqual(config);
  });

  it("keeps Node Host header references unsupported", () => {
    expect(NodeHostSchema.safeParse({ mcp: remote({ Authorization: ref }) }).success).toBe(false);
    expect(NodeHostSchema.safeParse({ mcp: remote({ "X-Count": 2 }) }).success).toBe(true);
  });

  it("accepts stdio references only in the core schema", () => {
    expect(
      McpConfigSchema.safeParse({
        servers: { local: { command: "example", env: { TOKEN: ref, COUNT: 2, ENABLED: true } } },
      }).success,
    ).toBe(true);
    expect(
      NodeHostSchema.safeParse({
        mcp: {
          servers: { local: { command: "example", env: { TOKEN: ref, COUNT: 2, ENABLED: true } } },
        },
      }).success,
    ).toBe(false);
  });

  it.each([
    { source: "env", id: "MCP_SECRETREF_TEST_TOKEN" },
    { ...ref, prefix: "Bearer " },
    { ...ref, source: "unknown" },
  ])("rejects a malformed or extended reference %j", (value) => {
    expect(McpConfigSchema.safeParse(remote({ Authorization: value })).success).toBe(false);
    expect(
      McpConfigSchema.safeParse({
        servers: { local: { command: "example", env: { TOKEN: value } } },
      }).success,
    ).toBe(false);
  });

  it("rejects case-insensitive duplicate names when a header is reference-backed", () => {
    expect(
      McpConfigSchema.safeParse(remote({ Authorization: ref, authorization: "literal" })).success,
    ).toBe(false);
  });
});
