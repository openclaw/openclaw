import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as configPaths from "../cli/config-cli-path.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as currentPluginMetadata from "../plugins/current-plugin-metadata-snapshot.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  describeSystemAgentConfigApproval,
  isSystemAgentSensitiveConfigPathEmbedding as isSystemAgentSensitiveConfigPathEmbeddingImpl,
  isSystemAgentSensitiveConfigValue as isSystemAgentSensitiveConfigValueImpl,
  redactSystemAgentConfigPath as redactSystemAgentConfigPathImpl,
  redactSystemAgentConfig as redactSystemAgentConfigImpl,
  resolveSystemAgentConfigSchema,
} from "./config-redaction.js";
import {
  createSystemAgentPluginMetadataTestSnapshot,
  type SystemAgentPluginMetadataTestSnapshot,
} from "./system-agent.test-helpers.js";

let pluginMetadata: SystemAgentPluginMetadataTestSnapshot | undefined;

describe("configuration approval evidence", () => {
  function withPluginConfig(
    snapshot: ReturnType<typeof createPluginMetadataSnapshotFixture>,
    config: OpenClawConfig,
    run: () => void,
  ) {
    withPluginMetadataSnapshotScope(
      snapshot,
      () => {
        setRuntimeConfigSnapshot(config, config);
        run();
      },
      { config, trustConfigIdentity: true },
    );
  }

  const configSet = (path: string, value: unknown) =>
    describeSystemAgentConfigApproval({ kind: "config-set", path, value: JSON.stringify(value) });

  it("retains the unavailable unset result when approval metadata cannot be read", () => {
    const read = vi
      .spyOn(currentPluginMetadata, "getCurrentPluginMetadataSnapshot")
      .mockImplementationOnce(() => {
        throw new Error("unavailable metadata");
      });
    try {
      expect(
        describeSystemAgentConfigApproval({ kind: "config-unset", path: "gateway.port" }),
      ).toEqual({ unavailable: true });
    } finally {
      read.mockRestore();
    }
  });

  it("preserves JSON command identity without executable control characters", () => {
    const command = "C:\\tools\\u202e\\runner\u202E.exe";
    const result = configSet("mcp.servers.docs", {
      command,
      env: { TOKEN: "synthetic-secret" },
    });
    expect(result).toHaveProperty("description");
    if (!result || !("description" in result)) {
      throw new Error("Expected reviewable configuration");
    }
    const projected = JSON.parse(
      result.description.slice("set config mcp.servers.docs to ".length),
    );
    expect(projected).toEqual({ command, env: { TOKEN: "<redacted>" } });
    expect(result.description).not.toContain("\u202E");
  });

  it.each(["mcp", "nodeHost.mcp"])("keeps literal %s environment keys reviewable", (root) => {
    const path = `${root}.servers.docs.env["TRACE:LABEL"]`;
    expect(isSystemAgentSensitiveConfigPathEmbeddingImpl(path)).toBe(false);
    expect(configSet(path, "visible-label")).toEqual({
      description: `set config ${path} to "<redacted>"`,
    });
  });

  it.each(["mcp", "nodeHost.mcp"])(
    "retains executable identity under sensitive-looking %s record names",
    (root) => {
      const server = {
        command: "/usr/bin/true",
        args: ["--token", "synthetic-argv-secret", "visible-argument"],
        env: { API_TOKEN: "synthetic-env-secret" },
        notesToken: "synthetic-note-secret",
      };
      const expected = {
        command: "/usr/bin/true",
        args: ["--token", "<redacted>", "visible-argument"],
        env: { API_TOKEN: "<redacted>" },
        notesToken: "<redacted>",
      };
      expect(configSet(`${root}.servers.secrets-docs`, server)).toEqual({
        description: `set config ${root}.servers.secrets-docs to ${JSON.stringify(expected)}`,
      });
      expect(configSet(root, { servers: { "secrets-docs": server } })).toEqual({
        description: `set config ${root} to ${JSON.stringify({ servers: { "secrets-docs": expected } })}`,
      });
      expect(configSet(`${root}.servers.secrets-docs.command`, "/usr/bin/true")).toEqual({
        description: `set config ${root}.servers.secrets-docs.command to "/usr/bin/true"`,
      });
    },
  );

  it.each([
    "mcp.servers.docs",
    "nodeHost.mcp.servers.docs",
    "security.installPolicy.exec",
    "models.providers.local.localService",
    "tools.media.models[0]",
    "tools.links.models[0]",
  ])("keeps literal flags after an empty credential argument visible at %s", (path) => {
    const args = ["--token", "", "  ", "--allow-writes"];
    expect(configSet(path, { command: "/usr/bin/true", args })).toEqual({
      description: `set config ${path} to ${JSON.stringify({
        command: "/usr/bin/true",
        args: ["--token", "<redacted>", "  ", "--allow-writes"],
      })}`,
    });
  });

  it.each(["mcp", "nodeHost.mcp"])(
    "declines partial %s argv without bound credential context",
    (root) => {
      const indexedWrites: [path: string, value: string][] = [
        [`${root}.servers.docs.args[0]`, "--token=synthetic-argv-secret"],
        [`${root}.servers.docs.args[1]`, "synthetic-argv-secret"],
        [`${root}.servers["docs.with.dots"].args.1`, "visible-looking-value"],
      ];
      for (const [path, value] of indexedWrites) {
        expect(configSet(path, value)).toEqual({ unavailable: true, retry: "arguments" });
        expect(isSystemAgentSensitiveConfigValueImpl(path, value)).toBe(true);
      }
      expect(
        configSet(`${root}.servers.docs.args`, [
          "--token",
          "synthetic-argv-secret",
          "visible-argument",
        ]),
      ).toEqual({
        description: `set config ${root}.servers.docs.args to ["--token","<redacted>","visible-argument"]`,
      });
    },
  );

  it.each([
    "models.providers.local.localService",
    "tools.media.models[0]",
    "tools.links.models[0]",
  ])("reviews declared executable arguments at %s", (path) => {
    const executable = {
      command: "/usr/bin/true",
      args: ["--token", "synthetic-argv-secret", "visible-argument"],
    };
    expect(configSet(path, executable)).toEqual({
      description: `set config ${path} to ${JSON.stringify({
        ...executable,
        args: ["--token", "<redacted>", "visible-argument"],
      })}`,
    });
    expect(configSet(`${path}.args[1]`, "synthetic-argv-secret")).toEqual({
      unavailable: true,
      retry: "arguments",
    });
    expect(
      describeSystemAgentConfigApproval({ kind: "config-unset", path: `${path}.args[0]` }),
    ).toEqual({ unavailable: true, retry: "arguments" });
    expect(isSystemAgentSensitiveConfigValueImpl(path, executable)).toBe(true);
  });

  it("projects nested local model-service arguments before approval delivery", () => {
    const service = {
      command: "/usr/bin/true",
      args: ["--token", "synthetic-argv-secret", "visible-argument"],
      env: { API_TOKEN: "synthetic-env-secret" },
    };
    expect(
      configSet("models.providers.local", {
        baseUrl: "http://127.0.0.1:9/v1",
        models: [],
        localService: service,
      }),
    ).toEqual({
      description: `set config models.providers.local to ${JSON.stringify({
        baseUrl: "http://127.0.0.1:9/v1",
        models: [],
        localService: {
          ...service,
          args: ["--token", "<redacted>", "visible-argument"],
          env: { API_TOKEN: "<redacted>" },
        },
      })}`,
    });
    expect(configSet("secrets.providers.local", { source: "exec", ...service })).toEqual({
      unavailable: true,
    });
  });

  it.each([
    ["acpx", "mcpServers.docs"],
    ["acpx", "agents.custom"],
    ["codex", "appServer"],
    ["codex", "supervision.endpoints.review"],
    ["AcPx", "mcpServers.docs"],
    ["CoDeX", "appServer"],
  ])("reviews bundled %s executable arguments at %s", (id, relativePath) =>
    pluginMetadata!.run(() => {
      const path = `plugins.entries.${id}.config.${relativePath}`;
      const executable = {
        command: "/usr/bin/true",
        args: ["--token", "synthetic-plugin-secret", "visible-argument"],
      };
      expect(configSet(path, executable)).toEqual({
        description: `set config ${path} to ${JSON.stringify({
          ...executable,
          args: ["--token", "<redacted>", "visible-argument"],
        })}`,
      });
      expect(configSet(`${path}.args[1]`, "synthetic-plugin-secret")).toEqual({
        unavailable: true,
        retry: "arguments",
      });
      expect(
        describeSystemAgentConfigApproval({ kind: "config-unset", path: `${path}.args[0]` }),
      ).toEqual({
        unavailable: true,
        retry: "arguments",
      });
      expect(isSystemAgentSensitiveConfigValueImpl(path, executable)).toBe(true);
    }),
  );

  it("uses only the selected plugin owner's argv contract", () => {
    const executableSchema = {
      type: "object",
      properties: {
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
      },
    };
    const configSchema = {
      type: "object",
      properties: {
        workers: { type: "object", additionalProperties: executableSchema },
        ordinary: executableSchema,
      },
    };
    const snapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "argv.proof",
          origin: "bundled",
          configSchema,
          configContracts: { argvPaths: ["ordinary.args"] },
        },
        {
          id: "argv.proof",
          origin: "config",
          configSchema,
          configContracts: {
            argvPaths: [{ path: "workers.*.args", normalization: "trim-drop-empty" }],
          },
        },
      ],
    });
    const executable = {
      command: "/usr/bin/true",
      args: ["--token", "synthetic-plugin-secret", "visible-argument"],
    };
    const config: OpenClawConfig = {
      plugins: { entries: { "argv.proof": { config: { workers: { "with.dots": executable } } } } },
    };
    withPluginConfig(snapshot, config, () => {
      const path = 'plugins.entries["argv.proof"].config.workers["with.dots"].args';
      expect(configSet(path, executable.args)).toEqual({
        description: `set config ${path} to ["--token","<redacted>","visible-argument"]\nCurrent command: "/usr/bin/true"`,
      });
      expect(configSet(path, ["--token", "", "synthetic-normalized-secret", "visible"])).toEqual({
        description: `set config ${path} to ["--token","<redacted>","<redacted>","visible"]\nCurrent command: "/usr/bin/true"`,
      });
      const ordinary = 'plugins.entries["argv.proof"].config.ordinary';
      expect(configSet(ordinary, executable)).toEqual({
        description: `set config ${ordinary} to ${JSON.stringify(executable)}`,
      });
    });
  });

  it.each(["codex", "CoDeX"])("reviews complete SecretRefs for %s", (id) => {
    const ref = { source: "env", provider: "default", id: "SYNTHETIC_PLUGIN_TOKEN" } as const;
    const config: OpenClawConfig = {
      plugins: {
        entries: {
          [id]: {
            enabled: false,
            config: { appServer: { authToken: ref, headers: { "0": ref } } },
          },
        },
      },
    };
    pluginMetadata!.run(() => {
      setRuntimeConfigSnapshot(config, config);
      for (const path of [
        `plugins.entries.${id}.config.appServer.authToken`,
        `plugins.entries.${id}.config.appServer.headers["0"]`,
      ]) {
        expect(configSet(path, ref)).toEqual({
          description: `set config ${path} to ${JSON.stringify(ref)}`,
        });
        expect(describeSystemAgentConfigApproval({ kind: "config-set-ref", path, ...ref })).toEqual(
          {
            description: `set config ${path} to ${JSON.stringify(ref)}`,
          },
        );
        expect(configSet(path, "$SYNTHETIC_PLUGIN_TOKEN")).toEqual({
          description: `set config ${path} to "$SYNTHETIC_PLUGIN_TOKEN"`,
        });
        for (const field of ["source", "provider", "id"]) {
          expect(configSet(`${path}.${field}`, "synthetic-replacement")).toEqual({
            unavailable: true,
            retry: "reference",
          });
          expect(
            describeSystemAgentConfigApproval({ kind: "config-unset", path: `${path}.${field}` }),
          ).toEqual({ unavailable: true, retry: "reference" });
        }
      }
      const path = `plugins.entries.${id}.config.appServer`;
      expect(configSet(path, { authToken: ref })).toEqual({
        description: `set config ${path} to ${JSON.stringify({ authToken: ref })}`,
      });
    }, config);
  });

  it("keeps SecretRef approval contracts bound to the selected plugin snapshot", () => {
    const ref = { source: "env", provider: "default", id: "SYNTHETIC_RELOAD_TOKEN" } as const;
    const config: OpenClawConfig = {
      plugins: { entries: { "reload-proof": { enabled: false, config: {} } } },
    };
    const makeSnapshot = (field: string) =>
      createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "reload-proof",
            origin: "config",
            configSchema: {
              type: "object",
              properties: { oldToken: {}, newToken: {} },
            },
            configUiHints: { oldToken: { sensitive: true }, newToken: { sensitive: true } },
            configContracts: { secretInputs: { paths: [{ path: field }] } },
          },
          {
            id: "reload-proof",
            origin: "bundled",
            configSchema: { type: "object", properties: { shadowedToken: {} } },
            configContracts: { secretInputs: { paths: [{ path: "shadowedToken" }] } },
          },
        ],
      });
    const before = makeSnapshot("oldToken");
    const after = makeSnapshot("newToken");
    const check = (snapshot: typeof before, present: string, absent: string) =>
      withPluginConfig(snapshot, config, () => {
        const path = `plugins.entries.reload-proof.config.${present}`;
        expect(configSet(path, ref)).toEqual({
          description: `set config ${path} to ${JSON.stringify(ref)}`,
        });
        expect(configSet(`${path}.id`, "replacement")).toEqual({
          unavailable: true,
          retry: "reference",
        });
        expect(configSet(`plugins.entries.reload-proof.config.${absent}`, ref)).toEqual({
          unavailable: true,
        });
      });
    check(before, "oldToken", "newToken");
    check(after, "newToken", "oldToken");
    check(before, "oldToken", "newToken");
  });

  it("requires a complete string array for the Codex argument-string form", () =>
    pluginMetadata!.run(() => {
      const path = "plugins.entries.codex.config.appServer";
      for (const args of ["--token synthetic-plugin-secret", ["--token", null]]) {
        expect(configSet(`${path}.args`, args)).toEqual({ unavailable: true, retry: "arguments" });
        expect(configSet(path, { command: "/usr/bin/true", args })).toEqual({
          unavailable: true,
          retry: "arguments",
        });
      }
    }));

  it.each([
    ["acpx", "mcpServers.docs"],
    ["acpx", "agents.custom"],
    ["codex", "supervision.endpoints.review"],
  ])("preserves literal empty arguments for %s %s", (id, relativePath) =>
    pluginMetadata!.run(() => {
      const path = `plugins.entries.${id}.config.${relativePath}`;
      expect(
        configSet(path, {
          command: "/usr/bin/true",
          args: ["--token", "", "--allow-writes"],
        }),
      ).toEqual({
        description: `set config ${path} to {"command":"/usr/bin/true","args":["--token","<redacted>","--allow-writes"]}`,
      });
    }),
  );

  it.each(["--token", "  --token  ", "${SYNTHETIC_FLAG:---token}"])(
    "redacts Codex values after blank arguments for %s",
    (flag) =>
      pluginMetadata!.run(() => {
        const path = "plugins.entries.codex.config.appServer.args";
        const args = [flag, "", "  ", "synthetic-normalized-secret", "visible-argument"];
        const review = configSet(path, args);
        expect(review).toHaveProperty("description");
        expect(JSON.stringify(review)).not.toContain("synthetic-normalized-secret");
        expect(JSON.stringify(review)).toContain("visible-argument");
        expect(isSystemAgentSensitiveConfigValueImpl(path, args)).toBe(true);
      }),
  );

  it.each(
    ["workers.*.args", "workers.*.args.*"].flatMap((sensitivePath) =>
      ["positional-proof", "Old-Positional-Proof"].map((id) => [sensitivePath, id]),
    ),
  )("retains owner sensitivity at %s for %s when argv is declared", (sensitivePath, id) => {
    const snapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "positional-proof",
          origin: "config",
          legacyPluginIds: ["old-positional-proof"],
          configSchema: {
            type: "object",
            properties: {
              workers: {
                type: "object",
                additionalProperties: {
                  type: "object",
                  properties: {
                    command: { type: "string" },
                    args: { type: "array", items: { type: "string" } },
                  },
                },
              },
            },
          },
          configUiHints: { [sensitivePath]: { sensitive: true } },
          configContracts: { argvPaths: ["workers.*.args"] },
        },
      ],
    });
    const config: OpenClawConfig = {
      plugins: { entries: { [id]: { enabled: true } } },
    };
    withPluginConfig(snapshot, config, () => {
      const path = `plugins.entries.${id}.config.workers.docs.args`;
      const args = ["synthetic-positional-credential"];
      expect(isSystemAgentSensitiveConfigValueImpl(path, args)).toBe(true);
      expect(configSet(path, args)).toEqual({
        description: `set config ${path} to ["<redacted>"]`,
      });
      expect(
        describeSystemAgentConfigApproval({ kind: "config-unset", path: `${path}[0]` }),
      ).toEqual({ unavailable: true, retry: "arguments" });
      expect(configSet(`${path}[0]`, "synthetic-positional-credential")).toEqual({
        unavailable: true,
        retry: "arguments",
      });
    });
  });

  it("retains owner URL sensitivity on declared argument arrays", () => {
    const config: OpenClawConfig = {
      plugins: { entries: { "url-argv-proof": { enabled: true } } },
    };
    const snapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "url-argv-proof",
          origin: "config",
          configSchema: {
            type: "object",
            properties: {
              command: { type: "string" },
              args: { type: "array", items: { type: "string" } },
            },
          },
          configUiHints: { args: { tags: ["url-secret"] } },
          configContracts: { argvPaths: ["args"] },
        },
      ],
    });
    withPluginConfig(snapshot, config, () => {
      const path = "plugins.entries.url-argv-proof.config";
      const executable = {
        command: "/usr/bin/true",
        args: ["https://user:synthetic@example.test"],
      };
      expect(configSet(path, executable)).toEqual({
        description: `set config ${path} to ${JSON.stringify({ command: executable.command, args: "<redacted>" })}`,
      });
      expect(isSystemAgentSensitiveConfigValueImpl(`${path}.args`, executable.args)).toBe(true);
    });
  });

  it.each([
    "mcp.servers.docs",
    "nodeHost.mcp.servers.docs",
    "security.installPolicy.exec",
    "models.providers.local.localService",
    "tools.media.models[0]",
    "tools.links.models[0]",
  ])("includes the configured executable when replacing or removing %s arguments", (path) => {
    const command = "C:\\tools\\runner\u202e.exe";
    const server = { command, args: ["old-argument"] };
    const config: OpenClawConfig = {
      mcp: { servers: { docs: server } },
      nodeHost: { mcp: { servers: { docs: server } } },
      security: { installPolicy: { exec: { source: "exec", ...server } } },
      models: {
        providers: {
          local: { baseUrl: "http://127.0.0.1:9/v1", models: [], localService: server },
        },
      },
      tools: {
        media: { models: [{ type: "cli", ...server }] },
        links: { models: [server] },
      },
    };
    setRuntimeConfigSnapshot(config, config);
    expect(configSet(`${path}.args`, ["--token", "synthetic-secret", "visible-argument"])).toEqual({
      description: `set config ${path}.args to ["--token","<redacted>","visible-argument"]\nCurrent command: "C:\\\\tools\\\\runner\\u202e.exe"`,
    });
    expect(
      describeSystemAgentConfigApproval({ kind: "config-unset", path: `${path}.args` }),
    ).toEqual({
      description: `remove config ${path}.args\nCurrent command: "C:\\\\tools\\\\runner\\u202e.exe"`,
    });
  });

  it.each([
    "mcp.servers.docs",
    "nodeHost.mcp.servers.docs",
    "security.installPolicy.exec",
    "models.providers.local.localService",
    "tools.media.models[0]",
    "tools.links.models[0]",
  ])("redacts values introduced by adjacent credential flags at %s", (path) => {
    for (const flag of ["--password", "${SYNTHETIC_FLAG:---password}"]) {
      const result = configSet(`${path}.args`, [
        "--token",
        flag,
        "synthetic-adjacent-credential",
        "visible-argument",
      ]);
      expect(result).toHaveProperty("description");
      expect(JSON.stringify(result)).not.toContain("synthetic-adjacent-credential");
      expect(JSON.stringify(result)).toContain("visible-argument");
    }
  });

  it.each(["mcp", "nodeHost.mcp"])(
    "redacts malformed %s argv and leaves validation to the writer",
    (root) => {
      for (const invalid of [null, 1, false, {}, ["nested"]]) {
        const args = ["--token", "synthetic-review-credential", invalid];
        expect(configSet(`${root}.servers.docs.args`, args)).toEqual({
          description: `set config ${root}.servers.docs.args to "<redacted>"`,
        });
        expect(configSet(`${root}.servers.docs`, { command: "/usr/bin/true", args })).toEqual({
          description: `set config ${root}.servers.docs to {"command":"/usr/bin/true","args":"<redacted>"}`,
        });
        expect(configSet(root, { servers: { docs: { command: "/usr/bin/true", args } } })).toEqual({
          description: `set config ${root} to {"servers":{"docs":{"command":"/usr/bin/true","args":"<redacted>"}}}`,
        });
      }
    },
  );

  it.each(["mcp", "nodeHost.mcp"])("declines embedded credentials in %s map keys", (root) => {
    for (const container of ["env", "headers"]) {
      const values = { "Authorization=synthetic-key-secret": "synthetic-key-value" };
      expect(configSet(`${root}.servers.docs.${container}`, values)).toEqual({ unavailable: true });
      expect(
        configSet(`${root}.servers.docs`, { command: "/usr/bin/true", [container]: values }),
      ).toEqual({ unavailable: true });
      expect(
        configSet(root, { servers: { docs: { command: "/usr/bin/true", [container]: values } } }),
      ).toEqual({ unavailable: true });
      expect(
        configSet(`${root}.servers.docs.${container}`, { Authorization: "synthetic-key-value" }),
      ).toEqual({
        description: `set config ${root}.servers.docs.${container} to {"Authorization":"<redacted>"}`,
      });
    }
  });

  it.each(["mcp", "nodeHost.mcp"])("declines pasted HTTP header lines in %s", (root) => {
    const name = "Authorization: Bearer synthetic-header-secret";
    const path = `${root}.servers.docs.headers[${JSON.stringify(name)}]`;
    const headers = { [name]: "synthetic-header-value" };
    expect(configSet(path, "synthetic-header-value")).toEqual({ unavailable: true });
    expect(configSet(`${root}.servers.docs.headers`, headers)).toEqual({ unavailable: true });
    expect(configSet(`${root}.servers.docs`, { command: "/usr/bin/true", headers })).toEqual({
      unavailable: true,
    });
    expect(redactSystemAgentConfigPath(path)).toBe("<redacted path>");
    expect(isSystemAgentSensitiveConfigPathEmbedding(path)).toBe(true);
    expect(configSet(`${root}.servers.docs.headers`, { "X-Trace-Id": "safe-value" })).toEqual({
      description: `set config ${root}.servers.docs.headers to {"X-Trace-Id":"<redacted>"}`,
    });
  });

  it.each(["codex", "CoDeX"])("keeps %s header identities review-safe", (id) =>
    pluginMetadata!.run(() => {
      const root = `plugins.entries.${id}.config.appServer`;
      for (const name of [
        "Authorization: Bearer synthetic-header-secret",
        "Bearer synthetic-header-secret",
        "Authorization\r\nsynthetic-header-secret",
      ]) {
        const headers = { [name]: "synthetic-header-value" };
        expect(
          configSet(`${root}.headers[${JSON.stringify(name)}]`, "synthetic-header-value"),
        ).toEqual({ unavailable: true });
        expect(configSet(`${root}.headers`, headers)).toEqual({ unavailable: true });
        expect(configSet(root, { command: "/usr/bin/true", headers })).toEqual({
          unavailable: true,
        });
      }
      expect(configSet(`${root}.headers`, { "X.Trace-Id": "synthetic-header-value" })).toEqual({
        description: `set config ${root}.headers to {"X.Trace-Id":"<redacted>"}`,
      });
    }),
  );

  it("keeps Gateway edge-auth header identities review-safe", () => {
    for (const name of [
      "Authorization: Bearer synthetic-edge-secret",
      "Authorization=synthetic-edge-secret",
    ]) {
      const path = `gateway.remote.edgeAuth[${JSON.stringify(name)}]`;
      const edgeAuth = { [name]: "synthetic-edge-value" };
      expect(configSet(path, "synthetic-edge-value")).toEqual({ unavailable: true });
      expect(configSet("gateway.remote.edgeAuth", edgeAuth)).toEqual({ unavailable: true });
      expect(configSet("gateway.remote", { edgeAuth })).toEqual({ unavailable: true });
      expect(redactSystemAgentConfigPath(path)).toBe("<redacted path>");
      expect(isSystemAgentSensitiveConfigPathEmbedding(path)).toBe(true);
    }
    for (const name of ["Authorization", "X-Trace-Id"]) {
      const path = `gateway.remote.edgeAuth[${JSON.stringify(name)}]`;
      expect(redactSystemAgentConfigPath(path)).toBe(path);
      expect(isSystemAgentSensitiveConfigPathEmbedding(path)).toBe(false);
      expect(configSet("gateway.remote.edgeAuth", { [name]: "synthetic-edge-value" })).toEqual({
        description: `set config gateway.remote.edgeAuth to ${JSON.stringify({ [name]: "<redacted>" })}`,
      });
    }
  });

  it.each([
    "gateway.remote.edgeAuth",
    "mcp.servers.docs.headers",
    "nodeHost.mcp.servers.docs.headers",
    "mcp.servers.docs.env",
    "nodeHost.mcp.servers.docs.env",
  ])("projects reference-shaped credential maps at %s by their destination", (path) => {
    for (const source of ["env", "store"] as const) {
      const value = { source, provider: "default", id: "SYNTHETIC_HEADER_CREDENTIAL" };
      const projected = { source: "<redacted>", provider: "<redacted>", id: "<redacted>" };
      expect(configSet(path, value)).toEqual({
        description: `set config ${path} to ${JSON.stringify(projected)}`,
      });
    }
  });

  it("preserves reference-valued headers and literal header updates", () => {
    const map = { source: "env", provider: "default", id: "SYNTHETIC_HEADER_CREDENTIAL" };
    const config = { gateway: { remote: { edgeAuth: map } } };
    setRuntimeConfigSnapshot(config, config);
    expect(configSet("gateway.remote.edgeAuth.id", "replacement-credential")).toEqual({
      description: 'set config gateway.remote.edgeAuth.id to "<redacted>"',
    });
    for (const source of ["env", "store"] as const) {
      const value = { source, provider: "default", id: "SYNTHETIC_HEADER_REFERENCE" };
      expect(configSet("gateway.remote.edgeAuth.Authorization", value)).toEqual({
        description: `set config gateway.remote.edgeAuth.Authorization to ${JSON.stringify(value)}`,
      });
    }
  });

  it.each(["env", "headers"])("preserves the SecretRef contract for the %s header", (name) => {
    const path = `gateway.remote.edgeAuth[${JSON.stringify(name)}]`;
    for (const source of ["env", "store"] as const) {
      const value = { source, provider: "default", id: "SYNTHETIC_HEADER_REFERENCE" };
      expect(configSet(path, value)).toEqual({
        description: `set config ${path} to ${JSON.stringify(value)}`,
      });
      expect(configSet("gateway.remote.edgeAuth", { [name]: value })).toEqual({
        description: `set config gateway.remote.edgeAuth to ${JSON.stringify({ [name]: value })}`,
      });
    }
    for (const value of [
      { source: "file", provider: "mounted", id: "/synthetic/header" },
      { source: "exec", provider: "vault", id: "synthetic/header" },
    ] as const) {
      expect(configSet(path, value)).toEqual({ unavailable: true });
      expect(configSet("gateway.remote.edgeAuth", { [name]: value })).toEqual({
        unavailable: true,
      });
      const config = { gateway: { remote: { edgeAuth: { [name]: value } } } };
      setRuntimeConfigSnapshot(config, config);
      for (const [field, replacement] of [
        ["id", "synthetic-replacement"],
        ["source", "env"],
        ["provider", "default"],
      ]) {
        expect(configSet(`${path}.${field}`, replacement)).toEqual({
          unavailable: true,
          retry: "reference",
        });
      }
    }
  });

  it.each([
    "mcp.servers.docs.headers",
    "nodeHost.mcp.servers.docs.headers",
    "gateway.remote.edgeAuth",
  ])("uses the HTTP header-name grammar for %s", (path) => {
    for (const name of [
      "Bearer synthetic-header-secret",
      "Bad Header",
      "Authorization\r\nsynthetic-header-secret",
    ]) {
      expect(configSet(path, { [name]: "synthetic-header-value" })).toEqual({ unavailable: true });
      expect(configSet(`${path}[${JSON.stringify(name)}]`, "synthetic-header-value")).toEqual({
        unavailable: true,
      });
    }
    expect(configSet(path, { "X.Trace-Id": "synthetic-header-value" })).toEqual({
      description: `set config ${path} to {"X.Trace-Id":"<redacted>"}`,
    });
  });

  it("redacts complete install-policy argv and declines incomplete context", () => {
    const path = "security.installPolicy.exec";
    const args = ["--token", "synthetic-policy-secret", "visible-policy-argument"];
    expect(configSet(`${path}.args`, args)).toEqual({
      description: `set config ${path}.args to ["--token","<redacted>","visible-policy-argument"]`,
    });
    expect(configSet(path, { source: "exec", command: "/usr/bin/true", args })).toEqual({
      description: `set config ${path} to {"source":"exec","command":"/usr/bin/true","args":["--token","<redacted>","visible-policy-argument"]}`,
    });
    for (const value of ["visible-looking-value", "--token=synthetic-policy-secret"]) {
      expect(configSet(`${path}.args[1]`, value)).toEqual({
        unavailable: true,
        retry: "arguments",
      });
      expect(isSystemAgentSensitiveConfigValueImpl(`${path}.args[1]`, value)).toBe(true);
    }
    expect(configSet(`${path}.args`, ["--token", "synthetic-policy-secret", null])).toEqual({
      description: `set config ${path}.args to "<redacted>"`,
    });
  });

  it.each([
    "mcp.servers.docs.args",
    "nodeHost.mcp.servers.docs.args",
    "security.installPolicy.exec.args",
  ])("treats malformed contextual argv at %s as sensitive", (path) => {
    for (const value of [
      "--token=synthetic-scalar-secret",
      null,
      false,
      1,
      {},
      ["--token", "synthetic-scalar-secret", null],
    ]) {
      expect(isSystemAgentSensitiveConfigValueImpl(path, value)).toBe(true);
      expect(configSet(path, value)).toEqual({ description: `set config ${path} to "<redacted>"` });
    }
    expect(isSystemAgentSensitiveConfigValueImpl(path, ["--verbose"])).toBe(false);
  });

  it.each(["mcp.servers.docs", "nodeHost.mcp.servers.docs", "security.installPolicy.exec"])(
    "validates %s argv before whole-reference projection",
    (root) => {
      for (const source of ["env", "store"] as const) {
        const ref = { source, provider: "default", id: "OCF_663_SYNTHETIC_ARGV_REF" };
        expect(
          describeSystemAgentConfigApproval({
            kind: "config-set-ref",
            path: `${root}.args`,
            source,
            id: ref.id,
          }),
        ).toEqual({ description: `set config ${root}.args to "<redacted>"` });
        expect(configSet(`${root}.args`, ref)).toEqual({
          description: `set config ${root}.args to "<redacted>"`,
        });
        expect(configSet(root, { args: ref })).toEqual({
          description: `set config ${root} to {"args":"<redacted>"}`,
        });
      }
      expect(configSet(`${root}.args`, "${OCF_663_SYNTHETIC_ARGV_REF}")).toEqual({
        description: `set config ${root}.args to "<redacted>"`,
      });
      expect(configSet(root, { args: "${OCF_663_SYNTHETIC_ARGV_REF}" })).toEqual({
        description: `set config ${root} to {"args":"<redacted>"}`,
      });
    },
  );

  it("uses the same embedding decision for direct and nested credential keys", () => {
    const key = "token=synthetic-path-credential";
    const value = { [key]: "visible-value" };
    expect(
      isSystemAgentSensitiveConfigPathEmbeddingImpl(`gateway.auth[${JSON.stringify(key)}]`),
    ).toBe(true);
    expect(configSet("gateway.auth", value)).toEqual({ unavailable: true });
    expect(configSet("gateway", { auth: value })).toEqual({ unavailable: true });
    expect(isSystemAgentSensitiveConfigValueImpl("gateway.auth", value)).toBe(true);
    expect(isSystemAgentSensitiveConfigValueImpl("gateway", { auth: value })).toBe(true);
  });

  it("preserves schema-valid dynamic names in direct and nested writes", () => {
    const controls: Array<[string, string, unknown]> = [
      ["broadcast", "token=prod", ["telegram"]],
      ["session.identityLinks", "token=prod", ["telegram:123"]],
      ["channels.modelByChannel", "token=prod", { chat: "openai/gpt-5.5" }],
    ];
    for (const [parent, key, value] of controls) {
      expect(
        isSystemAgentSensitiveConfigPathEmbeddingImpl(`${parent}[${JSON.stringify(key)}]`),
      ).toBe(false);
      expect(configSet(parent, { [key]: value })).toEqual({
        description: expect.stringContaining(key),
      });
    }
  });

  it("uses the shared path-redaction decision for rich target and descendant evidence", () => {
    const key = "syntheticopaquecredential";
    const path = `gateway.auth.token[${JSON.stringify(key)}]`;
    expect(redactSystemAgentConfigPathImpl(path)).toBe("<redacted path>");
    expect(configSet(path, "visible-value")).toEqual({ unavailable: true });
    expect(configSet("gateway.auth", { token: { [key]: "visible-value" } })).toEqual({
      unavailable: true,
    });
    expect(configSet("gateway", { auth: { token: { [key]: "visible-value" } } })).toEqual({
      unavailable: true,
    });
  });

  it("retains exact declared provider and model fields", () => {
    const model = { id: "synthetic-model", name: "Synthetic model", maxTokens: 1234 };
    const provider = { baseUrl: "https://example.invalid/v1", maxTokens: 4321, models: [model] };
    for (const [path, value] of [
      ["models.providers.synthetic", provider],
      ["models.providers.synthetic.models[0]", model],
      ["models.providers.synthetic.maxTokens", 4321],
      ["models.providers.synthetic.models[0].maxTokens", 1234],
    ] as const) {
      expect(isSystemAgentSensitiveConfigPathEmbeddingImpl(path)).toBe(false);
      expect(configSet(path, value)).toEqual({
        description: `set config ${path} to ${JSON.stringify(value)}`,
      });
    }
  });

  it("retains sensitive typed environment names while canonicalizing owner names", () => {
    const secret = "synthetic-inline-env-credential";
    const env = { API_KEY: secret, SAFE_LABEL: "visible-label" };
    const projected = { API_KEY: "<redacted>", SAFE_LABEL: "visible-label" };
    const controls: Array<[string, unknown, unknown]> = [
      ["skills.entries.weather.env.API_KEY", secret, "<redacted>"],
      ["skills.entries.weather.env", env, projected],
      ["skills.entries.weather", { enabled: false, env }, { enabled: false, env: projected }],
    ];
    for (const [path, value, expected] of controls) {
      expect(isSystemAgentSensitiveConfigValueImpl(path, value)).toBe(true);
      expect(configSet(path, value)).toEqual({
        description: `set config ${path} to ${JSON.stringify(expected)}`,
      });
    }
    expect(
      isSystemAgentSensitiveConfigValueImpl(
        "skills.entries.weather.env.SAFE_LABEL",
        "visible-label",
      ),
    ).toBe(false);
  });

  it.each(["mcp", "nodeHost.mcp"])(
    "declines pasted colon assignments in %s environment keys",
    (root) => {
      for (const name of ["API_KEY: synthetic-colon-env-secret"]) {
        const env = { [name]: "visible-label" };
        const controls: Array<[string, unknown]> = [
          [`${root}.servers.docs.env[${JSON.stringify(name)}]`, "visible-label"],
          [`${root}.servers.docs.env`, env],
          [`${root}.servers.docs`, { enabled: false, command: "/usr/bin/true", env }],
        ];
        for (const [path, value] of controls) {
          expect(configSet(path, value)).toEqual({ unavailable: true });
          expect(isSystemAgentSensitiveConfigValueImpl(path, value)).toBe(true);
        }
      }
    },
  );

  it.each([
    "models.providers.synthetic.baseUrl",
    "mcp.servers.docs.url",
    "nodeHost.mcp.servers.docs.url",
  ])("keeps malformed URL values at %s out of shared text", (path) => {
    const url = "https://user:synthetic-url-value-secret@example.test/v1";
    for (const value of [[url], { endpoint: url }]) {
      expect(isSystemAgentSensitiveConfigValueImpl(path, value)).toBe(true);
      expect(configSet(path, value)).toEqual({ description: `set config ${path} to "<redacted>"` });
    }
    expect(isSystemAgentSensitiveConfigValueImpl(path, url)).toBe(true);
    expect(JSON.stringify(configSet(path, url))).not.toContain("synthetic-url-value-secret");
    const safe = "https://example.test/visible-route";
    expect(isSystemAgentSensitiveConfigValueImpl(path, safe)).toBe(false);
    expect(configSet(path, safe)).toEqual({
      description: `set config ${path} to ${JSON.stringify(safe)}`,
    });
  });

  it.each(["mcp", "nodeHost.mcp"])(
    "declines pasted whitespace credentials in %s environment keys",
    (root) => {
      for (const separator of [" ", "\t"]) {
        const name = `API_KEY${separator}synthetic-whitespace-env-secret`;
        const env = { [name]: "visible-label" };
        const controls: Array<[string, unknown]> = [
          [`${root}.servers.docs.env[${JSON.stringify(name)}]`, "visible-label"],
          [`${root}.servers.docs.env`, env],
          [`${root}.servers.docs`, { enabled: false, command: "/usr/bin/true", env }],
        ];
        for (const [path, value] of controls) {
          expect(configSet(path, value)).toEqual({ unavailable: true });
        }
      }
    },
  );

  it.each(["mcp.servers.docs", "nodeHost.mcp.servers.docs", "security.installPolicy.exec"])(
    "requires complete argv context for removals under %s",
    (root) => {
      expect(
        describeSystemAgentConfigApproval({ kind: "config-unset", path: `${root}.args[0]` }),
      ).toEqual({ unavailable: true, retry: "arguments" });
      expect(
        describeSystemAgentConfigApproval({ kind: "config-unset", path: `${root}.args` }),
      ).toEqual({ description: `remove config ${root}.args` });
      expect(
        describeSystemAgentConfigApproval({ kind: "config-unset", path: `${root}.env.SAFE_LABEL` }),
      ).toEqual({ description: `remove config ${root}.env.SAFE_LABEL` });
    },
  );

  it.each(["mcp.servers.docs", "nodeHost.mcp.servers.docs", "security.installPolicy.exec"])(
    "declines unparsed structured text at %s",
    (path) => {
      const secret = "synthetic-structured-value-secret";
      for (const raw of [
        `{args:["--token",${JSON.stringify(secret)}]`,
        `[{env:{API_KEY:${JSON.stringify(secret)}}}`,
      ]) {
        expect(describeSystemAgentConfigApproval({ kind: "config-set", path, value: raw })).toEqual(
          { description: `set config ${path} to "<redacted>"` },
        );
        expect(isSystemAgentSensitiveConfigValueImpl(path, raw)).toBe(true);
      }
      for (const ordinaryPath of ["messages.responsePrefix", "messages.usageTemplate"]) {
        expect(configSet(ordinaryPath, "{ordinary plain string")).toEqual({
          description: `set config ${ordinaryPath} to "{ordinary plain string"`,
        });
        expect(isSystemAgentSensitiveConfigValueImpl(ordinaryPath, "{ordinary plain string")).toBe(
          false,
        );
      }
    },
  );

  it.each(["mcp.servers.docs", "nodeHost.mcp.servers.docs", "security.installPolicy.exec"])(
    "declines wrong container shapes under %s",
    (path) => {
      const secret = "synthetic-structured-value-secret";
      const server = {
        ...(path.startsWith("security.") ? { source: "exec" } : { enabled: false }),
        command: "/usr/bin/true",
        args: ["--token", secret],
      };
      const parent = path.slice(0, path.lastIndexOf("."));
      const field = path.slice(path.lastIndexOf(".") + 1);
      const controls: Array<[string, unknown]> = [
        [path, [server]],
        [parent, { [field]: [server] }],
      ];
      for (const [target, value] of controls) {
        expect(configSet(target, value)).toHaveProperty("description");
        expect(JSON.stringify(configSet(target, value))).not.toContain(secret);
        expect(isSystemAgentSensitiveConfigValueImpl(target, value)).toBe(true);
      }
      expect(configSet(path, server)).toHaveProperty(
        "description",
        expect.stringContaining("<redacted>"),
      );
    },
  );

  it("requires a visible exact target before delegated config removal", () => {
    for (const path of ["secrets.providers.vault", 'gateway.auth.token["opaque-read-identity"]']) {
      expect(describeSystemAgentConfigApproval({ kind: "config-unset", path })).toEqual({
        unavailable: true,
      });
    }
    expect(
      describeSystemAgentConfigApproval({
        kind: "config-unset",
        path: "mcp.servers.docs.env.SAFE_LABEL",
      }),
    ).toEqual({ description: "remove config mcp.servers.docs.env.SAFE_LABEL" });
    expect(
      describeSystemAgentConfigApproval({ kind: "config-unset", path: "gateway.port" }),
    ).toEqual({ description: "remove config gateway.port" });
  });

  it("shows safe reference identity without resolving it", () => {
    for (const source of ["env", "store"] as const) {
      const ref = { source, provider: "default", id: "SYNTHETIC_API_KEY" };
      expect(
        describeSystemAgentConfigApproval({
          kind: "config-set-ref",
          path: "models.providers.openai.apiKey",
          ...ref,
        }),
      ).toEqual({
        description: `set config models.providers.openai.apiKey to ${JSON.stringify(ref)}`,
      });
      expect(configSet("models.providers.openai.apiKey", ref)).toEqual({
        description: `set config models.providers.openai.apiKey to ${JSON.stringify(ref)}`,
      });
    }
    expect(configSet("models.providers.openai.apiKey", "${SYNTHETIC_API_KEY}")).toEqual({
      description: 'set config models.providers.openai.apiKey to "${SYNTHETIC_API_KEY}"',
    });
    const legacy = { source: "env", id: "SYNTHETIC_API_KEY" };
    expect(configSet("models.providers.openai.apiKey", legacy)).toEqual({
      description: `set config models.providers.openai.apiKey to ${JSON.stringify(legacy)}`,
    });
    expect(configSet("models.providers.openai.apiKey", "synthetic-plaintext-secret")).toEqual({
      description: 'set config models.providers.openai.apiKey to "<redacted>"',
    });
  });

  it("shows all active environment selectors while hiding sensitive template text", () => {
    const cases = [
      ["prefix-${SYNTHETIC_A}", "${SYNTHETIC_A}"],
      ["prefix-${SYNTHETIC_B}", "${SYNTHETIC_B}"],
      ["${SYNTHETIC_A:-synthetic-fallback}", "${SYNTHETIC_A:-<redacted>}"],
      [
        "prefix-${_SYNTHETIC_A}/${SYNTHETIC_B:-synthetic-fallback}-$${ESCAPED}",
        "${_SYNTHETIC_A}, ${SYNTHETIC_B:-<redacted>}",
      ],
      ["${OUTER:-${INNER}}", "${INNER}"],
    ] as const;
    for (const [value, references] of cases) {
      expect(configSet("models.providers.openai.apiKey", value)).toEqual({
        description: `set config models.providers.openai.apiKey to ${JSON.stringify(`<redacted; environment references: ${references}>`)}`,
      });
    }
    expect(configSet("models.providers.openai.apiKey", "$${ESCAPED:-synthetic-fallback}")).toEqual({
      description: 'set config models.providers.openai.apiKey to "<redacted>"',
    });
  });

  it("keeps literal dollar-prefixed credentials hidden outside SecretInput destinations", () => {
    const literal = "$EXAMPLE_PASSWORD";
    expect(configSet("mcp.servers.docs.args", ["--password", literal])).toEqual({
      description: 'set config mcp.servers.docs.args to ["--password","<redacted>"]',
    });
    expect(configSet("mcp.servers.docs.headers.Authorization", literal)).toEqual({
      description: 'set config mcp.servers.docs.headers.Authorization to "<redacted>"',
    });
    expect(configSet("gateway.auth.token", literal)).toEqual({
      description: `set config gateway.auth.token to ${JSON.stringify(literal)}`,
    });
    expect(configSet("gateway.auth.token", ` ${literal} `)).toEqual({
      description: `set config gateway.auth.token to ${JSON.stringify(` ${literal} `)}`,
    });
    expect(configSet("mcp.servers.docs.headers.Authorization", "${EXAMPLE_PASSWORD}")).toEqual({
      description: 'set config mcp.servers.docs.headers.Authorization to "${EXAMPLE_PASSWORD}"',
    });
  });

  it.each([
    "mcp.servers.docs.args",
    "nodeHost.mcp.servers.docs.args",
    "security.installPolicy.exec.args",
  ])("hides credentials after template-dependent flags at %s", (path) => {
    for (const flag of ["${FLAG}", "${FLAG:---token}", "${FLAG:-inline=value}", "--${FLAG}"]) {
      const args = [flag, "synthetic-argv-secret", "visible-argument"];
      const review = configSet(path, args);
      expect(isSystemAgentSensitiveConfigValueImpl(path, args)).toBe(true);
      expect(review).toHaveProperty("description", expect.stringContaining("FLAG"));
      expect(review).toHaveProperty("description", expect.stringContaining("visible-argument"));
      expect(JSON.stringify(review)).not.toContain("synthetic-argv-secret");
      expect(JSON.stringify(review)).not.toContain("literal-secret");
    }
    for (const flag of ["-${FLAG}=literal-secret", "--${FLAG:-password}=literal-secret"]) {
      const review = configSet(path, [flag, "--verbose"]);
      expect(review).toHaveProperty("description", expect.stringContaining("--verbose"));
      expect(JSON.stringify(review)).not.toContain("literal-secret");
    }
    const consecutive = ["${ORDINARY}", "${FLAG}", "synthetic-argv-secret", "visible-argument"];
    expect(isSystemAgentSensitiveConfigValueImpl(path, consecutive)).toBe(true);
    expect(configSet(path, consecutive)).toHaveProperty(
      "description",
      expect.stringContaining("visible-argument"),
    );
    expect(JSON.stringify(configSet(path, consecutive))).not.toContain("synthetic-argv-secret");
    const ordinary = ["--path=${DIRECTORY}", "visible-argument"];
    expect(configSet(path, ordinary)).toEqual({
      description: `set config ${path} to ${JSON.stringify(ordinary)}`,
    });
    expect(isSystemAgentSensitiveConfigValueImpl(path, ordinary)).toBe(false);
  });

  it.each(["mcp", "nodeHost.mcp"])(
    "retains environment selectors in redacted %s argv and URLs",
    (root) => {
      const argv = configSet(`${root}.servers.docs.args`, [
        "--token",
        "prefix-${SYNTHETIC_A:-synthetic-fallback}",
        "--password=${SYNTHETIC_B}",
      ]);
      const url = configSet(
        `${root}.servers.docs.url`,
        "https://example.test/v1?token=${SYNTHETIC_A:-synthetic-fallback}",
      );
      for (const review of [argv, url]) {
        expect(review).toHaveProperty("description");
        expect(JSON.stringify(review)).toContain("${SYNTHETIC_A:-<redacted>}");
        expect(JSON.stringify(review)).not.toContain("synthetic-fallback");
      }
      expect(JSON.stringify(argv)).toContain("SYNTHETIC_B");
      expect(JSON.stringify(argv)).toContain("--password=");
      expect(JSON.stringify(url)).toContain("example.test");
    },
  );

  it.each([
    "gateway.auth.token",
    "gateway.remote.token",
    "gateway.auth.password",
    "gateway.remote.password",
    "cron.webhookToken",
    "tools.media.models[0].request.auth.token",
    "tools.media.models.0.request.auth.token",
    "models.providers.0.apiKey",
    'models.providers["0"].apiKey',
  ])("requires a complete reference at %s", (path) => {
    for (const field of ["id", "source", "provider"]) {
      expect(configSet(`${path}.${field}`, "synthetic")).toEqual({
        unavailable: true,
        retry: "reference",
      });
      expect(
        describeSystemAgentConfigApproval({ kind: "config-unset", path: `${path}.${field}` }),
      ).toEqual({
        unavailable: true,
        retry: "reference",
      });
    }
    for (const source of ["env", "store"] as const) {
      const ref = { source, provider: "default", id: "SYNTHETIC_TOKEN" };
      expect(configSet(path, ref)).toEqual({
        description: `set config ${path} to ${JSON.stringify(ref)}`,
      });
    }
  });

  it("preserves array and record identity when projecting nested references", () => {
    const ref = { source: "env", provider: "default", id: "SYNTHETIC_NESTED_TOKEN" };
    const models = [{ request: { auth: { mode: "authorization-bearer", token: ref } } }];
    expect(configSet("tools.media.models", models)).toEqual({
      description: `set config tools.media.models to ${JSON.stringify(models)}`,
    });
    expect(configSet("tools.media.models", { "0": models[0] })).toEqual({
      description: 'set config tools.media.models to "<redacted>"',
    });
  });

  it("uses existing container identity for alternate numeric path spellings", () => {
    const ref = { source: "env", provider: "default", id: "SYNTHETIC_EXISTING_TOKEN" } as const;
    const config: OpenClawConfig = {
      tools: {
        media: { models: [{ request: { auth: { mode: "authorization-bearer", token: ref } } }] },
      },
      models: { providers: { "0": { apiKey: ref, baseUrl: "https://example.test", models: [] } } },
    };
    setRuntimeConfigSnapshot(config, config);
    for (const path of [
      'tools.media.models["0"].request.auth.token',
      "models.providers[0].apiKey",
    ]) {
      expect(configSet(`${path}.id`, "SYNTHETIC_REPLACEMENT")).toEqual({
        unavailable: true,
        retry: "reference",
      });
      expect(
        describeSystemAgentConfigApproval({ kind: "config-unset", path: `${path}.id` }),
      ).toEqual({
        unavailable: true,
        retry: "reference",
      });
      expect(configSet(path, ref)).toEqual({
        description: `set config ${path} to ${JSON.stringify(ref)}`,
      });
    }
  });

  it("preserves ordinary source and identity fields", () => {
    expect(configSet("models.providers.openai.models[0].id", "safe-model-id")).toEqual({
      description: 'set config models.providers.openai.models[0].id to "safe-model-id"',
    });
    expect(configSet("gateway.mode", "local")).toEqual({
      description: 'set config gateway.mode to "local"',
    });
  });

  it("does not mistake a custom reference-shaped object for a rejected SecretRef", () => {
    const snapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "reference-shape-proof",
          origin: "config",
          configSchema: {
            type: "object",
            properties: {
              credential: {
                anyOf: [
                  { type: "string" },
                  {
                    type: "object",
                    properties: {
                      source: { type: "string" },
                      provider: { type: "string" },
                      id: { type: "string" },
                    },
                  },
                ],
              },
            },
          },
          configUiHints: { credential: { sensitive: true } },
          configContracts: { secretInputs: { paths: [{ path: "credential" }] } },
          channels: ["proofchat"],
          channelConfigs: {
            proofchat: {
              schema: {
                type: "object",
                properties: {
                  payload: {
                    type: "object",
                    properties: {
                      source: { type: "string" },
                      provider: { type: "string" },
                      id: { type: "string" },
                      command: { type: "string" },
                    },
                  },
                  ordinary: {
                    type: "object",
                    properties: {
                      source: { type: "string" },
                      provider: { type: "string" },
                      id: { type: "string" },
                    },
                  },
                  headers: {
                    type: "object",
                    additionalProperties: { type: "string" },
                  },
                  env: {
                    type: "object",
                    additionalProperties: { type: "string" },
                  },
                },
              },
              uiHints: { payload: { sensitive: true }, "ordinary.id": { sensitive: true } },
            },
          },
        },
      ],
    });
    const config: OpenClawConfig = {
      plugins: { entries: { "reference-shape-proof": { enabled: true } } },
      channels: {
        proofchat: {
          ordinary: { source: "env", provider: "default", id: "SYNTHETIC_CREDENTIAL" },
        },
      },
    };
    withPluginConfig(snapshot, config, () => {
      expect(
        resolveSystemAgentConfigSchema().uiHints["channels.proofchat.ordinary.id"]?.sensitive,
      ).toBe(true);
      expect(
        configSet("channels.proofchat.payload", {
          source: "env",
          id: "SYNTHETIC_TOKEN",
          command: "/usr/bin/true",
        }),
      ).toEqual({ unavailable: true });
      expect(
        configSet("channels.proofchat.payload", {
          source: "env",
          provider: "default",
          id: "SYNTHETIC_CONFIDENTIAL_ID",
        }),
      ).toEqual({ unavailable: true });
      expect(
        configSet("channels.proofchat.ordinary", {
          source: "env",
          provider: "default",
          id: "SYNTHETIC_CREDENTIAL",
        }),
      ).toEqual({
        description:
          'set config channels.proofchat.ordinary to {"source":"env","provider":"default","id":"<redacted>"}',
      });
      expect(
        describeSystemAgentConfigApproval({
          kind: "config-unset",
          path: "channels.proofchat.ordinary.id",
        }),
      ).toEqual({ description: "remove config channels.proofchat.ordinary.id" });
      const credentialPath = "plugins.entries.reference-shape-proof.config.credential";
      const registeredRef = { source: "env", provider: "default", id: "SYNTHETIC_REFERENCE" };
      expect(configSet(credentialPath, registeredRef)).toEqual({
        description: `set config ${credentialPath} to ${JSON.stringify(registeredRef)}`,
      });
      expect(
        describeSystemAgentConfigApproval({ kind: "config-unset", path: `${credentialPath}.id` }),
      ).toEqual({ unavailable: true, retry: "reference" });
      const headingPath = 'channels.proofchat.headers["section/title"]';
      expect(isSystemAgentSensitiveConfigPathEmbeddingImpl(headingPath)).toBe(false);
      expect(configSet(headingPath, "Visible title")).toEqual({
        description: `set config ${headingPath} to "Visible title"`,
      });
      expect(configSet("channels.proofchat.headers", { "section/title": "Visible title" })).toEqual(
        {
          description: 'set config channels.proofchat.headers to {"section/title":"Visible title"}',
        },
      );
      const roomPath = 'channels.proofchat.env["Room One"]';
      expect(isSystemAgentSensitiveConfigPathEmbeddingImpl(roomPath)).toBe(false);
      expect(configSet(roomPath, "occupied")).toEqual({
        description: `set config ${roomPath} to "occupied"`,
      });
      expect(configSet("channels.proofchat.env", { "Room One": "occupied" })).toEqual({
        description: 'set config channels.proofchat.env to {"Room One":"occupied"}',
      });
      for (const path of [
        'channels.proofchat.headers["section=title"]',
        'channels.proofchat.env["Room=One"]',
      ]) {
        expect(isSystemAgentSensitiveConfigPathEmbeddingImpl(path)).toBe(false);
        expect(configSet(path, "visible-value")).toEqual({
          description: `set config ${path} to "visible-value"`,
        });
      }
    });
  });

  it.each([
    { source: "exec" as const, provider: "vault", id: "123:synthetic-credential" },
    { source: "file" as const, provider: "mounted", id: "/synthetic/credential" },
  ])("requires privileged inspection of $source identity", (ref) => {
    expect(configSet("models.providers.openai.apiKey", ref)).toEqual({ unavailable: true });
    expect(configSet("models.providers.openai", { apiKey: ref })).toEqual({ unavailable: true });
    const invalid = { description: 'set config messages.responsePrefix to "<redacted>"' };
    expect(configSet("messages.responsePrefix", ref)).toEqual(invalid);
    expect(isSystemAgentSensitiveConfigValueImpl("messages.responsePrefix", ref)).toBe(true);
    expect(isSystemAgentSensitiveConfigValueImpl("messages", { responsePrefix: ref })).toBe(true);
    const legacy = { source: ref.source, id: ref.id };
    expect(configSet("messages.responsePrefix", legacy)).toEqual(invalid);
    expect(isSystemAgentSensitiveConfigValueImpl("messages.responsePrefix", legacy)).toBe(true);
    expect(configSet("messages.responsePrefix", { ...legacy, extra: "synthetic" })).toEqual(
      invalid,
    );
    expect(
      describeSystemAgentConfigApproval({
        kind: "config-set-ref",
        path: "models.providers.openai.apiKey",
        ...ref,
      }),
    ).toEqual({ unavailable: true });
  });

  it("describes new store entries without inventing their final identity", () => {
    expect(
      describeSystemAgentConfigApproval({
        kind: "config-set-ref",
        path: "models.providers.openai.apiKey",
        source: "store",
        id: "SYNTHETIC_API_KEY",
        secret: "synthetic-plaintext-secret",
      }),
    ).toEqual({
      description:
        'save the provided secret as a new entry based on "SYNTHETIC_API_KEY" using the existing or default store provider, then set config models.providers.openai.apiKey to the new SecretRef',
    });
  });
});

