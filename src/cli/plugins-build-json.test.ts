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

async function runBuildCli(payloads: unknown[], ...args: string[]): Promise<void> {
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
    payloads.push(value);
  });
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  registerPluginsCli(program);
  await program.parseAsync(["plugins", "build", ...args], { from: "user" });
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
