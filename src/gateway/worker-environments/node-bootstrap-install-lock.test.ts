import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as commands from "../../process/exec.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import { createNodeBootstrapArtifactProvider } from "./node-bootstrap-artifact.js";

const state = vi.hoisted(() => ({ archive: "", warnings: [] as string[] }));
// mock-isolation: only archive production is replaced; the provider owns lock generation and reuse.
vi.mock("./node-bootstrap-artifact-worker.js", () => ({
  prepareNodeArtifactInWorker: async (
    _kind: string,
    { temporaryRoot, options }: { temporaryRoot: string; options: { install?: "npm" | "bundle" } },
  ) => {
    const tarballPath = path.join(temporaryRoot, "node-runtime.tgz");
    await fs.copyFile(state.archive, tarballPath);
    return {
      tarballPath,
      tarballBytes: 7,
      tarballSha256: "a".repeat(64),
      openclawVersion: "1.0.0",
      buildId: "fixture",
      install: options.install ?? "bundle",
      enabledPluginIds: [],
    };
  },
}));
// mock-isolation: retain logger exports and capture this test's generated warnings only.
vi.mock("../../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logging/subsystem.js")>()),
  createSubsystemLogger: () => ({ warn: (message: string) => state.warnings.push(message) }),
}));
const tempDirs = useAutoCleanupTempDirTracker((cleanup) => afterEach(cleanup));
afterEach(() => {
  vi.restoreAllMocks();
  state.warnings.length = 0;
});

it.each([
  { install: "npm", fail: false },
  { install: "npm", fail: true },
  { install: "bundle", fail: false },
] as const)(
  "caches the archive lock outcome for $install (failure: $fail)",
  async ({ install, fail }) => {
    const root = tempDirs.make("bootstrap-install-lock-");
    state.archive = path.join(root, "original.tgz");
    await fs.writeFile(state.archive, "archive");
    const lock = '{"lockfileVersion":3,"packages":{}}\n';
    // npm is the external boundary: it sees the exact archive and a fresh project, never host credentials.
    const npm = vi
      .spyOn(commands, "runCommandWithTimeout")
      .mockImplementation(async (_argv, options) => {
        if (typeof options === "number" || !options.cwd) {
          throw new Error("Missing npm project");
        }
        expect(await fs.readFile(path.join(options.cwd, "../node-runtime.tgz"), "utf8")).toBe(
          "archive",
        );
        expect(
          JSON.parse(await fs.readFile(path.join(options.cwd, "package.json"), "utf8")),
        ).toEqual({ private: true, dependencies: { openclaw: "file:../node-runtime.tgz" } });
        expect(options.baseEnv).not.toHaveProperty("GH_TOKEN");
        if (!fail) {
          await fs.writeFile(path.join(options.cwd, "package-lock.json"), lock);
        }
        return createCommandResult({
          stderr: fail ? "npm error code EALLOWREMOTE" : "",
          code: fail ? 1 : 0,
        });
      });
    const provider = createNodeBootstrapArtifactProvider({
      install,
      packageRoot: root,
      runningBuildId: "fixture",
      plugins: [],
    });
    try {
      const [first, concurrent] = await Promise.all([provider.prepare(), provider.prepare()]);
      expect(await provider.prepare()).toBe(first);
      expect(concurrent).toBe(first);
      const installLock = await first.installLock;
      expect(npm).toHaveBeenCalledTimes(install === "npm" ? 1 : 0);
      if (install === "bundle") {
        expect(installLock).toBeUndefined();
        expect(state.warnings).toEqual([]);
      } else if (fail) {
        expect(installLock).toBeUndefined();
        expect(state.warnings).toEqual([expect.stringContaining("EALLOWREMOTE")]);
      } else {
        expect(installLock).toMatchObject({
          tarballBytes: Buffer.byteLength(lock),
          tarballSha256: createHash("sha256").update(lock).digest("hex"),
        });
        expect(await fs.readFile(installLock!.tarballPath, "utf8")).toBe(lock);
        expect(state.warnings).toEqual([]);
      }
    } finally {
      await provider.close();
    }
  },
);

it("keeps the runtime archive until the shared lock producer drains on close", async () => {
  const root = tempDirs.make("bootstrap-install-lock-close-");
  state.archive = path.join(root, "original.tgz");
  await fs.writeFile(state.archive, "archive");
  const entered = createDeferredCore<string>();
  const release = createDeferredCore();
  vi.spyOn(commands, "runCommandWithTimeout").mockImplementation(async (_argv, options) => {
    if (typeof options === "number" || !options.cwd) {
      throw new Error("Missing npm project");
    }
    entered.resolve(options.cwd);
    await release.promise;
    await fs.writeFile(path.join(options.cwd, "package-lock.json"), "{}");
    return createCommandResult();
  });
  const provider = createNodeBootstrapArtifactProvider({
    install: "npm",
    packageRoot: root,
    runningBuildId: "fixture",
    plugins: [],
  });
  const pending = provider.prepare();
  const project = await entered.promise;
  const closing = provider.close();
  try {
    const archive = path.join(project, "../node-runtime.tgz");
    expect(await fs.readFile(archive, "utf8")).toBe("archive");
    release.resolve();
    expect(await (await pending).installLock).toBeDefined();
    await closing;
    await expect(fs.access(archive)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    release.resolve();
    await closing;
  }
});
