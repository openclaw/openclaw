import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveExecutablePath } from "../../infra/executable-path.js";
import { snapshotNodeWorkerEnv } from "../../node-host/node-worker-environment.js";
import { createNodeToolchainSetup, nodeToolchainInstallScript } from "./node-toolchain.js";
import { createProjectSeedScript } from "./project-seed-script.js";
import { createProjectSetupScript } from "./project-setup-script.js";
import { REPOSITORY_NODE_REQUIREMENT_SOURCE } from "./repository-node-requirement.generated.js";
import { resolveRepositoryNodeRequirement } from "./repository-node-requirement.js";
import { createPrepareRepositoryNodeScript } from "./repository-node-toolchain.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());
const requireModule = createRequire(import.meta.url);
const resolveBuiltNodeRequirement: typeof resolveRepositoryNodeRequirement = runInNewContext(
  REPOSITORY_NODE_REQUIREMENT_SOURCE,
  {},
  { contextCodeGeneration: { strings: false, wasm: false } },
);
const downloadScript =
  '#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\ncp "$(dirname "$0")/../release.tgz" "$2"\n';
const write = (file: string, text: string, mode = 0o755) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
};
const run = (file: string, args: string[], env: NodeJS.ProcessEnv, input?: string) =>
  execFileSync(file, args, { env, input, encoding: "utf8" }).trim();

function fixture(
  tools: Record<string, string> = Object.fromEntries(
    ["node", "npm", "npx", "corepack"].map((name) => [name, "#!/bin/sh\necho v22.21.1\n"]),
  ),
) {
  const root = tempDirs.make("node-toolchain-");
  const bin = path.join(root, "bin");
  const release = path.join(root, "release");
  write(
    path.join(bin, "uname"),
    '#!/bin/sh\ncase "$1" in -s) echo Linux;; *) echo x86_64;; esac\n',
  );
  for (const [name, script] of Object.entries(tools)) {
    write(path.join(release, "bin", name), script);
  }
  const archive = path.join(root, "release.tgz");
  execFileSync("tar", ["-czf", archive, "-C", root, "release"]);
  const digest = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  write(path.join(bin, "curl"), downloadScript);
  const env = { ...process.env, HOME: root, PATH: bin + path.delimiter + process.env.PATH };
  const home = path.join(root, "session-home");
  const spawns = vi.fn(spawnSync);
  const signals = vi.fn((ms: number) => AbortSignal.timeout(ms));
  function checkout(
    version: string,
    releases: string[],
    packageManager?: string,
    fetchUrls: string[] = [],
  ) {
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(home);
    write(path.join(workspace, ".nvmrc"), version);
    if (packageManager) {
      write(path.join(workspace, "package.json"), JSON.stringify({ packageManager }));
    }
    const index = JSON.stringify(
      releases.map((releaseVersion) => ({ version: `v${releaseVersion}`, files: ["linux-x64"] })),
    );
    const install: (
      workspace: string,
      home: string,
      root: string,
      reusePrepared: boolean,
    ) => Promise<string> = runInNewContext(`(${createPrepareRepositoryNodeScript()})`, {
      require: Object.assign(
        (id: string) => (id === "node:child_process" ? { spawnSync: spawns } : requireModule(id)),
        { resolve: requireModule.resolve },
      ),
      process: { platform: "linux", arch: "x64", execPath: process.execPath, env },
      AbortSignal: { timeout: signals },
      fetch: async (url: string) => {
        fetchUrls.push(url);
        return new Response(
          url.endsWith("index.json")
            ? index
            : `${digest}  node-${url.split("/")[4]}-linux-x64.tar.gz\n`,
        );
      },
    });
    return (reusePrepared = false) => install(workspace, home, root, reusePrepared);
  }
  return { root, bin, digest, env, home, checkout, spawns, signals };
}

