import { expect, it } from "vitest";
import { encodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import { refitTestTimings, type CiTimingRun } from "../../scripts/lib/ci-test-timings-refit.mts";
import { createCompactSplitTimingGeneration } from "../../scripts/lib/vitest-shard-metadata.mts";

const file = "test/scripts/measured.test.ts";
const config = "test/vitest/vitest.tooling.config.ts";
const shard = "core-tooling-1-hosted-1";
const logLine = (text: string) => `2026-09-20T01:00:04Z [shard:${shard}] ${text}`;
const replace = (from: string | RegExp, to: string) => (text: string) => text.replace(from, to);
function toolingLog(
  cost: number,
  nativeSeconds?: number,
  fileName = file,
  summary: Partial<
    Record<"configs" | "includePatterns" | "testFiles" | "durations", string[]>
  > = {},
) {
  const configs = summary.configs ?? [config];
  const includePatterns = summary.includePatterns ?? [fileName];
  const timing_key = createCompactSplitTimingGeneration({
    configs,
    parentShardName: "core-tooling-1",
    stripes: [includePatterns],
  }).timingKeys[0]!;
  return [
    `2026-09-20T01:00:00Z OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: ${encodeNodeTestGroups([{ shard_name: shard, timing_key, configs, includePatterns }])}`,
    `2026-09-20T01:00:00Z [shard:${timing_key}] begin`,
    logLine(`✓ tooling ${fileName} > first case ${cost * 500}ms`),
    logLine(`✓ tooling ${fileName} > second case ${cost * 500}ms`),
    ...(nativeSeconds === undefined
      ? []
      : [logLine(`✓ tooling ${fileName} (2 tests) ${nativeSeconds}s`)]),
    ...(summary.testFiles ?? []).map((value) => logLine(`Test Files ${value}`)),
    ...(summary.durations ?? ["400s (tests 99%)"]).map((value) => logLine(`Duration ${value}`)),
    `2026-09-20T01:00:05Z [shard:${timing_key}] end (exit 0)`,
  ].join("\n");
}
function run(
  id: number,
  text = toolingLog(200),
  hosted = false,
  kind: "tooling" | "direct" = "tooling",
): CiTimingRun {
  return {
    id,
    createdAt: "2026-09-20T01:00:00Z",
    completeInventory: false,
    selectedInventory: true,
    logs: [{ kind, text, labels: [hosted ? "ubuntu-24.04" : "blacksmith-4vcpu-ubuntu-2404"] }],
  };
}
const weights = (text: string) =>
  refitTestTimings([run(1, text), run(2, text)]).timings.toolingFileSeconds.blacksmith;

function directTargetLog(duration = 40, runtime = "", target = file) {
  const key = `${runtime}${target}`;
  const configPath = "test/vitest/vitest.infra.config.ts";
  const line = (second: number, body: string) =>
    `${new Date(Date.parse("2026-09-20T01:00:00Z") + second * 1000).toISOString()} ${body}`;
  return [
    line(0, `OPENCLAW_NODE_TEST_TARGETS_JSON: ${JSON.stringify([target])}`),
    line(
      0,
      `OPENCLAW_NODE_TEST_TARGET_VOLUMES_GZIP_BASE64: ${encodeNodeTestGroups([{ target, configs: [configPath], volume: {} }])}`,
    ),
    line(0, `[shard:${key}] begin`),
    line(1, `[shard:${key}] [test] starting ${configPath}`),
    line(2, `[shard:${key}] ✓ infra ${target} > native fixture 1000ms`),
    line(duration - 1, `[shard:${key}] [test] passed 1 Vitest shard in ${duration - 2}s`),
    line(duration, `[shard:${key}] end (exit 0)`),
    line(
      duration + 1,
      '[shard:completion] {"version":1,"planned":1,"completed":1,"invocations":1,"failedInvocations":0}',
    ),
  ].join("\n");
}

it("collects complete direct-target walls without creating compact measurements", () => {
  const first = run(1, directTargetLog(40), true, "direct");
  expect(refitTestTimings([first]).timings.toolingFileSeconds.github).toEqual({});
  const result = refitTestTimings([first, run(2, directTargetLog(60), true, "direct")]).timings;
  expect(result.toolingFileSeconds.github).toEqual({ [file]: 50 });
  expect(result.compactGroupSeconds.github).toEqual({});
  expect(result.runtimePlacementTimings.github).toEqual([]);
});

it("keeps buffered direct-target walls above their reported runtime", () => {
  const start = Date.parse("2026-09-20T01:00:00Z");
  const text = directTargetLog(70)
    .replace("in 68s", "in 68.85s")
    .replace(/2026-09-20T[\d:.]+Z/gu, (timestamp) =>
      new Date(start + Math.round((Date.parse(timestamp) - start) / 500)).toISOString(),
    );
  const result = refitTestTimings([run(1, text, true, "direct"), run(2, text, true, "direct")]);
  expect(result.timings.toolingFileSeconds.github).toEqual({ [file]: 69 });
});

it.each<[string, (text: string) => string]>([
  [
    "duplicate targets",
    replace(
      `TARGETS_JSON: ${JSON.stringify([file])}`,
      `TARGETS_JSON: ${JSON.stringify([file, file])}`,
    ),
  ],
  ["missing target metadata", replace(/^.+TARGET_VOLUMES_GZIP_BASE64:.+\n/mu, "")],
  [
    "unknown target",
    replace(/\[shard:test\/scripts\/measured\.test\.ts\]/gu, "[shard:other.test.ts]"),
  ],
  [
    "wrong config",
    replace(
      "[test] starting test/vitest/vitest.infra.config.ts",
      "[test] starting other.config.ts",
    ),
  ],
  [
    "repeated start",
    replace(
      "[test] starting test/vitest/vitest.infra.config.ts",
      "[test] starting test/vitest/vitest.infra.config.ts\n2026-09-20T01:00:02Z [shard:test/scripts/measured.test.ts] [test] starting test/vitest/vitest.infra.config.ts",
    ),
  ],
  ["missing passed file", replace(/^.+✓ infra.+\n/mu, "")],
  [
    "repeated process completion",
    replace(
      "[test] passed 1 Vitest shard in 38s",
      "[test] passed 1 Vitest shard in 38s\n2026-09-20T01:00:39Z [shard:test/scripts/measured.test.ts] [test] passed 1 Vitest shard in 38s",
    ),
  ],
  ["multiple configs", replace("passed 1 Vitest shard", "passed 2 Vitest shards")],
  ["malformed duration", replace("in 38s", "in 3.8.0s")],
  ["nonfinite duration", replace("in 38s", `in ${"9".repeat(400)}s`)],
  ["failed", replace("end (exit 0)", "end (exit 1)")],
  ["unfinished", replace(/^.+end \(exit 0\)\n/mu, "")],
  [
    "duplicate begin",
    replace(
      "[shard:test/scripts/measured.test.ts] begin",
      "[shard:test/scripts/measured.test.ts] begin\n2026-09-20T01:00:00Z [shard:test/scripts/measured.test.ts] begin",
    ),
  ],
  ["missing receipt", replace(/\n[^\n]+$/u, "")],
  ["receipt mismatch", replace('"invocations":1', '"invocations":2')],
  ["reversed span", replace("01:00:40.000Z", "00:59:59.000Z")],
  ["completion after end", replace("01:00:39.000Z", "01:00:41.000Z")],
])("rejects ambiguous direct-target evidence: %s", (_name, mutate) => {
  const text = mutate(directTargetLog());
  expect(
    refitTestTimings([run(1, text, true, "direct"), run(2, text, true, "direct")]).timings
      .toolingFileSeconds.github,
  ).toEqual({});
});

it("ignores nested reporters while measuring the direct process wall", () => {
  const text = directTargetLog().replace(
    "✓ infra",
    "[shard:nested] [test] passed 9 Vitest shards in 999s\n2026-09-20T01:00:02Z [shard:test/scripts/measured.test.ts] Duration 9000s\n2026-09-20T01:00:02Z [shard:test/scripts/measured.test.ts] ✓ infra",
  );
  expect(
    refitTestTimings([run(1, text, true, "direct"), run(2, text, true, "direct")]).timings
      .toolingFileSeconds.github,
  ).toEqual({ [file]: 40 });
});

it("keeps direct Node and Bun job samples in their existing runtime namespaces", () => {
  const logs = [
    {
      kind: "direct" as const,
      labels: ["ubuntu-24.04"],
      text: `2026-09-20T01:00:00Z OPENCLAW_CI_TEST_RUNTIME_POLICY: dual-all\n2026-09-20T01:00:00Z OPENCLAW_CI_TEST_RUNTIME: node\n${directTargetLog(10)}`,
    },
    {
      kind: "direct" as const,
      labels: ["ubuntu-24.04"],
      text: `2026-09-20T01:00:00Z OPENCLAW_CI_TEST_RUNTIME_POLICY: dual-all\n2026-09-20T01:00:00Z OPENCLAW_CI_TEST_RUNTIME: bun\n${directTargetLog(20, "bun:")}`,
    },
  ];
  const result = refitTestTimings([1, 2].map((id) => Object.assign(run(id), { logs }))).timings;
  expect(result.toolingFileSeconds.github).toEqual({ [file]: 10, [`dual-all:bun:${file}`]: 20 });
});

it.each([
  { policy: "bun-all", expected: {} },
  { policy: "dual-all", expected: { [file]: 40 } },
])("does not collapse a mixed direct $policy job into one file price", ({ policy, expected }) => {
  const node = directTargetLog(40).split("\n").slice(0, -1);
  const bun = directTargetLog(60, "bun:")
    .replace(/2026-09-20T[\d:.]+Z/gu, (timestamp) =>
      new Date(Date.parse(timestamp) + 40_000).toISOString(),
    )
    .split("\n")
    .slice(2, -1);
  const text = [
    `2026-09-20T01:00:00Z OPENCLAW_CI_TEST_RUNTIME_POLICY: ${policy}`,
    ...node,
    ...bun,
    '2026-09-20T01:01:41Z [shard:completion] {"version":1,"planned":1,"completed":1,"invocations":2,"failedInvocations":0}',
  ].join("\n");
  expect(
    refitTestTimings([run(1, text, true, "direct"), run(2, text, true, "direct")]).timings
      .toolingFileSeconds.github,
  ).toEqual(expected);
});

it("rejects direct Boat samples with mixed worker ceilings", () => {
  const boat = (id: number, workers: number): CiTimingRun => ({
    ...run(id),
    logs: [
      {
        kind: "direct",
        labels: ["boat-xlarge"],
        text: `2026-09-20T01:00:00Z OPENCLAW_VITEST_MAX_WORKERS: ${workers}\n2026-09-20T01:00:00Z [shard:resources] logicalCpuCount=16 totalMemoryBytes=${31 * 1024 ** 3} requested plans=1 admitted plans=1\n${directTargetLog()}`,
      },
    ],
  });
  expect(refitTestTimings([boat(1, 2), boat(2, 2)]).timings.toolingFileSeconds.boat).toEqual({
    [file]: 40,
  });
  expect(refitTestTimings([boat(1, 2), boat(2, 4)]).timings.toolingFileSeconds.boat).toEqual({});
});

it("ignores nested reporters outside the shard inventory and retains measured zero-time files", () => {
  const text = toolingLog(0).replace(
    "Duration 400s",
    [
      "✓ tooling ../../tmp/nested.test.ts > nested fixture 9000ms",
      logLine("✓ tooling test/scripts/unselected.test.ts (1 test) 9000ms"),
      logLine("Duration 400s"),
    ].join("\n"),
  );
  expect(weights(text)).toEqual({ [file]: 1 });
  expect(weights(text.split("\n").slice(1).join("\n"))).toEqual({});
});
it("requires independent runs, preserves runner profiles and prefers complete native file time", () => {
  const first = run(1, toolingLog(200, 120));
  expect(refitTestTimings([first, first]).timings.toolingFileSeconds.blacksmith).toEqual({});
  const result = refitTestTimings([
    first,
    run(2, toolingLog(300, 140)),
    run(3, toolingLog(9999, 9000)),
    run(4, toolingLog(50), true),
    run(5, toolingLog(70), true),
  ]);
  const { toolingFileSeconds, compactGroupSeconds, runtimePlacementTimings } = result.timings;
  expect({ toolingFileSeconds, compactGroupSeconds, runtimePlacementTimings }).toEqual({
    toolingFileSeconds: { blacksmith: { [file]: 130 }, github: { [file]: 60 }, boat: {} },
    compactGroupSeconds: { blacksmith: {}, github: {}, boat: {} },
    runtimePlacementTimings: { blacksmith: [], github: [], boat: [] },
  });
});

it("excludes Boat and unsupported self-hosted tooling from existing runner profiles", () => {
  const labels = [["boat"], ["boat-large/from=snapshot"], ["ubuntu-24.04", "self-hosted"]];
  const runs = labels.flatMap((runnerLabels, index) =>
    [1, 2].map((id) =>
      Object.assign(run(index * 2 + id), {
        logs: [{ kind: "tooling" as const, text: toolingLog(200), labels: runnerLabels }],
      }),
    ),
  );
  expect(refitTestTimings(runs).timings.toolingFileSeconds).toEqual({
    blacksmith: {},
    boat: {},
    github: {},
  });
});

it("keeps resource-qualified Boat tooling separate and rejects mixed worker ceilings", () => {
  const boatRun = (id: number, cost: number, workers = 2): CiTimingRun => ({
    ...run(id),
    logs: [
      {
        kind: "tooling",
        labels: ["boat-xlarge"],
        text: [
          `2026-09-20T01:00:00Z OPENCLAW_VITEST_MAX_WORKERS: ${workers}`,
          `2026-09-20T01:00:00Z [shard:resources] logicalCpuCount=16 totalMemoryBytes=${31 * 1024 ** 3} requested plans=1 admitted plans=1`,
          toolingLog(cost),
        ].join("\n"),
      },
    ],
  });
  const result = refitTestTimings([run(1), run(2), boatRun(3, 40), boatRun(4, 60)]);
  expect(result.timings.toolingFileSeconds).toEqual({
    blacksmith: { [file]: 200 },
    github: {},
    boat: { [file]: 50 },
  });
  expect(result.contributingRunIds.toolingBoat).toEqual([3, 4]);
  expect(
    refitTestTimings([boatRun(3, 40), boatRun(4, 60, 4)]).timings.toolingFileSeconds.boat,
  ).toEqual({});
});

type TimingCase = [
  label: string,
  expected: number | undefined,
  options?: Parameters<typeof toolingLog>[3],
  mutate?: (text: string) => string,
];
it.each<TimingCase>([
  ["singleton wall", 190],
  ["missing file summary", 391, { testFiles: [] }],
  ["skipped file", 391, { testFiles: ["1 passed | 1 skipped (2)"] }],
  ["multiple invocations", 391, { durations: ["190.06s", "20s"] }],
  ["multiple declared files", 391, { includePatterns: [file, "other.test.ts"] }],
  ["multiple configs", 391, { configs: [config, "other.config.ts"] }],
  ["another config", 391, { configs: ["other.config.ts"] }],
  ...[
    ["nested summary", "Test Files 1 passed (1)", "[shard:nested] Test Files 1 passed (1)"],
    ["nested duration", "Duration 190.06s", "[shard:nested] Duration 20s"],
    [
      "foreign file",
      "Test Files 1 passed (1)",
      "✓ tooling test/scripts/unselected.test.ts > nested fixture 9000ms",
    ],
  ].map(([label, from, nested]): TimingCase => [
    label!,
    391,
    undefined,
    replace(from!, `${nested}\n${logLine(from!)}`),
  ]),
  ["repeated begin", 391, undefined, replace(/^(.+\] begin)$/mu, "$1\n$1")],
  ["no matched file", undefined, undefined, replace(/^.*✓ tooling.*\n/gmu, "")],
  ["failed", undefined, undefined, replace("end (exit 0)", "end (exit 1)")],
  ["unfinished", undefined, undefined, replace(/\n[^\n]+$/u, "")],
  ["no duration", undefined, { durations: [] }],
  ["other family", undefined, undefined, replace(/core-tooling/gu, "agentic-gateway")],
])("prices complete unambiguous tooling: %s", (_label, expected, options, mutate) => {
  const text = toolingLog(391, undefined, file, {
    testFiles: ["1 passed (1)"],
    durations: ["190.06s"],
    ...options,
  });
  expect(weights(mutate?.(text) ?? text)).toEqual(
    expected === undefined ? {} : { [file]: expected },
  );
});