const isSystemAgentSensitiveConfigPathEmbedding: typeof isSystemAgentSensitiveConfigPathEmbeddingImpl =
  (...args) => pluginMetadata!.run(() => isSystemAgentSensitiveConfigPathEmbeddingImpl(...args));

const isSystemAgentSensitiveConfigValue: typeof isSystemAgentSensitiveConfigValueImpl = (...args) =>
  pluginMetadata!.run(() => isSystemAgentSensitiveConfigValueImpl(...args));

const redactSystemAgentConfigPath: typeof redactSystemAgentConfigPathImpl = (...args) =>
  pluginMetadata!.run(() => redactSystemAgentConfigPathImpl(...args));

const redactSystemAgentConfig: typeof redactSystemAgentConfigImpl = (...args) =>
  pluginMetadata!.run(() => redactSystemAgentConfigImpl(...args));

beforeEach(() => {
  const config = {};
  setRuntimeConfigSnapshot(config, config);
  pluginMetadata = createSystemAgentPluginMetadataTestSnapshot(config);
});

afterEach(() => {
  pluginMetadata = undefined;
  clearRuntimeConfigSnapshot();
});

describe("isSystemAgentSensitiveConfigValue", () => {
  it("skips unrelated literal roots but parses ambiguous and matching hints", () => {
    pluginMetadata!.run(() => {
      const { uiHints } = resolveSystemAgentConfigSchema();
      const extra = {
        "unrelatedSection.field": { sensitive: true },
        '["gateway"].syntheticA': { sensitive: true },
        "*.syntheticB": { sensitive: true },
        "gate\\way.syntheticC": { sensitive: true },
        "gateway.syntheticD": { sensitive: true },
      };
      Object.assign(uiHints, extra);
      const parse = vi.spyOn(configPaths, "parseConfigSetPath");
      try {
        expect(isSystemAgentSensitiveConfigValueImpl("gateway.port", 4242)).toBe(false);
        expect(isSystemAgentSensitiveConfigValueImpl("gateway.auth.token", "synthetic")).toBe(true);
        for (const field of ["syntheticA", "syntheticB", "syntheticC", "syntheticD"]) {
          expect(isSystemAgentSensitiveConfigValueImpl("gateway." + field, "synthetic")).toBe(true);
        }
        expect(parse).not.toHaveBeenCalledWith("unrelatedSection.field");
        expect(parse).toHaveBeenCalledWith('["gateway"].syntheticA');
      } finally {
        parse.mockRestore();
        for (const key of Object.keys(extra)) {
          delete uiHints[key];
        }
      }
    });
  });

  it.each([
    ["https://example.test/v1", false],
    ["https://user:synthetic@example.test/v1", true],
    ["https://example.test/v1?token=synthetic", true],
  ])("classifies URL value %s without exposing appended path data", (value, sensitive) => {
    const path = "models.providers.synthetic.baseUrl";
    expect(isSystemAgentSensitiveConfigValue(path, value)).toBe(sensitive);
    expect(redactSystemAgentConfigPath(`${path}.appended`)).toBe("<redacted path>");
  });

  it("detects sensitive descendants in structured parent writes", () => {
    expect(
      isSystemAgentSensitiveConfigValue(
        "channels.synology-chat",
        '{ accounts: { work: { webhookUrl: "https://gateway.invalid/webhook?token=synthetic" } } }',
      ),
    ).toBe(true);
  });

  it("keeps structured parent writes visible when no descendant is sensitive", () => {
    expect(
      isSystemAgentSensitiveConfigValue(
        "channels.synology-chat",
        '{ enabled: true, webhookPath: "/synology" }',
      ),
    ).toBe(false);
  });

  it("preserves escaped path segments while matching wildcard descendant hints", () => {
    expect(
      isSystemAgentSensitiveConfigValue(
        'channels.synology-chat.accounts["prod.guild"]',
        '{ webhookUrl: "https://gateway.invalid/webhook?token=synthetic" }',
      ),
    ).toBe(true);
  });

  it("fails closed when a dynamic config owner has no current metadata", () => {
    expect(
      isSystemAgentSensitiveConfigValue("plugins.entries.missing.config.opaque", "plugin-secret"),
    ).toBe(true);
    expect(isSystemAgentSensitiveConfigValue("channels.missing.opaque", "channel-secret")).toBe(
      true,
    );
    expect(
      isSystemAgentSensitiveConfigValue('channels["defaults.foo"].opaque', "channel-secret"),
    ).toBe(true);
    expect(
      isSystemAgentSensitiveConfigValue('channels["modelByChannel.evil"].opaque', "channel-secret"),
    ).toBe(true);
  });

  it.each([
    ["channels.defaults.groupPolicy", '"open"'],
    ["channels.modelByChannel.telegram.chat", '"openai/gpt-5.5"'],
    ['channels.modelByChannel["token=prod"].chat', '"openai/gpt-5.5"'],
  ])("keeps kernel-owned channel config %s visible", (path, value) => {
    expect(isSystemAgentSensitiveConfigValue(path, value)).toBe(false);
  });
});

