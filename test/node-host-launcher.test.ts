import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveNodeProgramArguments } from "../src/daemon/program-args.js";
import { buildSystemdUnit, parseSystemdExecStart } from "../src/daemon/systemd-unit.js";
import { stageLauncherFixture } from "./helpers/openclaw-launcher-fixture.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
const processes = new Map<ChildProcessWithoutNullStreams, Promise<unknown>>();
let bootstrapSource: string;
let launcherClientSource: string;

beforeAll(async () => {
  const compile = async (entry: string) => {
    const built = await esbuild({
      bundle: true,
      entryPoints: [path.resolve(entry)],
      // Match the real tsdown build: native loaders stay external. The bootstrap now
      // reaches the release lease, which pulls in pid-alive's native process helpers.
      external: [
        "@openclaw/fs-safe",
        "@openclaw/fs-safe/*",
        "@openclaw/proc-safe",
        "@openclaw/proc-safe/*",
      ],
      format: "esm",
      platform: "node",
      target: "node24",
      banner: {
        // Alias the injected createRequire so it does not collide with the same-named
        // import that pid-alive's FreeBSD process-identity helper brings into the bundle.
        js: 'import { createRequire as __ocCreateRequire } from "node:module"; const require = __ocCreateRequire(import.meta.url);',
      },
      write: false,
    });
    const output = built.outputFiles[0];
    if (!output) {
      throw new Error(`The ${entry} fixture did not compile.`);
    }
    return output.text;
  };
  [bootstrapSource, launcherClientSource] = await Promise.all([
    compile("src/node-host/launcher-bootstrap.ts"),
    compile("src/node-host/launcher-client.ts"),
  ]);
});

afterEach(async () => {
  await Promise.all(
    [...processes].map(async ([child, closed]) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      await closed;
    }),
  );
  processes.clear();
});

async function writePackage(
  root: string,
  version: string,
  body: string,
  schema = 1,
  capabilities: { runtimeLease?: boolean } = {},
) {
  await fs.mkdir(root, { recursive: true });
  await stageLauncherFixture(root);
  await fs.writeFile(path.join(root, "dist", "node-host-launcher-bootstrap.js"), bootstrapSource);
  await fs.writeFile(path.join(root, "dist", "launcher-client.js"), launcherClientSource);
  await fs.symlink(
    path.resolve("node_modules"),
    path.join(root, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "openclaw",
      type: "module",
      version,
      openclaw: {
        nodeLauncherTransport: "byte-pipe-v1",
        ...(capabilities.runtimeLease === false ? {} : { nodeRuntimeLease: 1 }),
        schemaVersions: { state: schema, agent: schema },
      },
    }),
  );
  await fs.writeFile(
    path.join(root, "dist", "entry.js"),
    `
import fs from 'node:fs';
import {
  getManagedNodeHostStatePath,
  isNodeHostLauncherChild,
  notifyNodeHostLauncherReady,
  requestNodeHostLauncherBootstrap,
  requestNodeHostLauncherRestart,
  setNodeHostLauncherRestartArguments,
} from './launcher-client.js';
const version = ${JSON.stringify(version)};
const report = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const ready = () => notifyNodeHostLauncherReady(version);
const restart = () => requestNodeHostLauncherRestart({ runtimeRoot: process.env.TEST_RUNTIME_ROOT, version: process.env.TEST_VERSION });
async function restartAndExit(failureLabel, successCode = 0, failureCode = 2) {
  try {
    await restart();
    report({ok: true});
    process.exit(successCode);
  } catch (error) {
    report({ok: false, error: error.message});
    if (failureLabel) report(failureLabel);
    process.exit(failureCode);
  }
}
${body}
`,
  );
  return root;
}

