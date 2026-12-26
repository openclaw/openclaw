import { describe, expect, it } from "vitest";
import { resolveCodexAppServerRuntimeOptions } from "./config-runtime.js";
import { normalizeCodexAppServerArgs } from "./launch-args.js";

describe("Codex app-server arguments", () => {
  it.each([
    {
      source: "config",
      raw: String.raw`app-server -c log_dir=/tmp/openclaw\logs --listen stdio://`,
      expected: [
        "app-server",
        "-c",
        String.raw`log_dir=/tmp/openclaw\logs`,
        "--listen",
        "stdio://",
      ],
    },
    {
      source: "env",
      raw: 'app-server --listen "stdio://',
      expected: ["app-server", "--listen", "stdio://"],
    },
  ])("preserves shipped $source string parsing: $raw", ({ source, raw, expected }) => {
    const runtime = resolveCodexAppServerRuntimeOptions({
      pluginConfig: {
        appServer: { mode: "yolo", ...(source === "config" ? { args: raw } : {}) },
      },
      env: source === "env" ? { OPENCLAW_CODEX_APP_SERVER_ARGS: raw } : {},
      requirementsToml: null,
      codexConfigToml: null,
    });
    expect(runtime.start.args).toEqual(expected);
  });
});

it("preserves literal array values and existing whitespace normalization", () => {
  const runtime = resolveCodexAppServerRuntimeOptions({
    pluginConfig: {
      appServer: {
        mode: "yolo",
        args: [
          " app-server ",
          "-c",
          'model="gpt-5.6-luna"',
          "-c",
          String.raw`log_dir=/tmp/openclaw\logs`,
          "",
        ],
      },
    },
    env: { OPENCLAW_CODEX_APP_SERVER_ARGS: "ignored" },
    requirementsToml: null,
    codexConfigToml: null,
  });
  expect(runtime.start.args).toEqual([
    "app-server",
    "-c",
    'model="gpt-5.6-luna"',
    "-c",
    String.raw`log_dir=/tmp/openclaw\logs`,
  ]);
});

describe("Codex app-server argument validation", () => {
  it.each([
    {
      label: "config args without the app-server subcommand",
      appServer: { mode: "yolo" as const, args: ["-c", "model_catalog_json=/tmp/models.json"] },
      env: {},
      message:
        /plugins\.entries\.codex\.config\.appServer\.args must include the "app-server" subcommand/u,
    },
    {
      label: "env args without the app-server subcommand",
      appServer: { mode: "yolo" as const },
      env: { OPENCLAW_CODEX_APP_SERVER_ARGS: "-c model_catalog_json=/tmp/models.json" },
      message: /OPENCLAW_CODEX_APP_SERVER_ARGS must include the "app-server" subcommand/u,
    },
  ])("rejects $label instead of launching a broken command line", ({ appServer, env, message }) => {
    expect(() =>
      resolveCodexAppServerRuntimeOptions({
        pluginConfig: { appServer },
        env,
        requirementsToml: null,
        codexConfigToml: null,
      }),
    ).toThrow(message);
  });

  it.each([
    {
      label: "an explicit native codex path",
      appServer: { command: "/usr/local/bin/codex" },
      env: {},
    },
    {
      label: "a Windows native codex.exe from the environment",
      appServer: {},
      env: { OPENCLAW_CODEX_APP_SERVER_BIN: String.raw`C:\tools\Codex.EXE` },
    },
  ])("rejects missing app-server for $label", ({ appServer, env }) => {
    expect(() =>
      resolveCodexAppServerRuntimeOptions({
        pluginConfig: {
          appServer: {
            mode: "yolo" as const,
            args: ["-c", "model_catalog_json=/tmp/models.json"],
            ...appServer,
          },
        },
        env,
        requirementsToml: null,
        codexConfigToml: null,
      }),
    ).toThrow(/appServer\.args must include the "app-server" subcommand/u);
  });

  it("rejects a value-taking option that has no value", () => {
    expect(() =>
      resolveCodexAppServerRuntimeOptions({
        pluginConfig: { appServer: { mode: "yolo" as const, args: ["app-server", "-c"] } },
        env: {},
        requirementsToml: null,
        codexConfigToml: null,
      }),
    ).toThrow(/plugins\.entries\.codex\.config\.appServer\.args: -c requires a value/u);
  });

  it.each([
    {
      label: "a configured wrapper that adds the subcommand itself",
      appServer: { command: "/opt/codex/run-app-server" },
      env: {},
    },
    {
      label: "an environment wrapper that adds the subcommand itself",
      appServer: {},
      env: { OPENCLAW_CODEX_APP_SERVER_BIN: "/opt/codex/run-app-server" },
    },
    {
      label: "a websocket connection, which launches nothing",
      appServer: { transport: "websocket", url: "ws://127.0.0.1:4500" },
      env: {},
    },
    {
      label: "a unix socket connection, which launches nothing",
      appServer: { transport: "unix", homeScope: "user", url: "unix:///tmp/codex.sock" },
      env: {},
    },
  ] as const)("keeps args without app-server for $label", ({ appServer, env }) => {
    const runtime = resolveCodexAppServerRuntimeOptions({
      pluginConfig: {
        appServer: {
          mode: "yolo" as const,
          args: ["-c", "model_catalog_json=/tmp/models.json"],
          ...appServer,
        },
      },
      env,
      requirementsToml: null,
      codexConfigToml: null,
    });
    expect(runtime.start.args).toEqual(["-c", "model_catalog_json=/tmp/models.json"]);
  });

  it("keeps args without app-server for a worker-hosted launch", () => {
    const runtime = resolveCodexAppServerRuntimeOptions({
      pluginConfig: {
        appServer: {
          mode: "yolo" as const,
          args: ["-c", "model_catalog_json=/tmp/models.json"],
          workerHostedCloud: true,
        },
      },
      env: {},
      requirementsToml: null,
      codexConfigToml: null,
    });
    expect(runtime.start.args).toEqual(["-c", "model_catalog_json=/tmp/models.json"]);
  });

  it("keeps configured overrides before the app-server positional", () => {
    const runtime = resolveCodexAppServerRuntimeOptions({
      pluginConfig: {
        appServer: {
          mode: "yolo" as const,
          args: ["-c", "model_catalog_json=/tmp/models.json", "app-server", "--listen", "stdio://"],
        },
      },
      env: {},
      requirementsToml: null,
      codexConfigToml: null,
    });
    const args = normalizeCodexAppServerArgs(runtime.start.args);
    expect(args).toEqual([
      "-c",
      "model_catalog_json=/tmp/models.json",
      "app-server",
      "--listen",
      "stdio://",
    ]);
  });
});
