import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertStandaloneCompiler,
  assertStandalonePlatform,
  createStandaloneManifest,
  describeStandaloneRuntime,
  parseStandaloneArguments,
  relativeStandaloneEntry,
  resolveStandaloneBuildIdentity,
} from "../../scripts/lib/bun-standalone-contract.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const version = "2026.10.3";
const parse = (...flags: string[]) => parseStandaloneArguments(["out", ...flags]);
const identity = (info: Parameters<typeof resolveStandaloneBuildIdentity>[0]) =>
  resolveStandaloneBuildIdentity(info, version);
function fixture() {
  const root = tempDirs.make("openclaw-standalone-contract-");
  const runtime = path.join(root, "runtime");
  fs.mkdirSync(runtime);
  return { root, runtime };
}

const retained = ["run", "interpreter", "password", "toml", "yaml", "json5", "jsonc"];
const aotFlags = ["--aot", "--aot-allow-code-from-disk", `--trim-allow=${retained.join(",")}`];
const aotCompileOptions = { allowCodeFromDisk: true, trim: { allow: retained } };

describe("standalone build interface", () => {
  it.each<[string[], string, string[], Record<string, unknown>]>([
    [[], "jit", [], {}],
    [["--bytecode"], "bytecode", ["--bytecode"], {}],
    [["--compile-aot"], "aot", aotFlags, { aotCompileOptions }],
    [["--aot-source"], "aot", aotFlags, { source: true, aotCompileOptions }],
    [
      ["--plugins", "codex, slack,codex", "--bytecode"],
      "bytecode",
      ["--bytecode"],
      { pluginIds: ["codex", "slack"] },
    ],
    [
      ["--compile-aot", "--support-output", "support"],
      "aot",
      aotFlags,
      { supportOutputDirectory: "support", aotCompileOptions },
    ],
    [["--bytecode", "--plugins", "slack"], "bytecode", ["--bytecode"], { pluginIds: ["slack"] }],
  ])("parses standalone options %j", (flags, mode, compileFlags, extra) => {
    expect(parse(...flags)).toEqual({ outputDirectory: "out", mode, compileFlags, ...extra });
  });

  it.each<[string[], string]>([
    [["--bytecode", "--compile-aot"], "at most one"],
    [["--plugins"], "--plugins"],
    [["--plugins", "codex,"], "--plugins"],
    [["--plugins", "codex", "--plugins", "slack"], "--plugins"],
    [["--plugins", ""], "--plugins"],
    [["--plugins", "--bytecode"], "--plugins"],
    [["--unknown"], "at most one"],
    [["--support-output", "support"], "requires --compile-aot"],
    [["--aot-source", "--support-output", "support"], "requires --compile-aot"],
    [["--support-output", "support", "--aot-source"], "requires --compile-aot"],
    [["--compile-aot", "--support-output", "one", "--support-output", "two"], "once"],
    [["--target=bun-linux-x64"], "AOT cannot cross-compile"],
  ])("rejects invalid standalone options %j", (flags, error) => {
    expect(() => parse(...flags)).toThrow(error);
  });

  it("requires an output directory", () => {
    expect(() => parseStandaloneArguments([])).toThrow("Usage:");
  });

  it("selects original TypeScript without changing the emitted-JavaScript AOT mode", () => {
    expect(() => parseStandaloneArguments(["out", "--compile-aot", "--aot-source"])).toThrow(
      "at most one",
    );
  });

  it.each(["--compile-aot", "--aot-source"])(
    "maps trim, reports, and hardening to both compiler interfaces with %s",
    (mode) => {
      const parsed = parseStandaloneArguments([
        "out",
        "--trim-locales",
        "en,de",
        "--explain",
        "--explain=statistics",
        "--explain=trim",
        "--no-compile-function-source",
        "--disallow-code-generation-from-strings=strict",
        mode,
      ]);
      expect(parsed).toMatchObject({
        mode: "aot",
        compileFlags: [
          "--aot",
          "--trim-locales=en,de",
          "--explain",
          "--explain=statistics",
          "--explain=trim",
          "--no-compile-function-source",
          "--disallow-code-generation-from-strings=strict",
          "--aot-allow-code-from-disk",
          `--trim-allow=${retained.join(",")}`,
        ],
        aotCompileOptions: {
          trim: {
            allow: retained,
            locales: ["en", "de"],
          },
          aotExplain: ["text", "statistics", "trim"],
          functionSource: false,
          disallowCodeGenerationFromStrings: "strict",
        },
      });
      expect("source" in parsed).toBe(mode === "--aot-source");
    },
  );

  it.each(["--compile-aot", "--aot-source"])("retains the JIT on request with %s", (mode) => {
    const allow = [...retained, "jit"];
    expect(
      parse(mode, "--trim-allow", "jit", "--disallow-code-generation-from-strings"),
    ).toMatchObject({
      compileFlags: expect.arrayContaining([`--trim-allow=${allow.join(",")}`]),
      aotCompileOptions: { trim: { allow }, disallowCodeGenerationFromStrings: true },
    });
  });

  it.each([
    ["--explain"],
    ["--no-compile-function-source"],
    ["--disallow-code-generation-from-strings=strict"],
    ["--trim-allow=jit"],
    ["--bytecode", "--trim-allow=jit"],
    ["--bytecode", "--trim-locales=en"],
  ])("requires AOT for compiler options %j", (...flags) => {
    expect(() => parseStandaloneArguments(["out", ...flags])).toThrow("requires --compile-aot");
  });

  it.each([
    ["--no-compile-function-source", "--no-compile-function-source"],
    ["--disallow-code-generation-from-strings", "--disallow-code-generation-from-strings=strict"],
    ["--disallow-code-generation-from-strings=invalid"],
    ["--trim-locales"],
    ["--trim-locales=en,"],
    ["--trim-allow"],
    ["--trim-allow="],
    ["--trim-allow=run"],
    ["--trim-allow=ffi"],
    ["--explain="],
  ])("rejects incomplete or repeated AOT options %j", (...flags) => {
    expect(() => parseStandaloneArguments(["out", "--compile-aot", ...flags])).toThrow();
  });

  it("refuses experimental AOT on a compiler without that capability", () => {
    expect(() =>
      assertStandaloneCompiler("aot", "--compile  Build an executable\n--bytecode  Cache bytecode"),
    ).toThrow("Use the default JIT mode or --bytecode");
    expect(() => assertStandaloneCompiler("aot", "  --aot  Compile native code")).not.toThrow();
  });

  it("limits standalone artifacts to supported build hosts", () => {
    expect(() => assertStandalonePlatform("darwin")).not.toThrow();
    expect(() => assertStandalonePlatform("linux")).not.toThrow();
    expect(() => assertStandalonePlatform("linux", "riscv64")).toThrow("arm64 or x64");
    expect(() => assertStandalonePlatform("win32")).toThrow(
      "Build on macOS or Linux; Windows standalone artifacts are not supported yet.",
    );
  });

  it.each([
    ["/build/runtime", "/build/runtime/dist/worker.js", "dist/worker.js"],
    ["/build/runtime", "/build/runtime/dist/../worker.js", "worker.js"],
    ["/build/runtime", "/build/runtime-other/dist/worker.js", undefined],
    ["/build/runtime", "/build/runtime/../worker.js", undefined],
    ["/build/runtime", "/build/runtime", undefined],
    ["/build/runtime", "dist/worker.js", undefined],
  ])("maps contained runtime paths to POSIX entry keys (%s, %s)", (root, filename, expected) => {
    expect(relativeStandaloneEntry(root, filename)).toBe(expected);
  });

  it("normalizes canonical runtime provenance", () => {
    expect(
      identity({ version, commit: "A".repeat(40), builtAt: "2026-10-14T00:00:00.000Z" }),
    ).toEqual({ version, commit: "a".repeat(40) });
  });

  it.each([
    undefined,
    { version: "", commit: "a".repeat(40) },
    { version, commit: null },
    { version, commit: "abc123" },
    { version: "2026.10.2", commit: "a".repeat(40) },
  ])("refuses missing, invalid, or mixed runtime provenance (%s)", (buildInfo) => {
    expect(() => identity(buildInfo)).toThrow("Run pnpm build");
  });

  it("describes the executable and deterministic sidecar without following links", async () => {
    const { root, runtime } = fixture();
    fs.writeFileSync(path.join(root, "openclaw"), "standalone\n");
    fs.writeFileSync(path.join(runtime, "a.js"), "export const value = 7;\n");
    fs.symlinkSync("a.js", path.join(runtime, "link"));
    const manifest = await createStandaloneManifest({
      outputRoot: root,
      mode: "jit",
      bun: { version: "1.4.4", revision: "1.4.4+fixture", executableSha256: "a".repeat(64) },
      openclaw: { version: "2026.10.3", commit: "b".repeat(40) },
      embedded: { modules: 4, plugins: 1, workers: 2, inlineWorkers: 0 },
      plugins: { embedded: ["slack", "codex"], omitted: ["signal", "matrix"] },
      pluginContract: {
        schemaVersion: 1,
        sdk: {
          "openclaw/plugin-sdk/core": { source: "dist/plugin-sdk/core.js", entry: "/image/core" },
        },
        plugins: {},
      },
      sqlite: { version: "3.53.4" },
      pruning: { categories: {}, sidecarPlugins: [] },
    });
    expect(manifest).toMatchObject({
      executable: { path: "openclaw", sizeBytes: 11 },
      runtime: {
        path: "runtime",
        sizeBytes: 24,
        fileCount: 1,
        symlinkCount: 1,
      },
      plugins: {
        embedded: ["codex", "slack"],
        omitted: ["matrix", "signal"],
        contract: {
          schemaVersion: 1,
          sdk: {
            "openclaw/plugin-sdk/core": { source: "dist/plugin-sdk/core.js", entry: "/image/core" },
          },
          plugins: {},
        },
      },
    });
    expect(manifest.runtime.sha256).toBe(
      "c1763658d97365c3501098c7326f9a049ec6107223baaea9f96cdb19e7c6cf9a",
    );
    fs.writeFileSync(path.join(runtime, "a.js"), "changed\n");
    expect((await describeStandaloneRuntime(runtime)).sha256).not.toBe(manifest.runtime.sha256);
  });

  it.each(["dangling", "outside", "indirect-outside", "cycle", "absolute-inside"])(
    "rejects a %s runtime symlink before describing the sidecar",
    async (kind) => {
      const { root, runtime } = fixture();
      const outside = path.join(root, "outside");
      fs.writeFileSync(outside, "outside\n");
      const link = path.join(runtime, "link");
      const asset = path.join(runtime, "asset");
      fs.writeFileSync(asset, "asset\n");
      const target =
        kind === "dangling"
          ? "missing"
          : kind === "cycle"
            ? "link"
            : kind === "absolute-inside"
              ? asset
              : "../outside";
      if (kind === "indirect-outside") {
        const bridge = path.join(runtime, "bridge");
        fs.symlinkSync("../outside", bridge);
        fs.symlinkSync("bridge", link);
      } else {
        fs.symlinkSync(target, link);
      }
      await expect(describeStandaloneRuntime(runtime)).rejects.toThrow(
        "Invalid standalone runtime symlink",
      );
    },
  );

  it("allows contained directory links without counting their contents twice", async () => {
    const { runtime } = fixture();
    fs.mkdirSync(path.join(runtime, "assets"));
    fs.writeFileSync(path.join(runtime, "assets", "data"), "data");
    fs.symlinkSync("assets", path.join(runtime, "asset-link"));
    expect(await describeStandaloneRuntime(runtime)).toMatchObject({
      fileCount: 1,
      symlinkCount: 1,
      sizeBytes: 4,
    });
  });
});
