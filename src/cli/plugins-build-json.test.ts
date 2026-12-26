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
    const root = createSourceProject("feature-json-drift");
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

    const buildProgram = () => {
      const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
      registerPluginsCli(program);
      return program;
    };
    await buildProgram().parseAsync(["plugins", "build", "--root", root], { from: "user" });

    const manifestPath = path.join(root, "openclaw.plugin.json");
    const manifestBefore = fs.readFileSync(manifestPath, "utf8");
    const controlUiEntry = JSON.parse(manifestBefore).controlUi.entry as string;
    const assetPath = path.join(root, controlUiEntry);
    const assetsBefore = fs.readFileSync(assetPath);
    const pkgBefore = fs.readFileSync(packagePath, "utf8");

    fs.writeFileSync(path.join(root, "browser.ts"), 'export const label = "drifted";');

    const payloads: unknown[] = [];
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
      payloads.push(value);
    });
    vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
      throw new ExitError(code);
    });

    await expect(
      buildProgram().parseAsync(["plugins", "build", "--root", root, "--check", "--json"], {
        from: "user",
      }),
    ).rejects.toThrow("exit 1");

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
    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifestBefore);
    expect(fs.readFileSync(packagePath, "utf8")).toBe(pkgBefore);
    expect(fs.readFileSync(assetPath).equals(assetsBefore)).toBe(true);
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
