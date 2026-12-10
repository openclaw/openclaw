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
      appServer: { mode: "yolo", args: ["-c", "model_catalog_json=/tmp/models.json"] },
      env: {},
      message:
        /plugins\.entries\.codex\.config\.appServer\.args must include the "app-server" subcommand/u,
    },
    {
      label: "env args without the app-server subcommand",
      appServer: { mode: "yolo" },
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

  it("rejects a value-taking option that has no value", () => {
    expect(() =>
      resolveCodexAppServerRuntimeOptions({
        pluginConfig: { appServer: { mode: "yolo", args: ["app-server", "-c"] } },
        env: {},
        requirementsToml: null,
        codexConfigToml: null,
      }),
    ).toThrow(/plugins\.entries\.codex\.config\.appServer\.args: -c requires a value/u);
  });

  it("keeps configured overrides before the app-server positional", () => {
    const runtime = resolveCodexAppServerRuntimeOptions({
      pluginConfig: {
        appServer: {
          mode: "yolo",
          args: ["-c", "model_catalog_json=/tmp/models.json", "app-server", "--listen", "stdio://"],
        },
      },
      env: {},
      requirementsToml: null,
      codexConfigToml: null,
    });
    const args = normalizeCodexAppServerArgs(runtime.start.args);
    expect(args.indexOf("model_catalog_json=/tmp/models.json")).toBeLessThan(
      args.indexOf("app-server"),
    );
    expect(args).toEqual([
      "-c",
      "model_catalog_json=/tmp/models.json",
      "app-server",
      "--listen",
      "stdio://",
    ]);
  });
});
