import { expect, it } from "vitest";
import {
  createConfigResolutionFacts,
  setConfigResolutionFacts,
} from "../config/resolution-facts.js";
import { secretRefKey } from "./ref-contract.js";
import { resolveCommandSecretsFromActiveRuntimeSnapshot } from "./runtime-command-secrets.js";
import { getActiveSecretsRuntimeSnapshotState } from "./runtime-state.js";
import { activateSecretsRuntimeSnapshot } from "./runtime.js";
import { asConfig, setupSecretsRuntimeSnapshotTestHooks } from "./runtime.test-support.ts";
import { resolveSecretSentinel } from "./sentinel.js";

const { prepareSecretsRuntimeSnapshot } = setupSecretsRuntimeSnapshotTestHooks();
const ref = { source: "env", provider: "default", id: "MCP_SECRETREF_TEST_TOKEN" } as const;
const config = () => ({
  mcp: {
    servers: { docs: { url: "https://mcp.example.test/mcp", headers: { Authorization: ref } } },
  },
});
const prepare = (
  value: unknown,
  env: Record<string, string> = {},
  forceColdRefKeys?: Set<string>,
) =>
  prepareSecretsRuntimeSnapshot({
    config: asConfig(value),
    env,
    forceColdRefKeys,
    allowUnavailableSecretOwners: true,
    includeAuthStoreRefs: false,
    loadablePluginOrigins: new Map(),
  });
function authorization(snapshot: Awaited<ReturnType<typeof prepare>>) {
  const value = snapshot.config.mcp?.servers?.docs?.headers?.Authorization;
  return typeof value === "string" ? value : undefined;
}

it("prepares opaque MCP header values without changing their authored references", async () => {
  const source = config();
  const snapshot = await prepare(source, { MCP_SECRETREF_TEST_TOKEN: "Bearer synthetic-mcp-one" });
  const value = authorization(snapshot);
  expect(value).toBeTypeOf("string");
  expect(resolveSecretSentinel(value!)).toBe("Bearer synthetic-mcp-one");
  expect(JSON.stringify(snapshot.config)).not.toContain("synthetic-mcp-one");
  expect(snapshot.sourceConfig.mcp?.servers?.docs?.headers?.Authorization).toEqual(ref);
  expect(source).toEqual(config());
  expect(snapshot.secretOwners).toContainEqual(
    expect.objectContaining({
      ownerKind: "capability",
      ownerId: "mcp:docs",
      contractDigest: expect.any(String),
    }),
  );
});

it("does not resolve disabled or OAuth-superseded header references", async () => {
  const snapshot = await prepare(
    {
      mcp: {
        servers: {
          disabled: { ...config().mcp.servers.docs, enabled: false },
          docs: {
            ...config().mcp.servers.docs,
            auth: "oauth",
            headers: {
              AUTHORIZATION: ref,
              "X-Api-Key": { ...ref, id: "MCP_SECRETREF_TEST_CUSTOM" },
            },
          },
        },
      },
    },
    { MCP_SECRETREF_TEST_CUSTOM: "synthetic-custom" },
  );
  expect(snapshot.degradedOwners).toEqual([]);
  expect(snapshot.secretOwners).toHaveLength(1);
  const custom = snapshot.config.mcp?.servers?.docs?.headers?.["X-Api-Key"];
  expect(typeof custom === "string" && resolveSecretSentinel(custom)).toBe("synthetic-custom");
});

it("isolates an unresolved MCP owner without hiding a healthy sibling", async () => {
  const source = config();
  const snapshot = await prepare(
    {
      mcp: {
        servers: {
          ...source.mcp.servers,
          healthy: {
            url: "https://healthy.example.test/mcp",
            headers: { "X-Key": { ...ref, id: "MCP_SECRETREF_TEST_HEALTHY" } },
          },
        },
      },
    },
    { MCP_SECRETREF_TEST_HEALTHY: "synthetic-healthy" },
  );
  expect(snapshot.degradedOwners).toEqual([
    expect.objectContaining({
      ownerKind: "capability",
      ownerId: "mcp:docs",
      degradationState: "cold",
    }),
  ]);
  const value = snapshot.config.mcp?.servers?.healthy?.headers?.["X-Key"];
  expect(typeof value === "string" && resolveSecretSentinel(value)).toBe("synthetic-healthy");
});

it("reuses unchanged credentials only for an eligible unchanged owner", async () => {
  const source = config();
  const first = await prepare(source, { MCP_SECRETREF_TEST_TOKEN: "Bearer synthetic-mcp-one" });
  activateSecretsRuntimeSnapshot(first);
  const stale = await prepare(source);
  expect(stale.degradedOwners).toEqual([
    expect.objectContaining({ ownerId: "mcp:docs", degradationState: "stale" }),
  ]);
  expect(authorization(stale)).toBe(authorization(first));
  const changed = config();
  changed.mcp.servers.docs.url = "https://other.example.test/mcp";
  const cold = await prepare(changed);
  expect(cold.degradedOwners).toEqual([
    expect.objectContaining({ ownerId: "mcp:docs", degradationState: "cold" }),
  ]);
  expect(authorization(cold)).toBeUndefined();
});

it("honors forced-cold refresh instead of retaining the old header", async () => {
  const first = await prepare(config(), { MCP_SECRETREF_TEST_TOKEN: "Bearer synthetic-mcp-one" });
  activateSecretsRuntimeSnapshot(first);
  const cold = await prepare(config(), {}, new Set([secretRefKey(ref)]));
  expect(cold.degradedOwners).toEqual([
    expect.objectContaining({ ownerId: "mcp:docs", degradationState: "cold" }),
  ]);
  expect(authorization(cold)).toBeUndefined();
});