const processStart = logLine(`[test] starting ${config}`);
const processEnd = logLine("[test] passed 1 Vitest shard in 4.50s");
function toolingProcessLog(nativeSeconds?: number) {
  return toolingLog(12, nativeSeconds, file, {
    testFiles: ["1 passed (1)", "1 passed (1)"],
    durations: ["2.51s", "2.50s"],
  })
    .replace(/(\] begin\n)/u, `$1${processStart}\n`)
    .replace(/(\n[^\n]+\] end)/u, `\n${processEnd}$1`);
}

it.each<[string, number | undefined, (text: string) => string]>([
  ["duplicate reporters", 5, (text) => text],
  ["no process start", 12, replace(`${processStart}\n`, "")],
  ["no process completion", 12, replace(`${processEnd}\n`, "")],
  ["repeated process", 12, replace(processStart, `${processStart}\n${processStart}`)],
  ["wrong config", 12, replace(processStart, logLine("[test] starting other.config.ts"))],
  ["reordered completion", 12, replace(processStart, `${processEnd}\n${processStart}`)],
  ["multiple shards", 12, replace(processEnd, logLine("[test] passed 2 Vitest shards in 4.50s"))],
  ["failed", undefined, replace("end (exit 0)", "end (exit 1)")],
  ["unfinished", undefined, replace(/\n[^\n]+$/u, "")],
  ["invalid timestamp", 12, replace("01:00:05Z", "01:99:05Z")],
  ["reversed timestamps", 12, replace("01:00:05Z", "00:59:59Z")],
  ["nested end", undefined, replace(/(01:00:05Z )/u, "$1[shard:nested] ")],
  [
    "foreign file",
    12,
    replace(
      processEnd,
      `${logLine("✓ tooling other.test.ts > nested case 9000ms")}\n${processEnd}`,
    ),
  ],
])("uses the complete singleton process wall: %s", (_label, expected, mutate) => {
  expect(weights(mutate(toolingProcessLog()))).toEqual(
    expected === undefined ? {} : { [file]: expected },
  );
});

