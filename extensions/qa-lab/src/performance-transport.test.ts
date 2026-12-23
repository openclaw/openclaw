import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { runQaGatewayCliCommand } from "./gateway-child-command.js";
import { QaGatewayChildLifecycle } from "./gateway-child-lifecycle.js";
import { resolveQaNodeExecPath } from "./node-exec.js";
import { createQaPerformanceTransport } from "./performance-transport.js";

const nodeExecPath = await resolveQaNodeExecPath();

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

async function directory() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qa-native-transport-test-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

it.runIf(process.platform !== "win32").each([
  {
    name: "candidate signal",
    code: 'require("node:fs").writeSync(2, "partial"); process.kill(process.pid, "SIGTERM")',
    exitCode: 1,
    diagnostic: "partial\ncandidate process terminated by signal SIGTERM\n",
  },
  {
    name: "transport signal",
    code: 'require("node:fs").writeSync(2, "partial"); process.kill(process.ppid, "SIGKILL"); process.exit(0)',
    exitCode: 1,
    diagnostic: "partial\ncandidate transport terminated by signal SIGKILL\n",
  },
  { name: "numeric exit", code: "process.exit(23)", exitCode: 23, diagnostic: "" },
])("preserves $name diagnostics through direct and wrapped commands", async (testCase) => {
  const root = await directory();
  const tempRoot = path.join(root, "runtime");
  const outputDir = path.join(root, "output");
  await Promise.all([tempRoot, outputDir].map((dir) => fs.mkdir(dir)));
  const transport = await createQaPerformanceTransport({
    outputDir,
    imports: [],
    onProcessSpawn: () => {},
    transport: {
      prefix: ["/usr/bin/env"],
      binary: nodeExecPath,
      cwd: root,
      env: { HOME: root, PATH: "/usr/bin:/bin" },
      gatewayProxy: ["unused"],
      cleanupProxy: ["unused"],
    },
  });
  cleanups.push(() => transport!.stop());
  const args = ["--eval", testCase.code];
  const env = { OPENCLAW_QA_TEMP_ROOT: tempRoot };
  const result = await transport!.run(nodeExecPath, args, env, root);
  const lifetime = new QaGatewayChildLifecycle();
  cleanups.push(() => lifetime.stop());
  const command = transport!.wrapCommand({ executablePath: nodeExecPath, argsPrefix: args });
  const error = await runQaGatewayCliCommand({
    lifetime,
    executablePath: command.executablePath,
    argsPrefix: command.argsPrefix!,
    args: [],
    cwd: root,
    env,
  }).catch((caught: unknown) => caught);

  expect(result).toEqual({ code: testCase.exitCode, stdout: "", stderr: testCase.diagnostic });
  if (!(error instanceof Error)) {
    throw new Error("expected wrapped command failure");
  }
  expect(error.message).toContain(
    `OpenClaw CLI exited ${testCase.exitCode}: ${testCase.diagnostic}`.trim(),
  );
});

