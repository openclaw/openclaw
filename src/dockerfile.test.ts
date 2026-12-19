import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUNDLED_PLUGIN_ROOT_DIR } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it } from "vitest";
import { isMap, parseAllDocuments } from "yaml";
import { useAutoCleanupTempDirTracker } from "../test/helpers/temp-dir.js";
import { resolveTestNodeExecPath } from "./test-utils/node-process.js";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function readDockerfile(name = "Dockerfile", collapse = false) {
  const text = await readFile(join(repoRoot, name), "utf8");
  return collapse ? text.replace(/\\\r?\n[ \t]*/g, " ") : text;
}

async function copyTo(source: string, target: string) {
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target, { recursive: true });
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  execFileSync(file, args, { cwd, env: { PATH: process.env.PATH, ...env }, stdio: "pipe" });
}

function expectInOrder(text: string, ...fragments: string[]) {
  let previous = -1;
  for (const fragment of fragments) {
    const index = text.indexOf(fragment);
    expect(index, fragment).toBeGreaterThan(previous);
    previous = index;
  }
}

function expectContains(text: string, ...fragments: string[]) {
  for (const fragment of fragments) {
    expect(text).toContain(fragment);
  }
}

async function stageManifests(body: string, fixture: string, stage: string) {
  const stageRoot = join(fixture, stage);
  const expanded = body.replaceAll("${OPENCLAW_BUNDLED_PLUGIN_DIR}", BUNDLED_PLUGIN_ROOT_DIR);
  for (const [, from, inputs, destination] of expanded.matchAll(
    /^COPY (?:--from=(\S+) )?(.+) (\S+)$/gm,
  )) {
    assert(inputs && destination, "Docker manifest COPY inputs are missing");
    const sourceRoot = from ? join(fixture, from) : repoRoot;
    const destinationRoot = join(stageRoot, destination.startsWith("/") ? "" : "app", destination);
    for (const input of inputs.split(/\s+/)) {
      const source = join(sourceRoot, input);
      const sourceStat = await stat(source);
      const target =
        !sourceStat.isDirectory() && destination.endsWith("/")
          ? join(destinationRoot, basename(input))
          : destinationRoot;
      if (from || sourceStat.isFile()) {
        await copyTo(source, target);
        continue;
      }
      await mkdir(target, { recursive: true });
      const entries = await readdir(source, { withFileTypes: true });
      for (const entry of entries.filter((item) => item.isDirectory())) {
        const files = await readdir(join(source, entry.name));
        for (const file of files.filter(
          (name) => name === "package.json" || name === "openclaw.plugin.json",
        )) {
          await copyTo(join(source, entry.name, file), join(target, entry.name, file));
        }
      }
    }
  }
  return stageRoot;
}

