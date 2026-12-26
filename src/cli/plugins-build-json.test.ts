import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { defaultRuntime, ExitError } from "../runtime.js";
import { registerPluginsCli } from "./plugins-cli.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

function createSourceProject(id: string) {
  const root = tempDirs.make(`openclaw-plugins-build-json-${id}-`);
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

const cliPayloads: unknown[] = [];

async function runBuildCli(...args: string[]): Promise<unknown[]> {
  const payloads: unknown[] = cliPayloads;
  payloads.length = 0;
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
    payloads.push(value);
  });
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerPluginsCli(program);
  await program.parseAsync(["plugins", "build", ...args], { from: "user" });
  return payloads;
}

function packagePathFor(root: string) {
  return path.join(root, "package.json");
}

function createFeatureProject(id: string) {
  const root = createSourceProject(id);
  const packagePath = packagePathFor(root);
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

    const first = await runBuildCli("--root", root, "--json");
    expect(first).toEqual([
      { ok: true, check: false, pluginId: "build-json-demo", manifestPath, packagePath },
    ]);
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(logSpy).not.toHaveBeenCalled();

    const clean = await runBuildCli("--root", root, "--check", "--json");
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

    cliPayloads.length = 0;
    await expect(runBuildCli("--root", root, "--check", "--json")).rejects.toThrow("exit 1");
    expect(exitSpy).toHaveBeenCalledExactlyOnceWith(1, { resetStream: process.stderr });
    expect(errorSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(staleBefore);
    expect(cliPayloads).toEqual([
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
  });

  it("returns structured drift JSON when Control UI assets are stale and leaves files untouched", async () => {
    const root = createFeatureProject("feature-json-drift");
    await runPlainBuild(root);

    const manifestPath = path.join(root, "openclaw.plugin.json");
    const manifestBefore = fs.readFileSync(manifestPath, "utf8");
    const controlUiEntry = JSON.parse(manifestBefore).controlUi.entry as string;
    const assetPath = path.join(root, controlUiEntry);
    const assetsBefore = fs.readFileSync(assetPath);
    const pkgBefore = fs.readFileSync(packagePathFor(root), "utf8");

    fs.writeFileSync(path.join(root, "browser.ts"), 'export const label = "drifted";');

    const payloads = await captureFailingCheckJson(root);

    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toEqual({
      ok: false,
      check: true,
      upToDate: false,
      pluginId: "feature-json-drift",
      error: {
        type: "cli_error",
        message: "Control UI build is missing or stale. Run openclaw plugins build.",
      },
    });
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifestBefore);
    expect(fs.readFileSync(packagePathFor(root), "utf8")).toBe(pkgBefore);
    expect(fs.readFileSync(assetPath).equals(assetsBefore)).toBe(true);
  });

  it("names the generation directory to remove when an existing Control UI asset is damaged and recovery succeeds", async () => {
    const root = createFeatureProject("feature-json-damaged");
    await runPlainBuild(root);

    const entry = JSON.parse(fs.readFileSync(path.join(root, "openclaw.plugin.json"), "utf8"))
      .controlUi.entry as string;
    const assetPath = path.join(root, entry);
    fs.writeFileSync(assetPath, "damaged bytes");

    const payloads = await captureFailingCheckJson(root);
    expect(payloads).toHaveLength(1);
    const message = (payloads[0] as { error: { message: string } }).error.message;
    expect(message).toMatch(/Remove dist\/control-ui\/[^ ]+ and run openclaw plugins build\./);
    expect(fs.readFileSync(assetPath, "utf8")).toBe("damaged bytes");

    const generationDir = message.match(/Remove (dist\/control-ui\/[^ ]+) and run/)?.[1];
    expect(generationDir).toBeDefined();
    fs.rmSync(path.join(root, generationDir!), { recursive: true, force: true });
    await runPlainBuild(root);
    expect(fs.existsSync(assetPath)).toBe(true);
    expect(fs.readFileSync(assetPath, "utf8")).not.toBe("damaged bytes");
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

  it("does not report non-ENOENT read failures as asset drift", async () => {
    const root = createSourceProject("feature-eacces");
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
    const plainProgram = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerPluginsCli(plainProgram);
    await plainProgram.parseAsync(["plugins", "build", "--root", root], { from: "user" });
    expect(fs.existsSync(path.join(root, "openclaw.plugin.json"))).toBe(true);

    const payloads: unknown[] = [];
    const realReadFile = fs.promises.readFile.bind(fs.promises);
    const readSpy = vi.spyOn(fs.promises, "readFile").mockImplementation((async (
      file: unknown,
      ...rest: unknown[]
    ) => {
      if (typeof file === "string" && file.includes("dist/control-ui")) {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return (realReadFile as (...a: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.promises.readFile);
    const exitSpy = vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation((v) => {
      payloads.push(v);
    });
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});

    try {
      await expect(runBuildCli("--root", root, "--check", "--json")).rejects.toThrow(/EACCES/);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(payloads).toEqual([]);
    } finally {
      readSpy.mockRestore();
    }
  });
});
