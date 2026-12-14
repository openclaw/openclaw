import path from "node:path";
import { expect, it } from "vitest";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import {
  admitRetainedConfigPaths,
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

it.each([
  { acp: { defaultAgent: 42 } },
  { acp: { allowedAgents: [null] } },
  { agents: { entries: { main: { runtime: { type: "acp", acp: { agent: 42 } } } } } },
  { agents: { entries: { main: { runtime: [] } } } },
])("rejects malformed consumed session selectors %j", (config) => {
  expect(() =>
    admitRetainedConfigPaths({
      ...config,
      session: { store: "{agentId}/history.json" },
    } as OpenClawConfig),
  ).toThrow("Cannot verify retained path field");
});