it("retains native file time and separates multiple runtime processes", () => {
  expect(weights(toolingProcessLog(3))).toEqual({ [file]: 3 });
  const text = [
    "2026-09-20T01:00:00Z OPENCLAW_CI_TEST_RUNTIME_POLICY: bun-all",
    toolingProcessLog(),
    toolingProcessLog().replace(/\[shard:/gu, "[shard:bun:"),
  ].join("\n");
  expect(weights(text)).toEqual({ [`bun-all:${file}`]: 24 });
});

it("seeds one explicit run, retains absent files in partial PRs, and respects the write threshold", () => {
  const seed = refitTestTimings([run(1)], undefined, { seedTooling: true }).timings;
  expect(seed.toolingFileSeconds.blacksmith).toEqual({ [file]: 200 });
  const partial = [2, 3, 4].map((id) =>
    run(id, toolingLog(10, undefined, "test/scripts/other.test.ts")),
  );
  const refitted = refitTestTimings(partial, seed).timings;
  expect(refitted.toolingFileSeconds.blacksmith).toEqual({
    [file]: 200,
    "test/scripts/other.test.ts": 10,
  });
  expect(
    refitTestTimings([run(5, toolingLog(210)), run(6, toolingLog(220))], refitted).timings,
  ).toEqual(refitted);
});