describe("Dockerfile", () => {
  it.runIf(process.platform !== "win32").each(["", "amazon-bedrock,matrix"])(
    "stages locked manifests and optional plugin selection: %j",
    async (selection) => {
      const dockerfile = await readDockerfile("Dockerfile", true);
      const stages = new Map(
        [...dockerfile.matchAll(/^FROM \S+ AS (\S+)\n([\s\S]*?)(?=^FROM |(?![\s\S]))/gm)].map(
          ([, name, body]) => [name, body],
        ),
      );
      const workspaceBody = stages.get("workspace-deps");
      const dependencyBody = stages.get("dependency-inputs");
      assert(workspaceBody && dependencyBody, "Docker dependency input stages are missing");
      const fixture = tempDirs.make("openclaw-docker-workspace-manifests-");
      const workspaceRoot = await stageManifests(workspaceBody, fixture, "workspace-deps");
      const extraction = [...workspaceBody.matchAll(/^RUN (.+)$/gm)]
        .map(([, command]) => command)
        .join("\n")
        .replace(/\/(tmp|out)(?=\/|["\s]|$)/g, `${workspaceRoot}/$1`);
      expect(extraction).not.toBe("");
      run("/bin/sh", ["-eu", "-c", extraction], {
        OPENCLAW_EXTENSIONS: selection,
        OPENCLAW_BUNDLED_PLUGIN_DIR: BUNDLED_PLUGIN_ROOT_DIR,
      });
      const inputsRoot = await stageManifests(dependencyBody, fixture, "dependency-inputs");
      const appRoot = join(inputsRoot, "app");
      const documents = parseAllDocuments(await readFile(join(appRoot, "pnpm-lock.yaml"), "utf8"));
      expect(documents.flatMap((document) => document.errors)).toEqual([]);
      const importers = documents.at(-1)?.get("importers", true);
      assert(isMap(importers), "Application pnpm lockfile importers are missing");
      expect(importers.items.length).toBeGreaterThan(1);
      for (const importer of importers.items) {
        const manifest = join(String(importer.key), "package.json");
        expect(
          await readFile(join(appRoot, manifest)).catch(() => null),
          `Docker dependency inputs are missing ${manifest}`,
        ).toEqual(await readFile(join(repoRoot, manifest)));
      }

      const readPluginDirs = (kind: string) =>
        readFile(join(inputsRoot, `tmp/openclaw-${kind}-plugin-dirs`), "utf8");
      expect(await readPluginDirs("selected")).toBe(selection ? "amazon-bedrock\nmatrix\n" : "");
      const installed = (await readPluginDirs("workspace")).trim().split("\n");
      expect(installed).toContain("telegram");
      expect(installed).not.toContain("facetime");
      expect(installed.includes("matrix")).toBe(Boolean(selection));

      const example = join(appRoot, "examples", "shared-consumer");
      await mkdir(example, { recursive: true });
      await writeFile(
        join(example, "package.json"),
        JSON.stringify({
          name: "shared-consumer",
          dependencies: { "@openclaw/onnx": "workspace:*" },
        }),
      );
      const build = stages.get("build");
      assert(build, "Docker build stage is missing");
      const install = build.match(/^RUN --mount=\S+ (.*pnpm install --frozen-lockfile .*)$/m)?.[1];
      assert(install, "Docker build install is missing");
      expect(build.slice(0, build.indexOf(install))).toMatch(/^ARG OPENCLAW_BUNDLED_PLUGIN_DIR$/m);
      const command = install
        .replace("pnpm install --frozen-lockfile", "pnpm -r list --depth -1 --parseable")
        .replaceAll("/tmp/", `${inputsRoot}/tmp/`);
      const projects = execFileSync("/bin/sh", ["-eu", "-c", command], {
        cwd: appRoot,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          COREPACK_HOME: process.env.COREPACK_HOME,
          COREPACK_ENABLE_NETWORK: "0",
          OPENCLAW_BUNDLED_PLUGIN_DIR: BUNDLED_PLUGIN_ROOT_DIR,
        },
      });
      const root = await realpath(appRoot);
      const workspaces = new Set(
        projects
          .trim()
          .split("\n")
          .map((dir) => relative(root, dir) || "."),
      );
      for (const { key } of importers.items) {
        const dir = String(key);
        if (!selection || !dir.startsWith(`${BUNDLED_PLUGIN_ROOT_DIR}/`)) {
          expect(workspaces.has(dir), dir).toBe(true);
        }
      }
      expect(workspaces.has(`${BUNDLED_PLUGIN_ROOT_DIR}/anthropic-vertex`)).toBe(!selection);
      for (const plugin of ["telegram", "amazon-bedrock", "matrix", "diffs", "feishu", "onnx"]) {
        expect(workspaces.has(`${BUNDLED_PLUGIN_ROOT_DIR}/${plugin}`), plugin).toBe(true);
      }
    },
  );

  it.each([
    { pluginRoot: "extensions", privateQa: false },
    { pluginRoot: "extensions", privateQa: true },
    { pluginRoot: "bundled-plugins", privateQa: false },
    { pluginRoot: "bundled-plugins", privateQa: true },
  ])(
    "stages $pluginRoot test sources with private QA=$privateQa",
    async ({ pluginRoot, privateQa }) => {
      const dockerfile = await readDockerfile("Dockerfile", true);
      const stage = dockerfile.match(/^FROM build AS runtime-build-output\n([\s\S]*?)(?=^FROM )/m);
      assert(stage?.[1], "Missing runtime build output stage");
      const commands = Array.from(stage[1].matchAll(/^RUN (.+)$/gm), ([, command]) => command);
      const fixture = tempDirs.make("docker-runtime-plugin-tests-");
      const plugin = join(fixture, pluginRoot, "fixture");
      await mkdir(plugin, { recursive: true });
      await mkdir(join(fixture, "packages"));
      await writeFile(join(fixture, "selected-plugin-dirs"), privateQa ? "qa-lab\n" : "");
      await writeFile(join(plugin, "index.ts"), "runtime");
      await writeFile(join(plugin, "index.test.ts"), "test");
      await writeFile(join(fixture, "packages", "outside.test.ts"), "outside");

      const script = commands
        .join(" && ")
        .replaceAll("/tmp/openclaw-selected-plugin-dirs", "selected-plugin-dirs");
      run("/bin/sh", ["-eu", "-c", script], { OPENCLAW_BUNDLED_PLUGIN_DIR: pluginRoot }, fixture);

      const expected = privateQa ? ["index.test.ts", "index.ts"] : ["index.ts"];
      expect((await readdir(plugin)).toSorted()).toEqual(expected);
      expect(await readFile(join(fixture, "packages", "outside.test.ts"), "utf8")).toBe("outside");
    },
  );

  it("keeps validated plugin selection outside build-context copies", async () => {
    const dockerfile = await readDockerfile();
    expectInOrder(
      dockerfile,
      "COPY --from=workspace-deps /out/openclaw-selected-plugin-dirs /tmp/openclaw-selected-plugin-dirs",
      "COPY . .",
    );
    expect(dockerfile).not.toContain("/app/.openclaw-selected-plugin-dirs");
    expect(dockerfile).not.toContain("./.openclaw-selected-plugin-dirs");
    expectContains(
      dockerfile,
      'selected_plugin_dirs="$(cat /tmp/openclaw-selected-plugin-dirs)"',
      'OPENCLAW_EXTENSIONS="$(cat /tmp/openclaw-selected-plugin-dirs)"',
    );
  });

  it.each(["Dockerfile", "scripts/docker/cleanup-smoke/Dockerfile"])(
    "runs root lifecycle scripts from %s dependency inputs",
    async (dockerfileName) => {
      const dockerfile = await readDockerfile(dockerfileName, true);
      const installIndex = dockerfile.indexOf("pnpm install --frozen-lockfile");
      expect(installIndex).toBeGreaterThan(-1);
      const fixture = tempDirs.make("openclaw-docker-lifecycle-");
      for (const [, sources, destination] of dockerfile
        .slice(0, installIndex)
        .matchAll(/^COPY (?!-{2})([^\n]+) (\.\/\S*)$/gm)) {
        assert(sources && destination, "Expected local COPY sources and destination");
        const inputs = sources
          .split(/\s+/)
          .filter((s) => s === "package.json" || s.endsWith(".mjs"));
        for (const input of inputs) {
          await copyTo(
            join(repoRoot, input),
            join(fixture, destination, destination.endsWith("/") ? basename(input) : ""),
          );
        }
      }
      const packageJson = JSON.parse(await readFile(join(fixture, "package.json"), "utf8")) as {
        scripts: Record<string, string>;
      };
      const home = join(fixture, "home");
      await mkdir(home);
      const env = { HOME: home, USERPROFILE: home, npm_config_user_agent: "pnpm/12" };
      for (const lifecycle of ["preinstall", "install", "postinstall", "prepare"]) {
        const command = packageJson.scripts[lifecycle];
        if (!command) {
          continue;
        }
        const scriptPath = command.match(/^node (scripts\/[^\s]+)$/)?.[1];
        assert(scriptPath, `Unsupported root lifecycle command: ${command}`);
        const execute = () => run(resolveTestNodeExecPath(), [scriptPath], env, fixture);
        expect.soft(execute, lifecycle).not.toThrow();
      }
    },
  );

  it("normalizes source and plugin modes without chmodding unchanged entries (#199340)", async () => {
    const dockerfile = await readDockerfile("Dockerfile", true);
    const steps = [
      dockerfile.match(/^RUN (find \/app -path \/app\/node_modules .*\{\} \+)$/m)?.[1],
      dockerfile.match(/^RUN (for dir in \/app\/.* done)$/m)?.[1],
    ];
    const root = tempDirs.make("openclaw-dockerfile-modes-");
    const bin = join(root, "bin");
    const app = join(root, "app");
    const log = join(root, "chmod.log");
    await mkdir(bin);
    await writeFile(
      join(bin, "chmod"),
      `#!/bin/sh\nprintf '%s\\n' "$@" >> "${log}"\nexec /bin/chmod "$@"\n`,
      { mode: 0o755 },
    );
    const plugin = join(app, BUNDLED_PLUGIN_ROOT_DIR, "demo");
    const modes: Record<string, [number, number]> = {
      "src/private": [0o700, 0o755],
      "src/none.ts": [0o000, 0o444],
      "src/owner.ts": [0o600, 0o644],
      "src/script.sh": [0o744, 0o755],
      "src/ready.ts": [0o644, 0o644],
      "src/tool": [0o755, 0o755],
      "src/setuid": [0o4755, 0o4755],
      "src/target.ts": [0o600, 0o644],
      "node_modules/dep.js": [0o600, 0o600],
      [`${BUNDLED_PLUGIN_ROOT_DIR}/demo/sub`]: [0o700, 0o755],
      [`${BUNDLED_PLUGIN_ROOT_DIR}/demo/index.js`]: [0o755, 0o644],
      [`${BUNDLED_PLUGIN_ROOT_DIR}/demo/ready.js`]: [0o644, 0o644],
    };
    for (const entry of Object.keys(modes)) {
      const target = join(app, entry);
      await mkdir(dirname(target), { recursive: true });
      if (entry.endsWith("private") || entry.endsWith("sub")) {
        await mkdir(target);
      } else {
        await writeFile(target, "");
      }
    }
    await symlink("target.ts", join(app, "src/link"));
    // Children first, so a 0700/0000 parent never blocks setting the next mode.
    for (const [entry, [mode]] of Object.entries(modes).toReversed()) {
      await chmod(join(app, entry), mode);
    }
    await chmod(plugin, 0o755);
    const runSteps = async () => {
      await writeFile(log, "");
      for (const step of steps) {
        assert(step, "Dockerfile permission step is missing");
        run(
          "/bin/sh",
          [
            "-c",
            step
              .replaceAll("/app", app)
              .replaceAll("${OPENCLAW_BUNDLED_PLUGIN_DIR}", BUNDLED_PLUGIN_ROOT_DIR),
          ],
          { PATH: `${bin}:${process.env.PATH}` },
        );
      }
      return (await readFile(log, "utf8")).split("\n").filter((line) => line.startsWith("/"));
    };

    const changed = await runSteps();
    for (const [entry, [, expected]] of Object.entries(modes)) {
      expect.soft((await stat(join(app, entry))).mode & 0o7777, entry).toBe(expected);
    }
    // The symlink reaches chmod, which follows it to src/target.ts.
    expect(changed.map((path) => path.slice(app.length + 1)).toSorted()).toEqual(
      [
        "src/private",
        "src/none.ts",
        "src/owner.ts",
        "src/script.sh",
        "src/target.ts",
        "src/link",
        `${BUNDLED_PLUGIN_ROOT_DIR}/demo/sub`,
        `${BUNDLED_PLUGIN_ROOT_DIR}/demo/index.js`,
      ].toSorted(),
    );
    // Once normalized, only the symlink reaches chmod again.
    expect(await runSteps()).toEqual([join(app, "src/link")]);
  });

  it("counts primary pub keys before Docker apt fingerprint compare and dearmor", async () => {
    const dockerfile = await readDockerfile("Dockerfile", true);
    expect(dockerfile).toContain('== "fpr" {');
    expect(dockerfile).not.toContain('\\"fpr\\"');
    expect(dockerfile).toMatch(
      /curl -fsSL --connect-timeout 10 --max-time 120\s+https:\/\/download\.docker\.com\/linux\/debian\/gpg -o \/tmp\/docker\.gpg\.asc/u,
    );
    const anchor = dockerfile.indexOf(
      "https://download.docker.com/linux/debian/gpg -o /tmp/docker.gpg.asc",
    );
    const slice = dockerfile.slice(anchor);
    expectContains(slice, '$1 == "pub"', '[ "$docker_gpg_pub_count" != "1" ]');
    expect(slice).not.toContain('\\"pub\\"');
    expectInOrder(slice, "docker_gpg_pub_count=", "actual_fingerprint=", "gpg --dearmor");
  });

  it("keeps the home traversable for custom UIDs and named-volume mount points private", async () => {
    const dockerfile = await readDockerfile();
    const runtime = dockerfile.slice(dockerfile.lastIndexOf("FROM base-runtime"));
    expectInOrder(
      runtime,
      "FROM base-runtime",
      "RUN chmod 0755 /home/node",
      "RUN install -d -m 0755 -o node -g node /home/node/.config",
      "install -d -m 0700 -o node -g node \\",
      "USER node",
    );
    expect(runtime).not.toMatch(/chmod\s+(?:-R\s+0755|0755\s+-R)\s+\/home\/node/u);
    expect(dockerfile).not.toContain("mkdir -p /home/node/.openclaw");
    expectContains(
      dockerfile,
      "stat -c '%U:%G %a' /home/node/.openclaw | grep -qx 'node:node 700'",
      "stat -c '%U:%G %a' /home/node/.openclaw/workspace | grep -qx 'node:node 700'",
      "stat -c '%U:%G %a' /home/node/.config | grep -qx 'node:node 755'",
      "stat -c '%U:%G %a' /home/node/.config/openclaw | grep -qx 'node:node 700'",
    );
  });
});
