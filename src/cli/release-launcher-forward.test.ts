import type * as NodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { forwardToReleaseLauncher } from "../../release-launcher-forward.mjs";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";

const metadata = vi.hoisted(() => ({
  entryPath: "",
  blocked: false,
  unsafePath: "",
  foreignOwner: false,
  writable: false,
}));
vi.mock("node:fs", async (original) => {
  const native = await original<typeof NodeFs>();
  return {
    ...native,
    lstatSync: (entry: NodeFs.PathLike) => {
      if (entry === metadata.entryPath) {
        throw Object.assign(new Error("unknown error"), {
          code: metadata.blocked ? "UNKNOWN" : "ENOENT",
          errno: metadata.blocked ? -4094 : -4058,
          path: entry,
        });
      }
      const stat = native.lstatSync(entry);
      stat.uid = metadata.foreignOwner && entry === metadata.unsafePath ? 2001 : 0;
      stat.mode &= ~0o022;
      if (metadata.writable && entry === metadata.unsafePath) {
        stat.mode |= 0o022;
      }
      return stat;
    },
  };
});

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreMocksAndEnvs);

it.skipIf(process.platform === "win32").each([
  { unsafe: "launcher", foreignOwner: true, writable: false, forwards: false },
  { unsafe: "parent", foreignOwner: true, writable: false, forwards: false },
  { unsafe: "parent", foreignOwner: false, writable: true, forwards: false },
  { unsafe: "none", foreignOwner: false, writable: false, forwards: true },
])("root forwards only a root-controlled launcher tree: $unsafe", async (scenario) => {
  const root = dirs.make("root-launcher-authority-");
  const packageRoot = path.join(root, "package");
  const launcher = path.join(root, "launcher.mjs");
  const witness = path.join(root, "executed");
  await fs.mkdir(packageRoot);
  await fs.writeFile(
    launcher,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(witness)}, "executed");`,
  );
  await fs.writeFile(path.join(packageRoot, ".openclaw-launcher"), `${launcher}\n`);
  metadata.unsafePath = scenario.unsafe === "launcher" ? launcher : root;
  metadata.foreignOwner = scenario.foreignOwner;
  metadata.writable = scenario.writable;
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  vi.stubEnv("OPENCLAW_RELEASE_LAUNCHER_FORWARDED", undefined);
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  const argv = [...process.argv];
  try {
    expect(await forwardToReleaseLauncher(pathToFileURL(packageRoot + path.sep))).toBe(
      scenario.forwards,
    );
    if (scenario.forwards) {
      expect(await fs.readFile(witness, "utf8")).toBe("executed");
      expect(warning).not.toHaveBeenCalled();
    } else {
      await expect(fs.stat(witness)).rejects.toMatchObject({ code: "ENOENT" });
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(`Not forwarding to release launcher ${launcher}`),
      );
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("Continuing with this installed package"),
      );
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("Run as the service account"));
    }
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
  }
});

it.each([true, false])(
  "explains a Windows release link only when access fails (blocked: %s)",
  async (blocked) => {
    const root = dirs.make("windows-release-link-");
    const launcher = path.join(root, "openclaw-launcher.mjs");
    const slot = path.join(root, "openclaw");
    const release = path.join(root, "release");
    await fs.mkdir(release);
    await fs.symlink(release, slot, "junction");
    const entry = path.join(slot, "dist", "entry.js");
    const url = pathToFileURL(entry).href + "?release-launcher";
    await fs.writeFile(path.join(root, ".openclaw-launcher"), launcher);
    await fs.writeFile(
      launcher,
      `throw Object.assign(new Error("missing entry"), {code: "ERR_MODULE_NOT_FOUND", url: ${JSON.stringify(url)}});`,
    );
    const local = Object.create(process, {
      platform: { value: "win32" },
      argv: { value: [...process.argv] },
      exitCode: { value: 0, writable: true },
      geteuid: { value: undefined },
    });
    vi.stubGlobal("process", local);
    vi.stubEnv("OPENCLAW_RELEASE_LAUNCHER_FORWARDED", undefined);
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    metadata.entryPath = entry;
    metadata.blocked = blocked;
    try {
      const result = forwardToReleaseLauncher(pathToFileURL(root + path.sep));
      if (!blocked) {
        await expect(result).rejects.toThrow("missing entry");
        expect(warning).not.toHaveBeenCalled();
        return;
      }
      await expect(result).resolves.toBe(true);
      expect(local.exitCode).toBe(1);
      expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("PowerShell"));
    } finally {
      metadata.entryPath = "";
      metadata.blocked = false;
      vi.unstubAllGlobals();
    }
  },
);
