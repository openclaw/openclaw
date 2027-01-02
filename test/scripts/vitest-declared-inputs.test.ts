import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { runNodeScript } from "../helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

const singleOwnerCases: [string, string][] = [
  [
    "test/scripts/checkout-diff-index-measure.test.ts",
    "scripts/perf/checkout-diff-index-measure.mjs",
  ],
  [
    "test/scripts/publication-ref-completeness-fixture.test.ts",
    "scripts/perf/publication-ref-completeness-fixture.mjs",
  ],
  [
    "test/scripts/sandbox-projection-fetch-fixture.test.ts",
    "scripts/perf/sandbox-projection-fetch-fixture.mjs",
  ],
  ["test/scripts/projection-write-cost.test.ts", "scripts/perf/projection-write-cost/campaign.mjs"],
  [
    "test/scripts/projection-write-cost.test.ts",
    "scripts/perf/projection-write-cost/wait-for-deletions.c",
  ],
  [
    "test/scripts/sandbox-template-git-refresh-measure.test.ts",
    "scripts/perf/sandbox-template-git-refresh-measure.mjs",
  ],
  [
    "test/scripts/sandbox-template-git-refresh-measure.test.ts",
    "scripts/perf/sandbox-template-git-checkout.c",
  ],
  ["test/scripts/ios-lifecycle-workflow.test.ts", "test/scripts/fixtures/ios-access-restart.mjs"],
  ["src/hooks/install.test.ts", "test/fixtures/hooks-install/tar-evil-id.tar"],
  ["src/config/defaults.ollama-output-cap.test.ts", "extensions/ollama/openclaw.plugin.json"],
  [
    "src/commands/doctor-historical-imports.process.test.ts",
    "test/fixtures/sqlite/openclaw-agent-schema-v21.sql",
  ],
  [
    "src/commands/doctor-historical-imports.process.test.ts",
    "test/fixtures/sqlite/openclaw-agent-schema-v26.sql",
  ],
  ...["test/state-upgrade.e2e.test.ts"].flatMap((owner) =>
    ["2026.7.1", "2026.9.37"].map((release): [string, string] => [
      owner,
      `test/fixtures/state-corpus-populated/${release}/manifest.json`,
    ]),
  ),
];

