import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import * as tar from "tar/raw";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as npmCommand from "../../infra/npm-command.js";
import * as commands from "../../process/exec.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import { createNodeBootstrapArtifactProvider } from "./node-bootstrap-artifact.js";
import { prepareNodeBootstrapInstallLock } from "./node-bootstrap-install-lock.js";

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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  state.warnings.length = 0;
});

it("runs standalone npm with the isolated lock environment", async () => {
  vi.stubGlobal("__openclawStandaloneRootUrl", "file:///runtime/");
  const root = tempDirs.make("bootstrap-standalone-");
  const cli = path.join(root, "npm-cli.js");
  await fs.writeFile(
    cli,
    `
    if (process.argv.includes("--package-lock-only")) {
      require("node:fs").writeFileSync("package-lock.json", JSON.stringify({
        mode: process.env.BUN_BE_BUN, home: process.env.HOME,
      }));
    }
  `,
  );
  vi.spyOn(npmCommand, "resolveNpmCommand").mockImplementation((args) => [
    process.execPath,
    cli,
    ...args,
  ]);
  const result = await prepareNodeBootstrapInstallLock({
    tarballPath: path.join(root, "node-runtime.tgz"),
    tarballBytes: 1,
    tarballSha256: "a".repeat(64),
  });
  expect(result, state.warnings.join("\n")).toBeDefined();
  expect(JSON.parse(await fs.readFile(result!.tarballPath, "utf8"))).toEqual({
    mode: "1",
    home: path.join(root, "install-project"),
  });
});

it.each(["defaults", "global denial", "failed policy probe"])(
  "uses effective npm source policy: %s",
  async (policy) => {
    const root = tempDirs.make("bootstrap-real-install-lock-");
    const packageRoot = path.join(root, "package");
    await fs.mkdir(packageRoot);
    const pack = async (name: string, manifest: Record<string, unknown>) => {
      const archive = path.join(root, name);
      await fs.writeFile(path.join(packageRoot, "package.json"), JSON.stringify(manifest));
      await tar.create({ cwd: root, file: archive, gzip: true }, ["package/package.json"]);
      return archive;
    };
    const dependency = await fs.readFile(
      await pack("dependency.tgz", { name: "bootstrap-dependency", version: "1.0.0" }),
    );
    const requests: string[] = [];
    const server = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          requests.push(request.url ?? "");
          response.writeHead(request.url === "/dependency.tgz" ? 200 : 404);
          response.end(request.url === "/dependency.tgz" ? dependency : "not found");
        }),
    });
    try {
      const dependencyUrl = `http://127.0.0.1:${server.claim.port}/dependency.tgz`;
      const tarballPath = await pack("node-runtime.tgz", {
        name: "openclaw",
        version: "1.0.0",
        dependencies: { "bootstrap-dependency": dependencyUrl },
      });
      const globalConfig = path.join(root, "global.npmrc");
      await fs.writeFile(
        globalConfig,
        `update-notifier=false\n${policy !== "defaults" ? "allow-remote=none\n" : ""}`,
      );
      const npmRoot = path.dirname(createRequire(import.meta.url).resolve("npm/package.json"));
      // Isolate the real npm toolchain's effective global config; policy and install both run npm.
      vi.spyOn(npmCommand, "resolveNpmCommand").mockImplementation((args) =>
        policy === "failed policy probe" && args[0] === "config"
          ? [path.join(root, "missing-npm")]
          : [
              process.execPath,
              path.join(npmRoot, "bin/npm-cli.js"),
              ...args,
              `--globalconfig=${globalConfig}`,
            ],
      );
      const bytes = await fs.readFile(tarballPath);
      const lock = await prepareNodeBootstrapInstallLock({
        tarballPath,
        tarballBytes: bytes.length,
        tarballSha256: createHash("sha256").update(bytes).digest("hex"),
      });
      if (policy !== "defaults") {
        expect(lock).toBeUndefined();
        expect(state.warnings).toEqual([expect.stringContaining("EALLOWREMOTE")]);
        expect(requests).toEqual([]);
      } else {
        expect(lock, state.warnings.join("\n")).toBeDefined();
        const contents = await fs.readFile(lock!.tarballPath);
        expect(
          JSON.parse(contents.toString()).packages["node_modules/bootstrap-dependency"],
        ).toMatchObject({
          version: "1.0.0",
          resolved: dependencyUrl,
        });
        expect(lock!.tarballSha256).toBe(createHash("sha256").update(contents).digest("hex"));
        expect(requests).toContain("/dependency.tgz");
        expect(state.warnings).toEqual([]);
      }
      await expect(fs.access(path.join(root, "install-project"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await server.releaseListener();
      await server.claim.release();
    }
  },
);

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
