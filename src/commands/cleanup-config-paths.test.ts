import path from "node:path";
import { expect, it } from "vitest";
import {
  expandSessionStoreAgentId,
  resolveSessionStorePathCore,
} from "../config/sessions/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import {
  admitRetainedConfigPaths,
  assertExpandedSessionStorePath,
  isAnchoredCleanupPath,
  listRetainedSecretFileProviderPaths,
} from "./cleanup-config-paths.js";

it("projects literal file providers without inventing env or exec storage", () => {
  const base = path.resolve("synthetic-user-base");
  const absolute = path.resolve("synthetic-file-store");
  withUserPathBaseDirectory(base, () => {
    expect(
      listRetainedSecretFileProviderPaths({
        secrets: {
          providers: {
            absolute: { source: "file", path: absolute, mode: "json" },
            single: { source: "file", path: path.join(absolute, "single"), mode: "singleValue" },
            environment: { source: "env" },
            shared: { source: "store" },
            command: { source: "exec", command: path.resolve("unused-command") },
          },
        },
      }),
    ).toEqual([absolute, path.join(absolute, "single")]);
  });
});

it.each([
  "relative-store",
  " ./relative-store ",
  "../relative-store",
  "~",
  "~/retained-store",
  "~\\retained-store",
])("refuses an ambiguous retained file provider path %j", (pathname) => {
  expect(() =>
    listRetainedSecretFileProviderPaths({
      secrets: { providers: { retained: { source: "file", path: pathname } } },
    }),
  ).toThrow("Set a literal fully qualified path");
});

it.each(["\\workspace\\private.json", "/workspace/private.json"])(
  "rejects a Windows rooted path that still depends on the caller's drive: %j",
  (pathname) => {
    expect(path.win32.isAbsolute(pathname)).toBe(true);
    expect(path.win32.parse(pathname).root).toHaveLength(1);
    expect(path.win32.resolve("C:\\gateway", pathname)).not.toBe(
      path.win32.resolve("D:\\cli", pathname),
    );
    expect(isAnchoredCleanupPath(pathname, path.win32)).toBe(false);
  },
);

it.each([
  ["C:\\workspace\\private.json", true],
  ["D:/workspace/private.json", true],
  ["\\\\server\\share\\private.json", true],
  ["//server/share/private.json", true],
  ["C:workspace\\private.json", false],
  ["workspace\\private.json", false],
  ["~/private.json", false],
  ["~\\private.json", false],
] as const)("classifies Windows credential path %j as anchored=%s", (pathname, anchored) => {
  expect(isAnchoredCleanupPath(pathname, path.win32)).toBe(anchored);
});

it.each([
  ["/workspace/private.json", true],
  ["workspace/private.json", false],
  ["\\workspace\\private.json", false],
  ["~/private.json", false],
] as const)("classifies POSIX credential path %j as anchored=%s", (pathname, anchored) => {
  expect(isAnchoredCleanupPath(pathname, path.posix)).toBe(anchored);
});

it.each(["${CLEANUP_SECRET_FILE}", "${CLEANUP_SECRET_FILE:-fallback}"])(
  "refuses authored provider path substitutions %s",
  (token) => {
    expect(() =>
      listRetainedSecretFileProviderPaths({
        secrets: {
          providers: {
            retained: { source: "file", path: path.join(path.resolve("literal-prefix"), token) },
          },
        },
      }),
    ).toThrow("Set a literal fully qualified path");
  },
);

it("materializes an escaped provider path without consulting the environment", () => {
  const directory = path.resolve("literal-prefix");
  expect(
    listRetainedSecretFileProviderPaths({
      secrets: {
        providers: {
          retained: { source: "file", path: path.join(directory, "$${CLEANUP_LITERAL}") },
        },
      },
    }),
  ).toEqual([path.join(directory, "${CLEANUP_LITERAL}")]);
});

it.each([undefined, "history.json", "sessions/{agentId}/history.json"])(
  "keeps canonical default or state-relative session storage %j",
  (store) => {
    const stateDir = path.resolve("selected-state");
    const config = { session: { store }, acp: { defaultAgent: "work/team" } };
    const admitted = admitRetainedConfigPaths(config);
    expect(admitted.sessionStore).toBe(store);
    expect(
      resolveSessionStorePathCore(admitted.sessionStore, {
        agentId: "work/team",
        env: { OPENCLAW_STATE_DIR: stateDir },
      }),
    ).toBe(
      store === undefined
        ? path.join(stateDir, "agents", "work-team", "sessions", "sessions.json")
        : path.resolve(stateDir, store.replaceAll("{agentId}", "work-team")),
    );
  },
);

