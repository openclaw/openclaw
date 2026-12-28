import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createPluginGenerationSourceLookup,
  restorePluginRecoverySourceResolver,
  snapshotPluginRecoverySourceResolver,
} from "./plugin-generation-source-lookup.js";
import { pluginRecoveryDirectWrites } from "./plugin-source-capture-context.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("plugin generation source lookup", () => {
  it.each(["direct", "sync", "async"] as const)(
    "%s recovery includes later graph additions and relocates dependency links",
    async (mode) => {
      const parent = fs.realpathSync(tempDirs.make("plugin-generation-recovery-"));
      const sourceRoot = path.join(parent, "installed");
      const boundaryRoot = path.join(parent, "captured");
      const capturedRoot = path.join(boundaryRoot, "plugin");
      const dependency = path.join(boundaryRoot, "dependency");
      fs.mkdirSync(capturedRoot, { recursive: true });
      fs.mkdirSync(dependency);
      fs.writeFileSync(path.join(capturedRoot, "index.js"), "export default 1;\n");
      fs.symlinkSync(
        dependency,
        path.join(capturedRoot, "dependency"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const capturedPaths = new Map([
        [path.join(sourceRoot, "index.js"), path.join(capturedRoot, "index.js")],
      ]);
      const capturedDirectories = new Set([capturedRoot]);
      const lookup = createPluginGenerationSourceLookup({
        rootDir: sourceRoot,
        sourceRoot,
        capturedRoot,
        boundaryRoot,
        capturedPaths,
        capturedDirectories,
        hardlinkedSources: new Set(),
        assertModuleAvailable: () => {},
      });
      const laterSource = path.join(sourceRoot, "later.js");
      fs.writeFileSync(path.join(dependency, "later.js"), "export default 2;\n");
      capturedPaths.set(laterSource, path.join(dependency, "later.js"));
      capturedDirectories.add(dependency);
      const readFile = fs.readFileSync;
      vi.spyOn(fs, "readFileSync").mockImplementation(((
        ...args: Parameters<typeof fs.readFileSync>
      ) => {
        const file = String(args[0]);
        if (file === "/proc/self/mountinfo") {
          return "36 25 0:36 / /state rw - nfs4 server:/ rw,vers=4.1\n";
        }
        return file.startsWith("/proc/self/fdinfo/") ? "mnt_id:\t36\n" : readFile(...args);
      }) as typeof fs.readFileSync);
      const open = vi.spyOn(fs, "openSync");
      const recovery =
        mode === "async"
          ? await lookup.captureRecoverySourceAsync()
          : pluginRecoveryDirectWrites.run(mode === "direct" || undefined, () =>
              lookup.captureRecoverySource(),
            );
      try {
        if (mode !== "async") {
          const written = open.mock.calls
            .filter(([file, flags]) => flags === "wx" && String(file).endsWith(".js"))
            .map(([file]) => path.basename(String(file)));
          expect(written.toSorted()).toEqual(
            mode === "direct" && process.platform === "linux" ? ["index.js", "later.js"] : [],
          );
        }
        fs.rmSync(boundaryRoot, { recursive: true, force: true });
        expect(fs.readFileSync(recovery.resolve(laterSource), "utf8")).toBe("export default 2;\n");
        expect(recovery.directories.has(path.dirname(recovery.resolve(laterSource)))).toBe(true);
        const fork = recovery.fork();
        try {
          await recovery.disposeAsync();
          expect(fs.readFileSync(path.join(fork.rootDir, "dependency", "later.js"), "utf8")).toBe(
            "export default 2;\n",
          );
          expect(fs.readFileSync(fork.resolve(path.join(sourceRoot, "index.js")), "utf8")).toBe(
            "export default 1;\n",
          );
        } finally {
          await fork.disposeAsync();
        }
      } finally {
        await recovery.disposeAsync();
      }
    },
  );

  it("reports why a copy failed when its folder cannot be removed either", () => {
    const root = tempDirs.make("plugin-generation-recovery-failure-");
    const lookup = createPluginGenerationSourceLookup({
      rootDir: root,
      sourceRoot: root,
      capturedRoot: root,
      boundaryRoot: root,
      capturedPaths: new Map(),
      capturedDirectories: new Set(),
      hardlinkedSources: new Set(),
      assertModuleAvailable: () => {},
    });
    const failure = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    vi.spyOn(fs, "cpSync").mockImplementationOnce(failure("ENOSPC"));
    vi.spyOn(fs, "rmSync").mockImplementationOnce(failure("EACCES"));

    expect(lookup.captureRecoverySource).toThrow(
      expect.objectContaining({
        code: "ENOSPC",
        message: expect.stringMatching(/ENOSPC.*EACCES/),
        cause: expect.objectContaining({ code: "EACCES" }),
      }),
    );
  });

  it("reuses isolated recovery facts for transport", () => {
    const root = path.resolve("fixture-source");
    const source = path.join(root, "index.js");
    const captured = path.resolve("fixture-capture", "index.js");
    const sources = new Map([[source, captured]]);
    const resolve = restorePluginRecoverySourceResolver({
      rootDir: root,
      sourceRoot: root,
      sources,
    });
    sources.set(source, path.resolve("replacement.js"));
    sources.set(path.join(root, "later.js"), captured);

    const snapshot = snapshotPluginRecoverySourceResolver(resolve)!;
    expect(snapshotPluginRecoverySourceResolver(resolve)).toBe(snapshot);
    expect(snapshot.sources).not.toBe(sources);
    expect(resolve(source)).toBe(captured);
    expect(() => resolve(path.join(root, "later.js"))).toThrow(
      "outside its captured source package",
    );
  });

  it("accepts a captured source beneath a physical Windows root alias", () => {
    const parent = fs.realpathSync(tempDirs.make("plugin-generation-source-alias-"));
    const root = path.join(parent, "canonical-root");
    const alias = path.join(parent, "root-alias");
    const source = path.join(root, "index.js");
    fs.mkdirSync(root);
    fs.writeFileSync(source, "export default {};\n");
    fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const assertModuleAvailable = vi.fn();

    const aliasedSource = path.join(alias, "index.js");
    const lookup = createPluginGenerationSourceLookup({
      rootDir: alias,
      sourceRoot: alias,
      capturedRoot: alias,
      boundaryRoot: alias,
      capturedPaths: new Map([[aliasedSource, source]]),
      capturedDirectories: new Set(),
      hardlinkedSources: new Set(),
      assertModuleAvailable,
    });

    expect(lookup.hasSource(source)).toBe(true);
    expect(lookup.resolve(source)).toBe(source);
    expect(assertModuleAvailable).toHaveBeenCalledWith(source);
  });

  it("keeps canonical source keys when the configured alias has a different depth", () => {
    const parent = fs.realpathSync(tempDirs.make("plugin-generation-source-depth-"));
    const sourceRoot = path.join(parent, "packages", "demo");
    const rootDir = path.join(parent, "plugin-link");
    const source = path.join(sourceRoot, "setup.js");
    fs.mkdirSync(sourceRoot, { recursive: true });
    fs.writeFileSync(source, "export default {};\n");
    fs.symlinkSync(sourceRoot, rootDir, process.platform === "win32" ? "junction" : "dir");
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");

    const lookup = createPluginGenerationSourceLookup({
      rootDir,
      sourceRoot,
      capturedRoot: sourceRoot,
      boundaryRoot: sourceRoot,
      capturedPaths: new Map([[source, source]]),
      capturedDirectories: new Set(),
      hardlinkedSources: new Set(),
      assertModuleAvailable: vi.fn(),
    });

    expect(lookup.hasSource(source)).toBe(true);
    expect(lookup.resolve(source)).toBe(source);
  });
});