async function fixture(body = "throw new Error('the selected runtime must own the run');") {
  const root = temporary.make("node-launcher-");
  const base = await writePackage(path.join(root, "base"), "2026.9.1", body);
  const stateDir = path.join(root, "state");
  const runtimeDirectory = path.join(stateDir, "node-runtime");
  // Install order is release age: each generation is stamped when it is staged.
  let installedAt = Date.now() - 7 * 24 * 60 * 60 * 1_000;
  const release = async (
    source: string,
    version = "2026.9.2",
    schema = 1,
    capabilities: { runtimeLease?: boolean } = {},
  ) => {
    const prefix = path.join(runtimeDirectory, "releases", version);
    const packageRoot = path.join(prefix, "lib", "node_modules", "openclaw");
    await writePackage(packageRoot, version, source, schema, capabilities);
    installedAt += 60_000;
    const stamp = new Date(installedAt);
    await fs.utimes(prefix, stamp, stamp);
    return { prefix, packageRoot, version };
  };
  const current = path.join(runtimeDirectory, "current");
  const select = async (prefix: string, options: { stale?: boolean } = {}) => {
    await fs.unlink(current).catch(() => {});
    await fs.symlink(prefix, current, process.platform === "win32" ? "junction" : "dir");
    if (options.stale) {
      const old = new Date(Date.now() - 13 * 60 * 60 * 1_000);
      await fs.lutimes(current, old, old);
    }
  };
  const run = (env: NodeJS.ProcessEnv = {}, args = ["node", "run"], execArgv: string[] = []) =>
    runProgram(
      base,
      stateDir,
      [process.execPath, ...execArgv, path.join(base, "openclaw.mjs"), ...args],
      env,
    );
  const update = (
    candidate: Awaited<ReturnType<typeof release>>,
    env: NodeJS.ProcessEnv = {},
    args?: string[],
    execArgv?: string[],
  ) =>
    run(
      {
        TEST_RUNTIME_ROOT: candidate.prefix,
        TEST_VERSION: candidate.version,
        TEST_CURRENT: current,
        TEST_ATTEMPT: path.join(root, "attempt"),
        ...env,
      },
      args,
      execArgv,
    );
  return {
    root,
    base,
    stateDir,
    runtimeDirectory,
    current,
    release,
    select,
    run,
    update,
    state: path.join(stateDir, "state", "openclaw.sqlite"),
    lock: path.join(runtimeDirectory, "activation.lock"),
  };
}