it.each([
  ...singleOwnerCases.map(([owner, input]) => ({ owners: [owner], input })),
  {
    owners: [
      "test/scripts/check-workflows.test.ts",
      "test/scripts/ci-security-fast-workflow.test.ts",
      "test/scripts/ci-workflow-guards.test.ts",
    ],
    input: ".pre-commit-config.yaml",
  },
  {
    owners: [
      "test/scripts/publication-ref-completeness-fixture.test.ts",
      "test/scripts/sandbox-projection-fetch-fixture.test.ts",
    ],
    input: "scripts/perf/fixture-git.mts",
  },
  {
    owners: [
      "test/scripts/checkout-diff-index-measure.test.ts",
      "test/scripts/publication-ref-completeness-fixture.test.ts",
      "test/scripts/sandbox-pnpm-home-measure.test.ts",
      "test/scripts/sandbox-tmpfs-retention-measure.test.ts",
      "test/scripts/schema-crossing-series.test.ts",
    ],
    input: "scripts/perf/fixture-path.mts",
  },
  {
    owners: [
      "test/scripts/checkout-diff-index-measure.test.ts",
      "test/scripts/transcript-facts-fixture.test.ts",
    ],
    input: "scripts/perf/fixture-random.mts",
  },
  {
    owners: [
      "test/scripts/ci-platform-checkout.test.ts",
      "test/scripts/ios-lifecycle-workflow.test.ts",
    ],
    input: "scripts/ios-access-restart-proof.mjs",
  },
  {
    owners: [
      "test/scripts/ci-git-owner-auth.test.ts",
      "test/scripts/ci-git-prerequisites.test.ts",
      "test/scripts/full-release-validation-nightly.test.ts",
    ],
    input: "test/scripts/fixtures/ci-checkout-auth.py",
  },
])(
  "selects declared fixture failures for $input like the full oracle",
  async ({ owners, input }) => {
    const root = tempDirs.make("vitest-declared-inputs-");
    const probe = path.join(root, "probe.mjs");
    const plugin = pathToFileURL(path.join(repoRoot, "test/vitest/vitest.declared-inputs.ts")).href;
    fs.symlinkSync(
      fs.realpathSync(path.join(repoRoot, "node_modules")),
      path.join(root, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    fs.writeFileSync(
      probe,
      `
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createVitest } from "vitest/node";
const root = ${JSON.stringify(root)};
const write = (file, data) => {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), {recursive:true});
  fs.writeFileSync(target, data);
};
write("package.json", '{"type":"module"}');
const owners = ${JSON.stringify(owners)}.sort();
const input = ${JSON.stringify(input)};
const {vitestDeclaredInputs} = await import(${JSON.stringify(plugin)});
for (const [test, fixture] of vitestDeclaredInputs) {
  if (owners.includes(test)) write(fixture, Buffer.from([0,255,17]));
}
write(input, Buffer.from([0,255,17]));
for (const owner of owners) {
  write(owner, 'import fs from "node:fs"; import {test,expect} from "vitest"; test("declared input",()=>expect([...fs.readFileSync('+JSON.stringify(input)+')]).toEqual([0,255,17]));');
}
write("src/unrelated.test.ts", 'import {test,expect} from "vitest"; test("control",()=>expect(2+2).toBe(4));');
write("vitest.config.ts", 'import {createVitestDeclaredInputsPlugin} from '+${JSON.stringify(JSON.stringify(plugin))}+'; export default {plugins:process.env.DECLARED_INPUTS==="1"?[createVitestDeclaredInputsPlugin(process.cwd())]:[],cacheDir:".cache/vite",test:{include:'+JSON.stringify([...owners,"src/unrelated.test.ts"])+',pool:"forks",maxWorkers:1,experimental:{recordDependencies:true}}};');
const cli = path.join(path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
function run(name, declared, filters=[], expected=0) {
  const result = spawnSync(process.execPath, [cli,"run",...filters,"--reporter=json","--outputFile="+name+".json"], {cwd:root,env:{...process.env,DECLARED_INPUTS:declared?"1":"0"},encoding:"utf8",timeout:20000,maxBuffer:1024*1024});
  assert.equal(result.status, expected, result.stderr+result.stdout);
  return JSON.parse(fs.readFileSync(name+".json","utf8"));
}
async function selected(declared) {
  process.env.DECLARED_INPUTS = declared ? "1" : "0";
  const ctx = await createVitest({root,config:path.join(root,"vitest.config.ts"),watch:false,related:[path.join(root,input)]});
  try { return (await ctx.getRelevantTestSpecifications()).map(s=>path.relative(root,s.moduleId).split(path.sep).join("/")).sort(); }
  finally { await ctx.close(); }
}
assert.equal(run("native",false).numPassedTests,owners.length+1);
write(input,Buffer.from([1]));
assert.deepEqual(await selected(false),[]);
write(input,Buffer.from([0,255,17]));
fs.rmSync(".cache",{recursive:true,force:true});
assert.equal(run("declared",true).numPassedTests,owners.length+1);
write(input,Buffer.from([1]));
assert.deepEqual(await selected(true),owners);
const failures = report => report.testResults.filter(r=>r.status==="failed").map(r=>path.relative(root,r.name).split(path.sep).join("/")).sort();
assert.deepEqual(failures(run("selected",true,owners,1)),owners);
assert.deepEqual(failures(run("oracle",true,[],1)),owners);
`,
    );
    const result = await runNodeScript(probe, { ...process.env, NODE_OPTIONS: "" }, 45_000, {
      cwd: root,
      executable: process.execPath,
      maxBuffer: 1024 * 1024,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(0);
  },
  50_000,
);
