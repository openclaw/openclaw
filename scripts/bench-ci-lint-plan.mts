// Run on baseline and candidate in five interleaved fresh processes.
// node --import ./scripts/tsx.mjs scripts/bench-ci-lint-plan.mts
// Full plugin workload for one hosted row: append --extension-row=1 (through 5).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { detectChangedLanes } from "./changed-lanes.mts";
import { createChangedCheckPlan } from "./check-changed.mts";
import {
  createOxlintShards,
  filterOxlintShards,
  selectCoreOxlintStripe,
  selectExtensionOxlintStripe,
} from "./run-oxlint-shards.mts";

if (process.argv.length > 2) {
  const row = Number(process.argv[2]?.match(/^--extension-row=([1-5])$/u)?.[1]);
  if (!row || process.argv.length !== 3) {
    throw new Error("Expected --extension-row=1 through --extension-row=5");
  }
  const stripes = row === 1 ? [1, 6] : [row];
  const only = new Set(["extensions"]);
  const shards = filterOxlintShards(createOxlintShards({ splitExtensions: true, only }), only);
  const targets = stripes.flatMap((index) =>
    selectExtensionOxlintStripe(shards, { index, total: 6 }).flatMap(({ args }) => args.slice(2)),
  );
  console.log(
    JSON.stringify({
      row,
      stripes,
      targets: targets.length,
      targetsSha256: createHash("sha256").update(JSON.stringify(targets)).digest("hex"),
    }),
  );
  const results = stripes.map((stripe) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "./scripts/tsx.mjs",
        "scripts/run-oxlint-shards.mts",
        "--only=extensions",
        `--extension-stripe=${stripe}/6`,
        "--threads=1",
      ],
      { env: process.env, stdio: "inherit" },
    ),
  );
  process.exit(results.every(({ status }) => status === 0) ? 0 : 1);
}

const paths = ["src/utils.ts", "test/scripts/ci-changed-lint.test.ts"];
const result = detectChangedLanes(paths);
const options = {
  lintOnly: true,
  lintThreads: 1,
  lintSelection: {
    files: [paths[0]!],
    rootTestFiles: [paths[1]!],
    coreStripes: [1],
    extensionStripes: [],
    groups: [],
    central: false,
  },
} satisfies NonNullable<Parameters<typeof createChangedCheckPlan>[1]>;

createChangedCheckPlan(result, options);
const read = fs.readFileSync;
let reads = 0;
fs.readFileSync = ((...args: Parameters<typeof read>) => {
  reads++;
  return Reflect.apply(read, fs, args);
}) as typeof read;
const cpu = process.cpuUsage();
const started = performance.now();
let plan;
try {
  plan = createChangedCheckPlan(result, options);
} finally {
  fs.readFileSync = read;
}
const elapsedMs = performance.now() - started;
const used = process.cpuUsage(cpu);
const coreShards = createOxlintShards({ splitCore: true, only: new Set(["core"]) });
const coreStripes = Array.from({ length: 5 }, (_, index) =>
  selectCoreOxlintStripe(
    coreShards,
    { index: index + 1, total: 5 },
    { isolateLargeTargets: true },
  ).map(({ args }) => args),
);
console.log(
  JSON.stringify({
    elapsedMs,
    cpuMs: (used.user + used.system) / 1000,
    reads,
    rssBytes: process.memoryUsage().rss,
    planSha256: createHash("sha256").update(JSON.stringify(plan)).digest("hex"),
    coreStripes,
  }),
);