function runProgram(
  base: string,
  stateDir: string,
  programArguments: string[],
  extraEnv: NodeJS.ProcessEnv = {},
) {
  const [command, ...args] = programArguments;
  if (!command) {
    throw new Error("The service definition did not contain an executable.");
  }
  const child = spawn(command, args, {
    cwd: base,
    env: {
      ...process.env,
      HOME: path.join(stateDir, "home"),
      OPENCLAW_CONFIG_PATH: undefined,
      OPENCLAW_CONTAINER: undefined,
      OPENCLAW_HOME: undefined,
      OPENCLAW_PROFILE: undefined,
      OPENCLAW_STATE_DIR: stateDir,
      NODE_COMPILE_CACHE: undefined,
      ...extraEnv,
    },
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
  processes.set(child, done);
  return { child, done, output: () => stdout };
}

it.each(["commit", "disconnect"])(
  "keeps a resumed node unstarted until its launcher %s",
  async (handoff) => {
    const staged = await fixture("report({ entered: true });");
    const child = spawn(
      process.execPath,
      [
        path.join(staged.base, "openclaw.mjs"),
        "--openclaw-node-host-resume-child",
        "device-test",
        "node",
        "run",
        "--ephemeral",
        "--resume-device",
        "device-test",
      ],
      {
        cwd: staged.base,
        env: {
          ...process.env,
          HOME: staged.root,
          OPENCLAW_STATE_DIR: staged.stateDir,
          NODE_DISABLE_COMPILE_CACHE: "1",
        },
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      },
    );
    let output = "";
    let stderr = "";
    assert(child.stderr);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    assert(child.stdout);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    const exited = once(child, "exit");
    const joined = Promise.all([exited, finished(child.stdout), finished(child.stderr)]);
    try {
      const ready = await Promise.race([
        once(child, "message").then(([message]) => message),
        exited.then(([code]) => ({ exitedBeforeHandoff: code })),
      ]);
      expect(ready, stderr).toEqual({
        type: "openclaw.node.resume-ready",
        deviceId: "device-test",
      });
      expect(output).toBe("");
      if (handoff === "commit") {
        child.send({ type: "openclaw.node.resume-commit", deviceId: "device-test" });
      } else {
        child.disconnect();
      }
      const [[code]] = await joined;
      expect(code).toBe(handoff === "commit" ? 0 : 1);
      expect(output).toBe(handoff === "commit" ? '{"entered":true}\n' : "");
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await joined;
    }
  },
);

const requestUpdate = "await ready(); await restartAndExit();";
const restartingRuntime = (onRepeat: string) => `
if (fs.existsSync(process.env.TEST_ATTEMPT)) {
  ${onRepeat}
} else {
  fs.writeFileSync(process.env.TEST_ATTEMPT, 'started');
  ${requestUpdate}
}
`;
const jsonLines = (stdout: string) =>
  stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

async function completed(process: ReturnType<typeof runProgram>, code = 0) {
  const result = await process.done;
  expect(result.code, result.stderr).toBe(code);
  return result;
}

async function expectSelection(selector: string, prefix: string, mtime?: number) {
  expect(await fs.realpath(selector)).toBe(await fs.realpath(prefix));
  if (mtime !== undefined) {
    expect((await fs.lstat(selector)).mtimeMs).toBe(mtime);
  }
}

const expectMissing = (file: string) => expect(fs.access(file)).rejects.toThrow();

async function windowsSelectorFixture(root: string, current: string, failure: string) {
  const preload = path.join(root, "windows-selector.mjs");
  await fs.writeFile(
    preload,
    `
import fs from 'node:fs';
const current = process.env.TEST_CURRENT;
const previous = current + '.previous';
const rename = fs.renameSync;
fs.renameSync = (source, destination) => {
  if (destination === current) {
    if (fs.existsSync(destination)) {
      throw Object.assign(new Error('Windows cannot replace an existing directory junction'), {code:'EPERM'});
    }
    if ((source.endsWith('.next') && process.env.TEST_RENAME_FAILURE?.endsWith('fails')) ||
        (source === previous && process.env.TEST_RENAME_FAILURE === 'rollback-fails')) {
      throw Object.assign(new Error('injected selector rename failure'), {code:'EACCES'});
    }
  }
  const result = rename(source, destination);
  if (source === current && process.env.TEST_RENAME_FAILURE === 'crash') {
    process.exit(91);
  }
  return result;
};
`,
  );
  return {
    execArgv: ["--import", pathToFileURL(preload).href],
    env: {
      TEST_CURRENT: current,
      TEST_RENAME_FAILURE: failure,
    },
  };
}

describe("managed node launcher", () => {
  it("acknowledges large bootstrap data using the supported transport", async () => {
    const payloadSize = process.platform === "win32" ? 8000 : 80000;
    const f = await fixture(`
if (!process.env.TEST_BOOTSTRAPPED) {
  await requestNodeHostLauncherBootstrap({execArgv: [], env: {...process.env, TEST_BOOTSTRAPPED:'1', TEST_LARGE:'x'.repeat(${payloadSize})}});
  process.exit(0);
}
await ready();
report({nativeIPC: typeof process.send === 'function', length: process.env.TEST_LARGE.length});
`);
    const result = await f.run().done;
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      nativeIPC: process.platform === "win32" || Boolean(process.versions.bun),
      length: payloadSize,
    });
  });

  it.skipIf(process.platform === "win32" || Boolean(process.versions.bun))(
    "fails closed when a launcher frame exceeds its bound",
    async () => {
      const f = await fixture(`
const channel = process[Symbol.for('openclaw.node-host.launcher-channel')];
const header = Buffer.alloc(4); header.writeUInt32BE(1024 * 1024 + 1);
channel.stream.write(header);
channel.ref();
`);
      const result = await f.run().done;
      expect(result.signal).toBe("SIGTERM");
      expect(result.stdout).toBe("");
    },
  );

  it("runs the stored node service command through a live launcher parent", async () => {
    const f = await fixture(`
await ready();
report({pid: process.pid, parentPid: process.ppid, launcherChild: isNodeHostLauncherChild(), argv: process.argv.slice(2)});
process.exit(0);
`);
    const legacyEntrypoint = path.join(f.base, "dist", "index.js");
    await fs.writeFile(legacyEntrypoint, "await import('./entry.js');\n");
    const command = await resolveNodeProgramArguments({
      cliEntrypoint: legacyEntrypoint,
      host: "127.0.0.1",
      port: 18789,
      runtime: "node",
      runtimePath: process.execPath,
    });
    const definitionPath = path.join(f.root, "openclaw-node.service");
    await fs.writeFile(definitionPath, buildSystemdUnit(command));
    const definition = await fs.readFile(definitionPath, "utf8");
    const execStart = definition.split("\n").find((line) => line.startsWith("ExecStart="));
    expect(execStart).toBeDefined();
    const storedArguments = parseSystemdExecStart(execStart!.slice("ExecStart=".length));
    const service = runProgram(f.base, f.stateDir, storedArguments);
    const result = await completed(service);
    const child = JSON.parse(result.stdout.trim());
    expect(child).toMatchObject({
      parentPid: service.child.pid,
      launcherChild: true,
      argv: ["node", "run", "--host", "127.0.0.1", "--port", "18789"],
    });
    expect(child.pid).not.toBe(service.child.pid);
  });

  it("rejects private managed-child arguments without supervisor IPC", async () => {
    const f = await fixture("throw new Error('private arguments must not reach the entry point');");
    const result = await f.run({}, ["--openclaw-node-host-managed-child", f.state, "node", "run"])
      .done;
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("requires a supervisor connection");
  });

  it.each([[["connect"]], [["node", "join"]]])(
    "%j restarts with paired arguments and revokes managed state when the healthy candidate disconnects",
    async (command) => {
      const f = await fixture(`
await setNodeHostLauncherRestartArguments(['node', 'run', '--display-name', 'paired']);
${requestUpdate}
`);
      const candidate = await f.release(`
if (!process.env.TEST_CANDIDATE_BOOTSTRAPPED) {
  await requestNodeHostLauncherBootstrap({ execArgv: [...process.execArgv, '--disable-warning=ExperimentalWarning'], env: {...process.env, TEST_CANDIDATE_BOOTSTRAPPED:'1'} });
  process.exit(0);
}
await ready();
setTimeout(async () => {
  const first = fs.lstatSync(process.env.TEST_CURRENT).mtimeMs;
  await ready();
  setTimeout(() => {
    const state = getManagedNodeHostStatePath() ?? null;
    process.disconnect();
    report({ argv: process.argv.slice(2), first, second: fs.lstatSync(process.env.TEST_CURRENT).mtimeMs, cwd: process.cwd(), state, disconnectedState: getManagedNodeHostStatePath() ?? null, execArgv: process.execArgv });
    process.exit(0);
  }, 30);
}, 30);
`);
      const manifestPath = path.join(candidate.packageRoot, "package.json");
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      delete manifest.openclaw.nodeLauncherTransport;
      await fs.writeFile(manifestPath, JSON.stringify(manifest));
      const result = await completed(
        f.update(candidate, {}, [...command, "one-use-code", "--profile", "work", "--no-color"]),
      );
      const lines = jsonLines(result.stdout);
      expect(lines[0]).toMatchObject({ ok: true });
      expect(lines[1]).toMatchObject({
        argv: ["--profile", "work", "--no-color", "node", "run", "--display-name", "paired"],
        cwd: f.base,
        state: f.state,
        disconnectedState: null,
        execArgv: ["--disable-warning=ExperimentalWarning"],
      });
      expect(lines[1].first).toBe(lines[1].second);
      await expectSelection(f.current, candidate.prefix);
      await expectMissing(f.lock);
    },
  );

  it("keeps an authenticated candidate serving when its selector cannot be persisted", async () => {
    const f = await fixture();
    const previous = await f.release(
      restartingRuntime("report('fallback-started'); process.exit(9);"),
      "2026.9.1",
    );
    const candidate = await f.release(`
fs.mkdirSync(process.env.TEST_CURRENT + '.' + process.ppid + '.next');
report('candidate-work-started');
await ready();
setTimeout(() => {
  report('candidate-work-complete');
  process.exit(0);
}, 100);
`);
    await f.select(previous.prefix, { stale: true });
    const before = await fs.lstat(f.current);
    const result = await completed(f.update(candidate));
    expect(result.stdout).toContain('"candidate-work-started"');
    expect(result.stdout).toContain('"candidate-work-complete"');
    expect(result.stdout).not.toContain("fallback-started");
    expect(result.stderr).toContain("could not remove the staged node selector");
    expect(result.stderr).toMatch(/could not record the updated node runtime: [^\n]*\bsymlink\b/);
    await expectSelection(f.current, previous.prefix, before.mtimeMs);
    await expectMissing(f.lock);
  });

  it.each(["publish-fails", "rollback-fails", "crash"])(
    "preserves Windows runtime selection across replacement and restart (%s)",
    async (failure) => {
      const body = `
if (process.env.TEST_SELECT_ONLY || version === process.env.TEST_VERSION) {
  await ready();
  report({version});
} else {
  ${requestUpdate}
}
`;
      const f = await fixture();
      const previous = await f.release(body);
      const candidate = await f.release(body, "2026.9.3");
      await f.select(previous.prefix, { stale: true });
      const previousMtime = (await fs.lstat(f.current)).mtimeMs;
      const { env, execArgv } = await windowsSelectorFixture(f.root, f.current, failure);
      const result = await completed(
        f.update(candidate, env, undefined, execArgv),
        failure === "crash" ? 91 : 0,
      );
      const backup = `${f.current}.previous`;
      const interrupted = failure === "rollback-fails" || failure === "crash";
      const persisted = interrupted ? backup : f.current;
      await expectSelection(persisted, previous.prefix, previousMtime);
      await expectMissing(interrupted ? f.current : backup);
      if (failure === "rollback-fails") {
        expect(result.stderr).toContain(backup);
      }
      const restarted = await completed(
        f.run(
          { ...env, TEST_SELECT_ONLY: "1", TEST_RENAME_FAILURE: undefined },
          undefined,
          execArgv,
        ),
      );
      expect(JSON.parse(restarted.stdout.trim())).toEqual({
        version: "2026.9.2",
      });
      if (interrupted) {
        if (failure === "crash") {
          await fs.unlink(f.lock);
        }
        await completed(
          f.update(candidate, { ...env, TEST_RENAME_FAILURE: undefined }, undefined, execArgv),
        );
        await expectSelection(f.current, candidate.prefix);
        await expectMissing(backup);
      }
      await expectMissing(f.lock);
    },
  );

  it("prunes releases older than the previous activation and their stale leases", async () => {
    const f = await fixture();
    const oldest = await f.release("throw new Error('oldest must not launch');", "2026.9.0");
    const leases = path.join(f.runtimeDirectory, "releases", ".leases", "2026.9.0");
    await fs.mkdir(leases, { recursive: true });
    await fs.writeFile(path.join(leases, "999999-unknown-abcdef12"), "");
    const previous = await f.release(restartingRuntime("process.exit(0);"), "2026.9.1");
    await f.select(previous.prefix, { stale: true });
    const candidate = await f.release(
      `
report('candidate-started');
await ready();
setTimeout(() => process.exit(0), 100);
`,
      "2026.9.2",
    );
    const result = await completed(f.update(candidate));
    expect(result.stdout).toContain('"candidate-started"');
    await expectSelection(f.current, candidate.prefix);
    await expectMissing(oldest.prefix);
    await expect(fs.access(previous.prefix)).resolves.toBeUndefined();
    await expectMissing(f.lock);
  });

  it("keeps a generation older than the previous selector while a sibling serves it", async () => {
    const liveBody = `
await ready();
report({ version, ready: true });
const poll = setInterval(async () => {
  if (!process.env.TEST_GO || !fs.existsSync(process.env.TEST_GO)) return;
  clearInterval(poll);
  try {
    const mod = await import('./late.js');
    report({ lazy: mod.value });
  } catch (error) {
    report({ lazyError: error.code ?? error.message });
  }
  report({ ownReleaseExists: fs.existsSync(new URL('../package.json', import.meta.url)) });
  process.exit(0);
}, 10);
if (process.env.TEST_RUNTIME_ROOT && process.env.TEST_VERSION) {
  await restartAndExit('update-not-accepted', 0);
}
`;
    const f = await fixture();
    // Install order is release age: the served generation is older than every selector.
    const live = await f.release(liveBody, "2026.9.2");
    await fs.writeFile(
      path.join(live.packageRoot, "dist", "late.js"),
      "export const value = 'loaded';\n",
    );
    const ancient = await f.release(
      "throw new Error('abandoned runtime must not launch');",
      "2026.9.0",
    );
    await f.select(live.prefix, { stale: true });
    const go = path.join(f.root, "go");
    const sibling = f.run({ TEST_GO: go });
    await expect.poll(() => sibling.output(), { timeout: 10_000 }).toContain('"ready":true');
    const previous = await f.release(restartingRuntime("process.exit(0);"), "2026.9.3");
    await f.select(previous.prefix, { stale: true });
    const candidate = await f.release(
      `
report('candidate-started');
await ready();
setTimeout(() => process.exit(0), 100);
`,
      "2026.9.4",
    );
    const staged = await f.release(
      "throw new Error('staged runtime must not launch');",
      "2026.9.6",
    );
    const result = await completed(f.update(candidate));
    expect(result.stderr).toContain("node auto-update activated 2026.9.4");
    await expectSelection(f.current, candidate.prefix);
    await expectMissing(ancient.prefix);
    await expect(fs.access(live.prefix)).resolves.toBeUndefined();
    await expect(fs.access(previous.prefix)).resolves.toBeUndefined();
    await expect(fs.access(staged.prefix)).resolves.toBeUndefined();
    await fs.writeFile(go, "go");
    const liveResult = await completed(sibling);
    expect(jsonLines(liveResult.stdout).at(-2)).toEqual({ lazy: "loaded" });
    expect(jsonLines(liveResult.stdout).at(-1)).toEqual({ ownReleaseExists: true });
    // The serving supervisor releases its lease; the updater released both of its own.
    for (const id of await fs.readdir(path.join(f.runtimeDirectory, "releases", ".leases"))) {
      await expect(
        fs.readdir(path.join(f.runtimeDirectory, "releases", ".leases", id)),
      ).resolves.toEqual([]);
    }
    await expectMissing(f.lock);
  });

  it("keeps a generation whose package predates runtime leases", async () => {
    const f = await fixture();
    const legacy = await f.release(
      "throw new Error('legacy runtime must not launch');",
      "2026.9.0",
      1,
      { runtimeLease: false },
    );
    const previous = await f.release(restartingRuntime("process.exit(0);"), "2026.9.1");
    await f.select(previous.prefix, { stale: true });
    const candidate = await f.release(
      `
await ready();
setTimeout(() => process.exit(0), 100);
`,
      "2026.9.2",
    );
    const result = await completed(f.update(candidate));
    expect(result.stderr).toContain("predates runtime leases");
    await expectSelection(f.current, candidate.prefix);
    await expect(fs.access(legacy.prefix)).resolves.toBeUndefined();
    await expectMissing(f.lock);
  });

  it("keeps a committed activation when release cleanup cannot enumerate", async () => {
    const f = await fixture();
    const oldest = await f.release("throw new Error('oldest must not launch');", "2026.9.0");
    const previous = await f.release(restartingRuntime("process.exit(0);"), "2026.9.1");
    await f.select(previous.prefix, { stale: true });
    const candidate = await f.release(
      `
report('candidate-started');
await ready();
setTimeout(() => process.exit(0), 100);
`,
      "2026.9.2",
    );
    const preload = path.join(f.root, "releases-enumeration.mjs");
    await fs.writeFile(
      preload,
      `
import fs from 'node:fs';
import path from 'node:path';
const readdirSync = fs.readdirSync;
fs.readdirSync = (target, options) => {
  if (path.basename(String(target)) === 'releases') {
    throw Object.assign(new Error('injected releases enumeration failure'), { code: 'EACCES' });
  }
  return readdirSync(target, options);
};
`,
    );
    const result = await completed(
      f.update(candidate, {}, undefined, ["--import", pathToFileURL(preload).href]),
    );
    expect(result.stderr).toContain("could not clean up superseded node runtimes");
    expect(result.stderr).toContain("node auto-update activated 2026.9.2");
    await expectSelection(f.current, candidate.prefix);
    await expect(fs.access(oldest.prefix)).resolves.toBeUndefined();
    await expectMissing(`${f.current}.previous`);
    await expectMissing(f.lock);
  });

  it("defers cleanup when a runtime lease cannot be attributed", async () => {
    const f = await fixture();
    const oldest = await f.release("throw new Error('oldest must not launch');", "2026.9.0");
    const previous = await f.release(restartingRuntime("process.exit(0);"), "2026.9.1");
    await f.select(previous.prefix, { stale: true });
    const leases = path.join(f.runtimeDirectory, "releases", ".leases", "2026.9.0");
    await fs.mkdir(leases, { recursive: true });
    await fs.writeFile(path.join(leases, "unreadable"), "");
    const candidate = await f.release(
      `
await ready();
setTimeout(() => process.exit(0), 100);
`,
      "2026.9.2",
    );
    const result = await completed(f.update(candidate));
    expect(result.stderr).toContain("deferring superseded runtime cleanup");
    expect(result.stderr).toContain("node auto-update activated 2026.9.2");
    await expect(fs.access(oldest.prefix)).resolves.toBeUndefined();
    await expectSelection(f.current, candidate.prefix);
  });

  it("keeps the previous managed runtime serving after a failed candidate", async () => {
    const reportRuntime =
      "report({version,state:getManagedNodeHostStatePath() ?? null,argv:process.argv.slice(2)});";
    const body = `
${reportRuntime}
${restartingRuntime("await ready(); await restartAndExit('old-runtime-serving', 3, 0);")}
`;
    const f = await fixture(body);
    const previous = await f.release(body, "2026.9.1");
    await f.select(previous.prefix, { stale: true });
    const candidate = await f.release(`${reportRuntime} process.exit(42);`);
    const result = await completed(f.update(candidate));
    expect(result.stdout).toContain('"old-runtime-serving"');
    expect(result.stdout).toContain("12 hours");
    expect(result.stderr).toContain("restarting the previous runtime");
    expect(jsonLines(result.stdout).filter((entry) => entry.version)).toEqual(
      ["2026.9.1", "2026.9.2", "2026.9.1"].map((version) => ({
        version,
        state: f.state,
        argv: ["node", "run"],
      })),
    );
    await expectSelection(f.current, previous.prefix);
  });

  it("keeps the selected runtime when an acknowledged candidate changes before shutdown", async () => {
    const f = await fixture();
    const previous = await f.release(
      `
await ready();
if (fs.existsSync(process.env.TEST_ATTEMPT)) {
  await restartAndExit('previous-runtime-serving', 3, 0);
} else {
  fs.writeFileSync(process.env.TEST_ATTEMPT, 'started');
  await restart();
  report('restart-accepted');
  const manifest = JSON.parse(fs.readFileSync(process.env.TEST_CANDIDATE_MANIFEST, 'utf8'));
  manifest.openclaw.schemaVersions.state += 1;
  fs.writeFileSync(process.env.TEST_CANDIDATE_MANIFEST, JSON.stringify(manifest));
  process.exit(0);
}
`,
      "2026.9.1",
    );
    const candidate = await f.release(`
fs.writeFileSync(process.env.TEST_CANDIDATE_STARTED, 'started');
await ready();
process.exit(0);
`);
    await f.select(previous.prefix, { stale: true });
    const before = await fs.lstat(f.current);
    const candidateStarted = path.join(f.root, "candidate-started");
    const result = await completed(
      f.update(candidate, {
        TEST_CANDIDATE_MANIFEST: path.join(candidate.packageRoot, "package.json"),
        TEST_CANDIDATE_STARTED: candidateStarted,
      }),
    );
    expect(result.stdout).toContain('"restart-accepted"');
    expect(result.stdout).toContain('"previous-runtime-serving"');
    expect(result.stdout).toContain("12 hours");
    expect(result.stderr).toContain("staged node runtime changed before restart");
    await expectSelection(f.current, previous.prefix, before.mtimeMs);
    await expectMissing(candidateStarted);
    await expectMissing(f.lock);
  });

  it("refuses an already-published shared runtime at the backup selector", async () => {
    const f = await fixture(`
fs.symlinkSync(process.env.TEST_SHARED_RUNTIME, process.env.TEST_CURRENT, process.platform === 'win32' ? 'junction' : 'dir');
const old = new Date(Date.now() - 13 * 60 * 60 * 1000);
fs.lutimesSync(process.env.TEST_CURRENT, old, old);
${requestUpdate}
`);
    const current = await f.release(
      "throw new Error('must not relaunch shared runtime');",
      "2026.9.2-1",
    );
    const selectedPath = path.join(f.runtimeDirectory, "current.previous");
    const result = await completed(
      f.update(current, {
        TEST_SHARED_RUNTIME: current.prefix,
        TEST_CURRENT: selectedPath,
      }),
      2,
    );
    expect(result.stdout).toContain("Another node already selected");
    await expectSelection(selectedPath, current.prefix);
  });

  it("rejects automatic activation across database schema versions", async () => {
    const f = await fixture(requestUpdate);
    const candidate = await f.release("throw new Error('must not launch');", undefined, 2);
    const result = await completed(f.update(candidate), 2);
    expect(jsonLines(result.stdout)).toEqual([expect.objectContaining({ ok: false })]);
    expect(result.stdout).toContain("schema");
  });

  it("serializes competing parents until the candidate reconnects", async () => {
    const f = await fixture(requestUpdate);
    const releaseFile = path.join(f.root, "release-candidate");
    const candidate = await f.release(`
report('candidate-started');
const poll = setInterval(async () => {
  if (fs.existsSync(process.env.TEST_RELEASE)) {
    clearInterval(poll);
    await ready();
    setTimeout(() => process.exit(0), 20);
  }
}, 10);
`);
    const env = { TEST_RELEASE: releaseFile };
    const first = f.update(candidate, env);
    await expect.poll(() => first.output(), { timeout: 10_000 }).toContain("candidate-started");
    const second = await completed(f.update(candidate, env), 2);
    expect(second.stdout).toContain("activation lock");
    await fs.writeFile(releaseFile, "release");
    await completed(first);
    await expectSelection(f.current, candidate.prefix);
  });

  it("keeps the supervisor's fallback release when collection runs during a candidate trial", async () => {
    // End-to-end against the real collector: while the supervisor holds release A's lease,
    // switching the slot to B and aging A leaves A protected. Without the supervisor lease
    // (the pre-fix gap), collection deletes A, so the supervisor could not respawn it after
    // a failed candidate. Releasing the lease lets the next collection reclaim A.
    const { collectPackageReleases, PACKAGE_RELEASE_MIN_AGE_MS } =
      await import("../src/infra/package-release-retention.js");
    const root = temporary.make("node-launcher-fallback-");
    const stateDir = path.join(root, "state");
    const gitInstall = path.join(stateDir, "git-install");
    const slot = path.join(gitInstall, "openclaw");
    const exitMarker = path.join(root, "exit-marker");
    const release = async (id: string, version: string) => {
      const packageRoot = path.join(gitInstall, "releases", id, "openclaw");
      await writePackage(
        packageRoot,
        version,
        `
await ready();
while (!fs.existsSync(process.env.TEST_EXIT_MARKER)) {
  await new Promise((resolve) => setTimeout(resolve, 50));
}
process.exit(0);
`,
      );
      return packageRoot;
    };
    const releaseA = await release("git-a", "2026.9.1");
    const releaseB = await release("git-b", "2026.9.2");
    await fs.symlink(
      process.platform === "win32" ? releaseA : path.relative(gitInstall, releaseA),
      slot,
      process.platform === "win32" ? "junction" : "dir",
    );

    const child = spawn(process.execPath, [path.join(releaseA, "openclaw.mjs"), "node", "run"], {
      cwd: releaseA,
      env: {
        ...process.env,
        HOME: path.join(stateDir, "home"),
        OPENCLAW_STATE_DIR: stateDir,
        TEST_EXIT_MARKER: exitMarker,
        NODE_DISABLE_COMPILE_CACHE: "1",
      },
      stdio: "pipe",
    });
    processes.set(child, once(child, "close"));
    let stderr = "";
    assert(child.stderr);
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const closed = once(child, "close");
    const ageA = async () => {
      const old = new Date(Date.now() - PACKAGE_RELEASE_MIN_AGE_MS - 60_000);
      await fs.lutimes(path.join(gitInstall, "releases", "git-a"), old, old);
    };
    const collect = () =>
      collectPackageReleases({
        slot,
        prefix: gitInstall,
        readOpenRuns: async () => [],
      });
    try {
      const leaseDirA = path.join(gitInstall, "releases", ".leases", "git-a");
      await vi.waitFor(() => expect(existsSync(leaseDirA)).toBe(true), { timeout: 30_000 });
      // Switch selection to B and make A old enough to be collectible.
      await fs.rm(slot, { force: true });
      await fs.symlink(
        process.platform === "win32" ? releaseB : path.relative(gitInstall, releaseB),
        slot,
        process.platform === "win32" ? "junction" : "dir",
      );
      await ageA();
      const whileLeased = await collect();
      expect(whileLeased.removed).toEqual([]);
      expect(existsSync(path.join(gitInstall, "releases", "git-a"))).toBe(true);
      // Clean supervisor shutdown drops its lease; A is now reclaimable.
      await fs.writeFile(exitMarker, "exit");
      const [code] = await closed;
      expect(code, stderr).toBe(0);
      await ageA();
      const afterExit = await collect();
      expect(afterExit.removed).toEqual([path.join(gitInstall, "releases", "git-a")]);
      expect(existsSync(path.join(gitInstall, "releases", "git-a"))).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      await closed;
    }
  });
});