it(
  "projects bootstrap stdin, fixture writes, imports and profiles through a real target CLI",
  { timeout: 30_000 },
  async () => {
    const root = await directory();
    const outputDir = path.join(root, "output");
    const tempRoot = path.join(root, "runtime");
    const candidateHome = path.join(root, "candidate");
    await Promise.all([outputDir, tempRoot, candidateHome].map((dir) => fs.mkdir(dir)));
    const configPath = path.join(tempRoot, "openclaw.json");
    const stateDir = path.join(tempRoot, "state");
    await fs.mkdir(stateDir);
    await fs.mkdir(path.join(tempRoot, "workspace"));
    await fs.symlink(root, path.join(tempRoot, "workspace/repo"), "dir");
    await fs.writeFile(configPath, JSON.stringify({ workspace: tempRoot }));
    const observer = fileURLToPath(new URL("./performance-observer.mjs", import.meta.url));
    const profiler = fileURLToPath(new URL("./performance-profiler.mjs", import.meta.url));
    const pids: number[] = [];
    const transport = await createQaPerformanceTransport({
      outputDir,
      imports: [observer, profiler],
      onProcessSpawn: (pid) => pids.push(pid),
      transport: {
        prefix: ["/usr/bin/env"],
        binary: nodeExecPath,
        cwd: candidateHome,
        env: { HOME: candidateHome, PATH: "/usr/bin:/bin" },
        gatewayProxy: ["unused"],
        cleanupProxy: ["unused"],
      },
    });
    expect(transport).toBeDefined();
    let stopped = false;
    cleanups.push(() => (stopped ? Promise.resolve() : transport!.stop()));
    const cli = path.join(root, "openclaw.mjs");
    await fs.writeFile(
      cli,
      `
import fs from "node:fs";
import assert from "node:assert/strict";
assert.equal(process.env.GH_TOKEN,undefined);
assert.equal(process.env.AWS_SECRET_ACCESS_KEY,undefined);
assert.equal(process.env.OPENCLAW_QA_SOURCE_DRIVER_TOKEN,undefined);
assert.equal(process.env.NODE_OPTIONS,undefined);
assert.notEqual(process.env.OPENCLAW_CONFIG_PATH,${JSON.stringify(configPath)});
const config=JSON.parse(fs.readFileSync(process.env.OPENCLAW_CONFIG_PATH,"utf8"));
assert.equal(config.workspace,process.env.OPENCLAW_QA_TEMP_ROOT);
assert.equal(fs.existsSync(process.env.OPENCLAW_QA_TEMP_ROOT+'/workspace/repo'),false);
let input=""; for await(const chunk of process.stdin) input+=chunk;
config.fixture={input,pid:process.pid};
fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH,JSON.stringify(config));
fs.writeFileSync(process.env.OPENCLAW_STATE_DIR+"/auth-profiles.json",JSON.stringify({mock:input}));
await new Promise(resolve=>setTimeout(resolve,100));
process.stdout.write(JSON.stringify({pid:process.pid,config:process.env.OPENCLAW_CONFIG_PATH,args:process.argv.slice(2)}));
`,
    );
    const lifetime = new QaGatewayChildLifecycle();
    cleanups.push(() => lifetime.stop());
    const command = transport!.wrapCommand({
      executablePath: nodeExecPath,
      argsPrefix: [cli],
      cwd: root,
    });
    const result = await runQaGatewayCliCommand({
      lifetime,
      executablePath: command.executablePath,
      argsPrefix: ["--import", profiler, "--import", observer, ...command.argsPrefix!],
      args: ["agent", "--local", "fixture"],
      cwd: root,
      stdin: "sk-qa-mock-only\n",
      env: {
        ...process.env,
        GH_TOKEN: "do-not-forward",
        AWS_SECRET_ACCESS_KEY: "do-not-forward",
        OPENCLAW_QA_SOURCE_DRIVER_TOKEN: "do-not-forward",
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_QA_TEMP_ROOT: tempRoot,
        OPENCLAW_QA_PERFORMANCE_RUNTIME_SAMPLES: path.join(outputDir, "observations.jsonl"),
        OPENCLAW_QA_PERFORMANCE_PROFILE_DIR: path.join(outputDir, "profiling"),
      },
    });
    const target = JSON.parse(result);
    expect(target.args).toEqual(["agent", "--local", "fixture"]);
    expect(pids).toContain(target.pid);
    const config = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(config.fixture.input).toBe("sk-qa-mock-only\n");
    expect(config.workspace).toBe(tempRoot);
    expect(
      JSON.parse(await fs.readFile(path.join(stateDir, "auth-profiles.json"), "utf8")),
    ).toEqual({ mock: "sk-qa-mock-only\n" });
    await expect(fs.stat(path.join(outputDir, "profiling"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await transport!.stop({ keepTemp: true });
    expect((await fs.stat(transport!.project(tempRoot))).isDirectory()).toBe(true);
    await transport!.stop();
    stopped = true;
    const profiles = await fs.readdir(path.join(outputDir, "profiling"));
    expect(profiles.some((file) => file.endsWith(".cpuprofile"))).toBe(true);
    expect(profiles.some((file) => file.endsWith(".heapsnapshot.br"))).toBe(true);
    expect(target.pid).toBeGreaterThan(1);
  },
);

it("rejects credential-bearing transport environments before launch", async () => {
  const root = await directory();
  await expect(
    createQaPerformanceTransport({
      outputDir: root,
      imports: [],
      onProcessSpawn: () => {},
      transport: {
        prefix: ["/usr/bin/env"],
        binary: nodeExecPath,
        cwd: root,
        env: { HOME: root, GH_TOKEN: "secret" },
        gatewayProxy: ["unused"],
        cleanupProxy: ["unused"],
      },
    }),
  ).rejects.toThrow("secretless minimal environment");
});

it(
  "does not follow a candidate readback symlink into evaluator files",
  { timeout: 10_000 },
  async () => {
    const root = await directory();
    const tempRoot = path.join(root, "runtime");
    await fs.mkdir(tempRoot);
    const protectedFile = path.join(root, "protected");
    await fs.writeFile(protectedFile, "evaluator-only");
    const transport = await createQaPerformanceTransport({
      outputDir: path.join(root, "output"),
      imports: [],
      onProcessSpawn: () => {},
      transport: {
        prefix: ["/usr/bin/env"],
        binary: nodeExecPath,
        cwd: root,
        env: { HOME: root, PATH: "/usr/bin:/bin" },
        gatewayProxy: ["unused"],
        cleanupProxy: ["unused"],
      },
    });
    cleanups.push(() => transport!.stop());
    transport!.stage(tempRoot);
    await transport!.run(
      nodeExecPath,
      [
        "-e",
        `require("node:fs").symlinkSync(${JSON.stringify(protectedFile)},process.env.OPENCLAW_QA_TEMP_ROOT+"/escape")`,
      ],
      { OPENCLAW_QA_TEMP_ROOT: tempRoot },
      root,
    );
    await expect(fs.lstat(path.join(tempRoot, "escape"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(protectedFile, "utf8")).toBe("evaluator-only");
  },
);

it(
  "leaves persistent Gateway lifetime to the owning lifecycle, not the CLI deadline",
  { timeout: 15000 },
  async () => {
    const root = await directory();
    const tempRoot = path.join(root, "runtime");
    const candidate = path.join(root, "candidate");
    await fs.mkdir(tempRoot);
    await fs.mkdir(candidate);
    const clock = path.join(root, "clock.mjs");
    await fs.writeFile(
      clock,
      "const native = globalThis.setTimeout; globalThis.setTimeout = (callback, delay, ...args) => native(callback, Math.min(delay, 30), ...args);\n",
    );
    const transport = await createQaPerformanceTransport({
      outputDir: path.join(root, "output"),
      imports: [],
      onProcessSpawn: () => {},
      transport: {
        prefix: ["/usr/bin/env"],
        binary: nodeExecPath,
        cwd: root,
        env: { HOME: candidate, PATH: "/usr/bin:/bin" },
        gatewayProxy: ["unused"],
        cleanupProxy: ["unused"],
      },
    });
    cleanups.push(() => transport!.stop());
    const lifetime = new QaGatewayChildLifecycle();
    cleanups.push(() => lifetime.stop());
    const command = transport!.wrapCommand({ executablePath: nodeExecPath, cwd: root });
    const child = spawn(
      nodeExecPath,
      [
        "--import",
        clock,
        command.executablePath,
        "-e",
        "process.stdout.write('ready');setInterval(()=>{},1000)",
        "gateway",
        "run",
      ],
      {
        cwd: root,
        env: { OPENCLAW_QA_TEMP_ROOT: tempRoot },
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    lifetime.register(child, null);
    let diagnostics = "";
    child.stderr.on("data", (chunk) => {
      diagnostics += chunk.toString();
    });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("fixture Gateway startup timed out")),
        5000,
      );
      child.stdout.once("data", () => {
        clearTimeout(timeout);
        resolve();
      });
      child.once("close", (code) => {
        clearTimeout(timeout);
        reject(new Error(`fixture Gateway exited ${code}`));
      });
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 120);
    });
    expect(child.exitCode).toBeNull();
    expect(diagnostics).toBe("");
    expect((await lifetime.stop()).process).toBe("confirmed-stopped");
  },
);

it("keeps the compile cache candidate-local and exports final artifacts without recreating runtime", async () => {
  const root = await directory();
  const tempRoot = path.join(root, "runtime");
  const outputDir = path.join(root, "output");
  const artifact = path.join(outputDir, "final.json");
  await fs.mkdir(tempRoot);
  await fs.writeFile(path.join(tempRoot, "config.json"), '{"fixture":true}');
  const transport = await createQaPerformanceTransport({
    outputDir,
    imports: [],
    onProcessSpawn: () => {},
    transport: {
      prefix: ["/usr/bin/env"],
      binary: nodeExecPath,
      cwd: root,
      env: { HOME: root, PATH: "/usr/bin:/bin" },
      gatewayProxy: ["unused"],
      cleanupProxy: ["unused"],
    },
  });
  let stopped = false;
  cleanups.push(() => (stopped ? Promise.resolve() : transport!.stop()));
  transport!.stage(tempRoot);
  const cache = path.join(tempRoot, "node-compile-cache");
  const candidateCache = transport!.project(cache);
  await fs.mkdir(candidateCache);
  await fs.writeFile(path.join(candidateCache, "entry.tmp"), "in flight");
  await transport!.run(
    nodeExecPath,
    ["-e", "require('node:fs').writeFileSync(process.argv[1],'final evidence')", artifact],
    { OPENCLAW_QA_TEMP_ROOT: tempRoot },
    root,
  );
  await expect(fs.stat(cache)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(path.join(candidateCache, "entry.tmp"), "utf8")).toBe("in flight");
  await fs.rm(tempRoot, { recursive: true });
  await fs.rm(artifact);
  await transport!.stop();
  stopped = true;
  await expect(fs.stat(tempRoot)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(artifact, "utf8")).toBe("final evidence");
});

it.each([false, true])(
  "transfers diagnostic contents in one binary snapshot (malformed=%s)",
  { timeout: 30_000 },
  async (malformed) => {
    const root = await directory();
    const outputDir = path.join(root, "output");
    const tempRoot = path.join(root, "runtime");
    const recorder = path.join(root, "record.mjs");
    const requests = path.join(root, "requests.jsonl");
    await fs.mkdir(tempRoot);
    await fs.writeFile(
      recorder,
      `
import fs from "node:fs";
import { spawnSync } from "node:child_process";
const input = fs.readFileSync(0);
const request = JSON.parse(input.toString());
fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify({op:request.op,path:request.path})+"\\n");
if (${JSON.stringify(malformed)} && request.op === "snapshot" && !request.profiles) {
  process.stdout.write(JSON.stringify({path:"artifacts/diagnostic.bin",size:1024})+String.fromCharCode(10)+"short");
} else {
  const result = spawnSync(process.argv[2],process.argv.slice(3),{input,stdio:["pipe","inherit","inherit"]});
  process.exitCode = result.status ?? 1;
}
`,
    );
    const transport = await createQaPerformanceTransport({
      outputDir,
      imports: [],
      onProcessSpawn: () => {},
      transport: {
        prefix: [nodeExecPath, recorder],
        binary: nodeExecPath,
        cwd: root,
        env: { HOME: root, PATH: "/usr/bin:/bin" },
        gatewayProxy: ["unused"],
        cleanupProxy: ["unused"],
      },
    });
    cleanups.push(() => transport!.stop());
    const artifact = path.join(outputDir, "diagnostic.bin");
    const pending = transport!.run(
      nodeExecPath,
      [
        "-e",
        "const fs=require('node:fs'); const bytes=Buffer.alloc(32*1024); for(let i=0;i<bytes.length;i++) bytes[i]=i%256; fs.writeFileSync(process.argv[1],bytes); fs.writeFileSync(process.argv[1]+'.second','end')",
        artifact,
      ],
      { OPENCLAW_QA_TEMP_ROOT: tempRoot },
      root,
    );
    if (malformed) {
      await expect(pending).rejects.toThrow("invalid candidate readback size");
      await expect(fs.stat(artifact)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    expect((await pending).code).toBe(0);
    const bytes = await fs.readFile(artifact);
    expect(bytes.length).toBe(32 * 1024);
    expect(bytes.every((value, index) => value === index % 256)).toBe(true);
    expect(await fs.readFile(`${artifact}.second`, "utf8")).toBe("end");
    const recorded = (await fs.readFile(requests, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(recorded.filter((request) => request.op === "snapshot")).toHaveLength(1);
    expect(recorded.filter((request) => request.op === "read")).toHaveLength(0);
  },
);

it.runIf(process.platform !== "win32")(
  "restarts a partial snapshot once when a backup rotates",
  async () => {
    const root = await directory();
    const tempRoot = path.join(root, "runtime");
    await fs.mkdir(tempRoot);
    const binary = path.join(root, "candidate-node");
    await fs.writeFile(binary, `#!/bin/sh\nexec "${nodeExecPath}" --require ./rotate.cjs "$@"\n`, {
      mode: 0o700,
    });
    await fs.writeFile(
      path.join(root, "rotate.cjs"),
      `
const fs = require('node:fs');
const list = fs.readdirSync;
fs.readdirSync = (dir, ...args) => {
  if (dir.endsWith('/runtime')) {
    fs.appendFileSync('attempts', 'x');
    if (fs.existsSync('repeat')) fs.writeFileSync(dir + '/z.bak', 'rotated');
    const listing = list(dir, ...args);
    if (fs.existsSync(dir + '/z.bak')) fs.unlinkSync(dir + '/z.bak');
    return listing;
  }
  return list(dir, ...args);
};`,
    );
    const transport = await createQaPerformanceTransport({
      outputDir: path.join(root, "output"),
      imports: [],
      onProcessSpawn: () => {},
      transport: {
        prefix: ["/usr/bin/env"],
        binary,
        cwd: root,
        env: { HOME: root, PATH: "/usr/bin:/bin" },
        gatewayProxy: ["unused"],
        cleanupProxy: ["unused"],
      },
    });
    cleanups.push(() => transport!.stop());
    transport!.stage(tempRoot);
    const remote = transport!.project(tempRoot);
    await fs.writeFile(path.join(remote, "a.txt"), "kept");
    await fs.writeFile(path.join(remote, "z.bak"), "rotated");
    transport!.sync();
    expect(await fs.readFile(path.join(root, "attempts"), "utf8")).toBe("xx");
    expect(await fs.readFile(path.join(tempRoot, "a.txt"), "utf8")).toBe("kept");
    await fs.writeFile(path.join(root, "repeat"), "");
    expect(() => transport!.sync()).toThrow(/ENOENT/);
    expect(await fs.readFile(path.join(root, "attempts"), "utf8")).toBe("xxxx");
  },
);
