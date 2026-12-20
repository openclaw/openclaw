import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { gatewayServiceCommandUsesRoot } from "../cli/update-cli/update-command-service-plan.js";
import {
  findPinnedGatewayReleaseEntry,
  resolveGatewayServicePackage,
  summarizeGatewayServiceLayout,
} from "./service-layout.js";
import { standaloneManifestFixture } from "./standalone-manifest.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it.runIf(process.platform === "linux")(
  "only identifies the program started from this release store",
  async () => {
    const root = await fs.realpath(dirs.make("service-pin-"));
    const store = path.join(root, "releases");
    const folder = path.join(store, "old", "openclaw");
    const entry = path.join(folder, "dist", "index.js");
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.writeFile(entry, "");
    const identify = (programArguments: string[], releases = store) =>
      findPinnedGatewayReleaseEntry({ programArguments, workingDirectory: folder }, releases);
    expect(await identify([process.execPath, "--no-warnings", "dist/index.js", "gateway"])).toBe(
      entry,
    );
    expect(await identify([entry, "gateway"])).toBe(entry);
    const foreign = path.join(root, "other-releases");
    await fs.mkdir(foreign);
    expect(await identify([process.execPath, entry, "gateway"], foreign)).toBeUndefined();
    expect(await identify(["/bin/sh", "operator-wrapper", entry, "gateway"])).toBeUndefined();
  },
);

