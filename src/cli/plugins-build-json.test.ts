import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { defaultRuntime, ExitError } from "../runtime.js";
import { shellEscape } from "../shared/shell-quote.js";
import { collectPluginsValidationResult } from "./plugins-authoring-command.js";
import { registerPluginsCli } from "./plugins-cli.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

function createSourceProject(
  id: string,
  root = tempDirs.make(`openclaw-plugins-build-json-${id}-`),
) {
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: `openclaw-plugin-${id}`,
        type: "module",
        openclaw: { extensions: ["./src/index.ts"] },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(root, "src", "index.ts"),
    `import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
export default defineToolPlugin({
  id: ${JSON.stringify(id)},
  name: "Build JSON Demo",
  description: "Build JSON demo plugin.",
  tools: (tool) => [
    tool({
      name: "${id.replaceAll("-", "_")}_echo",
      description: "Echo input.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
      execute: async () => ({ ok: true }),
    }),
  ],
});
`,
  );
  return root;
}

async function runBuildCli(payloads: unknown[], ...args: string[]): Promise<void> {
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
    payloads.push(value);
  });
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerPluginsCli(program);
  await program.parseAsync(["plugins", "build", ...args], { from: "user" });
}

function createFeatureProject(
  id: string,
  root = tempDirs.make(`openclaw-plugins-build-json-${id}-`),
) {
  createSourceProject(id, root);
  const packagePath = path.join(root, "package.json");
  const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  packageJson.openclaw.controlUi = "./browser.ts";
  fs.writeFileSync(packagePath, JSON.stringify(packageJson, null, 2));
  fs.writeFileSync(path.join(root, "browser.ts"), 'export const label = "current";');
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.symlinkSync(
    path.resolve("node_modules/esbuild"),
    path.join(root, "node_modules/esbuild"),
    "dir",
  );
  return root;
}

async function runPlainBuild(root: string) {
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerPluginsCli(program);
  await program.parseAsync(["plugins", "build", "--root", root], { from: "user" });
}

async function captureFailingCheckJson(root: string): Promise<unknown[]> {
  const payloads: unknown[] = [];
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
    payloads.push(value);
  });
  vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
    throw new ExitError(code);
  });
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerPluginsCli(program);
  await expect(
    program.parseAsync(["plugins", "build", "--root", root, "--check", "--json"], { from: "user" }),
  ).rejects.toThrow("exit 1");
  return payloads;
}