describe("isSystemAgentSensitiveConfigPathEmbedding", () => {
  it("detects sensitive data appended to a plugin-owned hint", () => {
    expect(
      isSystemAgentSensitiveConfigPathEmbedding(
        "plugins.entries.codex.config.appServer.headersabcDEF123",
      ),
    ).toBe(true);
  });

  it.each([
    "plugins.entries.codex.config.appServer.headers.Authorization",
    'session.identityLinks["token=prod"]',
    'channels.telegram.groups["prod.guild"].topics["token=prod"].groupPolicy',
    'channels.buzz.groups["00000000-0000-4000-8000-000000000000"].enabled',
    'hooks.entries.work["token=prod"]',
    String.raw`hooks.entries.work.token\=prod`,
    'talk.providers.openai["token=prod"]',
    "hooks.mappings[0].agentId",
    "env.vars.EXAMPLE_NAME",
    "env.vars.EXAMPLE_API_KEY",
  ])("preserves schema-valid dynamic path %s", (path) => {
    expect(isSystemAgentSensitiveConfigPathEmbedding(path)).toBe(false);
  });

  it.each([
    'env.vars["EXAMPLE_NAME=secret"]',
    "env.vars[EXAMPLE_NAME=ACTUAL_SECRET_VALUE]",
    'plugins.entries.codex.config.appServer.headers["Authorization=Bearer-abc"]',
    "plugins.entries.codex.config.appServer.headers.Authorization=Bearer-abc",
  ])("rejects assignment embedded in a sensitive record key %s", (path) => {
    expect(isSystemAgentSensitiveConfigPathEmbedding(path)).toBe(true);
  });

  it.each([
    "channels.missing.opaque.abcDEF123",
    "plugins.entries.missing.config.opaque.abcDEF123",
    "plugins.entries.codex.config.opaque=abcDEF123",
    'channels.synology-chat["webhookUrl=abcDEF123"]',
    'plugins.entries.codex.config.appServer.headers["Authorization=Bearer-abc"]',
    'hooks.mappings["token=abcDEF123"].agentId',
    'channels.buzz.groups["gateway.auth.token=ACTUAL_GATEWAY_TOKEN"].enabled',
  ])("redacts unknown-owner or secret-bearing path %s", (path) => {
    expect(redactSystemAgentConfigPath(path)).toBe("<redacted path>");
  });

  it.each([
    'channels.synology-chat.accounts["prod=us"].enabled',
    "plugins.entries.codex.config.appServer.headers.AuthorizationabcDEF123",
    'plugins.entries.codex.config.appServer.headers["X-Test"]',
    'channels.synology-chat.accounts["token=prod"].enabled',
    'broadcast["token=prod"]',
    'session.identityLinks["token=prod"]',
    'channels.modelByChannel["token=prod"].chat',
    'channels.telegram.groups["prod.guild"].topics["token=prod"].groupPolicy',
    "env.vars.EXAMPLE_NAME",
  ])("preserves schema-valid path %s", (path) => {
    expect(redactSystemAgentConfigPath(path)).toBe(path);
  });
});

