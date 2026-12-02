import Module, { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createPluginCapturedPackages,
  createPluginSourceCapture,
  withPluginSourceCaptureDirectory,
  type PluginPackageCapture,
} from "./plugin-package-metadata-capture.js";

const temp = useAutoCleanupTempDirTracker(afterEach);

it.each(["dispose", "disposeAsync"] as const)(
  "%s reclaims canonical path aliases without evicting another capture",
  async (method) => {
    const capture = withPluginSourceCaptureDirectory(temp.make("plugin-cache-owner-"), () =>
      createPluginSourceCapture(),
    );
    const filename = path.join(capture.directory, "module.cjs");
    const owned = new Set([
      filename,
      filename.replaceAll("\\", "/"),
      pathToFileURL(filename).href,
      `${path.dirname(capture.directory)}${path.sep}.${path.sep}${path.basename(capture.directory)}${path.sep}module.cjs`,
      ...(process.platform === "win32" ? [filename.toUpperCase()] : []),
    ]);
    const sibling = `${capture.directory}-sibling${path.sep}module.cjs`;
    const preserved = [sibling, pathToFileURL(sibling).href];
    const cache = createRequire(import.meta.url).cache;
    const record = new Module(filename);
    for (const id of [...owned, ...preserved]) {
      cache[id] = record;
    }
    const pending = capture[method]();
    try {
      expect([...owned].filter((id) => cache[id] !== undefined)).toEqual([]);
      expect(preserved.every((id) => cache[id] === record)).toBe(true);
    } finally {
      await pending;
      for (const id of [...owned, ...preserved]) {
        delete cache[id];
      }
    }
  },
);

function capturedPackage(root: string): PluginPackageCapture {
  return {
    capturedRoot: path.resolve(root),
    sourceRoot: path.resolve(root),
    state: "body",
    materialize() {},
    captureTarget() {},
  };
}

describe("captured package lookup", () => {
  const directory = path.resolve("fixture");
  const packagesOf = (...owners: PluginPackageCapture[]) => {
    const packages = createPluginCapturedPackages(directory);
    for (const owner of owners) {
      packages.add(owner.sourceRoot, owner);
    }
    return packages;
  };
  it.each([
    ["", true],
    ["/./lib/../module.js", true],
    ["/../outside/module.js", false],
    ["-other/module.js", false],
    ["/node_modules", false],
    ["/lib/node_modules/dependency/module.js", false],
    ["/node_modules-other/module.js", true],
  ] as const)("preserves package containment for '%s'", (suffix, matches) => {
    const owner = capturedPackage("fixture/owner");
    const filename = owner.capturedRoot + suffix.replaceAll("/", path.sep);
    expect(packagesOf(owner).find(filename)).toEqual(
      matches ? { owner, root: owner.capturedRoot } : undefined,
    );
  });

  it("keeps package order and resolves dependency links instead of the enclosing package", () => {
    const parent = capturedPackage("fixture/owner");
    const nested = capturedPackage(path.join(parent.capturedRoot, "lib"));
    const link = path.join(parent.capturedRoot, "node_modules", "@scope", "dependency");
    const dependency = capturedPackage("fixture/dependency");
    const packages = packagesOf(parent, nested, dependency);
    packages.link(dependency.sourceRoot, link);

    expect(packages.find(path.join(nested.capturedRoot, "module.js"))).toEqual({
      owner: parent,
      root: parent.capturedRoot,
    });
    expect(packages.find(path.join(link, "module.js"))).toEqual({
      owner: dependency,
      root: link,
    });
  });

  it("observes link additions and retirement on the next lookup", () => {
    const owner = capturedPackage("fixture/owner");
    const link = path.resolve("fixture/late-link");
    const filename = path.join(link, "module.js");
    const packages = packagesOf(owner);
    expect(packages.find(filename)).toBeUndefined();
    packages.link(owner.sourceRoot, link);
    expect(packages.find(filename)).toEqual({ owner, root: link });
    packages.clear();
    expect(packages.find(filename)).toBeUndefined();
  });

  it("resolves a file without visiting unrelated packages", () => {
    // A large plugin closure: hundreds of packages, each also reachable through a dependency link.
    let rootReads = 0;
    const owners = Array.from({ length: 400 }, (_, index) => {
      const owner = capturedPackage(`fixture/package-${index}/node_modules/dependency-${index}`);
      const { capturedRoot } = owner;
      return Object.defineProperty(owner, "capturedRoot", {
        get: () => {
          rootReads++;
          return capturedRoot;
        },
      });
    });
    const packages = packagesOf(...owners);
    for (const [index, owner] of owners.entries()) {
      packages.link(owner.sourceRoot, path.resolve(`fixture/package-0/node_modules/link-${index}`));
    }
    rootReads = 0;
    for (const [index, owner] of owners.entries()) {
      const linked = path.resolve(`fixture/package-0/node_modules/link-${index}/lib/module.js`);
      expect(packages.find(linked)?.owner).toBe(owner);
    }
    expect(rootReads).toBe(0);
  });
});