describe("plugins build --json", () => {
  it("writes JSON on build, clean check, and stale check", async () => {
    const root = createSourceProject("build-json-demo");
    const manifestPath = path.join(root, "openclaw.plugin.json");
    const packagePath = path.join(root, "package.json");
    const errorSpy = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const exitSpy = vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });

    const first: unknown[] = [];
    await runBuildCli(first, "--root", root, "--json");
    expect(first).toEqual([
      { ok: true, check: false, pluginId: "build-json-demo", manifestPath, packagePath },
    ]);
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(logSpy).not.toHaveBeenCalled();

    const clean: unknown[] = [];
    await runBuildCli(clean, "--root", root, "--check", "--json");
    expect(clean).toEqual([
      {
        ok: true,
        check: true,
        upToDate: true,
        pluginId: "build-json-demo",
        manifestPath,
        packagePath,
      },
    ]);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.version = "0.0.0-stale";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const staleBefore = fs.readFileSync(manifestPath, "utf8");

    const stale: unknown[] = [];
    await expect(runBuildCli(stale, "--root", root, "--check", "--json")).rejects.toThrow("exit 1");
    expect(stale).toEqual([
      {
        ok: false,
        check: true,
        upToDate: false,
        pluginId: "build-json-demo",
        error: {
          type: "cli_error",
          message: "Generated plugin metadata is out of date. Run openclaw plugins build.",
        },
      },
    ]);
    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1, { resetStream: process.stderr });
    expect(errorSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(staleBefore);
  });

  it("returns structured drift JSON when Control UI assets are stale and leaves files untouched", async () => {
    const root = createFeatureProject("feature-json-drift");
    await runPlainBuild(root);

    const manifestPath = path.join(root, "openclaw.plugin.json");
    const packagePath = path.join(root, "package.json");
    const manifestBefore = fs.readFileSync(manifestPath, "utf8");
    const parsedManifest: unknown = JSON.parse(manifestBefore);
    expect(
      isRecord(parsedManifest) &&
        isRecord(parsedManifest.controlUi) &&
        typeof parsedManifest.controlUi.entry === "string",
    ).toBe(true);
    if (
      !isRecord(parsedManifest) ||
      !isRecord(parsedManifest.controlUi) ||
      typeof parsedManifest.controlUi.entry !== "string"
    ) {
      throw new Error("generated manifest lacks controlUi.entry");
    }
    const assetPath = path.join(root, parsedManifest.controlUi.entry);
    const assetsBefore = fs.readFileSync(assetPath);
    const pkgBefore = fs.readFileSync(packagePath, "utf8");

    fs.writeFileSync(path.join(root, "browser.ts"), 'export const label = "drifted";');

    const payloads = await captureFailingCheckJson(root);
    expect(payloads).toEqual([
      {
        ok: false,
        check: true,
        upToDate: false,
        pluginId: "feature-json-drift",
        error: {
          type: "cli_error",
          message: expect.stringMatching(
            new RegExp(
              String.raw`^Control UI build asset index\.js is missing from (.*[\\/]dist[\\/]control-ui[\\/][0-9a-f]+)\. Remove \1 if it exists, then run openclaw plugins build --root '([^']+)' --entry '([^']+[\\/]src[\\/]index\.ts)'\.$`,
            ),
          ),
        },
      },
    ]);
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifestBefore);
    expect(fs.readFileSync(packagePath, "utf8")).toBe(pkgBefore);
    expect(fs.readFileSync(assetPath)).toEqual(assetsBefore);

    vi.restoreAllMocks();
    const plainPayloads: unknown[] = [];
    const writeJsonSpy = vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
      plainPayloads.push(value);
    });
    const plainProgram = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerPluginsCli(plainProgram);
    await expect(
      plainProgram.parseAsync(["plugins", "build", "--root", root, "--check"], { from: "user" }),
    ).rejects.toThrow();
    expect(writeJsonSpy).not.toHaveBeenCalled();
    expect(plainPayloads).toEqual([]);
  });

  it("reports how to clear an incomplete Control UI generation before rebuilding", async () => {
    const root = createFeatureProject("feature-json-incomplete");
    await runPlainBuild(root);

    const manifestPath = path.join(root, "openclaw.plugin.json");
    const manifestBefore = fs.readFileSync(manifestPath, "utf8");
    const parsedManifest: unknown = JSON.parse(manifestBefore);
    if (
      !isRecord(parsedManifest) ||
      !isRecord(parsedManifest.controlUi) ||
      typeof parsedManifest.controlUi.entry !== "string"
    ) {
      throw new Error("generated manifest lacks controlUi.entry");
    }
    const assetPath = path.join(root, parsedManifest.controlUi.entry);
    const generationDir = path.dirname(assetPath);
    const pkgBefore = fs.readFileSync(path.join(root, "package.json"), "utf8");

    fs.writeFileSync(path.join(generationDir, "index.css"), "body{}");
    fs.unlinkSync(assetPath);

    const payloads = await captureFailingCheckJson(root);
    expect(payloads).toEqual([
      {
        ok: false,
        check: true,
        upToDate: false,
        pluginId: "feature-json-incomplete",
        error: {
          type: "cli_error",
          message: `Control UI build asset ${path.basename(assetPath)} is missing from ${generationDir}. Remove ${generationDir} if it exists, then run openclaw plugins build --root ${shellEscape(fs.realpathSync(root))} --entry ${shellEscape(path.join(fs.realpathSync(root), "src", "index.ts"))}.`,
        },
      },
    ]);
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifestBefore);
    expect(fs.readFileSync(path.join(root, "package.json"), "utf8")).toBe(pkgBefore);
  });

  it("reports an unreadable generated manifest as cli_error without drift fields", async () => {
    const root = createFeatureProject("feature-json-unreadable");
    await runPlainBuild(root);

    const generatedManifest = path.join(root, "dist/openclaw.plugin.json");
    const manifestBefore = fs.readFileSync(path.join(root, "openclaw.plugin.json"), "utf8");
    const pkgBefore = fs.readFileSync(path.join(root, "package.json"), "utf8");
    fs.mkdirSync(path.dirname(generatedManifest), { recursive: true });
    fs.rmSync(generatedManifest, { recursive: true, force: true });
    fs.mkdirSync(generatedManifest);

    const payloads = await captureFailingCheckJson(root);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      ok: false,
      check: true,
      error: {
        type: "cli_error",
        message: `generated Control UI manifest could not be safely read: ${generatedManifest}. Ensure ${generatedManifest} is a readable regular file, then run openclaw plugins build.`,
      },
    });
    expect(payloads[0]).not.toHaveProperty("upToDate");
    expect(fs.readFileSync(path.join(root, "openclaw.plugin.json"), "utf8")).toBe(manifestBefore);
    expect(fs.readFileSync(path.join(root, "package.json"), "utf8")).toBe(pkgBefore);

    vi.restoreAllMocks();
    const errorSpy = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });
    const plainProgram = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerPluginsCli(plainProgram);
    await expect(
      plainProgram.parseAsync(["plugins", "build", "--root", root, "--check"], { from: "user" }),
    ).rejects.toThrow("exit 1");
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(`Ensure ${generatedManifest} is a readable regular file`),
    );
  });

  it("scopes recovery to the selected root and custom entry", async () => {
    const root = createFeatureProject("feature-json-root-scope");
    await runPlainBuild(root);

    const manifestPath = path.join(root, "openclaw.plugin.json");
    const manifestBefore = fs.readFileSync(manifestPath, "utf8");
    const parsedManifest: unknown = JSON.parse(manifestBefore);
    if (
      !isRecord(parsedManifest) ||
      !isRecord(parsedManifest.controlUi) ||
      typeof parsedManifest.controlUi.entry !== "string"
    ) {
      throw new Error("generated manifest lacks controlUi.entry");
    }
    const assetPath = path.join(root, parsedManifest.controlUi.entry);
    const assetsBefore = fs.readFileSync(assetPath);
    const pkgBefore = fs.readFileSync(path.join(root, "package.json"), "utf8");

    fs.writeFileSync(path.join(root, "browser.ts"), 'export const label = "drifted";');

    const payloads: unknown[] = [];
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
      payloads.push(value);
    });
    vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerPluginsCli(program);
    await expect(
      program.parseAsync(
        ["plugins", "build", "--root", root, "--entry", "src/index.ts", "--check", "--json"],
        { from: "user" },
      ),
    ).rejects.toThrow("exit 1");

    expect(payloads).toEqual([
      {
        ok: false,
        check: true,
        upToDate: false,
        pluginId: "feature-json-root-scope",
        error: {
          type: "cli_error",
          message: expect.stringMatching(
            new RegExp(
              String.raw`^Control UI build asset index\.js is missing from (.*[\\/]dist[\\/]control-ui[\\/][0-9a-f]+)\. Remove \1 if it exists, then run openclaw plugins build --root '([^']+)' --entry '([^']+[\\/]src[\\/]index\.ts)'\.$`,
            ),
          ),
        },
      },
    ]);
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifestBefore);
    expect(fs.readFileSync(path.join(root, "package.json"), "utf8")).toBe(pkgBefore);
    expect(fs.readFileSync(assetPath)).toEqual(assetsBefore);
  });

  it("quotes recovery paths and retains a custom entry that differs from package default", async () => {
    const root = createFeatureProject(
      "feature-json-spaces",
      tempDirs.make("openclaw plugins build-json spaces-"),
    );
    const customEntry = path.join(root, "src", "custom entry.ts");
    fs.writeFileSync(
      customEntry,
      fs
        .readFileSync(path.join(root, "src", "index.ts"), "utf8")
        .replace('id: "feature-json-spaces"', 'id: "feature-json-spaces-custom"'),
    );
    await runPlainBuild(root);
    fs.writeFileSync(path.join(root, "browser.ts"), 'export const label = "drifted";');

    const payloads: unknown[] = [];
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
      payloads.push(value);
    });
    vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerPluginsCli(program);
    await expect(
      program.parseAsync(
        ["plugins", "build", "--root", root, "--entry", "src/custom entry.ts", "--check", "--json"],
        { from: "user" },
      ),
    ).rejects.toThrow("exit 1");

    const realRoot = fs.realpathSync(root);
    const expectedCommand = `openclaw plugins build --root ${shellEscape(realRoot)} --entry ${shellEscape(path.join(realRoot, "src", "custom entry.ts"))}`;
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      ok: false,
      check: true,
      upToDate: false,
      error: {
        type: "cli_error",
        message: expect.stringContaining(`then run ${expectedCommand}.`),
      },
    });
    await expect(
      collectPluginsValidationResult({ root, entry: "src/custom entry.ts" }),
    ).rejects.toThrow(expectedCommand);
  });

  it("keeps plain text output unchanged without --json", async () => {
    const root = createSourceProject("build-plain-demo");
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const payloads: unknown[] = [];
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
      payloads.push(value);
    });
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerPluginsCli(program);
    await program.parseAsync(["plugins", "build", "--root", root], { from: "user" });
    expect(logSpy).toHaveBeenCalledTimes(2);
    expect(logSpy.mock.calls[0]?.[0]).toContain("Wrote ");
    expect(logSpy.mock.calls[1]?.[0]).toContain("Updated ");
    expect(payloads).toEqual([]);
  });
});
