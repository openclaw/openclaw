import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createSync as createTar } from "tar/raw";
import { afterEach, expect, it } from "vitest";
import {
  collectPluginNpmPublishedRuntimeErrors,
  findPackedPackageReadmePath,
  parseVerifyPublishedPluginRuntimeArgs as parseArgs,
  parseNpmReadmeMetadata,
  readPluginNpmCommandOptions,
  resolveNpmPackFilename,
  usage,
} from "../../scripts/verify-plugin-npm-published-runtime.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function runtimeErrors(openclaw: Record<string, unknown>, files: string[], error: string) {
  expect(
    collectPluginNpmPublishedRuntimeErrors({
      packageJson: { name: "runtime-entry-fixture", openclaw },
      files: ["package.json", "openclaw.plugin.json", ...files],
    }),
  ).toEqual([`runtime-entry-fixture ${error}`]);
}

const runtimeExtension = { extensions: ["./index.ts"], runtimeExtensions: ["./dist/index.js"] };

it("parses help and package specs before npm calls", () => {
  expect(parseArgs(["--help"])).toEqual({ help: true, spec: "" });
  expect(parseArgs(["--", "@openclaw/discord@1"])).toEqual({
    help: false,
    spec: "@openclaw/discord@1",
  });
});

it("rejects unknown and extra args before npm calls", () => {
  expect(() => parseArgs([])).toThrow(usage());
  expect(() => parseArgs(["--wat"])).toThrow("Unknown plugin npm verifier option: --wat");
  expect(() => parseArgs(["plugin@1", "extra"])).toThrow(
    "Unexpected plugin npm verifier argument: extra",
  );
});

it("rejects a nonpositive npm command budget", () => {
  expect(() =>
    readPluginNpmCommandOptions({ OPENCLAW_PLUGIN_NPM_COMMAND_TIMEOUT_MS: "0" }),
  ).toThrow("invalid OPENCLAW_PLUGIN_NPM_COMMAND_TIMEOUT_MS: 0");
});

it("bounds npm metadata commands", () => {
  expect(
    readPluginNpmCommandOptions({
      OPENCLAW_PLUGIN_NPM_COMMAND_MAX_BUFFER_BYTES: "1024",
      OPENCLAW_PLUGIN_NPM_COMMAND_TIMEOUT_MS: "2500",
    }),
  ).toEqual({
    encoding: "utf8",
    killSignal: "SIGKILL",
    maxBuffer: 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 2500,
  });
});

it("rejects test and fixture files from the publication artifact", () => {
  runtimeErrors(
    runtimeExtension,
    [
      "dist/index.js",
      "dist/runtime.test-harness.js",
      "skills/example/src/index.ts",
      "src/__fixtures__/plugin.ts",
      "root.test.ts",
    ],
    "plugin npm package must not include test or fixture files: root.test.ts, src/__fixtures__/plugin.ts",
  );
});

it("reports a missing later JavaScript entry alongside valid JavaScript and TypeScript entries", () => {
  runtimeErrors(
    { extensions: ["./first.js", "./second.mjs", "./third.cts"] },
    ["first.js", "dist/third.cjs"],
    "runtime extension entry not found: ./second.mjs",
  );
});

it("flags reservation packages before they can pass plugin runtime verification", () => {
  expect(
    collectPluginNpmPublishedRuntimeErrors({
      packageJson: {
        name: "reservation",
        version: "0.0.0",
      },
      files: ["package.json", "README.md"],
    }),
  ).toEqual(["reservation@0.0.0 plugin npm package must include openclaw.plugin.json"]);
});

it.each([
  [
    { extensions: ["./index.ts", "./tools.ts"], runtimeExtensions: ["./dist/index.js"] },
    ["dist/index.js"],
    "package.json openclaw.runtimeExtensions length (1) must match openclaw.extensions length (2)",
  ],
  [
    { extensions: ["./src/index.ts"], runtimeExtensions: [" "] },
    ["src/index.ts", "dist/index.js"],
    "package.json openclaw.runtimeExtensions[0] must be a non-empty string",
  ],
  [
    { ...runtimeExtension, setupEntry: "./setup-entry.ts" },
    ["index.ts", "dist/index.js", "setup-entry.ts"],
    "requires compiled runtime output for TypeScript entry ./setup-entry.ts: expected ./dist/setup-entry.js, ./dist/setup-entry.mjs, ./dist/setup-entry.cjs, ./setup-entry.js, ./setup-entry.mjs, ./setup-entry.cjs",
  ],
  [
    {
      ...runtimeExtension,
      setupEntry: "./setup-entry.ts",
      runtimeSetupEntry: "./dist/setup-entry.js",
    },
    ["dist/index.js"],
    "runtime setup entry not found: ./dist/setup-entry.js",
  ],
  [
    { ...runtimeExtension, runtimeSetupEntry: "./dist/setup-entry.js" },
    ["dist/index.js", "dist/setup-entry.js"],
    "package.json openclaw.runtimeSetupEntry requires openclaw.setupEntry",
  ],
] satisfies Array<[Record<string, unknown>, string[], string]>)(
  "rejects invalid runtime entries (%#)",
  (openclaw, files, error) => {
    runtimeErrors(openclaw, files, error);
  },
);

