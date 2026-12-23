import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import { writePersistedInstalledPluginIndexInstallRecordsWithLease } from "../plugins/installed-plugin-index-records.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { startRuntimePty } from "../tui/tui-pty-test-support.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function createPluginWithDependency(
  root: string,
  dependencies: Record<string, string> = { "held-dependency": "1.0.0" },
) {
  const project = path.join(root, "package");
  await fs.mkdir(project);
  const files = {
    "package.json": JSON.stringify({
      name: "interrupt-fixture",
      version: "1.0.0",
      type: "module",
      dependencies,
      openclaw: { extensions: ["./index.js"] },
    }),
    "openclaw.plugin.json": JSON.stringify({
      id: "interrupt-fixture",
      configSchema: { type: "object", additionalProperties: false, properties: {} },
    }),
    "index.js": 'export default { id: "interrupt-fixture", register() {} };\n',
  };
  for (const [name, contents] of Object.entries(files)) {
    await fs.writeFile(path.join(project, name), contents);
  }
  return project;
}

function commitAll(cwd: string) {
  const identity = ["-c", "user.name=t", "-c", "user.email=test@example.com"];
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", [...identity, "commit", "-qm", "fixture"], { cwd });
}

it.skipIf(process.platform === "win32").for([
  { command: "plugins install <archive>", held: "/held-dependency", stop: "SIGTERM", code: 143 },
  { command: "plugins install git:", held: "/held-dependency", stop: "SIGHUP", code: 129 },
  { command: "plugins install npm:", held: "/interrupt-fixture", stop: "SIGTERM", code: 143 },
  { command: "channels add", held: "/held-dependency", stop: "SIGHUP", code: 129 },
  { command: "plugins uninstall", held: "/held-dependency", stop: "SIGTERM", code: 143 },
] as const)(
  "stops npm and gives back the plugin lock on $stop during $command",
  async ({ command, held, stop, code }, { signal }) => {
    const root = tempDirs.make("openclaw-plugin-install-interrupt-");
    const project = await createPluginWithDependency(root);
    if (command === "plugins install git:") {
      commitAll(project);
    }
    const archive = path.join(root, "interrupt-fixture.tgz");
    execFileSync("tar", ["-czf", archive, "package"], { cwd: root });
    const install = (spec: string) => [
      "plugins",
      "install",
      spec,
      "--force",
      "--accept-capabilities",
    ];
    const args = {
      "plugins install <archive>": install(archive),
      "plugins install git:": install(`git:file://${project}`),
      "plugins install npm:": install("npm:interrupt-fixture"),
      "channels add": ["channels", "add", "--channel", "discord", "--token", "fixture"],
      "plugins uninstall": ["plugins", "uninstall", "interrupt-fixture", "--force"],
    }[command];
    const stateDir = path.join(root, "state");
    const arrived = createDeferred<IncomingMessage>();
    const registry = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        createServer((request, response) => {
          if (request.url === held) {
            arrived.resolve(request);
          } else {
            response.writeHead(404).end();
          }
        }),
    });
    try {
      await fs.writeFile(
        path.join(root, ".npmrc"),
        `registry=http://127.0.0.1:${registry.claim.port}/\n`,
      );
      const env = {
        ...process.env,
        HOME: root,
        NODE_DISABLE_COMPILE_CACHE: "1",
        NODE_ENV: undefined,
        NODE_OPTIONS: undefined,
        OPENCLAW_ALLOW_PLUGIN_INSTALL_OVERRIDES: "1",
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        OPENCLAW_HIDE_BANNER: "1",
        OPENCLAW_HOME: root,
        OPENCLAW_NO_RESPAWN: "1",
        OPENCLAW_PLUGIN_INSTALL_OVERRIDES: JSON.stringify({ discord: `npm-pack:${archive}` }),
        OPENCLAW_STATE_DIR: stateDir,
        VITEST: undefined,
        VITEST_POOL_ID: undefined,
        VITEST_WORKER_ID: undefined,
      };
      const npmRoot = path.join(stateDir, "npm");
      const installPath = path.join(npmRoot, "node_modules", "interrupt-fixture");
      if (command === "plugins uninstall") {
        await fs.cp(project, installPath, { recursive: true });
        await fs.writeFile(
          path.join(npmRoot, "package.json"),
          JSON.stringify({
            private: true,
            dependencies: { "interrupt-fixture": "1.0.0", "held-dependency": "1.0.0" },
          }),
        );
        await withPluginLifecycleLease({ env }, (lease) =>
          writePersistedInstalledPluginIndexInstallRecordsWithLease(
            { "interrupt-fixture": { source: "npm", spec: "interrupt-fixture", installPath } },
            { env, lease },
          ),
        );
      }
      let npmStopped: Promise<unknown> | undefined;
      const result = await runCliProcessChild({
        nodeArgs: ["--import", "tsx", path.resolve("src", "entry.ts"), ...args],
        env,
        interact: async (child) => {
          const request = await Promise.race([
            arrived.promise,
            once(child, "exit").then(() => undefined),
          ]);
          if (request) {
            npmStopped = once(request.socket, "close");
            child.kill(stop);
          }
        },
      });
      expect({ code: result.code, signal: result.signal }).toEqual({ code, signal: null });
      expect(result.stderr).not.toContain("hook fallback");
      await npmStopped;
      await withPluginLifecycleLease({ env, waitMs: 0 }, async (lease) => lease.assertOwned());
      const files = (await listDirectoryTreeStrict(stateDir)).map((entry) => entry.relativePath);
      expect(files.filter((file) => file.includes(".openclaw-install-stage-"))).toEqual([]);
      if (command === "plugins uninstall") {
        expect(await fs.readdir(installPath)).toContain("package.json");
      }
    } finally {
      registry.listener.closeAllConnections();
      await registry.releaseListener();
      await registry.claim.release();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "lets ssh ask for a key passphrase on the terminal and stops it with the install",
  async () => {
    const root = tempDirs.make("openclaw-plugin-install-prompt-");
    const dependency = path.join(root, "dependency");
    await fs.mkdir(dependency);
    await fs.writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "private-dependency", version: "1.0.0" }),
    );
    commitAll(dependency);
    await createPluginWithDependency(root, {
      "private-dependency": "git+ssh://git@host.invalid/private-dependency.git",
    });
    const archive = path.join(root, "interrupt-fixture.tgz");
    execFileSync("tar", ["-czf", archive, "package"], { cwd: root });
    const ssh = path.join(root, "ssh");
    const sshPid = path.join(root, "ssh.pid");
    await fs.writeFile(
      ssh,
      `#!/bin/sh
echo $$ > '${sshPid}'
exec 3<>/dev/tty || exit 255
printf 'Passphrase: ' >&3
read -r answer <&3
[ "$answer" = secret ] || exit 255
exec git-upload-pack '${dependency}/.git'
`,
      { mode: 0o755 },
    );
    await fs.writeFile(path.join(root, ".gitconfig"), `[core]\n\tsshCommand = ${ssh}\n`);
    const env = {
      ...process.env,
      HOME: root,
      NODE_ENV: undefined,
      NODE_OPTIONS: undefined,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_HIDE_BANNER: "1",
      OPENCLAW_HOME: root,
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      VITEST: undefined,
      VITEST_POOL_ID: undefined,
      VITEST_WORKER_ID: undefined,
    };
    const cliPid = path.join(root, "cli.pid");
    const shell = path.join(root, "shell");
    await fs.writeFile(
      shell,
      `sh -c 'echo $$ > "$0"; exec "$@"' '${cliPid}' "$@"
echo "install ended with $?"
read -r _
`,
    );
    const install = async () =>
      await startRuntimePty(
        "/bin/sh",
        [
          shell,
          process.execPath,
          "--import",
          "tsx",
          path.resolve("src", "entry.ts"),
          "plugins",
          "install",
          archive,
          "--force",
          "--accept-capabilities",
        ],
        { cwd: process.cwd(), env, exitTimeoutMs: 30_000, outputTimeoutMs: 30_000 },
      );

    const stopped = await install();
    try {
      await stopped.waitForOutput("Passphrase:");
      process.kill(Number(await fs.readFile(cliPid, "utf8")), "SIGTERM");
      await stopped.waitForOutput("install ended with 143");
      if (process.platform === "linux") {
        expect(isPidAlive(Number(await fs.readFile(sshPid, "utf8")))).toBe(false);
      }
    } finally {
      await stopped.dispose();
    }
    await withPluginLifecycleLease({ env, waitMs: 0 }, async (lease) => lease.assertOwned());

    const answered = await install();
    try {
      let asked = 0;
      const answer = () => {
        while (answered.visibleOutput().split("Passphrase:").length - 1 > asked) {
          asked += 1;
          void answered.write("secret\r");
        }
      };
      answered.onOutput(answer);
      answer();
      await answered.waitForOutput("install ended with 0");
      expect(answered.visibleOutput()).toContain("Installed plugin: interrupt-fixture");
    } finally {
      await answered.dispose();
    }
  },
);
