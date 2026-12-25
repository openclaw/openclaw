import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { TSGO_ROOT_TEST_SHARDS } from "../../scripts/lib/tsgo-core-test-shards.mts";
import { createFixtureLifetime } from "../helpers/fixture-lifetime.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { installDistArtifactScripts } from "./dist-artifact-fixture.js";
import { overrideNativeFixtureExecutable } from "./native-boundary-fixture.js";
import { preparedScriptWrapperEnv } from "./prepared-script-wrapper.test-support.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const lifetime = createFixtureLifetime();
afterEach(() => lifetime.cleanup());

function readJsonLines<T>(file: string): T[] {
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function fixture(termination?: { config: string; signal: NodeJS.Signals }) {
  const root = fs.realpathSync(lifetime.createTempDir("tsgo-ci-continuation-"));
  const { file, write, json } = fixtureFiles(root);
  json("package.json", { type: "module" });
  write("pnpm-workspace.yaml", "packages: []\n");
  installDistArtifactScripts(root, ["run-tsgo-core-test-shards.mts", "run-tsgo.mts"], {
    compiler: false,
  });
  const events = file("compiler-events.jsonl");
  const compiler = write(
    "compiler.mjs",
    `#!/usr/bin/env node
import fs from "node:fs";
const config = process.argv[process.argv.indexOf("-p") + 1];
fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify(config) + "\\n");
${termination ? `if (config === ${JSON.stringify(termination.config)}) process.kill(process.pid, ${JSON.stringify(termination.signal)});` : ""}
console.log("src/fixture.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.");
process.exitCode = 2;
`,
  );
  fs.chmodSync(compiler, 0o755);
  if (process.platform === "win32") {
    write("compiler.mjs.cmd", `@"${process.execPath}" "%~dp0compiler.mjs" %*\r\n`);
  }
  overrideNativeFixtureExecutable(root, compiler);
  return {
    file,
    override(source: string, replacement: string) {
      const target = write("override.mjs", replacement);
      return preparedScriptWrapperEnv([], ciEnv(), [
        [pathToFileURL(file(source)), pathToFileURL(target)],
      ]);
    },
    run: (args: string[], signal: AbortSignal, env = process.env) =>
      lifetime.track(
        runNodeScript(
          [path.join(root, "scripts/run-tsgo-core-test-shards.mts"), ...args],
          env,
          undefined,
          { cwd: root, signal, requireProcessTreeExit: process.platform !== "win32" },
        ),
      ),
    events: () => readJsonLines<string>(events),
    commands: (name: string) => readJsonLines<string[]>(file(name)),
  };
}

const ciEnv = () => ({
  ...process.env,
  CI: "true",
  OPENCLAW_LOCAL_CHECK: "0",
  OPENCLAW_CI_STATIC_EVIDENCE: "1",
});

it.for([
  { name: "retry without evidence", ci: "true", expected: 4 },
  { name: "local fail-fast", ci: "", expected: 1 },
])("reports all root partition failures on $name", async ({ ci, expected }, { signal }) => {
  const f = fixture();
  const result = await f.run(["--ci-graphs-json", '["test-root"]'], signal, {
    ...ciEnv(),
    CI: ci,
    GITHUB_ACTIONS: "",
    GITHUB_RUN_ATTEMPT: "2",
    OPENCLAW_CI_STATIC_EVIDENCE: "0",
  });
  expect(result, result.stderr).toMatchObject({ error: undefined, status: 2 });
  expect(f.events()).toEqual(TSGO_ROOT_TEST_SHARDS.slice(0, expected).map((shard) => shard.config));
  expect(result.stdout).not.toContain("[ci-static:tsgo:completion]");
});

it.runIf(process.platform !== "win32").for([
  { signal: "SIGTERM" as const, code: 143 },
  { signal: "SIGKILL" as const, code: 137 },
])("preserves $signal after an earlier diagnostic failure", async (termination, { signal }) => {
  const f = fixture({ config: TSGO_ROOT_TEST_SHARDS[1].config, signal: termination.signal });
  const result = await f.run(["--ci-graphs-json", '["test-root"]'], signal, ciEnv());
  expect(result, result.stderr).toMatchObject({ error: undefined, status: termination.code });
  expect(f.events()).toEqual(TSGO_ROOT_TEST_SHARDS.slice(0, 2).map((shard) => shard.config));
  expect(result.stdout).not.toContain("[ci-static:tsgo:completion]");
  expect(fs.readdirSync(f.file(".artifacts/dist-artifacts.lock"))).toEqual([]);
});

const boundaryFailure = {
  module: "scripts/check-tsgo-core-boundary.mts",
  source: `export class CoreTsgoBoundaryInterruptedError extends Error {}
export async function checkCoreTsgoGraphBoundary() { throw new Error("fixture boundary failure"); }
`,
  args: ["--changed-paths-json", '["src/fixture.test.ts"]', "--stripe", "1/5"],
  error: "fixture boundary failure",
};

it.for([
  { first: "diagnostic", last: "cleanup", status: 1 },
  { first: "interrupt", last: "cleanup", status: 1 },
  { first: "diagnostic", last: "interrupt", status: 143 },
])(
  "preserves $last after a prior $first query failure",
  async ({ first, last, status }, { signal }) => {
    const f = fixture();
    for (const source of [
      "scripts/check-tsgo-core-boundary.mts",
      "src/utils/run-with-concurrency.ts",
    ]) {
      const target = f.file(source);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
    fs.symlinkSync(
      path.resolve("node_modules/p-map"),
      f.file("node_modules/p-map"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const env = f.override(
      "scripts/lib/managed-child-process.mts",
      `export * from ${JSON.stringify(new URL("../../scripts/lib/managed-child-process.mts", import.meta.url).href)};
import { EventEmitter } from "node:events";
import fs from "node:fs";
let queries = 0;
export async function runManagedCommand(command) {
  if (command.args.includes("--showConfig")) {
    const stdout = new EventEmitter();
    command.onReady({ stdout, stderr: new EventEmitter() });
    stdout.emit("data", Buffer.from(JSON.stringify({
      files: [], compilerOptions: { tsBuildInfoFile: command.args[1] + ".tsbuildinfo" },
    })));
    return 0;
  }
  if (command.args.includes("--listFilesOnly")) {
    if (queries++ === 0) {
      ${first === "interrupt" ? 'command.onSignal("SIGTERM");' : ""}
      return ${first === "interrupt" ? 143 : 2};
    }
    // The first query's pure Promise chain settles before the next event-loop turn.
    await new Promise(setImmediate);
    ${
      last === "interrupt"
        ? 'command.onSignal("SIGTERM"); return 143;'
        : `throw Object.assign(new Error("fixture compiler tree not joined"), {
      code: "EPROCESSGROUP_CLEANUP_FAILED", processTreeState: "indeterminate",
    });`
    }
  }
  fs.writeFileSync("unexpected-type-build", "started");
  return 2;
}
`,
    );
    const result = await f.run(boundaryFailure.args, signal, env);
    expect(result.status).toBe(status);
    if (last === "cleanup") {
      expect(result.stderr).toContain("EPROCESSGROUP_CLEANUP_FAILED");
      expect(result.stderr).toContain("fixture compiler tree not joined");
    } else {
      expect(result.stderr).toContain("interrupted by SIGTERM");
    }
    expect(fs.existsSync(f.file("unexpected-type-build"))).toBe(false);
  },
);

it.for([
  {
    name: "runs changed-path types after boundary validation fails",
    ...boundaryFailure,
    status: 1,
    termination: undefined,
  },
  {
    name: "preserves compiler termination after boundary validation fails",
    ...boundaryFailure,
    status: 143,
    termination: {
      config: "test/tsconfig/tsconfig.core.test.agents-root.json",
      signal: "SIGTERM" as const,
    },
  },
  {
    name: "keeps the watchdog stop when CI drains ordinary failures",
    module: "scripts/lib/managed-child-process.mts",
    source: `export * from ${JSON.stringify(new URL("../../scripts/lib/managed-child-process.mts", import.meta.url).href)};
import fs from "node:fs";
export async function runManagedCommand(command) {
  fs.appendFileSync("managed-calls.json", JSON.stringify(command.args) + "\\n");
  throw Object.assign(new Error("fixture watchdog expired"), { code: "ETIMEDOUT" });
}
`,
    args: ["--ci-graphs-json", '["test-root"]'],
    error: "killed the tsgo process tree",
    status: 124,
    termination: undefined,
  },
])("$name", async ({ module, source, args, error, status, termination }, { signal }) => {
  const f = fixture(termination);
  const result = await f.run(args, signal, f.override(module, source));
  expect(result).toMatchObject({ status, stderr: expect.stringContaining(error) });
  if (module.endsWith("check-tsgo-core-boundary.mts")) {
    if (termination) {
      expect(f.events()).toEqual([termination.config]);
      expect(result.stdout).not.toContain("[ci-static:tsgo:completion]");
    } else {
      expect(result.stdout).toContain("error TS2322");
      expect(f.events().length).toBeGreaterThan(1);
    }
  } else {
    const commands = f.commands("managed-calls.json");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain(TSGO_ROOT_TEST_SHARDS[0].config);
    expect(result.stdout).not.toContain("[ci-static:tsgo:completion]");
  }
});