it("uses the final tarball filename from plain npm pack output", () => {
  expect(resolveNpmPackFilename("npm notice\nplugin.tgz\n")).toBe("plugin.tgz");
});

it("rejects path-like tarball output instead of reading outside the pack directory", () => {
  const unsafeOutputs = ["../plugin.tgz", "nested\\plugin.tgz", "plugin\u0000.tgz"];

  for (const output of unsafeOutputs) {
    expect(() => resolveNpmPackFilename(output)).toThrow(
      "npm pack did not report a tarball filename",
    );
  }
});

it("finds a root package README without accepting nested documentation files", () => {
  expect(findPackedPackageReadmePath(["docs/README.md", "README.md"])).toBe("README.md");
  expect(findPackedPackageReadmePath(["package.json", "docs/README.md"])).toBe("");
});

it("accepts non-empty npm string readme metadata", () => {
  expect(parseNpmReadmeMetadata(JSON.stringify("# Plugin"))).toBe("# Plugin");
});

it("rejects empty or unsupported npm readme metadata", () => {
  expect(parseNpmReadmeMetadata(JSON.stringify(""))).toBe("");
  expect(parseNpmReadmeMetadata(JSON.stringify(null))).toBe("");
  expect(parseNpmReadmeMetadata(JSON.stringify([]))).toBe("");
  expect(parseNpmReadmeMetadata(JSON.stringify(["# One", "# Two"]))).toBe("");
  expect(parseNpmReadmeMetadata("{")).toBe("");
});

it.skipIf(process.platform === "win32")(
  "extracts a packed npm tarball before checking the published package runtime",
  () => {
    const root = tempDirs.make("openclaw-plugin-npm-packed-");
    const source = path.join(root, "source");
    mkdirSync(path.join(source, "package/dist"), { recursive: true });
    writeFileSync(
      path.join(source, "package/package.json"),
      JSON.stringify({
        name: "@fixture/plugin",
        version: "1.0.0",
        openclaw: { extensions: ["./dist/index.js"] },
      }),
    );
    writeFileSync(
      path.join(source, "package/openclaw.plugin.json"),
      JSON.stringify({ id: "fixture" }),
    );
    writeFileSync(path.join(source, "package/dist/index.js"), "export {};\n");
    writeFileSync(path.join(source, "package/README.md"), "# Packed Readme\n");
    const fixtureTarball = path.join(root, "fixture.tgz");
    createTar({ cwd: source, file: fixtureTarball, gzip: true }, ["package"]);

    const binDir = path.join(root, "bin");
    mkdirSync(binDir);
    const fakeNpm = path.join(binDir, "npm");
    writeFileSync(
      fakeNpm,
      `#!/bin/sh
set -eu
case "$1" in
  pack)
    dest=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--pack-destination" ]; then dest="$arg"; fi
      prev="$arg"
    done
    cp '${fixtureTarball}' "$dest/openclaw-fixture-plugin-1.0.0.tgz"
    printf '%s\\n' "openclaw-fixture-plugin-1.0.0.tgz"
    ;;
  view)
    printf '%s' '""'
    ;;
  *)
    echo "unexpected npm args: $*" >&2
    exit 1
    ;;
esac
`,
      { mode: 0o755 },
    );

    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/verify-plugin-npm-published-runtime.mts",
        "@fixture/plugin@1.0.0",
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          OPENCLAW_PLUGIN_NPM_VERIFY_ATTEMPTS: "1",
          OPENCLAW_PLUGIN_NPM_README_VERIFY_ATTEMPTS: "1",
          OPENCLAW_PLUGIN_NPM_README_VERIFY_DELAY_MS: "1",
        },
      },
    );

    expect(result.stderr).toContain("verified README from published tarball instead");
    expect(result.stdout.trim()).toBe(
      "plugin-npm-published-runtime-check: @fixture/plugin@1.0.0 OK (4 files, 15 readme chars)",
    );
    expect(result.status).toBe(0);
  },
);