it.each([
  { agents: { entries: { main: { agentDir: "~/agent" } } } },
  { agents: { entries: { main: { workspace: "${GATEWAY_WORKSPACE}" } } } },
  { agents: { defaults: { workspace: "relative-workspace" } } },
  { plugins: { load: { paths: ["${GATEWAY_PLUGIN}"] } } },
  { session: { store: "~/sessions.json" } },
])("refuses context-dependent retained path declarations %j", (config) => {
  expect(() => admitRetainedConfigPaths(config)).toThrow("same existing location");
});

it("requires stable selectors only when a session path contains the owner token", () => {
  const config = { acp: { defaultAgent: "${GATEWAY_AGENT}" } };
  expect(() =>
    admitRetainedConfigPaths({ ...config, session: { store: "history.json" } }),
  ).not.toThrow();
  expect(() =>
    admitRetainedConfigPaths({ ...config, session: { store: "{agentId}/history.json" } }),
  ).toThrow("acp.defaultAgent");
});

it.each([
  { agents: { entries: { main: { agentDir: 42 } } } },
  { plugins: { load: { paths: {} } } },
  { session: { store: [] } },
])("reports malformed consumed paths without a TypeError", (config) => {
  expect(() => admitRetainedConfigPaths(config as OpenClawConfig)).toThrow(
    "Cannot verify retained path field",
  );
});

it.runIf(process.platform === "win32").each(["C:relative.json", "\\rooted.json", "/rooted.json"])(
  "refuses device-dependent Windows session path %s",
  (store) =>
    expect(() => admitRetainedConfigPaths({ session: { store } })).toThrow("session.store"),
);

it("ignores blank plugin discovery paths like the canonical loader", () => {
  expect(admitRetainedConfigPaths({ plugins: { load: { paths: ["", " ", "\t"] } } })).toEqual({
    sessionStore: undefined,
    secretPaths: [],
  });
});

it.each(
  [
    { acp: { defaultAgent: 42 } },
    { acp: { allowedAgents: [null] } },
    { agents: { entries: { main: { runtime: { type: "acp", acp: { agent: 42 } } } } } },
    { agents: { entries: { main: { runtime: [] } } } },
  ].flatMap((config) => [undefined, "{agentId}/history.json"].map((store) => ({ config, store }))),
)("rejects malformed consumed session selectors %j", ({ config, store }) => {
  expect(() =>
    admitRetainedConfigPaths({
      ...config,
      session: { store },
    } as OpenClawConfig),
  ).toThrow("Cannot verify retained path field");
});

it("leaves unconsumed malformed selectors alone for a fixed session family", () => {
  expect(() =>
    admitRetainedConfigPaths({
      session: { store: "history.json" },
      acp: { allowedAgents: [123] },
    } as unknown as OpenClawConfig),
  ).not.toThrow();
});

it.each([undefined, "{agentId}/history.json"])(
  "accepts literal selector controls for %j",
  (store) => {
    expect(() =>
      admitRetainedConfigPaths({
        session: { store },
        acp: { defaultAgent: "", allowedAgents: ["*", "work/team"] },
      }),
    ).not.toThrow();
  },
);

it.each([
  { template: "{agentId}:history.json", agentId: "c", accepted: false },
  { template: "sessions/{agentId}/history.json", agentId: "Work/Team", accepted: true },
  { template: "C:\\sessions\\{agentId}\\history.json", agentId: "c", accepted: true },
  { template: "\\\\server\\share\\{agentId}\\history.json", agentId: "c", accepted: true },
])("checks expanded Windows session template $template", ({ template, agentId, accepted }) => {
  const expanded = expandSessionStoreAgentId(template, agentId);
  expect(expanded).not.toContain("{agentId}");
  if (accepted) {
    expect(() => assertExpandedSessionStorePath(expanded, path.win32)).not.toThrow();
  } else {
    expect(path.win32.parse(template).root).toBe("");
    expect(path.win32.parse(expanded).root).toBe("c:");
    expect(() => assertExpandedSessionStorePath(expanded, path.win32)).toThrow("session.store");
  }
});

it("does not substitute an escaped literal again after expanding the agent token", () => {
  const template = path.join(path.resolve("retained"), "$${CLEANUP_LITERAL}", "{agentId}.json");
  const admitted = admitRetainedConfigPaths({ session: { store: template } });
  const expanded = expandSessionStoreAgentId(admitted.sessionStore!, "Work/Team");
  expect(expanded).toBe(
    path.join(path.resolve("retained"), "${CLEANUP_LITERAL}", "work-team.json"),
  );
  expect(() => assertExpandedSessionStorePath(expanded)).not.toThrow();
});