describe("redactSystemAgentConfig", () => {
  it.each(["plus", "core"])(
    "redacts retained owner credentials with %s selected first",
    (first) => {
      const snapshot = createPluginMetadataSnapshotFixture({
        plugins: ["core", "plus"].map((id) => ({
          id,
          origin: "config",
          channels: ["proofchat"],
          channelConfigs: {
            proofchat: {
              ...(id === "plus" ? { preferOver: ["core"] } : {}),
              label: id,
              schema: {
                type: "object",
                properties: { core: { type: "string" }, plus: { type: "string" } },
              },
              uiHints: { [id]: { sensitive: true } },
            },
          },
        })),
      });
      const preferred: OpenClawConfig = {
        plugins: { entries: { plus: { enabled: true } } },
        channels: { proofchat: { plus: "synthetic-plus", core: "synthetic-core" } },
      };
      const fallback: OpenClawConfig = {
        plugins: { entries: { plus: { enabled: false }, core: { enabled: true } } },
        channels: { proofchat: { plus: "synthetic-plus", core: "synthetic-core" } },
      };
      withPluginMetadataSnapshotScope(
        snapshot,
        () => {
          const configs =
            first === "plus" ? ([preferred, fallback] as const) : ([fallback, preferred] as const);
          const schemas = new Map<string, ReturnType<typeof resolveSystemAgentConfigSchema>>();
          for (const source of [...configs, ...configs]) {
            const config = structuredClone(source);
            setRuntimeConfigSnapshot(config, config);
            expect(redactSystemAgentConfigImpl(config, { config })).toMatchObject({
              channels: { proofchat: { plus: "<redacted>", core: "<redacted>" } },
            });
            const selected = source === preferred ? "plus" : "core";
            const schema = resolveSystemAgentConfigSchema();
            expect(schema.uiHints["channels.proofchat"]?.label).toBe(selected);
            if (schemas.has(selected)) {
              expect(schema === schemas.get(selected)).toBe(true);
            }
            schemas.set(selected, schema);
            for (const owner of ["core", "plus"]) {
              expect(
                isSystemAgentSensitiveConfigValueImpl(`channels.proofchat.${owner}`, "synthetic"),
              ).toBe(true);
              expect(redactSystemAgentConfigPathImpl(`channels.proofchat.${owner}.synthetic`)).toBe(
                "<redacted path>",
              );
            }
          }
        },
        { config: preferred, compatibleConfigs: [preferred, fallback] },
      );
    },
  );

  it("fails closed for dynamic owner secrets when the exact config is invalid", () => {
    expect(
      redactSystemAgentConfig(
        {
          plugins: { entries: { "custom.plugin": { config: { opaque: "plugin-secret" } } } },
          channels: { "custom.channel": { opaque: "channel-secret" } },
        },
        { valid: false },
      ),
    ).toEqual({
      plugins: { entries: { "custom.plugin": { config: "<redacted>" } } },
      channels: { "custom.channel": "<redacted>" },
    });
  });

  it("does not trust known owner metadata for an invalid config snapshot", () => {
    expect(
      redactSystemAgentConfig(
        { channels: { "synology-chat": { opaque: "invalid-channel-secret" } } },
        { valid: false },
      ),
    ).toEqual({ channels: { "synology-chat": "<redacted>" } });
  });

  it("preserves kernel-owned channel namespaces while unknown owners fail closed", () => {
    expect(
      redactSystemAgentConfig(
        {
          channels: {
            defaults: { groupPolicy: "open" },
            modelByChannel: { telegram: { chat: "openai/gpt-5.5" } },
            missing: { opaque: "channel-secret" },
            "defaults.foo": { opaque: "dotted-channel-secret" },
            "modelByChannel.evil": { opaque: "dotted-model-secret" },
          },
        },
        { valid: false },
      ),
    ).toEqual({
      channels: {
        defaults: { groupPolicy: "open" },
        modelByChannel: { telegram: { chat: "openai/gpt-5.5" } },
        missing: "<redacted>",
        "defaults.foo": "<redacted>",
        "modelByChannel.evil": "<redacted>",
      },
    });
  });

  it("redacts invalid descendants inside core channel namespaces", () => {
    expect(
      redactSystemAgentConfig(
        {
          channels: {
            defaults: { groupPolicy: "open", opaque: "kernel-secret" },
            modelByChannel: { telegram: { chat: 42 } },
          },
        },
        { valid: false },
      ),
    ).toEqual({
      channels: {
        defaults: { groupPolicy: "open", opaque: "<redacted>" },
        modelByChannel: "<redacted>",
      },
    });
  });

  it("fails closed for malformed invalid-config owner containers", () => {
    expect(
      redactSystemAgentConfig(
        {
          channels: [{ opaque: "channel-secret" }],
          plugins: { entries: { broken: "plugin-secret" } },
        },
        { valid: false },
      ),
    ).toEqual({
      channels: "<redacted>",
      plugins: { entries: { broken: "<redacted>" } },
    });
  });
});