describe("summarizeGatewayServiceLayout", () => {
  it.skipIf(process.platform === "win32")(
    "stops before following an expired release symlink",
    async () => {
      const root = dirs.make("service-slot-");
      const slot = path.join(root, "openclaw");
      await fs.symlink(path.join(root, "releases/live/openclaw"), slot);
      const link = vi.spyOn(fsSync, "lstatSync");
      const resolve = vi.spyOn(fsSync.realpathSync, "native");
      const command = {
        programArguments: ["node", path.join(root, "openclaw-launcher.mjs"), "gateway"],
      };
      await expect(
        resolveGatewayServicePackage(command, () => {
          if (link.mock.calls.some(([file]) => file === slot)) {
            throw new Error("expired");
          }
        }),
      ).rejects.toThrow("expired");
      expect(resolve).not.toHaveBeenCalledWith(root);
    },
  );

  it.each(["openclaw.mjs", "openclaw-launcher.mjs"])(
    "stops follow-up lookups when resolving %s spends the budget",
    async (entry) => {
      const root = dirs.make("service-forwarding-");
      const resolved = vi.spyOn(fsSync, "realpathSync");
      const exists = vi.spyOn(fsSync, "existsSync");
      const slot = vi.spyOn(fsSync, "lstatSync");
      const command = { programArguments: ["node", path.join(root, entry), "gateway"] };
      await expect(
        resolveGatewayServicePackage(command, () => {
          if (
            resolved.mock.calls.some(([file]) => file === root) ||
            slot.mock.calls.some(([file]) => file === path.join(root, "openclaw"))
          ) {
            throw new Error("expired");
          }
        }),
      ).rejects.toThrow("expired");
      expect(exists).not.toHaveBeenCalledWith(path.join(root, "release-launcher-forward.mjs"));
      expect(slot).not.toHaveBeenCalledWith(path.join(root, "lib/node_modules/openclaw"));
    },
  );

  it("stops after resolving the working directory without re-probing the runtime manifest", async () => {
    const root = dirs.make("service-cwd-deadline-");
    const runtimeDir = path.join(root, "runtime");
    const runtimeExe = path.join(runtimeDir, "node");
    const workDir = path.join(root, "work");
    const manifest = path.join(runtimeDir, "manifest.json");
    await Promise.all([fs.mkdir(runtimeDir), fs.mkdir(workDir)]);
    await fs.writeFile(runtimeExe, "");
    const realRealpath = fs.realpath.bind(fs);
    const realpathSpy = vi.spyOn(fs, "realpath").mockImplementation(async (target, ...rest) => {
      const resolved = await realRealpath(target, ...rest);
      if (path.resolve(String(target)) === path.resolve(workDir)) {
        await fs.writeFile(manifest, "{");
      }
      return resolved;
    });
    const statPackage = vi.spyOn(fs, "readFile");
    const programArguments = [runtimeExe, "dist/index.js", "gateway"];
    const command = { programArguments, workingDirectory: workDir };
    const checkDeadline = () => {
      const probes = realpathSpy.mock.calls;
      if (probes.some(([target]) => path.resolve(String(target)) === path.resolve(workDir))) {
        throw new Error("expired");
      }
    };
    await expect(resolveGatewayServicePackage(command, checkDeadline)).rejects.toThrow("expired");
    expect(statPackage).not.toHaveBeenCalled();
    await fs.rm(manifest, { force: true });
    await expect(resolveGatewayServicePackage(command)).resolves.toHaveProperty(
      "entrypoint",
      path.join(await realRealpath(workDir), "dist/index.js"),
    );
  });

  it("identifies the standalone executable as the entrypoint even when it is named bun", async () => {
    const root = dirs.make("standalone-service-layout-");
    const executable = path.join(root, "bun");
    await fs.writeFile(executable, "");
    await fs.writeFile(
      path.join(root, "manifest.json"),
      JSON.stringify(standaloneManifestFixture("aot", "bun", "2026.10.25", "1.4.4")),
    );
    await expect(
      summarizeGatewayServiceLayout({
        programArguments: [executable, "gateway", "--port", "19876"],
      }),
    ).resolves.toHaveProperty("entrypoint", executable);
  });

  it("preserves optional physical fields and lexical source paths on probe failure", async () => {
    vi.spyOn(fs, "realpath").mockRejectedValue(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(summarizeGatewayServiceLayout({ programArguments: [] })).resolves.toEqual({
      execStart: "",
    });
    await expect(
      summarizeGatewayServiceLayout({
        programArguments: [],
        sourcePath: "blocked/../gateway.service",
      }),
    ).resolves.toEqual({
      execStart: "",
      sourcePath: "blocked/../gateway.service",
      sourcePathReal: path.resolve("gateway.service"),
      sourceScope: "user",
    });
  });

  it.each<[string[], string]>([
    [["node", "dist/index.js", "gateway", "run"], "dist/index.js"],
    [["node", "./openclaw-launcher.mjs", "gateway"], "openclaw/dist/index.js"],
    [
      ["node", "--title", "gateway", "dist/index.js", "--profile", "dev", "gateway"],
      "dist/index.js",
    ],
    [["bun", "run", "dist/index.js", "--profile=gateway", "gateway"], "dist/index.js"],
    [["tsx", "watch", "dist/index.js", "--dev", "gateway"], "dist/index.js"],
    [["dist/index.js", "--profile", "dev", "gateway"], "dist/index.js"],
    [["/bin/sh", "bin/gateway.sh", "--profile", "dev", "gateway"], "bin/gateway.sh"],
  ])(
    "resolves a relative entrypoint without mistaking root options for the script: %j",
    async (programArguments, entrypoint) => {
      await expect(
        summarizeGatewayServiceLayout({ programArguments, workingDirectory: "/repo/openclaw" }),
      ).resolves.toHaveProperty("entrypoint", path.join("/repo/openclaw", entrypoint));
    },
  );

  it("resolves Windows service entrypoints with Windows path semantics", async () => {
    await expect(
      summarizeGatewayServiceLayout({
        programArguments: ["node.exe", "dist\\index.js", "gateway", "run"],
        workingDirectory: "C:\\openclaw",
      }),
    ).resolves.toHaveProperty("entrypoint", "C:\\openclaw\\dist\\index.js");
  });

  it("rejects a relative entrypoint without an absolute service working directory", async () => {
    const programArguments = ["node", "dist/index.js", "gateway", "run"];
    for (const workingDirectory of [undefined, "./checkout"]) {
      await expect(
        summarizeGatewayServiceLayout({ programArguments, workingDirectory }),
      ).resolves.not.toHaveProperty("entrypoint");
    }
  });
});

it.each(["stable", "foreign", "pinned", "paired", "different-mount"] as const)(
  "checks the effective launcher against the managed installation (%s)",
  async (layout) => {
    const root = await fs.realpath(dirs.make("openclaw-update-release-owner-"));
    const managedRoot = path.join(root, "openclaw");
    const release = path.join(root, "releases", "selected");
    const foreign = path.join(root, "foreign", "releases", "selected");
    const current = path.join(root, "current");
    const mounted = layout === "paired" || layout === "different-mount";
    for (const packageRoot of [managedRoot, release, foreign, ...(mounted ? [current] : [])]) {
      await fs.mkdir(path.join(packageRoot, "dist"), { recursive: true });
      await fs.writeFile(path.join(packageRoot, "package.json"), '{"name":"openclaw"}');
      await fs.writeFile(path.join(packageRoot, "dist", "index.js"), "gateway");
    }
    if (!mounted) {
      await fs.symlink(layout === "foreign" ? foreign : release, current);
    } else if (layout === "paired") {
      const selected = await fs.stat(release);
      const stat = fs.stat.bind(fs);
      vi.spyOn(fs, "stat").mockImplementation(async (target) =>
        path.resolve(String(target)) === current ? selected : stat(target),
      );
    }
    const commandAt = (dir: string) => ({
      programArguments: [process.execPath, path.join(dir, "dist", "index.js"), "gateway"],
    });
    const command = {
      ...commandAt(layout === "pinned" ? release : current),
      managedDefinition: commandAt(managedRoot),
    };
    await expect(gatewayServiceCommandUsesRoot({ root: managedRoot, command })).resolves.toBe(
      layout === "stable" || layout === "paired",
    );
    await expect(
      gatewayServiceCommandUsesRoot({ root: managedRoot, command: command.managedDefinition }),
    ).resolves.toBe(true);
  },
);
