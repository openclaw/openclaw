import { matchesGlob } from "node:path";
import {
  controlUiE2eTestGlobs,
  isUiTestTarget,
  resolveUiTypeScriptPath,
  getUiE2ePrebuiltParallelTestFiles,
  getUiE2eRealGatewayTestFiles,
  isUiE2eRealGatewayTestFile,
} from "../../test/vitest/vitest.ui-paths.mjs";
import {
  isRuntimeTestFileIncluded,
  type RuntimeTestSelection,
} from "./ci-runtime-test-eligibility.mts";
import { isReleaseOnlyUiTestFile } from "./ci-test-tier-policy.mts";
import { readUiE2eFileTimings } from "./ci-test-timings.mts";
import { listTrackedTestFiles } from "./list-test-files.mts";

export function createUiTestShardGroups(
  options: RuntimeTestSelection & {
    includeReleaseOnlyTests?: boolean;
    includeReleaseOnlyE2eTests?: boolean;
    uiE2eFiles?: readonly string[];
    selectedTestTargets?: readonly string[];
  } = {},
) {
  const includeReleaseOnlyTests = options.includeReleaseOnlyTests ?? true;
  const changedPaths = new Set(options.changedPaths ?? []);
  const includeUiTest = (file: string) =>
    includeReleaseOnlyTests || !isReleaseOnlyUiTestFile(file) || changedPaths.has(file);
  const candidates =
    options.selectedTestTargets ??
    (includeReleaseOnlyTests && options.includePrExemptRuntimeTests !== false
      ? undefined
      : listTrackedTestFiles("."));
  const files = candidates?.filter(
    (file) => includeUiTest(file) && isRuntimeTestFileIncluded(file, options),
  );
  const group = (config: string, ownsFile: (file: string) => boolean) => [
    {
      configs: [config],
      shard_name: config,
      ...(files ? { includePatterns: files.filter(ownsFile) } : {}),
    },
  ];
  const e2eGroups = group(
    "test/vitest/vitest.ui-e2e.config.ts",
    (file) =>
      controlUiE2eTestGlobs.some((pattern) => matchesGlob(file, pattern)) ||
      isUiE2eRealGatewayTestFile(file),
  );
  if (options.uiE2eFiles) {
    const retained = (files ?? listTrackedTestFiles(".")).filter((file) =>
      isUiE2eRealGatewayTestFile(file),
    );
    e2eGroups[0]!.includePatterns = [
      ...new Set([
        ...options.uiE2eFiles.filter(includeUiTest),
        ...(options.includeReleaseOnlyE2eTests
          ? getUiE2eRealGatewayTestFiles().filter(includeUiTest)
          : retained),
      ]),
    ].toSorted();
  }
  return {
    ui: group("ui/vitest.config.ts", isUiTestTarget),
    e2e: e2eGroups,
  };
}

export const UI_REAL_GATEWAY_TEST_CONFIG = "test/vitest/vitest.ui-e2e-prebuilt.config.ts";

export function createUiRealGatewayTestShards(
  e2eGroups: ReturnType<typeof createUiTestShardGroups>["e2e"],
  env: Readonly<Record<string, string | undefined>> = process.env,
  shardCount: 2 | 3 = 2,
) {
  const realGatewayFiles = getUiE2eRealGatewayTestFiles();
  const selected = new Set(e2eGroups.flatMap((group) => group.includePatterns ?? realGatewayFiles));
  const parallelFiles = new Set(getUiE2ePrebuiltParallelTestFiles());
  const desktop = resolveUiTypeScriptPath("ui/src/e2e/desktop-resize.real-gateway.e2e.test.ts");
  const files = realGatewayFiles.filter((file) => selected.has(file) && file !== desktop);
  const timings = readUiE2eFileTimings();
  const optInEnabled = new Map([
    [
      resolveUiTypeScriptPath("ui/src/e2e/deepseek-search.real-gateway.e2e.test.ts"),
      env.OPENCLAW_DEEPSEEK_UI_LIVE === "1",
    ],
    [
      resolveUiTypeScriptPath("ui/src/e2e/chat-steer-deferred-custody.real-gateway.e2e.test.ts"),
      Boolean(env.OPENCLAW_STEER_CUSTODY_PROOF),
    ],
  ]);
  const seconds = (file: string) =>
    (optInEnabled.get(file) === false ? 0 : (timings.fileSeconds[file] ?? 30)) +
    timings.perFileOverheadSeconds;
  const serial = files.filter((file) => !parallelFiles.has(file));
  const desktopSeconds = selected.has(desktop) ? (timings.fileSeconds[desktop] ?? 120) : 0;
  const buckets = Array.from(
    { length: shardCount },
    (): { serialSeconds: number; workerSeconds: [number, number]; files: string[] } => ({
      serialSeconds: 0,
      workerSeconds: [0, 0],
      files: [],
    }),
  );
  for (const file of serial.toSorted(
    (left, right) => seconds(right) - seconds(left) || left.localeCompare(right),
  )) {
    const bucket = buckets.reduce((earliest, candidate) =>
      candidate.serialSeconds < earliest.serialSeconds ? candidate : earliest,
    );
    bucket.files.push(file);
    bucket.serialSeconds += seconds(file);
  }
  for (const [index, bucket] of buckets.entries()) {
    const initialSeconds = Math.max(bucket.serialSeconds, index === 0 ? desktopSeconds : 0);
    bucket.workerSeconds = [initialSeconds, initialSeconds];
  }
  for (const file of files
    .filter((candidate) => parallelFiles.has(candidate))
    .toSorted((left, right) => seconds(right) - seconds(left) || left.localeCompare(right))) {
    const bucket = buckets.reduce((earliest, candidate) =>
      Math.min(...candidate.workerSeconds) < Math.min(...earliest.workerSeconds)
        ? candidate
        : earliest,
    );
    const worker = bucket.workerSeconds[0] <= bucket.workerSeconds[1] ? 0 : 1;
    bucket.files.push(file);
    bucket.workerSeconds[worker] += seconds(file);
  }
  return buckets.map((bucket, index) => ({
    shard: index + 1,
    shard_count: shardCount,
    run_desktop: index === 0 && selected.has(desktop),
    groups: [
      {
        configs: [UI_REAL_GATEWAY_TEST_CONFIG],
        shard_name: `ui-e2e-real-gateway-${index === 0 ? "desktop" : index === 1 ? "parallel" : "parallel-2"}`,
        includePatterns: bucket.files.toSorted(),
      },
    ],
  }));
}