function workerCorepack(root: string) {
  const corepack = path.join(root, "worker", "lib", "node_modules", "corepack");
  const file = (name: string, text: string, mode = 0o444) =>
    write(path.join(corepack, name), text, mode);
  file(
    "package.json",
    '{"name":"corepack","engines":{"node":"^22.22.2 || ^24.15.0 || >=26.0.0"},"exports":{"./package.json":"./package.json"}}',
  );
  file(
    "dist/lib/corepack.cjs",
    `const fs = require("node:fs");
const path = require("node:path");
exports.runMain = ([command, ...args]) => {
  if (command !== "enable") {
    console.log(JSON.stringify({ node: process.env.FIXTURE_NODE ?? "worker", argv: [command, ...args] }));
    return;
  }
  fs.appendFileSync(path.join(process.env.HOME, "corepack-enables"), "enable\\n");
  const directory = fs.realpathSync(args[args.indexOf("--install-directory") + 1]);
  const dist = path.join(path.dirname(require.resolve("corepack/package.json")), "dist");
  fs.rmSync(path.join(directory, "pnpm"), { force: true });
  fs.symlinkSync(path.relative(directory, path.join(dist, "pnpm.js")), path.join(directory, "pnpm"));
};
`,
  );
  for (const [name, argv] of [
    ["corepack", "process.argv.slice(2)"],
    ["pnpm", '["pnpm", ...process.argv.slice(2)]'],
  ]) {
    file(
      `dist/${name}.js`,
      `#!/usr/bin/env node\nrequire("./lib/corepack.cjs").runMain(${argv});\n`,
      0o555,
    );
  }
  const bin = path.join(root, "worker", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync("../lib/node_modules/corepack/dist/corepack.js", path.join(bin, "corepack"));
  return bin;
}

it("installs verified bytes, reuses them offline, and repairs a damaged installation", () => {
  const f = fixture();
  const script = `${nodeToolchainInstallScript()}\nopenclaw_install_node "22.21.1" "${f.digest}"\n`;
  const install = () => run("sh", ["-s"], f.env, script);
  const bin = install();
  expect(run(path.join(bin, "node"), ["--version"], process.env)).toBe("v22.21.1");
  write(path.join(f.bin, "curl"), "#!/bin/sh\nexit 99\n");
  expect(install()).toBe(bin);
  fs.appendFileSync(path.join(bin, "node"), "# changed\n");
  expect(() => install()).toThrow(/allow HTTPS access to nodejs.org and retry preparation/);
  write(path.join(f.bin, "curl"), downloadScript);
  expect(install()).toBe(bin);
});

it.each(["npm", "corepack"])(
  "keeps bundle bootstrap offline but repairs missing %s for repository preparation",
  (missing) => {
    const f = fixture();
    fs.symlinkSync(process.execPath, path.join(f.bin, "node"));
    for (const name of ["wc", "tr", "mkdir", "mktemp", "rm", "tar", "sha256sum"]) {
      const executable = resolveExecutablePath(name, {
        env: process.env,
        cwd: process.cwd(),
        useCache: false,
      });
      expect(executable, `fixture tool ${name}`).toBeDefined();
      fs.symlinkSync(executable!, path.join(f.bin, name));
    }
    write(
      path.join(f.bin, "curl"),
      '#!/bin/sh\nprintf attempted > "$HOME/download-attempt"\nexit 17\n',
    );
    if (missing === "corepack") {
      for (const name of ["npm", "npx"]) {
        write(path.join(f.bin, name), "#!/bin/sh\nexit 0\n");
      }
    }
    const env = { ...f.env, PATH: f.bin };
    expect(run("/bin/sh", ["-s"], env, createNodeToolchainSetup(false))).toBe("");
    expect(fs.existsSync(path.join(f.root, "download-attempt"))).toBe(false);
    const input = {
      namespace: "gateway",
      seedKey: "a".repeat(64),
      baseCommit: "b".repeat(40),
      preparationKey: "c".repeat(64),
      cacheKey: "d".repeat(64),
    };
    for (const script of [
      createNodeToolchainSetup(true),
      createProjectSeedScript(input),
      createProjectSetupScript(input),
    ]) {
      fs.rmSync(path.join(f.root, "download-attempt"), { force: true });
      expect(() => run("/bin/sh", ["-s"], env, script)).toThrow(/allow HTTPS access/);
      expect(fs.readFileSync(path.join(f.root, "download-attempt"), "utf8")).toBe("attempted");
    }
  },
);

it("rejects a default-release archive whose digest differs from the source pin", () => {
  const f = fixture();
  write(path.join(f.bin, "node"), "#!/bin/sh\nexit 1\n");
  const result = spawnSync("sh", ["-s"], {
    input: createNodeToolchainSetup(true),
    env: f.env,
    encoding: "utf8",
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(
    "SHA-256 verification failed; check the download proxy and retry preparation",
  );
  expect(fs.readdirSync(path.join(f.root, ".openclaw-worker", "toolchains", "node"))).toEqual([]);
});

it.each([
  ["default", 120_000, 660_000, 60_000],
  ["shorter", 15_000, 16_000, 17_000],
  ["longer", 900_000, 910_000, 920_000],
] as const)(
  "prepares the repository Node version and PATH with configured budget %s",
  async (scenario, metadataMs, installMs, corepackMs) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      scenario === "default"
        ? undefined
        : JSON.stringify({
            "gateway.repository-node-toolchain.release-metadata": metadataMs,
            "gateway.repository-node-toolchain.install": installMs,
            "gateway.repository-node-toolchain.corepack-enable": corepackMs,
          }),
    );
    const f = fixture(
      Object.fromEntries(
        ["node", "npm", "npx", "corepack"].map((name) => [name, "#!/bin/sh\necho v24.22.1\n"]),
      ),
    );
    const fetchUrls: string[] = [];
    const { home, signals, spawns } = f;
    const prepare = f.checkout(
      "24\n",
      ["26.12.1", "24.21.0", "24.22.1"],
      "pnpm@10.11.0",
      fetchUrls,
    );
    const setupPath = await prepare();
    expect(signals.mock.calls).toEqual([[metadataMs], [metadataMs]]);
    expect(spawns).toHaveBeenCalledWith(
      "sh",
      expect.arrayContaining(["-s"]),
      expect.objectContaining({ timeout: installMs }),
    );
    expect(spawns).toHaveBeenCalledWith(
      path.join(home, ".local", "bin", "corepack"),
      expect.arrayContaining(["enable"]),
      expect.objectContaining({ timeout: corepackMs }),
    );
    expect(fetchUrls).toEqual([
      "https://nodejs.org/dist/index.json",
      "https://nodejs.org/dist/v24.22.1/SHASUMS256.txt",
    ]);
    expect(run("node", ["--version"], { PATH: setupPath })).toBe("v24.22.1");
    expect(process.execPath).not.toBe(fs.realpathSync(path.join(home, ".local", "bin", "node")));
    const session = snapshotNodeWorkerEnv({ PATH: "/runtime/bin" }, home);
    expect(session.HOME).toBe(home);
    if (process.platform === "linux") {
      expect(session.PATH).toBe(path.join(home, ".local", "bin") + ":/runtime/bin");
    }
  },
);

it.each([
  ["16.8.0", "worker"],
  ["26.12.1", "repository"],
])(
  "runs worker Corepack for repository Node %s under a Node its engines accept",
  async (version, runner) => {
    const f = fixture({
      node: `#!/bin/sh\nif [ "$1" = --version ]; then echo v${version}; else FIXTURE_NODE=repository exec '${process.execPath}' "$@"; fi\n`,
      npm: `#!/bin/sh\necho ${version}\n`,
      npx: `#!/bin/sh\necho ${version}\n`,
    });
    const corepackBin = workerCorepack(f.root);
    const source = path.join(f.root, "worker/lib/node_modules/corepack");
    fs.mkdirSync(path.join(source, "readonly"), { mode: 0o555 });
    fs.chmodSync(path.join(source, "readonly"), 0o555);
    const outside = path.join(f.root, "outside");
    fs.mkdirSync(outside);
    const targets: Array<{
      target: string;
      contents: string;
      mode: number;
      contentMode: number;
      expected: string;
    }> = [];
    for (const depth of [0, 1, 3]) {
      for (const kind of ["file", "dir"] as const) {
        for (const mode of kind === "file" ? [0o400, 0o640, 0o644] : [0o500, 0o550, 0o755]) {
          const label = [depth, kind, mode.toString(8)].join("-");
          const target = path.join(outside, label);
          if (kind === "dir") {
            fs.mkdirSync(target);
          }
          const contents = kind === "dir" ? path.join(target, "keep.txt") : target;
          const expected = "outside copy " + label;
          const contentMode = kind === "dir" ? 0o644 : mode;
          write(contents, expected, contentMode);
          fs.chmodSync(contents, contentMode);
          if (kind === "dir") {
            fs.chmodSync(target, mode);
          }
          const linkDirectory = path.join(source, ...Array.from({ length: depth }, () => "nested"));
          fs.mkdirSync(linkDirectory, { recursive: true });
          fs.symlinkSync(target, path.join(linkDirectory, label), kind);
          targets.push({ target, contents, mode, contentMode, expected });
        }
      }
    }
    const assertOutside = () => {
      for (const { target, contents, mode, contentMode, expected } of targets) {
        expect(fs.statSync(target).mode & 0o777, expected).toBe(mode);
        if (contents !== target) {
          expect(fs.statSync(contents).mode & 0o777, expected).toBe(contentMode);
        }
        expect(fs.readFileSync(contents, "utf8")).toBe(expected);
      }
    };
    f.env.PATH = corepackBin + path.delimiter + f.env.PATH;
    vi.stubEnv("PATH", corepackBin + path.delimiter + process.env.PATH);
    const { home } = f;
    const fetchUrls: string[] = [];
    const prepare = f.checkout(`${version}\n`, [version], "pnpm@10.11.0", fetchUrls);
    try {
      const firstPath = await prepare();
      assertOutside();
      const corepack = path.join(home, ".local/bin/corepack");
      const originalInode = fs.statSync(corepack).ino;
      const enables = () => fs.readFileSync(path.join(home, "corepack-enables"), "utf8");
      expect(enables()).toBe("enable\n");
      fetchUrls.length = 0;
      const setupPath = await prepare(true);
      expect(setupPath).toBe(firstPath);
      expect(fetchUrls).toEqual([]);
      expect(enables()).toBe("enable\n");
      expect(fs.statSync(corepack).ino).toBe(originalInode);
      for (const invalidate of [
        () => fs.unlinkSync(path.join(home, ".local/bin/pnpm")),
        () => write(path.join(f.root, "workspace/.nvmrc"), `>=${version}\n`),
        () =>
          write(
            path.join(f.root, "workspace/package.json"),
            JSON.stringify({ packageManager: "pnpm@10.12.0" }),
          ),
      ]) {
        const previousEnables = enables();
        invalidate();
        fetchUrls.length = 0;
        expect(await prepare(true)).toBe(setupPath);
        expect(fetchUrls).toHaveLength(2);
        expect(enables()).toBe(previousEnables + "enable\n");
        assertOutside();
        expect(fs.existsSync(path.join(home, ".local/bin/pnpm"))).toBe(true);
      }
      if (runner === "worker") {
        expect(
          fs.statSync(path.join(home, ".local/lib/openclaw-corepack/readonly")).mode & 0o777,
        ).toBe(0o700);
      }
      expect(fs.statSync(path.join(source, "readonly")).mode & 0o777).toBe(0o555);
      const shell = (command: string) =>
        run("sh", ["-c", command], { PATH: setupPath, HOME: home });
      expect(shell("node --version")).toBe(`v${version}`);
      expect(
        JSON.parse(
          shell('corepack enable --install-directory "$HOME/.local/bin" && pnpm --version'),
        ),
      ).toEqual({ node: runner, argv: ["pnpm", "--version"] });
      assertOutside();
    } finally {
      for (const { target } of targets) {
        fs.chmodSync(target, 0o700);
      }
    }
  },
);
it.each([
  [{ ".nvmrc": "# Node version\nv22.21.1 # pinned", ".node-version": "24" }, "v22.21.1"],
  [{ ".node-version": "22.21\n" }, "22.21"],
  [{ ".tool-versions": "python 3.13\nnodejs 22.21.1\n" }, "22.21.1"],
  [{ "mise.toml": '[tools] # versions\nnode = "lts/*"\n[env]\nnode = "other"' }, "lts/*"],
  [{ "package.json": '{"engines":{"node":">=20 <23"}}' }, ">=20 <23"],
  [{ "package.json": '{"engines":{"node":22}}' }, undefined],
])("resolves checkout declarations", (files, expected) => {
  expect(resolveRepositoryNodeRequirement(files)).toBe(expected);
  expect(resolveBuiltNodeRequirement(files)).toBe(expected);
});
