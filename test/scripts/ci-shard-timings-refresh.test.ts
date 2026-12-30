import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { encodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { scriptFiles } from "./run-vitest.test-support.js";
const tempRoots = useAutoCleanupTempDirTracker(afterEach);
const run = {
  id: 321,
  run_attempt: 1,
  path: ".github/workflows/ci.yml",
  event: "workflow_dispatch",
  status: "completed",
  conclusion: "failure",
  display_title: "CI full-release-validation-123-1-ci",
  head_sha: "a".repeat(40),
  repository: { full_name: "openclaw/openclaw" },
};
const baseline = {
  version: 1,
  updatedAt: "2026-09-01",
  source: "fixture",
  compactGroupSeconds: {
    boat: {},
    blacksmith: { other: 99 },
    github: { compact: 17, "release-full-retained": 2000 },
  },
  runtimePlacementTimings: { blacksmith: [], github: [], boat: [] },
  toolingFileSeconds: { blacksmith: {}, github: {}, boat: {} },
  repoE2eFileSeconds: {},
  uiE2e: { fileSeconds: {}, perFileOverheadSeconds: 0 },
};
const job = {
  id: 1,
  run_id: 321,
  run_attempt: 1,
  head_sha: run.head_sha,
  name: "checks-node-fixture",
  status: "completed",
  conclusion: "success",
  started_at: "2026-09-01T01:00:00Z",
  completed_at: "2026-09-01T01:15:00Z",
  labels: ["ubuntu-24.04"],
  steps: [{ name: "Run Node test shard" }],
};
function log(shard_name: string, timing_key?: string, files?: string[]) {
  const group = {
    shard_name,
    ...(timing_key ? { timing_key } : {}),
    configs: ["test/vitest/vitest.unit.config.ts"],
    ...(files ? { includePatterns: files } : {}),
  };
  const key = timing_key ?? shard_name;
  return `2026-09-01T01:01:00Z OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: ${encodeNodeTestGroups([group])}\n2026-09-01T01:02:00Z [shard:${key}] begin\n2026-09-01T01:04:00Z [shard:${key}] end (exit 0)\n`;
}
function execute(
  options: {
    after?: typeof run;
    maxPageSize?: number;
    failure?: { message: string; count: number };
    jobs?: readonly (typeof job)[];
    logs?: Record<string, string>;
  } = {},
) {
  const root = tempRoots.make("ci-shard-refresh-");
  const files = scriptFiles(root);
  const out = files.path("timings.json");
  files.write("timings.json", `${JSON.stringify(baseline, null, 2)}\n`);
  const before = files.read("timings.json");
  files.write(
    "fixture.json",
    JSON.stringify({
      run,
      maxPageSize: options.maxPageSize,
      failure: options.failure,
      after: options.after ?? run,
      jobs: options.jobs ?? [job],
      logs: options.logs ?? { "1": log("fixture") },
    }),
  );
  files.write(
    "gh",
    `#!${process.execPath}\nconst fs = require('node:fs'); const path = require('node:path'); const root = __dirname; const fixture = JSON.parse(fs.readFileSync(path.join(root, 'fixture.json'))); const endpoint = process.argv[3]; if (endpoint === '--help') { process.stdout.write('--allow-escape-sequences'); process.exit(0); } if (endpoint.includes('/attempts/1/jobs?') && fixture.failure) { const counterPath = path.join(root, 'failures'); const count = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, 'utf8')) : 0; if (count < fixture.failure.count) { fs.writeFileSync(counterPath, String(count + 1)); process.stderr.write(fixture.failure.message); process.exit(1); } } let result; if (endpoint.endsWith('/actions/runs/321')) { const counter = path.join(root, 'read'); result = fs.existsSync(counter) ? fixture.after : fixture.run; fs.writeFileSync(counter, '1'); } else if (endpoint.includes('/attempts/1/jobs?')) { const url = new URL(endpoint, 'https://api.github.com/'); const size = Number(url.searchParams.get('per_page')); const page = Number(url.searchParams.get('page')); if (fixture.maxPageSize && size > fixture.maxPageSize) { process.stderr.write('HTTP 502: jobs page too large'); process.exit(1); } result = { total_count: fixture.jobs.length, jobs: fixture.jobs.slice((page - 1) * size, page * size) }; } else { const id = /jobs\\/(\\d+)\\/logs$/.exec(endpoint)?.[1]; if (!id || !fixture.logs[id]) process.exit(7); process.stdout.write(fixture.logs[id]); process.exit(0); } process.stdout.write(JSON.stringify(result));\n`,
  );
  chmodSync(files.path("gh"), 0o755);
  const script = "scripts/ci-shard-timings-refresh.mts";
  const result = spawnSync(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", script, "--run", "321", "--out", out],
    {
      cwd: resolve(import.meta.dirname, "../.."),
      env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}` },
      encoding: "utf8",
    },
  );
  return { result, before, bytes: files.read("timings.json") };
}

it("collects every job when the API only serves smaller pages", () => {
  const { result, bytes } = execute({
    maxPageSize: 50,
    jobs: Array.from({ length: 252 }, (_, index) => ({
      ...job,
      id: index + 1,
      conclusion: index === 251 ? "success" : "failure",
    })),
    logs: { "252": log("last-page") },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(bytes).compactGroupSeconds.github).toEqual({
    ...baseline.compactGroupSeconds.github,
    "release-full-last-page": 900,
  });
});

it.each(["bun-all", "dual-all"])("keeps %s release wall costs separate from Node", (policy) => {
  const runtimeLog =
    policy === "bun-all"
      ? log("fixture").replaceAll("[shard:fixture]", "[shard:bun:fixture]")
      : log("fixture") + log("fixture").replaceAll("[shard:fixture]", "[shard:bun:fixture]");
  const { result, bytes } = execute({
    logs: {
      "1": `2026-09-01T01:01:00Z OPENCLAW_CI_TEST_RUNTIME_POLICY: ${policy}\n${runtimeLog}`,
    },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(bytes).compactGroupSeconds.github).toEqual({
    ...baseline.compactGroupSeconds.github,
    [`${policy}:release-full-fixture`]: 900,
  });
});

it.each([
  ["bun-all", "node", "node-subset:", "bun-all:node:"],
  ["bun-all", "bun", "bun:", "bun-all:bun:"],
  ["dual-all", "node", "", ""],
  ["dual-all", "bun", "bun:", "dual-all:bun:"],
])("isolates %s %s job walls from combined costs", (policy, runtime, span, prefix) => {
  const { result, bytes } = execute({
    jobs: [{ ...job, name: "checks-node-fixture (" + runtime + ")" }],
    logs: {
      "1": [
        "2026-09-01T01:01:00Z OPENCLAW_CI_TEST_RUNTIME_POLICY: " + policy,
        "2026-09-01T01:01:00Z OPENCLAW_CI_TEST_RUNTIME: " + runtime,
        log("fixture").replaceAll("[shard:fixture]", "[shard:" + span + "fixture]"),
      ].join("\n"),
    },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(bytes).compactGroupSeconds.github).toEqual({
    ...baseline.compactGroupSeconds.github,
    [prefix + "release-full-fixture"]: 900,
  });
});

it.each([
  { name: "whole owner", files: undefined },
  { name: "explicit files", files: ["test/fixture.test.ts"] },
  { name: "wildcard owner", files: ["src/**/*.test.ts"] },
])("writes $name timings while retaining unrelated costs and skipping other jobs", ({ files }) => {
  const { result, bytes } = execute({
    jobs: [
      job,
      { ...job, id: 2, conclusion: "failure" },
      { ...job, id: 3, labels: ["ubuntu-24.04", "self-hosted"] },
      { ...job, id: 4, labels: ["blacksmith-4vcpu-ubuntu-2404"] },
      { ...job, id: 5 },
      {
        ...job,
        id: 6,
        name: "checks-node-compat-node24",
        steps: [{ name: "Run Node 24 minimum compatibility" }],
      },
      { ...job, id: 7, name: "checks-node-compact-small-1" },
      { ...job, id: 8, name: "checks-node-release-packed-1" },
      { ...job, id: 100, name: "checks-node-worker-e2e" },
      ...[
        ["boat"],
        ["boat-small/from=snapshot"],
        ["boat-large", "ubuntu-24.04"],
        ["boat-xlarge"],
        ["ubuntu-24.04", "runson"],
        ["ubuntu-24.04", "unknown-runner"],
        [],
      ].map((labels, index) => Object.assign({}, job, { id: 9 + index, labels })),
    ],
    logs: {
      "1": log("fixture", undefined, files),
      "5": log("retained", "release-full-retained"),
      "6": "2026-09-01T01:04:00Z Node 24 compatibility succeeded\n",
    },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("2/14 eligible successful shard jobs");
  expect(result.stderr).toContain("compact=1, release-packed=1, worker-e2e=1, other-runner=9");
  const written = JSON.parse(bytes);
  if (files?.[0] === "test/fixture.test.ts") {
    expect(Object.entries(written.compactGroupSeconds.github)).toContainEqual([
      expect.stringMatching(
        /^release-full-fixture#selector-1-[a-f0-9]{12}#generation-[a-f0-9]{12}#part-1-of-1#include-1-[a-f0-9]{12}$/u,
      ),
      900,
    ]);
  } else {
    expect(written.compactGroupSeconds).toEqual({
      boat: {},
      blacksmith: { other: 99 },
      github: { compact: 17, "release-full-fixture": 900, "release-full-retained": 2000 },
    });
  }
  expect(bytes).toBe(`${JSON.stringify(written, null, 2)}\n`);
  expect(written.source).toContain("Release CI 321 attempt 1");
});

it.each([
  [
    "missing descriptor",
    { logs: { "1": "2026-09-01T01:04:00Z [shard:fixture] end (exit 0)\n" } },
    "one unambiguous shard descriptor",
  ],
  [
    "ambiguous descriptors",
    { logs: { "1": log("fixture") + log("other") } },
    "one unambiguous shard descriptor",
  ],
  [
    "unsuccessful shard span",
    { logs: { "1": log("fixture").replace("end (exit 0)", "end (exit 1)") } },
    "successful matching shard span",
  ],
  ["run retry", { after: { ...run, run_attempt: 2 } }, /attempt|identity/u],
  ["wrong job attempt", { jobs: [{ ...job, run_attempt: 2 }] }, /attempt|identity/u],
  ["wrong job source", { jobs: [{ ...job, head_sha: "b".repeat(40) }] }, /attempt|identity/u],
] as const)("leaves timing bytes untouched on %s", (_name, options, error) => {
  const { result, before, bytes } = execute(options);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(error);
  expect(bytes).toBe(before);
});

it.each(["HTTP 502: Server Error"])(
  "recovers a transient %s without dropping inventory",
  (message) => {
    const { result, bytes } = execute({ failure: { message, count: 1 } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("retry 1/2");
    expect(JSON.parse(bytes).compactGroupSeconds.github["release-full-fixture"]).toBe(900);
  },
);

it.each([
  ["HTTP 502: Server Error", true],
  ["HTTP 403: Forbidden", false],
])("preserves output after persistent %s", (message, retries) => {
  const { result, before, bytes } = execute({ failure: { message, count: 10 } });
  expect(result.status).toBe(1);
  expect(bytes).toBe(before);
  expect(result.stderr.includes("retry 2/2")).toBe(retries);
});

it("explains zero eligible coverage for compact and worker-only release CI without writing", () => {
  const { result, before, bytes } = execute({
    jobs: Array.from({ length: 186 }, (_, index) => ({
      ...job,
      id: index + 1,
      name: `checks-node-${index < 102 ? "compact-large" : index < 182 ? "compact-small" : "worker-e2e"} (${index})`,
    })),
    logs: {},
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("CI 321 attempt 1: 0/186 eligible successful shard jobs");
  expect(result.stderr).toContain("compact=182, release-packed=0, worker-e2e=4, other-runner=0");
  expect(bytes).toBe(before);
});
