import { expect, it } from "vitest";
import { resolveCodexMcpToolNames, resolveCodexMcpToolNaming } from "./mcp-tool-names.js";
import type { CodexMcpServerStatus } from "./protocol-mcp.js";

const inventory: CodexMcpServerStatus[] = [
  { name: "farmio", tools: { orders_query: {} } },
  { name: "functions", tools: { orders_query: {} } },
  { name: "farm-io", tools: { orders_query: {} } },
  { name: "farm_io", tools: { orders_query: {} } },
  {
    name: "punctuation",
    tools: { "orders-query": {}, orders_query: { _meta: { ui: { visibility: ["app"] } } } },
  },
  { name: "CaseFarm", tools: { Orders_Query: {}, _private_query: {} } },
  { name: "longfarm", tools: { ["orders_" + "x".repeat(150)]: {} } },
];

it("resolves native names across prefix modes without losing raw identities", () => {
  for (const mode of [
    undefined,
    true,
    { enabled: true, server_names: ["farmio", "farm-io", "farm_io"] },
  ]) {
    const options = resolveCodexMcpToolNaming(
      mode === undefined
        ? {}
        : {
            "features.non_prefixed_mcp_tool_names": mode,
          },
      undefined,
    );
    const names = resolveCodexMcpToolNames(inventory, options);
    const aliases = Object.fromEntries(
      names.map((name) => [name.serverName + "/" + name.toolName, name.aliasName]),
    );
    const farmPrefix = mode === undefined ? "mcp__" : "";
    const otherPrefix = mode === true ? "" : "mcp__";
    expect(aliases).toMatchObject({
      "farmio/orders_query": farmPrefix + "farmio__orders_query",
      "functions/orders_query": mode === true ? "orders_query" : "mcp__functions__orders_query",
      "farm-io/orders_query": farmPrefix + "farm_io_c87a737bfb80__orders_query",
      "farm_io/orders_query": farmPrefix + "farm_io_c5cb1e02d23b__orders_query",
      "punctuation/orders-query": otherPrefix + "punctuation__orders_query_74e7a3a8ec71",
      "punctuation/orders_query": otherPrefix + "punctuation__orders_query_81be27d69a75",
      "CaseFarm/Orders_Query": otherPrefix + "CaseFarm__Orders_Query",
      "CaseFarm/_private_query": otherPrefix + "CaseFarm_private_query",
    });
    const long = names.find((name) => name.serverName === "longfarm");
    expect(long?.aliasName).toHaveLength(128);
    expect(long?.aliasName).toMatch(/_0189ab63da29$/);
  }
});

it("does not infer aliases from an incomplete native inventory", () => {
  expect(
    resolveCodexMcpToolNames(
      [...inventory, { name: "unavailable", tools: {}, toolsError: "discovery failed" }],
      resolveCodexMcpToolNaming({}, undefined),
    ),
  ).toEqual([]);
});
