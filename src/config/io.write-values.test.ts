import { describe, expect, it } from "vitest";
import { mcpStdioTraceTarget } from "../agents/mcp-trace-target.test-support.js";
import { buildCatalogModel } from "../plugin-sdk/provider-catalog.test-support.js";
import { resolveConfigEnvVars } from "./env-substitution.js";
import { coerceConfig } from "./io.read-helpers.js";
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

it("keeps environment references in provider entries saved under their normalized names", () => {
  const row = (key: string, team: string, literal: string) => ({
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: key,
    headers: { "x-team": team, "x-literal": literal },
    request: { headers: { "x-route": team } },
    models: [buildCatalogModel("first"), buildCatalogModel("second", { headers: { "x-m": key } })],
  });
  const lowercase = { baseUrl: "http://127.0.0.1:1/v1", models: [], authHeader: true };
  const mixed = row("${MADE_UP_KEY}", "Team ${MADE_UP_TEAM}", "$${MADE_UP_KEY}");
  const resolved = row("made-up-key", "Team made-up-team", "${MADE_UP_KEY}");
  const authoredConfig = {
    models: { providers: { Proxy: mixed, proxy: lowercase, OTHER: mixed } },
  };
  const snapshot = {
    ...createSnapshot({
      path: "/fixture/config.json",
      sourceConfig: {
        models: { providers: { Proxy: resolved, proxy: lowercase, OTHER: resolved } },
      },
      parsed: authoredConfig,
    }),
    authoredConfig,
  };
  const values = prepareConfigWriteValues({
    snapshot,
    nextConfig: {
      models: {
        providers: {
          proxy: { ...resolved, authHeader: true },
          other: { ...resolved, apiKey: "typed-key", baseUrl: "http://127.0.0.1:2/v1" },
        },
      },
    },
    env: { MADE_UP_KEY: "made-up-key", MADE_UP_TEAM: "made-up-team" },
  });
  expect(values.authoredConfig.models?.providers).toEqual({
    proxy: { ...mixed, authHeader: true },
    other: { ...mixed, apiKey: "typed-key", baseUrl: "http://127.0.0.1:2/v1" },
  });
  expect(values.resolvedConfig.models?.providers?.proxy).toMatchObject(resolved);
});

const proxyRow = { baseUrl: "http://127.0.0.1:1/v1", models: [] };
const service = (args: string[]) => ({ localService: { command: "/bin/serve", args } });
const proxyEnv = { MADE_UP_KEY: "made-up-key" };
const snapshotOf = (providers: Record<string, unknown>) => {
  const authoredConfig = coerceConfig({ models: { providers } });
  const sourceConfig = coerceConfig(resolveConfigEnvVars(authoredConfig, proxyEnv));
  return {
    ...createSnapshot({ path: "/fixture/config.json", sourceConfig, parsed: authoredConfig }),
    authoredConfig,
  };
};

it.each([
  {
    name: "removing a spelling whose models hold references",
    mixed: { models: [buildCatalogModel("first", { headers: { "x-m": "${MADE_UP_KEY}" } })] },
    lowercase: { models: [buildCatalogModel("second")] },
  },
  {
    name: "a literal key equal to the other spelling's variable",
    mixed: { apiKey: "${MADE_UP_KEY}" },
    lowercase: { apiKey: "made-up-key" },
  },
  {
    name: "a reference whose text the other spelling escapes",
    mixed: { apiKey: "$${MADE_UP_KEY}" },
    lowercase: { apiKey: "${MADE_UP_KEY}" },
  },
  {
    name: "a list that differs between the spellings",
    mixed: service(["--api-key", "${MADE_UP_KEY}"]),
    lowercase: service(["--port", "1", "--api-key", "${MADE_UP_KEY}"]),
  },
])(
  "keeps the remaining provider entry as written when a save restores references twice: $name",
  ({ mixed, lowercase }) => {
    const expected = { ...proxyRow, ...lowercase };
    const snapshot = snapshotOf({ Proxy: { ...proxyRow, ...mixed }, proxy: expected });
    const remaining = snapshot.sourceConfig.models?.providers?.proxy;
    const save = (proxy: unknown) =>
      [1, 2].reduce(
        (nextConfig) =>
          prepareConfigWriteValues({ snapshot, nextConfig, env: proxyEnv }).authoredConfig,
        coerceConfig({ models: { providers: { proxy } } }),
      ).models?.providers;
    expect(save(remaining)).toEqual({ proxy: expected });
    expect(save({ ...remaining, authHeader: true })).toEqual({
      proxy: { ...expected, authHeader: true },
    });
  },
);

it.each(["current-model", "other-model"])(
  "refuses to save a merged provider whose model ID was rewritten beside %s",
  (lowercaseModel) => {
    const model = (id: string, key: string) => buildCatalogModel(id, { headers: { "x-m": key } });
    const other = buildCatalogModel(lowercaseModel);
    const snapshot = snapshotOf({
      Proxy: { ...proxyRow, models: [model("retired-model", "${MADE_UP_KEY}")] },
      proxy: { ...proxyRow, models: [other] },
    });
    const models = [model("current-model", "made-up-key"), other];
    expect(() =>
      prepareConfigWriteValues({
        snapshot,
        nextConfig: { models: { providers: { proxy: { ...proxyRow, models } } } },
        env: proxyEnv,
      }),
    ).toThrow("array containing environment references");
  },
);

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