it.each([false, true])(
  "resolves a command-enabled header without changing the inactive snapshot (shorthand=%s)",
  async (shorthand) => {
    const path = "mcp.servers.docs.headers.Authorization";
    const source = asConfig({
      mcp: {
        servers: {
          docs: {
            ...config().mcp.servers.docs,
            enabled: false,
            headers: { Authorization: shorthand ? "${MCP_SECRETREF_TEST_TOKEN}" : ref },
          },
        },
      },
    });
    if (shorthand) {
      setConfigResolutionFacts(source, createConfigResolutionFacts([], new Map([[path, ref.id]])));
    }
    const snapshot = await prepare(source, { MCP_SECRETREF_TEST_TOKEN: "Bearer ${TERMINAL}" });
    activateSecretsRuntimeSnapshot(snapshot);
    const before = structuredClone(getActiveSecretsRuntimeSnapshotState()?.config);
    const result = await resolveCommandSecretsFromActiveRuntimeSnapshot({
      commandName: "agent",
      targetIds: new Set(["mcp.servers.*.headers.*"]),
      forcedActivePaths: new Set([path]),
    });
    expect(result.assignments).toEqual([
      {
        path,
        pathSegments: ["mcp", "servers", "docs", "headers", "Authorization"],
        value: "Bearer ${TERMINAL}",
      },
    ]);
    expect(getActiveSecretsRuntimeSnapshotState()?.config).toEqual(before);
  },
);

it("prepares opaque stdio env values for the per-server owner", async () => {
  const source = { mcp: { servers: { local: { command: "example", env: { TOKEN: ref } } } } };
  const snapshot = await prepare(source, { MCP_SECRETREF_TEST_TOKEN: "${TERMINAL} $UNCHANGED" });
  const value = snapshot.config.mcp?.servers?.local?.env?.TOKEN;
  expect(typeof value === "string" && resolveSecretSentinel(value)).toBe("${TERMINAL} $UNCHANGED");
  expect(JSON.stringify(snapshot.config)).not.toContain("${TERMINAL}");
  expect(snapshot.sourceConfig.mcp?.servers?.local?.env?.TOKEN).toEqual(ref);
  expect(snapshot.secretOwners).toContainEqual(expect.objectContaining({ ownerId: "mcp:local" }));
});

it("does not resolve blocked, disabled, or non-stdio env references even when forced", async () => {
  const unavailable = { source: "exec", provider: "unused", id: "token" } as const;
  const source = asConfig({
    mcp: {
      servers: {
        local: {
          command: "example",
          env: { NODE_OPTIONS: unavailable, PYTHONSTARTUP: unavailable },
        },
        disabled: { enabled: false, command: "example", env: { TOKEN: unavailable } },
        http: { url: "https://mcp.example.test", env: { TOKEN: unavailable } },
      },
    },
  });
  const snapshot = await prepare(source);
  expect(snapshot.secretOwners).toEqual([]);
  expect(snapshot.degradedOwners).toEqual([]);
  expect(
    snapshot.warnings.filter((w) => w.code === "SECRETS_REF_IGNORED_INACTIVE_SURFACE"),
  ).toHaveLength(4);
  activateSecretsRuntimeSnapshot(snapshot);
  const result = await resolveCommandSecretsFromActiveRuntimeSnapshot({
    commandName: "agent",
    targetIds: new Set(["mcp.servers.*.env.*"]),
    forcedActivePaths: new Set([
      "mcp.servers.local.env.NODE_OPTIONS",
      "mcp.servers.http.env.TOKEN",
    ]),
  });
  expect(result.assignments).toEqual([]);
});

it("applies existing stale, changed-owner cold, forced-cold and strict env semantics", async () => {
  const source = asConfig({
    mcp: { servers: { local: { command: "example", env: { TOKEN: ref } } } },
  });
  const first = await prepare(source, { MCP_SECRETREF_TEST_TOKEN: "synthetic-first" });
  activateSecretsRuntimeSnapshot(first);
  const stale = await prepare(source);
  expect(stale.degradedOwners).toEqual([
    expect.objectContaining({ ownerId: "mcp:local", degradationState: "stale" }),
  ]);
  expect(stale.config.mcp?.servers?.local?.env?.TOKEN).toBe(
    first.config.mcp?.servers?.local?.env?.TOKEN,
  );
  const changed = structuredClone(source);
  changed.mcp!.servers!.local!.args = ["changed"];
  const cold = await prepare(changed);
  expect(cold.degradedOwners).toEqual([
    expect.objectContaining({ ownerId: "mcp:local", degradationState: "cold" }),
  ]);
  expect(cold.config.mcp?.servers?.local?.env?.TOKEN).toEqual(ref);
  const forced = await prepare(source, {}, new Set([secretRefKey(ref)]));
  expect(forced.degradedOwners).toEqual([expect.objectContaining({ degradationState: "cold" })]);
  await expect(
    prepareSecretsRuntimeSnapshot({
      config: source,
      env: {},
      includeAuthStoreRefs: false,
      loadablePluginOrigins: new Map(),
    }),
  ).rejects.toThrow();
  await expect(prepare(source, { MCP_SECRETREF_TEST_TOKEN: "synthetic\0invalid" })).rejects.toThrow(
    "invalid environment value",
  );
});
