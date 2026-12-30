import { describe, expect, it } from "vitest";
import { mcpStdioTraceTarget } from "../agents/mcp-trace-target.test-support.js";
import { prepareConfigWriteValues } from "./io.write-prepare.js";
import { createSnapshot } from "./mutate.test-support.js";

it("treats omitted and empty stdio arguments as the same launch", () => {
  const launch = { command: process.execPath };
  expect(mcpStdioTraceTarget("probe", launch)).toMatch(/^stdio:/);
  expect(mcpStdioTraceTarget("probe", { ...launch, args: [] })).toBe(
    mcpStdioTraceTarget("probe", launch),
  );
});

it("retains the approved fingerprint when a numeric stdio environment value becomes text", () => {
  const probe = { command: process.execPath, env: { MCP_LIMIT: 42 } };
  const grant = mcpStdioTraceTarget("probe", probe);
  if (!grant) {
    throw new Error("Expected a stdio launch");
  }
  const sourceConfig = { mcp: { servers: { probe }, traceContextTargets: { probe: grant } } };
  const nextProbe = { command: process.execPath, env: { MCP_LIMIT: "42" } };
  expect(mcpStdioTraceTarget("probe", nextProbe)).toBe(grant);
  const values = prepareConfigWriteValues({
    snapshot: createSnapshot({ sourceConfig }),
    nextConfig: { mcp: { ...sourceConfig.mcp, servers: { probe: nextProbe } } },
    env: {},
  });
  expect(values.authoredConfig.mcp?.traceContextTargets?.probe).toBe(grant);
  expect(values.resolvedConfig.mcp?.traceContextTargets?.probe).toBe(grant);
});

it("drops a replaced stdio grant from authored and effective config without changing the snapshot", () => {
  const sourceConfig = {
    mcp: {
      servers: { probe: { command: "old" } },
      traceContextTargets: { probe: "stdio:" + "a".repeat(64) },
    },
  };
  const snapshot = createSnapshot({
    path: "/fixture/config.json",
    sourceConfig,
    raw: JSON.stringify(sourceConfig),
    parsed: sourceConfig,
  });
  const values = prepareConfigWriteValues({
    snapshot,
    nextConfig: { mcp: { ...sourceConfig.mcp, servers: { probe: { command: "new" } } } },
    env: {},
  });
  expect(values.authoredConfig.mcp?.traceContextTargets).toBeUndefined();
  expect(values.resolvedConfig.mcp?.traceContextTargets).toBeUndefined();
  expect(snapshot.sourceConfig.mcp?.traceContextTargets).toEqual({
    probe: "stdio:" + "a".repeat(64),
  });
});

it("revokes stdio consent when a config variable selects another script", () => {
  const original = {
    env: { vars: { MCP_SERVER_SCRIPT: "first.mjs" } },
    mcp: {
      servers: { probe: { command: "node", args: ["${MCP_SERVER_SCRIPT}"] } },
      traceContextTargets: { probe: "stdio:" + "a".repeat(64) },
    },
  };
  const sourceConfig = {
    ...original,
    mcp: { ...original.mcp, servers: { probe: { command: "node", args: ["first.mjs"] } } },
  };
  const snapshot = {
    ...createSnapshot({ path: "/fixture/config.json", sourceConfig, parsed: original }),
    authoredConfig: original,
  };
  const nextConfig = { ...sourceConfig, env: { vars: { MCP_SERVER_SCRIPT: "second.mjs" } } };
  const values = prepareConfigWriteValues({
    snapshot,
    nextConfig,
    env: {},
    explicitSetPaths: [["env", "vars", "MCP_SERVER_SCRIPT"]],
    explicitSetValueSource: nextConfig,
  });
  expect(values.resolvedConfig.mcp?.servers?.probe?.args).toEqual(["second.mjs"]);
  expect(values.authoredConfig.mcp?.servers?.probe?.args).toEqual(original.mcp.servers.probe.args);
  for (const config of [
    values.authoredConfig,
    values.resolvedConfig,
    values.explicitSetValueSource,
  ]) {
    expect(config.mcp?.traceContextTargets).toBeUndefined();
  }
});

describe("config write input environment basis", () => {
  it.each([
    { name: "unchanged read-time value", input: "old-value", authored: "${FIXTURE_TOKEN}" },
    { name: "literal edited to the later env value", input: "new-value", authored: "new-value" },
  ])("preserves $name across a later snapshot", ({ input, authored }) => {
    const original = { messages: { responsePrefix: "${FIXTURE_TOKEN}" } };
    const current = { messages: { responsePrefix: "new-value" } };
    const snapshot = {
      ...createSnapshot({
        path: "/fixture/config.json",
        sourceConfig: current,
        raw: JSON.stringify(original),
        parsed: original,
      }),
      authoredConfig: original,
    };
    const nextConfig = { messages: { responsePrefix: input } };
    const values = prepareConfigWriteValues({
      snapshot,
      nextConfig,
      env: { FIXTURE_TOKEN: "new-value" },
      writeOptions: {
        expectedConfigPath: snapshot.path,
        envSnapshotForRestore: { FIXTURE_TOKEN: "old-value" },
      },
      explicitSetPaths: [["messages", "responsePrefix"]],
      explicitSetValueSource: nextConfig,
    });
    expect(values.authoredConfig.messages?.responsePrefix).toBe(authored);
    expect(values.explicitSetValueSource.messages?.responsePrefix).toBe(authored);
    expect(values.resolvedConfig.messages?.responsePrefix).toBe("new-value");
    expect(values.authoredSourceConfig.messages?.responsePrefix).toBe("${FIXTURE_TOKEN}");
    expect(values.authoredRuntimeConfig.messages?.responsePrefix).toBe("${FIXTURE_TOKEN}");
  });
});
