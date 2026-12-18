import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { detectChangedScope } from "../../scripts/ci-changed-scope.mjs";
import { resolveShardPlans } from "../../scripts/ci-run-node-test-shard.mts";
import { encodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import { CI_MANIFEST_FIXTURE_TARGETS } from "./ci-workflow-manifest.test-support.js";
import { createCiWorkflowPlanningFixtures } from "./ci-workflow-planning.test-support.js";
import {
  CACHE_SAVE_V5,
  CACHE_V5,
  SETUP_GO_V6,
  UPLOAD_ARTIFACT_V7,
  evaluateWorkflow,
  evaluateWorkflowCondition,
  evaluateWorkflowExpression,
  readAndroidToolchainAction,
  readCiWorkflow,
  readTrackedText,
  readWorkflow,
  readWorkflowOutputs,
  requiredWorkflowStep,
  runControlUiE2eWorkflow,
  runWorkflowCommand,
  runWorkflowShellScript,
  type WorkflowStep,
  writeExecutable,
} from "./ci-workflow.test-support.js";

const {
  tempDirs,
  runCiManifestFixture,
  runBundledManifest,
  readJsonOutput,
  installCollectChecks,
  resolveSelectedUiIncludes,
  runCiGateFixture,
  renderCiGateEnvironment,
  runCiChangedScopeFixture,
  readFrozenAdditionalCheckRows,
  runControlUiI18nSourceFixture,
} = createCiWorkflowPlanningFixtures(afterEach, afterAll);

describe("ci workflow guards", () => {
  describe("Android validation tiers", () => {
    function runAndroidTask(
      row: Record<string, unknown>,
      context: Parameters<typeof evaluateWorkflowExpression>[1],
      failTask = "",
    ) {
      const step: WorkflowStep = requiredWorkflowStep(
        readCiWorkflow().jobs.android.steps,
        "Run Android ${{ matrix.task }}",
      );
      const repositoryRoot = tempDirs.make("openclaw-android-tier-");
      const root = path.join(repositoryRoot, "apps/android");
      mkdirSync(root, { recursive: true });
      installCollectChecks(repositoryRoot);
      const callsPath = path.join(root, "gradle-calls.jsonl");
      const clockPath = path.join(root, "clock-reads.jsonl");
      const gradleJavaHome = path.join(root, "gradle jdk");
      const action = readAndroidToolchainAction();
      const setupStep: WorkflowStep = requiredWorkflowStep(
        readCiWorkflow().jobs.android.steps,
        "Setup Android toolchain",
      );
      const gradleJavaOutputs = {
        path: gradleJavaHome,
        version: "21.0.12+101.0.LTS",
      };
      const setupOutputs = Object.fromEntries(
        ["gradle-java-home", "gradle-java-version"].map((key) => [
          key,
          String(
            evaluateWorkflowExpression(action.outputs[key].value, {
              ...context,
              steps: { "gradle-java": { outputs: gradleJavaOutputs } },
            }),
          ),
        ]),
      );
      writeExecutable(path.join(root, "date"), [
        "#!/usr/bin/env node",
        'import fs from "node:fs";',
        'const previous = fs.existsSync(process.env.CLOCK_READS) ? fs.readFileSync(process.env.CLOCK_READS, "utf8").trim().split("\\n") : [];',
        "const instant = new Date(1700000000000 + previous.length * 1000).toISOString();",
        'fs.appendFileSync(process.env.CLOCK_READS, instant + "\\n");',
        "console.log(instant);",
      ]);
      writeExecutable(path.join(root, "gradlew"), [
        "#!/usr/bin/env node",
        'import { appendFileSync } from "node:fs"; appendFileSync(process.env.GRADLE_CALLS, JSON.stringify({ args: process.argv.slice(2), javaHome: process.env.JAVA_HOME }) + "\\n");',
        "if (process.argv.includes(process.env.FAIL_GRADLE_TASK)) process.exit(23);",
      ]);
      const result = runWorkflowShellScript(expectDefined(step.run, "Android commands"), {
        linuxWorkflow: true,
        cwd: root,
        env: {
          ...process.env,
          JAVA_HOME: path.join(root, "sdk jdk 17"),
          ...Object.fromEntries(
            Object.entries(step.env ?? {}).map(([key, value]) => [
              key,
              String(
                evaluateWorkflowExpression(value, {
                  ...context,
                  matrix: row,
                  steps: {
                    ...context.steps,
                    [expectDefined(setupStep.id, "Android toolchain step id")]: {
                      outputs: setupOutputs,
                    },
                  },
                }),
              ),
            ]),
          ),
          GITHUB_EVENT_NAME: context.eventName,
          OPENCLAW_ROBOLECTRIC_INIT: "robolectric.gradle",
          GRADLE_CALLS: callsPath,
          FAIL_GRADLE_TASK: failTask,
          CLOCK_READS: clockPath,
          PATH: `${root}${path.delimiter}${process.env.PATH}`,
        },
      });
      const invocations: Array<{ args: string[]; javaHome: string }> = existsSync(callsPath)
        ? readFileSync(callsPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
      const calls = invocations.map(({ args }) => args);
      expect(invocations.map(({ javaHome }) => javaHome)).toEqual(calls.map(() => gradleJavaHome));
      const clockReads = existsSync(clockPath)
        ? readFileSync(clockPath, "utf8").trim().split("\n")
        : [];
      return {
        ...result,
        calls,
        clockReads,
        tasks: calls.flat().filter((arg) => arg.startsWith(":")),
      };
    }

    it.each([
      {
        task: "test-third-party",
        lint: false,
        app_lint: "third-party",
        build_benchmark: false,
        calls: 2,
      },
      { task: "test-wear", lint: true, app_lint: "third-party", build_benchmark: false, calls: 3 },
      { task: "ktlint", lint: false, app_lint: "play", build_benchmark: true, calls: 3 },
    ])(
      "reuses one build instant across every command in $task with benchmark=$build_benchmark",
      ({ calls, ...row }) => {
        const result = runAndroidTask(row, {
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
        });
        expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
        expect(result.calls).toHaveLength(calls);
        const metadata = result.calls.map((call) =>
          call.filter((arg) => arg.startsWith("-PopenclawBuildTimestamp=")),
        );
        expect(result.clockReads).toHaveLength(1);
        expect(metadata).toEqual(
          result.calls.map(() => [`-PopenclawBuildTimestamp=${result.clockReads[0]}`]),
        );
      },
    );

    it.each([
      { eventName: "pull_request", releaseGate: false, full: false, legacy: false },
      { eventName: "push", releaseGate: false, full: false, legacy: false },
      { eventName: "workflow_dispatch", releaseGate: true, full: false, legacy: false },
    ] as const)(
      "executes Android test/lint and retained full-tier commands for %j",
      ({ eventName, releaseGate }) => {
        const manifest = runBundledManifest({
          eventName,
          releaseGate,
          historicalCompatibility: !releaseGate,
          changedPaths: ["apps/android/app/src/main/java/ai/openclaw/app/Example.kt"],
        });
        const rows: Record<string, unknown>[] = readJsonOutput(
          manifest.outputs,
          "android_matrix",
        ).include;
        expect(rows.map(({ task }) => task)).toEqual([
          "test-play",
          "test-third-party",
          "test-wear",
          "ktlint",
        ]);
        const context = {
          eventName,
          releaseGate,
          repository: "openclaw/openclaw",
          runAttempt: 1,
          preflightOutputs: manifest.outputs,
        };
        const tasks = rows.flatMap((row) => {
          const result = runAndroidTask(row, context);
          expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
          for (const call of result.calls) {
            expect(call).toContain("--no-daemon");
            expect(call).toContain("--build-cache");
            const testCall = call.some((arg) => arg.endsWith("UnitTest"));
            expect(call.includes("--init-script")).toBe(testCall);
          }
          if (row.lint !== true && !row.app_lint) {
            expect(result.clockReads).toEqual([]);
            expect(
              result.calls.flat().filter((arg) => arg.startsWith("-PopenclawBuildTimestamp=")),
            ).toEqual([]);
          }
          return result.tasks;
        });
        expect(tasks.toSorted()).toEqual(
          [
            ":app:testPlayDebugUnitTest",
            ":wear-shared:testDebugUnitTest",
            ":app:testThirdPartyDebugUnitTest",
            ":wear:testDebugUnitTest",
            ":app:lintPlayDebug",
            ":app:lintThirdPartyDebug",
            ":wear-shared:lintDebug",
            ":wear:lintDebug",
            ":app:ktlintCheck",
            ":benchmark:ktlintCheck",
            ":wear:ktlintCheck",
            ":wear-shared:ktlintCheck",
          ].toSorted(),
        );
        expect(new Set(tasks).size, "no duplicate lint or build invocations").toBe(tasks.length);
        for (const result of ["failure", "cancelled", "skipped"]) {
          expect(
            runCiGateFixture(renderCiGateEnvironment(context, { android: result })).status,
          ).toBe(1);
        }
      },
    );

    it.each([
      { paths: ["apps/android/app/src/main/Example.kt"], phone: true, wear: false },
      { paths: ["apps/android/wear/src/test/ExampleTest.kt"], phone: false, wear: true },
      {
        paths: [
          "apps/android/app/src/main/Example.kt",
          "apps/android/wear/src/test/ExampleTest.kt",
        ],
        phone: true,
        wear: true,
      },
      { paths: ["apps/android/wear/src/main/res/values/strings.xml"], phone: true, wear: true },
      { paths: ["apps/android/wear-shared/src/main/Example.kt"], phone: true, wear: true },
      { paths: ["apps/android/build.gradle.kts"], phone: true, wear: true },
      { paths: ["apps/android/app/src/main/Missing.kt"], phone: true, wear: true, missing: true },
      { paths: ["apps/android/app/src/main/Example.kt"], phone: true, wear: true, scheduled: true },
    ])(
      "preserves Android owners for $paths",
      ({ paths, phone, wear, missing = false, scheduled = false }) => {
        const eventName = scheduled ? "schedule" : "pull_request";
        const manifest = runBundledManifest({
          androidCiCapabilities: true,
          eventName,
          changedPaths: paths,
          targetFiles: missing ? [] : paths,
          scopeEnv: { OPENCLAW_CI_RUN_ANDROID: "true" },
        });
        const rows = readJsonOutput(manifest.outputs, "android_matrix").include;
        const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
          eventName,
          repository: "openclaw/openclaw",
          runAttempt: 1,
          preflightOutputs: manifest.outputs,
        };
        const tasks = rows.flatMap((row: Record<string, unknown>) => {
          const result = runAndroidTask(row, context);
          expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
          return result.tasks;
        });
        expect(tasks.includes(":app:testPlayDebugUnitTest")).toBe(phone);
        expect(tasks.includes(":app:testThirdPartyDebugUnitTest")).toBe(phone);
        expect(tasks.includes(":wear:testDebugUnitTest")).toBe(wear);
        expect(tasks.filter((task: string) => task === ":app:lintThirdPartyDebug")).toHaveLength(1);
        expect(tasks.filter((task: string) => task === ":app:lintPlayDebug")).toHaveLength(1);
        expect(
          runAndroidTask(
            rows[0],
            context,
            phone ? ":app:testPlayDebugUnitTest" : ":wear:testDebugUnitTest",
          ).status,
        ).not.toBe(0);
        if (phone && !wear) {
          const lintOwner = rows.find(
            (row: Record<string, unknown>) => row.app_lint === "third-party",
          );
          expect(
            evaluateWorkflowExpression(readCiWorkflow().jobs.android["timeout-minutes"], {
              ...context,
              matrix: lintOwner,
            }),
          ).toBe(35);
          expect(runAndroidTask(lintOwner, context, ":app:lintThirdPartyDebug").status).not.toBe(0);
        }
      },
    );

    it.each([
      { paths: ["apps/android/benchmark/src/main/Example.kt"], build: true },
      { paths: ["apps/android/build.gradle.kts"], build: true },
      { paths: ["apps/android/app/build.gradle.kts"], build: true },
      { paths: ["apps/android/settings.gradle.kts"], build: true },
      { paths: ["apps/android/gradle.properties"], build: true },
      { paths: ["apps/android/gradle/libs.versions.toml"], build: true },
      { paths: ["apps/android/gradle/wrapper/gradle-wrapper.properties"], build: true },
      { paths: ["apps/android/gradlew"], build: true },
      { paths: ["apps/android/Config/Version.properties"], build: true },
      { paths: ["apps/android/app/src/main/java/ai/openclaw/app/Example.kt"], build: false },
      { paths: [], build: true },
      { paths: [""], build: true },
      { paths: null, build: true },
      { paths: undefined, build: true },
      { paths: undefined, json: "{", build: true },
      { paths: undefined, json: "[42]", build: true },
    ])("retains benchmark assembly for changed or unknown inputs: %j", ({ paths, json, build }) => {
      const manifest = runBundledManifest({
        eventName: "pull_request",
        runNode: false,
        changedPaths: paths,
        ...(json ? { scopeEnv: { OPENCLAW_CI_CHANGED_PATHS_JSON: json } } : {}),
      });
      const rows: Record<string, unknown>[] = readJsonOutput(
        manifest.outputs,
        "android_matrix",
      ).include;
      expect(rows).toHaveLength(4);
      const result = runAndroidTask(
        expectDefined(
          rows.find(({ task }) => task === "ktlint"),
          "Kotlin lint row",
        ),
        {
          eventName: "pull_request",
          repository: "openclaw/openclaw",
          runAttempt: 1,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.tasks.includes(":benchmark:assembleDebug")).toBe(build);
    });

    it.each([
      { task: "test-play", failTask: ":app:testPlayDebugUnitTest", calls: 1 },
      { task: "test-third-party", failTask: ":app:testThirdPartyDebugUnitTest", calls: 1 },
      {
        task: "test-third-party",
        app_lint: "third-party",
        failTask: ":app:lintThirdPartyDebug",
        calls: 2,
      },
      {
        task: "test-wear",
        lint: true,
        app_lint: "third-party",
        failTask: ":wear:testDebugUnitTest",
        calls: 3,
      },
      {
        task: "test-wear",
        lint: true,
        app_lint: "third-party",
        failTask: ":wear:lintDebug",
        calls: 3,
      },
      {
        task: "test-wear",
        lint: true,
        app_lint: "third-party",
        failTask: ":app:lintThirdPartyDebug",
        calls: 3,
      },
      {
        task: "ktlint",
        app_lint: "play",
        build_benchmark: true,
        failTask: ":benchmark:assembleDebug",
        calls: 3,
      },
      {
        task: "ktlint",
        app_lint: "play",
        build_benchmark: true,
        failTask: ":app:lintPlayDebug",
        calls: 3,
      },
    ])("propagates $task failure from $failTask", ({ failTask, calls, ...row }) => {
      const result = runAndroidTask(
        row,
        { eventName: "pull_request", repository: "openclaw/openclaw", runAttempt: 1 },
        failTask,
      );
      expect(result.status).toBe(1);
      expect(result.calls).toHaveLength(calls);
      expect(result.calls.flat()).toContain(failTask);
      expect(result.calls.every((args) => args.includes("--continue"))).toBe(true);
    });
  });

  it.each([
    ["apps/android/app/src/main/java/ai/openclaw/app/MainActivity.kt", true],
    ["apps/android/app/src/play/java/ai/openclaw/app/Play.kt", true],
    ["apps/android/app/src/debug/java/ai/openclaw/app/ScreenshotFixtures.kt", true],
    ["apps/android/wear/src/main/java/ai/openclaw/wear/MainActivity.kt", true],
    ["apps/android/wear-shared/src/main/java/ai/openclaw/wear/State.kt", true],
    ["apps/android/gradle/libs.versions.toml", true],
    ["apps/android/app/build.gradle.kts", true],
    ["apps/android/fastlane/Fastfile", true],
    ["scripts/android-screenshots.sh", true],
    ["scripts/android-sips-linux.sh", true],
    [".github/actions/setup-android-toolchain/action.yml", true],
    [".github/workflows/ci.yml", true],
    ["scripts/ci-changed-scope.mjs", true],
    ["packages/mermaid-renderer/src/index.ts", true],
    ["apps/shared/mermaid/assets/index.html", true],
    ["packages/gateway-protocol/src/schema.ts", true],
    ["scripts/protocol-gen-kotlin.ts", true],
    ["scripts/android-app-i18n.ts", true],
    ["apps/.i18n/native/en-US.json", true],
    ["package.json", true],
    ["pnpm-lock.yaml", true],
    ["apps/android/app/src/test/java/ai/openclaw/app/StateTest.kt", false],
    ["apps/android/wear/src/test/java/ai/openclaw/wear/StateTest.kt", false],
    ["apps/android/benchmark/build.gradle.kts", false],
    ["apps/android/fastlane/metadata/android/en-US/full_description.txt", false],
  ] as const)(
    "retains Android capture scope for dispatch fallbacks: %s",
    (changedPath, selected) => {
      const workflow = readCiWorkflow();
      const scopeOutputs = runCiChangedScopeFixture([changedPath], "workflow_dispatch");
      const runScreenshots = evaluateWorkflow(
        workflow.jobs.preflight.outputs.run_android_screenshots,
        {
          eventName: "workflow_dispatch",
          steps: { manifest: { outputs: scopeOutputs } },
        },
      );
      expect(runScreenshots).toBe(String(selected));
      expect(
        evaluateWorkflow(workflow.jobs["android-screenshots"].if, {
          eventName: "workflow_dispatch",
          releaseGate: true,
          preflightOutputs: {
            validation_tier: "pr",
            release_scope: "full",
            compatibility_target: "false",
            run_android_screenshots: String(runScreenshots),
          },
        }),
      ).toBe(selected);
    },
  );

  it.each<{
    label: string;
    changedPath: string;
    eventName?: "pull_request" | "push" | "workflow_dispatch" | "schedule";
    releaseGate?: boolean;
    legacyOutput?: boolean;
    selectedJobs: string[];
    screenshots?: boolean;
  }>([
    {
      label: "Git-owner action",
      changedPath: ".github/actions/git-owner/owner.py",
      selectedJobs: [],
    },
    {
      label: "Android toolchain action",
      changedPath: ".github/actions/setup-android-toolchain/action.yml",
      selectedJobs: ["android"],
    },
    {
      label: "Mac app",
      changedPath: "apps/macos/Sources/Foo.swift",
      selectedJobs: [],
    },
    {
      label: "iOS app pull request",
      screenshots: true,
      changedPath: "apps/ios/Sources/Foo.swift",
      selectedJobs: [],
    },
    {
      label: "iOS app main push",
      screenshots: true,
      changedPath: "apps/ios/Sources/Foo.swift",
      eventName: "push",
      selectedJobs: ["ios-build"],
    },
    {
      label: "iOS app exact-head release gate",
      screenshots: true,
      changedPath: "apps/ios/Sources/Foo.swift",
      eventName: "workflow_dispatch",
      releaseGate: true,
      selectedJobs: ["ios-build", "android"],
    },
    {
      label: "shared native",
      screenshots: true,
      changedPath: "apps/shared/OpenClawKit/Sources/Foo.swift",
      selectedJobs: ["android"],
    },
    ...["apps/ios/UITests/SnapshotTests.swift", "apps/ios/fastlane/Fastfile"].map(
      (changedPath) => ({
        label: `Screenshot input ${changedPath}`,
        changedPath,
        screenshots: true,
        selectedJobs: [],
      }),
    ),
    ...["scripts/lib/ios-test-results.mjs", "scripts/lib/ios-test-results.d.mts"].map(
      (changedPath) => ({
        label: `Screenshot input ${changedPath}`,
        changedPath,
        eventName: "push" as const,
        screenshots: true,
        selectedJobs: ["ios-build"],
      }),
    ),
    {
      label: "iOS unit tests do not select screenshot capture",
      changedPath: "apps/ios/Tests/SettingsTests.swift",
      selectedJobs: [],
    },
    {
      label: "ordinary manual",
      changedPath: ".github/actions/git-owner/owner.py",
      eventName: "workflow_dispatch",
      selectedJobs: ["macos-node", "macos-swift", "macos-swift-packages", "checks-windows"],
    },
    {
      label: "historical manual Mac source without native Node output",
      changedPath: "apps/macos/Sources/Foo.swift",
      eventName: "workflow_dispatch",
      releaseGate: false,
      legacyOutput: true,
      selectedJobs: ["macos-node", "macos-swift", "macos-swift-packages", "checks-windows"],
    },
    {
      label: "historical manual config source without native Node output",
      changedPath: "src/config/defaults.ts",
      eventName: "workflow_dispatch",
      releaseGate: false,
      legacyOutput: true,
      selectedJobs: ["macos-node", "macos-swift", "macos-swift-packages", "checks-windows"],
    },
  ])(
    "routes native CI jobs through scope output and manifest ($label)",
    ({
      changedPath,
      eventName = "pull_request",
      releaseGate = false,
      legacyOutput,
      selectedJobs,
      screenshots = false,
    }) => {
      const workflow = readCiWorkflow();
      const manifestStep = requiredWorkflowStep(workflow.jobs.preflight.steps, "Build CI manifest");
      const changedPaths = [changedPath];
      const scopeOutputs = runCiChangedScopeFixture(changedPaths);
      if (legacyOutput) {
        delete scopeOutputs.run_macos_node;
      }
      const context = {
        eventName,
        releaseGate,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        steps: { changed_scope: { outputs: scopeOutputs } },
      };
      const scopeEnv = Object.fromEntries(
        Object.entries(manifestStep.env)
          .filter(([key]) => key.startsWith("OPENCLAW_CI_RUN_"))
          .map(([key, expression]) => [
            key,
            String(evaluateWorkflowExpression(expression, context)),
          ]),
      );
      const manifest = runCiManifestFixture({
        bundledPlanner: !legacyOutput,
        selectedTestTargets: CI_MANIFEST_FIXTURE_TARGETS.windows,
        historicalCompatibility: Boolean(legacyOutput),
        changedPaths,
        eventName,
        releaseGate,
        scopeEnv,
      });
      expect(manifest.status, manifest.output).toBe(0);
      const preflightOutputs = Object.fromEntries(
        Object.entries(workflow.jobs.preflight.outputs)
          .filter(([, expression]) => String(expression).includes("steps.manifest.outputs."))
          .map(([key, expression]) => [
            key,
            String(
              evaluateWorkflowExpression(expression, {
                ...context,
                steps: { manifest: { outputs: manifest.outputs } },
              }),
            ),
          ]),
      );
      for (const jobName of [
        "macos-node",
        "macos-swift",
        "macos-swift-packages",
        "checks-windows",
        "ios-build",
        "android",
      ]) {
        const job = workflow.jobs[jobName];
        const expression = job.if.startsWith("${{") ? job.if : `\${{ ${job.if} }}`;
        expect(
          evaluateWorkflowExpression(expression, {
            ...context,
            preflightOutputs,
            additionalNeeds: {
              "build-artifacts": {
                result: manifest.outputs.run_build_artifacts === "true" ? "success" : "skipped",
                outputs: {},
              },
            },
          }),
          jobName,
        ).toBe(selectedJobs.includes(jobName));
      }
      for (const jobName of ["ios-screenshot-capture", "ios-screenshot-evidence"]) {
        expect(
          evaluateWorkflowExpression(workflow.jobs[jobName].if, {
            ...context,
            preflightOutputs: {
              ...preflightOutputs,
              run_ios_screenshots: expectDefined(
                scopeOutputs.run_ios_screenshots,
                "screenshot scope output",
              ),
            },
          }),
          jobName,
        ).toBe(screenshots);
      }
      expect(readJsonOutput(manifest.outputs, "macos_node_matrix").include).toEqual(
        selectedJobs.includes("macos-node")
          ? legacyOutput
            ? [{ check_name: "macos-node", runtime: "node", task: "test" }]
            : [1, 2, 3].map((part) => ({
                check_name: `macos-node-${part}`,
                runtime: "node",
                task: `test-${part}`,
              }))
          : [],
      );
      expect(readJsonOutput(manifest.outputs, "checks_windows_matrix").include).toHaveLength(
        selectedJobs.includes("checks-windows") ? (legacyOutput ? 2 : 5) : 0,
      );
      if (eventName === "pull_request" && selectedJobs.includes("android")) {
        expect(readJsonOutput(preflightOutputs, "android_matrix").include).toEqual([
          { check_name: "android-test-play", task: "test-play" },
          {
            check_name: "android-test-third-party",
            task: "test-third-party",
          },
          {
            check_name: "android-test-wear",
            task: "test-wear",
            lint: true,
            app_lint: "third-party",
          },
          { check_name: "android-ktlint", task: "ktlint", app_lint: "play" },
        ]);
      }
    },
  );

  it.each(
    [
      { scope: "npm-beta", packageVersion: "2026.9.1-beta.1", branch: "release/2026.9.1" },
      { scope: "npm-stable", packageVersion: "2026.9.1", branch: "release/2026.9.1" },
      { scope: "npm-stable", packageVersion: "2026.9.1-1", branch: "release/2026.9.1-1" },
    ].flatMap(({ scope, packageVersion, branch }) =>
      ["release branch", "release tag"].map((context) => ({
        scope,
        packageVersion,
        branch,
        context,
      })),
    ),
  )(
    "qualifies $scope $packageVersion with deferred native app jobs through a validated $context",
    ({ scope, packageVersion, branch, context }) => {
      const options = {
        bundledPlanner: true,
        packageVersion,
        scopeEnv: {
          OPENCLAW_CI_TARGET_REF: "a".repeat(40),
          OPENCLAW_CI_TARGET_CONTEXT_REF: context === "release branch" ? branch : "",
          OPENCLAW_CI_TARGET_CONTEXT_TARGET: String(context === "release branch"),
          OPENCLAW_CI_HISTORICAL_TARGET_TAG: context === "release tag" ? `v${packageVersion}` : "",
          OPENCLAW_CI_HISTORICAL_TARGET: String(context === "release tag"),
          OPENCLAW_CI_RUN_UI_TESTS: "true",
        },
      };
      const full = runCiManifestFixture(options);
      const qualification = runCiManifestFixture({
        ...options,
        scopeEnv: { ...options.scopeEnv, OPENCLAW_CI_RELEASE_SCOPE: scope },
      });
      expect(full.status, full.output).toBe(0);
      expect(qualification.status, qualification.output).toBe(0);
      expect(qualification.output).toContain(`CI release scope: ${scope}`);
      expect(qualification.summary).toContain(`Scope: \`${scope}\``);
      const macosSwiftDeferred = scope === "npm-beta";
      expect(qualification.summary).toContain(
        macosSwiftDeferred
          ? "Native app qualification: deferred;"
          : "Native app qualification: deferred except macOS Swift;",
      );
      expect(full.outputs.run_macos_swift).toBe("true");
      expect(qualification.outputs).toEqual({
        ...full.outputs,
        release_scope: scope,
        run_macos_swift: String(!macosSwiftDeferred),
        run_openclawkit_tests: macosSwiftDeferred ? "false" : full.outputs.run_openclawkit_tests,
        run_ios_build: "false",
        run_ios_voice_cleanup_tests: "false",
        run_ios_lifecycle_tests: "false",
        ios_simulator_selection: JSON.stringify({
          mode: "not-selected",
          voice: { selected: false, reasons: ["iOS job not selected"] },
          lifecycle: { selected: false, reasons: ["iOS job not selected"] },
        }),
        run_android: "false",
        run_android_job: "false",
        run_android_access_native: "false",
        run_native_i18n: "false",
        android_matrix: JSON.stringify({ include: [] }),
      });
      for (const output of [
        "run_node",
        "run_macos_node",
        "run_checks_windows",
        "run_build_artifacts",
        "run_check_additional",
        "run_protocol_event_coverage",
        "run_ui_tests",
      ]) {
        expect(qualification.outputs[output], output).toBe("true");
      }
      for (const jobName of ["ios-screenshot-capture", "ios-screenshot-evidence"]) {
        expect(
          evaluateWorkflow(readCiWorkflow().jobs[jobName].if, {
            eventName: "workflow_dispatch",
            preflightOutputs: {
              ...qualification.outputs,
              compatibility_target: "false",
              run_ios_screenshots: "true",
            },
          }),
          jobName,
        ).toBe(false);
      }
    },
  );

  it.each(["2026.9.1", "2026.9.33"])(
    "omits mobile qualification from every Gateway validation for %s",
    (packageVersion) => {
      const options = {
        bundledPlanner: true,
        historicalCompatibility: true,
        scopeEnv: {
          OPENCLAW_CI_WORKFLOW_REVISION: "b".repeat(40),
          OPENCLAW_CI_RUN_UI_TESTS: "true",
          OPENCLAW_CI_RUN_ANDROID_SCREENSHOTS: "true",
        },
      };
      const native = runCiManifestFixture({ ...options, packageVersion });
      const gateway = runCiManifestFixture({
        ...options,
        packageVersion,
        scopeEnv: {
          ...options.scopeEnv,
          OPENCLAW_CI_DISPATCH_ID: "full-release-validation-1-1-ci",
        },
      });
      expect(native.status, native.output).toBe(0);
      expect(gateway.status, gateway.output).toBe(0);
      expect(native.outputs.run_ios_build).toBe("false");
      expect(native.outputs.run_android_job).toBe("false");
      expect(gateway.outputs).toEqual(native.outputs);
      expect(
        Object.keys(readCiWorkflow().jobs).filter((name) =>
          /(?:ios|android)-release-e2e/u.test(readCiWorkflow().jobs[name].uses ?? ""),
        ),
      ).toEqual([]);
      const context = { preflightOutputs: gateway.outputs };
      for (const job of [
        "ios-build",
        "android",
        "ios-screenshot-capture",
        "ios-screenshot-evidence",
        "android-screenshots",
      ]) {
        const condition = readCiWorkflow().jobs[job].if;
        expect(
          evaluateWorkflow(
            condition.startsWith("${{") ? condition : `\${{ ${condition} }}`,
            context,
          ),
          job,
        ).toBe(false);
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    { label: "base branch correction", context: "branch", direct: "a", accepted: true },
    { label: "base tag correction", context: "tag", direct: "a", accepted: true },
    { label: "annotated base tag", context: "tag", direct: "c", peeled: "a", accepted: true },
    {
      label: "versioned correction without a base lookup",
      context: "branch",
      packageVersion: "2026.9.1-1",
      accepted: true,
    },
    { label: "missing base tag", context: "branch", accepted: false },
    { label: "different base source", context: "branch", direct: "c", accepted: false },
    { label: "different peeled source", context: "tag", direct: "a", peeled: "c", accepted: false },
  ])(
    "binds npm stable $label to the exact source",
    ({ context, direct, peeled, packageVersion, accepted }) => {
      const result = runCiManifestFixture({
        bundledPlanner: true,
        packageVersion: packageVersion ?? "2026.9.1",
        remoteTagRefs: {
          ...(direct ? { "refs/tags/v2026.9.1": direct.repeat(40) } : {}),
          ...(peeled ? { "refs/tags/v2026.9.1^{}": peeled.repeat(40) } : {}),
        },
        scopeEnv: {
          OPENCLAW_CI_RELEASE_SCOPE: "npm-stable",
          OPENCLAW_CI_TARGET_REF: "a".repeat(40),
          OPENCLAW_CI_TARGET_CONTEXT_REF: context === "branch" ? "release/2026.9.1-1" : "",
          OPENCLAW_CI_TARGET_CONTEXT_TARGET: String(context === "branch"),
          OPENCLAW_CI_HISTORICAL_TARGET_TAG: context === "tag" ? "v2026.9.1-1" : "",
          OPENCLAW_CI_HISTORICAL_TARGET: String(context === "tag"),
        },
      });
      expect(result.status === 0, result.output).toBe(accepted);
      if (accepted) {
        expect(result.outputs.run_ios_build).toBe("false");
        expect(result.outputs.run_node).toBe("true");
      } else {
        expect(result.output).toContain(
          direct ? "correction base v2026.9.1 does not resolve" : "HTTP 404",
        );
        expect(result.outputs).not.toHaveProperty("run_node");
      }
    },
  );

  it.each<{ label: string } & Omit<Parameters<typeof runCiManifestFixture>[0], "bundledPlanner">>([
    { label: "stable target", packageVersion: "2026.9.1" },
    { label: "alpha target", packageVersion: "2026.9.1-alpha.1" },
    { label: "PR event", eventName: "pull_request" as const },
    { label: "fork repository", repository: "example/openclaw" },
    { label: "PR release gate", releaseGate: true },
    { label: "PR number", scopeEnv: { OPENCLAW_CI_PULL_REQUEST_NUMBER: "123" } },
    { label: "mutable target", scopeEnv: { OPENCLAW_CI_TARGET_REF: "release/2026.9.1" } },
    { label: "wrong target", scopeEnv: { OPENCLAW_CI_TARGET_REF: "c".repeat(40) } },
    { label: "unvalidated branch", scopeEnv: { OPENCLAW_CI_TARGET_CONTEXT_TARGET: "false" } },
    {
      label: "wrong release train",
      scopeEnv: { OPENCLAW_CI_TARGET_CONTEXT_REF: "release/2026.9.2" },
    },
    {
      label: "wrong release tag",
      scopeEnv: {
        OPENCLAW_CI_TARGET_CONTEXT_TARGET: "false",
        OPENCLAW_CI_HISTORICAL_TARGET: "true",
        OPENCLAW_CI_HISTORICAL_TARGET_TAG: "v2026.9.2-beta.1",
      },
    },
    { label: "unknown scope", scopeEnv: { OPENCLAW_CI_RELEASE_SCOPE: "package" } },
    ...["2026.9.1-beta.1", "2026.9.1-alpha.1", "2026.9.33", "2026.9.33-1"].map(
      (packageVersion) => ({
        label: `npm-stable with ${packageVersion}`,
        packageVersion,
        scopeEnv: { OPENCLAW_CI_RELEASE_SCOPE: "npm-stable" },
      }),
    ),
    {
      label: "correction package in a different release context",
      packageVersion: "2026.9.1-1",
      scopeEnv: { OPENCLAW_CI_RELEASE_SCOPE: "npm-stable" },
    },
  ])(
    "rejects scoped npm CI qualification for $label",
    ({ label: _label, scopeEnv, ...options }) => {
      const result = runCiManifestFixture({
        bundledPlanner: true,
        historicalCompatibility: false,
        packageVersion: "2026.9.1-beta.1",
        ...options,
        scopeEnv: {
          OPENCLAW_CI_RELEASE_SCOPE: "npm-beta",
          OPENCLAW_CI_TARGET_REF: "a".repeat(40),
          OPENCLAW_CI_TARGET_CONTEXT_REF: "release/2026.9.1",
          OPENCLAW_CI_TARGET_CONTEXT_TARGET: "true",
          ...scopeEnv,
        },
      });
      expect(result.status, result.output).not.toBe(0);
      expect(result.output).toContain("release_scope");
      expect(result.outputs).not.toHaveProperty("run_node");
    },
  );

  it.each([
    { changedPath: "scripts/lib/ci-changed-node-test-plan.mts", docsOnly: false },
    { changedPath: "scripts/README.md", docsOnly: true },
    { changedPath: "test/scripts/changed-lanes.test.ts", docsOnly: false },
  ])(
    "retains executable tooling owners without overriding docs-only scope for $changedPath",
    ({ changedPath, docsOnly }) => {
      const manifest = runBundledManifest({
        toolingOwnerSelection: true,
        changedPaths: [changedPath],
        eventName: "pull_request",
        nodeFastOnly: true,
        runNode: !docsOnly,
        scopeEnv: { OPENCLAW_CI_DOCS_ONLY: String(docsOnly) },
      });
      expect(manifest.outputs.run_node).toBe(String(!docsOnly));
      expect(manifest.outputs.run_checks_node_core_nondist).toBe(String(!docsOnly));
      const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(rows).toHaveLength(docsOnly ? 0 : 1);
      if (!docsOnly) {
        expect(rows[0].check_name).toBe("changed-owner-plan");
      }
    },
  );

  it.each(
    (["pull_request", "push", "workflow_dispatch"] as const).flatMap((eventName) =>
      [
        "ui/src/i18n/locales/de.ts",
        "src/wizard/i18n/locales/zh-CN.ts",
        "ui/src/i18n/.i18n/catalog-fallbacks.json",
      ].map((changedPath) => ({
        eventName,
        changedPath,
      })),
    ),
  )(
    "keeps catalog-only PRs out of Node rows while $eventName retains its tier: $changedPath",
    ({ eventName, changedPath }) => {
      const changedPaths = [changedPath];
      const runUiVerification = changedPath.startsWith("ui/") || eventName === "workflow_dispatch";
      const workflow = readCiWorkflow();
      const manifestStep = requiredWorkflowStep(workflow.jobs.preflight.steps, "Build CI manifest");
      const scopeOutputs = runCiChangedScopeFixture(changedPaths);
      const context = {
        eventName,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        steps: { changed_scope: { outputs: scopeOutputs } },
      };
      const scopeEnv = Object.fromEntries(
        [
          "OPENCLAW_CI_NODE_TEST_DATA_ONLY",
          "OPENCLAW_CI_RUN_UI_TESTS",
          "OPENCLAW_CI_RUN_CONTROL_UI_I18N",
        ].map((key) => [key, String(evaluateWorkflowExpression(manifestStep.env[key], context))]),
      );
      const manifest = runBundledManifest({
        eventName,
        changedPaths,
        changedPlannerSource: `
          export const createChangedNodeTestShards = () => { throw new Error("catalog PR must not enter the Node planner"); };
          export const createChangedExtensionFallbackShards = () => [];
        `,
        scopeEnv,
      });
      expect(manifest.outputs.run_control_ui_i18n).toBe(String(runUiVerification));
      expect(manifest.outputs.reuse_control_ui_i18n_setup).toBe(
        String(
          runUiVerification &&
            manifest.outputs.run_build_artifacts === "true" &&
            eventName !== "workflow_dispatch",
        ),
      );
      expect(manifest.outputs.run_node).toBe(String(eventName !== "pull_request"));
      expect(manifest.outputs.run_check).toBe(
        String(eventName !== "pull_request" || changedPath.endsWith(".ts")),
      );
      expect(manifest.outputs.run_ui_tests).toBe(
        String(eventName !== "pull_request" && runUiVerification),
      );
    },
  );

  it.each([
    ["pull_request", "openclaw/openclaw", true, false],
    ["pull_request", "example/openclaw", false, false],
    ["workflow_dispatch", "openclaw/openclaw", false, false],
    ["workflow_dispatch", "openclaw/openclaw", true, true],
  ] as const)(
    "forwards release tiers and canonical PR changed paths (%s, %s, changed paths=%s, release gate=%s)",
    (eventName, repository, forwardsChangedPaths, releaseGate) => {
      const changedPaths = [
        "src/plugins/manifest-tool-availability.ts",
        "src/plugins/tools.optional.test.ts",
      ];
      const manifest = runBundledManifest({
        changedPlannerSource: `
          export const createChangedNodeTestShards = (_paths, options) => {
            if (options.includeReleaseOnlyToolingShards !== false) {
              throw new Error("automatic precise plan must defer unrelated tooling");
            }
            if (options.includeReleaseOnlyRuntimeTests !== false) {
              throw new Error("automatic precise plan must defer release-only runtime tests");
            }
            if (options.includePrExemptRuntimeTests !== false) {
              throw new Error("automatic precise plan must defer unrelated PR-exempt tests");
            }
            console.log("changed-node-plan-options:" + JSON.stringify(options));
            return [{ checkName: "changed-owner-plan", shardName: "changed-owner-plan",
              configs: ["test/vitest/owner.config.ts"], includePatterns: _paths,
              requiresDist: false, runner: "ubuntu-24.04" }];
          };
          export const createChangedExtensionFallbackShards = () => [];
        `,
        changedPaths,
        eventName,
        repository,
        releaseGate,
      });
      const prefix = forwardsChangedPaths
        ? "changed-node-plan-options:"
        : "node-test-plan-options:";
      const plannerOptions = JSON.parse(
        expectDefined(
          manifest.output.split("\n").find((line) => line.startsWith(prefix)),
          "Node planner invocation",
        ).slice(prefix.length),
      );
      expect(plannerOptions).toMatchObject({
        ...(!forwardsChangedPaths ? { includeReleaseOnlyPluginShards: false } : {}),
        includeReleaseOnlyToolingShards:
          (eventName === "workflow_dispatch" && !releaseGate) || repository !== "openclaw/openclaw",
        includeReleaseOnlyRuntimeTests:
          (eventName === "workflow_dispatch" && !releaseGate) || repository !== "openclaw/openclaw",
        includePrExemptRuntimeTests:
          (eventName !== "pull_request" && !releaseGate) || repository !== "openclaw/openclaw",
      });
      const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(rows[0].check_name).toBe(
        forwardsChangedPaths ? "changed-owner-plan" : "bundled-node-plan",
      );
      const plans = resolveShardPlans({
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: rows[0].groups_gzip_base64,
        OPENCLAW_NODE_TEST_CONFIGS_JSON: JSON.stringify(rows[0].configs),
        OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON: JSON.stringify(rows[0].includePatterns),
      });
      const plan = expectDefined(plans[0], "resolved selected plan");
      expect(plan.kind === "group" ? (plan.plan.includePatterns ?? null) : undefined).toEqual(
        forwardsChangedPaths ? changedPaths : null,
      );
    },
  );

  it.each([false, true])(
    "projects immutable reader history only when the selected target has the reader (present=%s)",
    (historicalReader) => {
      const manifest = runBundledManifest({
        changedPaths: ["src/audit/message-delivery-progress-store.test.ts"],
        eventName: "pull_request",
        historicalReader,
      });
      const rows = readJsonOutput(manifest.outputs, "checks_node_core_nondist_matrix").include;
      expect(rows).toHaveLength(1);
      expect(rows[0].git_commits).toEqual(
        historicalReader ? ["5dc4cf602bc5e263e83cd16a12bb1e100544f4c3"] : undefined,
      );
    },
  );

  it.each([
    ["pull_request", "selected", "blacksmith", 130, "full"],
    ["pull_request", "precise", "github", 130, "full"],
    ["push", "compact", "hybrid", 70, "full"],
    ["schedule", "compact", "hybrid", 77, "main"],
    ["workflow_dispatch", "compact", "blacksmith", 77, "main"],
    ["workflow_dispatch", "compact", "blacksmith", null, "full"],
  ] as const)(
    "bounds the final Node matrix for %s %s plans (%s, cap %s, tier %s)",
    (eventName, selection, runnerProfile, limit, validationTier) => {
      for (const count of [limit ?? 130, (limit ?? 130) + 1]) {
        const nodeTestShards = Array.from({ length: count }, (_, index) => ({
          checkName: `node-admission-${index}`,
          shardName: `node-admission-${index}`,
          configs: ["test/vitest/vitest.infra.config.ts"],
          runner: "blacksmith-8vcpu-ubuntu-2404",
          requiresDist: false,
        }));
        const result = runCiManifestFixture({
          bundledPlanner: true,
          changedPaths: ["extensions/matrix/src/channel.ts"],
          changedPlannerSource:
            selection === "precise"
              ? `export { createNodeTestShards as createChangedNodeTestShards } from "./ci-node-test-plan.mts";
                 export const createChangedExtensionFallbackShards = () => [];`
              : undefined,
          eventName,
          historicalCompatibility: validationTier === "main" ? false : undefined,
          scopeEnv:
            validationTier === "main"
              ? {
                  OPENCLAW_CI_VALIDATION_TIER: validationTier,
                  OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
                }
              : undefined,
          nodeTestShards: [
            ...nodeTestShards,
            {
              checkName: "node-admission-dist",
              shardName: "node-admission-dist",
              configs: ["test/vitest/vitest.infra.config.ts"],
              runner: "blacksmith-8vcpu-ubuntu-2404",
              requiresDist: true,
            },
          ],
          runnerProfile,
        });
        if (limit !== null && count > limit) {
          expect(result.status, result.output).toBe(1);
          expect(result.output).toContain(
            `Canonical ${eventName} Node matrix has ${count} jobs, exceeding limit ${limit}`,
          );
          expect(result.outputs.checks_node_core_nondist_matrix).toBeUndefined();
          expect(result.outputs.run_checks_node_core_nondist).toBeUndefined();
        } else {
          expect(result.status, result.output).toBe(0);
          const rows = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include;
          expect(rows.map((row: { check_name: string }) => row.check_name)).toEqual(
            nodeTestShards.map((shard) => shard.checkName),
          );
          expect(result.outputs.run_checks_node_core_dist).toBe("true");
        }
      }
    },
  );

  it("records Node selection provenance without changing selected targets", () => {
    const target = "src/owner.test.ts";
    const selections = [
      { rule: "reverse-import", input: "src/first.ts", targets: [target] },
      { rule: "reverse-import", input: "src/second.ts\n::error::fixture", targets: [target] },
      {
        rule: "adaptive-qualified-unchanged",
        input: "README.md",
        targets: ["test/omitted.test.ts"],
      },
    ];
    const result = runBundledManifest({
      targetSelector: false,
      eventName: "pull_request",
      changedPaths: ["src/first.ts"],
      changedPlannerSource: `
        export const resolveChangedNodeTestTargets = (_paths, { onSelection }) => {
          ${JSON.stringify(selections)}.forEach(onSelection);
          return [${JSON.stringify(target)}];
        };
        export const createChangedNodeTestShards = (_paths, { selectedTestTargets }) => [{
          checkName: "selected", runner: "ubuntu-24.04", requiresDist: false,
          targets: selectedTestTargets,
        }];
      `,
    });
    const prefix = "Node test selection provenance: ";
    expect(
      result.manifestStdout
        .split("\n")
        .filter((line) => line.startsWith(prefix))
        .map((line) => JSON.parse(line.slice(prefix.length))),
    ).toEqual(selections);
    expect(result.manifestStdout).not.toContain("\n::error::fixture");
    expect(
      readJsonOutput(result.outputs, "checks_node_core_nondist_matrix").include.flatMap(
        (row: { targets: string[] }) => row.targets,
      ),
    ).toEqual([target]);
  });

  it("partitions grant-only target-context UI only with target native sharding", () => {
    const run = (uiNativeSharding: boolean) =>
      runCiManifestFixture({
        bundledPlanner: false,
        historicalCompatibility: false,
        targetContextCompatibility: true,
        uiNativeSharding,
        scopeEnv: {
          OPENCLAW_CI_CHECKOUT_REVISION: "6c6ae42ea8c3b17d092cd62027ba8962cb23c805",
          OPENCLAW_CI_WORKFLOW_REVISION: "a4b20f00709b83d193946f6451d2f3569374549f",
          OPENCLAW_CI_RUN_UI_TESTS: "true",
        },
      });
    const supported = run(true);
    const unknown = run(false);
    for (const result of [supported, unknown]) {
      expect(result.status, result.output).toBe(0);
      expect(result.outputs.compatibility_target).toBe("true");
      expect(result.outputs.ui_test_groups_gzip_base64).toBe("");
    }
    expect(supported.outputs.ui_test_shard_count).toBe("3");
    expect(readJsonOutput(supported.outputs, "ui_test_matrix").include).toEqual([
      { shard: 1 },
      { shard: 2 },
      { shard: 3 },
    ]);
    expect(unknown.outputs.ui_test_shard_count).toBe("1");
    const nonUiOutputs = (outputs: Record<string, string>) =>
      Object.fromEntries(Object.entries(outputs).filter(([key]) => !key.startsWith("ui_test_")));
    expect(nonUiOutputs(supported.outputs)).toEqual(nonUiOutputs(unknown.outputs));
  });

  it.each(["node", "bun-all", "dual-all"])(
    "retains singleton compatibility for an explicit %s runtime override",
    (policy) => {
      const result = runBundledManifest({
        historicalCompatibility: false,
        targetContextCompatibility: true,
        uiNativeSharding: true,
        bunTestRuntime: true,
        bunUiTestRuntime: true,
        runtimeJobs: true,
        scopeEnv: { OPENCLAW_CI_TEST_RUNTIME_POLICY: policy, OPENCLAW_CI_RUN_UI_TESTS: "true" },
      });
      expect(result.outputs.compatibility_target).toBe("true");
      expect(result.outputs.ui_test_shard_count).toBe("1");
      expect(result.outputs.ui_test_runtime_policy).toBe(policy);
    },
  );

  it("uses target-owned CI plans and capabilities for older release checkouts", () => {
    const androidRun = requiredWorkflowStep(
      readCiWorkflow().jobs.android.steps,
      "Run Android ${{ matrix.task }}",
    ).run;
    expect(androidRun).toContain("build-play-compat)");
    expect(androidRun).toContain("test-play-compat)");
    expect(androidRun).toContain(":app:assemblePlayDebug");

    const legacy = runCiManifestFixture({ bundledPlanner: false });
    expect(legacy.status, legacy.output).toBe(0);
    expect(legacy.outputs.historical_target).toBe("true");
    expect(legacy.outputs.use_compatible_android_ci).toBe("true");
    expect(legacy.outputs.run_ios_build).toBe("false");
    expect(legacy.outputs.run_native_i18n).toBe("false");
    expect(legacy.outputs.run_openclawkit_tests).toBe("false");
    expect(legacy.outputs.run_qa_smoke_ci).toBe("false");
    expect(legacy.outputs.run_docker_seed_e2e).toBe("false");
    expect(legacy.outputs.docker_seed_lanes).toBe("");
    expect(legacy.outputs.run_channel_contracts_shards).toBe("false");
    expect(legacy.outputs.run_plugin_contracts_shards).toBe("true");
    expect(
      readJsonOutput(legacy.outputs, "plugin_contracts_matrix").include.flatMap(
        (shard: { groups: unknown[] }) => shard.groups,
      ),
    ).toEqual([
      {
        checkName: "checks-fast-contracts-plugins-legacy",
        includePatterns: ["src/plugins/contracts/**/*.test.ts"],
        runtime: "node",
        task: "contracts-plugins",
      },
    ]);
    expect(legacy.outputs.run_protocol_event_coverage).toBe("false");
    expect(readJsonOutput(legacy.outputs, "android_matrix").include).toEqual([]);
    expect(
      readJsonOutput(legacy.outputs, "checks_node_core_nondist_matrix").include,
    ).toContainEqual(
      expect.objectContaining({
        check_name: "legacy-node-plan",
        shard_name: "legacy-node-plan",
      }),
    );

    const current = runBundledManifest();
    expect(current.outputs.use_compatible_android_ci).toBe("false");
    expect(current.outputs.run_ios_build).toBe("false");
    expect(current.outputs.run_native_i18n).toBe("true");
    expect(current.outputs.run_openclawkit_tests).toBe("true");
    expect(current.outputs.run_qa_smoke_ci).toBe("true");
    expect(current.outputs.run_docker_seed_e2e).toBe("true");
    expect(current.outputs.docker_seed_lanes).toBe(
      "published-upgrade-survivor mcp-channels cron-mcp-cleanup mcp-code-mode-gateway mcp-docker-custody update-channel-switch",
    );
    expect(current.outputs.run_sqlite_session_lifecycle).toBe("true");
    expect(current.outputs.run_channel_contracts_shards).toBe("true");
    expect(current.outputs.run_protocol_event_coverage).toBe("true");
    expect(current.outputs.run_format_check).toBe("true");
    expect(readJsonOutput(current.outputs, "android_matrix").include).toEqual([]);

    const currentMissingAndroidCapabilities = runCiManifestFixture({
      androidCiCapabilities: false,
      bundledPlanner: true,
      changedPaths: ["package.json"],
      eventName: "pull_request",
    });
    expect(currentMissingAndroidCapabilities.status, currentMissingAndroidCapabilities.output).toBe(
      0,
    );
    expect(
      readJsonOutput(currentMissingAndroidCapabilities.outputs, "android_matrix").include,
    ).toEqual([
      { check_name: "android-test-play", task: "test-play" },
      {
        check_name: "android-test-third-party",
        task: "test-third-party",
      },
      {
        check_name: "android-test-wear",
        task: "test-wear",
        lint: true,
        app_lint: "third-party",
      },
      { check_name: "android-ktlint", task: "ktlint", app_lint: "play" },
    ]);

    expect(
      readJsonOutput(current.outputs, "checks_node_core_nondist_matrix").include,
    ).toContainEqual(
      expect.objectContaining({
        check_name: "bundled-node-plan",
        env: {
          OPENCLAW_CI_TEST_COMPACT_MODE: "full",
          OPENCLAW_CI_TEST_COMPACT_NODE_JOB_CAP: "70",
          OPENCLAW_CI_TEST_RUNNER_BACKEND: "blacksmith",
          OPENCLAW_CI_TEST_PROOF_TIER: "true",
        },
        shard_name: "bundled-node-plan",
      }),
    );

    const dockerSeedPath = "scripts/e2e/docker-openai-seed.ts";
    const changedPullRequest = runBundledManifest({
      changedPaths: ["src/focused.ts", "extensions/codex/src/focused.ts", dockerSeedPath],
      eventName: "pull_request",
    });
    expect(
      readJsonOutput(changedPullRequest.outputs, "checks_node_core_nondist_matrix").include,
    ).toEqual([
      expect.objectContaining({
        check_name: "changed-node-plan",
        shard_name: "changed-node-plan",
        targets: ["src/focused.test.ts"],
      }),
    ]);
    expect(changedPullRequest.outputs.run_checks_node_core_dist).toBe("false");
    expect(changedPullRequest.outputs.run_sqlite_session_lifecycle).toBe("false");
    expect(changedPullRequest.outputs.run_docker_seed_e2e).toBe("true");
    expect(changedPullRequest.outputs.docker_seed_lanes).toBe(
      "mcp-channels cron-mcp-cleanup mcp-code-mode-gateway",
    );

    const mixedOwnerPullRequest = runBundledManifest({
      changedPaths: [
        "packages/gateway-protocol/src/frame-guards.ts",
        "extensions/codex/src/focused.ts",
      ],
      eventName: "pull_request",
    });
    expect(
      readJsonOutput(mixedOwnerPullRequest.outputs, "checks_node_core_nondist_matrix").include.map(
        (row: { requires_dist?: boolean }) =>
          Object.assign(row, {
            requires_dist: row.requires_dist === undefined ? false : row.requires_dist,
          }),
      ),
    ).toEqual([
      expect.objectContaining({ check_name: "changed-extension-owner-plan" }),
      expect.objectContaining({ check_name: "changed-owner-plan", requires_dist: false }),
    ]);
    expect(mixedOwnerPullRequest.output).not.toContain("\nnode-test-plan-options:");

    const matrixOwnerPullRequest = runBundledManifest({
      changedPaths: [
        "packages/gateway-protocol/src/frame-guards.ts",
        "extensions/matrix/src/channel.ts",
      ],
      eventName: "pull_request",
    });
    const matrixOwnerRows = readJsonOutput(
      matrixOwnerPullRequest.outputs,
      "checks_node_core_nondist_matrix",
    ).include;
    const matrixOwnerRow = expectDefined(
      matrixOwnerRows.find(
        (row: { check_name: string }) => row.check_name === "changed-extension-owner-plan",
      ),
      "Matrix owner row",
    );
    expect(
      resolveShardPlans({
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: matrixOwnerRow.groups_gzip_base64,
        OPENCLAW_NODE_TEST_GROUPS_JSON: JSON.stringify(matrixOwnerRow.groups),
        OPENCLAW_NODE_TEST_CONFIGS_JSON: JSON.stringify(matrixOwnerRow.configs),
        OPENCLAW_NODE_TEST_ENV_JSON: JSON.stringify(matrixOwnerRow.env),
        OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON: JSON.stringify(matrixOwnerRow.includePatterns),
        OPENCLAW_NODE_TEST_TARGETS_JSON: JSON.stringify(matrixOwnerRow.targets),
        OPENCLAW_VITEST_SHARD_NAME: matrixOwnerRow.shard_name,
      }),
    ).toEqual([
      expect.objectContaining({
        kind: "group",
        plan: expect.objectContaining({
          configs: ["test/vitest/vitest.extension-matrix.config.ts"],
          includePatterns: [
            "extensions/matrix/src/client.test.ts",
            "extensions/matrix/src/monitor.test.ts",
          ],
        }),
      }),
    ]);

    const sqliteLifecycleTestPullRequest = runBundledManifest({
      changedPaths: ["test/scripts/sqlite-sessions-transcripts-flip-proof.built-cli.e2e.test.ts"],
      eventName: "pull_request",
    });
    expect(sqliteLifecycleTestPullRequest.outputs.run_sqlite_session_lifecycle).toBe("true");
    expect(sqliteLifecycleTestPullRequest.outputs.run_build_artifacts).toBe("true");
    expect(sqliteLifecycleTestPullRequest.outputs.run_checks_node_core_dist).toBe("false");

    const emptyPullRequest = runBundledManifest({
      changedPaths: [],
      eventName: "pull_request",
    });
    const emptyRows = readJsonOutput(
      emptyPullRequest.outputs,
      "checks_node_core_nondist_matrix",
    ).include;
    expect(emptyRows).toEqual([expect.objectContaining({ check_name: "changed-owner-plan" })]);
    const [emptyRow] = emptyRows;
    expect(
      resolveShardPlans({
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: emptyRow.groups_gzip_base64,
        OPENCLAW_NODE_TEST_GROUPS_JSON: JSON.stringify(emptyRow.groups),
        OPENCLAW_NODE_TEST_CONFIGS_JSON: JSON.stringify(emptyRow.configs),
        OPENCLAW_NODE_TEST_ENV_JSON: JSON.stringify(emptyRow.env),
        OPENCLAW_NODE_TEST_INCLUDE_PATTERNS_JSON: JSON.stringify(emptyRow.includePatterns),
        OPENCLAW_NODE_TEST_TARGETS_JSON: JSON.stringify(emptyRow.targets),
        OPENCLAW_VITEST_SHARD_NAME: emptyRow.shard_name,
      }),
    ).toEqual([
      expect.objectContaining({
        kind: "group",
        plan: expect.objectContaining({ includePatterns: ["src/smoke.test.ts"] }),
      }),
    ]);

    for (const [changedPlannerSource, error] of [
      [null, "Current CI target does not provide ./scripts/lib/ci-changed-node-test-plan.mjs"],
      ['throw new Error("planner import failure");', "planner import failure"],
      [
        "export const createChangedExtensionFallbackShards = () => [];",
        "Current PR CI target does not export createChangedNodeTestShards",
      ],
      [
        'export const createChangedNodeTestShards = (_paths, options) => { options.onFallback("unresolved owner"); return null; };',
        "Current PR CI requires a bounded changed-owner Node plan: unresolved owner",
      ],
      [
        `export const createChangedNodeTestShards = () => { throw new Error("precise planning failure"); };
         export const createChangedExtensionFallbackShards = () => [];`,
        "precise planning failure",
      ],
      [
        `export const createChangedNodeTestShards = () => null;
         export const createChangedExtensionFallbackShards = () => { throw new Error("fallback planning failure"); };`,
        "Current PR CI requires a bounded changed-owner Node plan",
      ],
    ] as const) {
      for (const releaseGate of [false, true]) {
        const failure = runCiManifestFixture({
          bundledPlanner: true,
          changedPaths: ["package.json", "extensions/codex/src/focused.ts"],
          changedPlannerSource,
          eventName: releaseGate ? "workflow_dispatch" : "pull_request",
          releaseGate,
        });
        expect(failure.status, failure.output).toBe(1);
        expect(failure.output).toContain(error);
        expect(failure.outputs.checks_node_core_nondist_matrix).toBeUndefined();
      }
    }
    for (const releaseGate of [false, true]) {
      const missingSelector = runCiManifestFixture({
        bundledPlanner: true,
        targetSelector: false,
        changedPaths: ["src/owner.ts"],
        eventName: releaseGate ? "workflow_dispatch" : "pull_request",
        releaseGate,
      });
      expect(missingSelector.status, missingSelector.output).toBe(1);
      expect(missingSelector.output).toContain(
        "Current PR CI requires a bounded changed-owner target selector",
      );
      expect(missingSelector.outputs.checks_node_core_nondist_matrix).toBeUndefined();
    }
    for (const changedPaths of [undefined, null]) {
      const failure = runCiManifestFixture({
        bundledPlanner: true,
        changedPaths,
        eventName: "pull_request",
      });
      expect(failure.status, failure.output).toBe(1);
      expect(failure.output).toContain(
        "Current PR CI requires complete changed paths for Node test planning",
      );
      expect(failure.outputs.checks_node_core_nondist_matrix).toBeUndefined();
    }

    const currentMissingIos = runBundledManifest({
      changedPaths: ["package.json"],
      eventName: "pull_request",
      iosCapabilities: false,
    });
    expect(currentMissingIos.outputs.historical_target).toBe("false");
    expect(currentMissingIos.outputs.run_ios_build).toBe("false");
    expect(currentMissingIos.outputs.run_macos_swift).toBe("false");

    const currentMissingQaPlan = runBundledManifest({
      changedPaths: ["package.json"],
      eventName: "pull_request",
      qaSmokePlan: false,
    });
    expect(currentMissingQaPlan.outputs.run_qa_smoke_ci).toBe("false");

    const frozenMissingCurrentCapabilities = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      iosCapabilities: false,
      iosBuildCapability: true,
      nativeI18nCapabilities: false,
      protocolCoverage: false,
      qaSmokePlan: false,
      formatCheck: false,
    });
    expect(frozenMissingCurrentCapabilities.status, frozenMissingCurrentCapabilities.output).toBe(
      0,
    );
    expect(frozenMissingCurrentCapabilities.outputs.historical_target).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.frozen_target).toBe("true");
    expect(frozenMissingCurrentCapabilities.outputs.run_ios_build).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.run_macos_swift).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.run_native_i18n).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.run_qa_smoke_ci).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.run_protocol_event_coverage).toBe("false");
    expect(frozenMissingCurrentCapabilities.outputs.run_format_check).toBe("false");

    const frozenUiPlannerWithoutGroupsCodec = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      nodeTestGroupsCodec: false,
      uiReleaseTier: true,
      scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "true" },
    });
    expect(frozenUiPlannerWithoutGroupsCodec.status, frozenUiPlannerWithoutGroupsCodec.output).toBe(
      0,
    );
    expect(frozenUiPlannerWithoutGroupsCodec.outputs.frozen_target).toBe("true");
    expect(frozenUiPlannerWithoutGroupsCodec.outputs.ui_test_groups_gzip_base64).toBe("");
    expect(frozenUiPlannerWithoutGroupsCodec.outputs.ui_e2e_test_groups_gzip_base64).toBe("");

    const releaseCandidateMissingSwiftWrappers = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      iosCapabilities: false,
      iosBuildCapability: true,
      releaseCandidateCompatibility: true,
    });
    expect(releaseCandidateMissingSwiftWrappers.status).toBe(0);
    expect(releaseCandidateMissingSwiftWrappers.outputs.compatibility_target).toBe("true");
    expect(releaseCandidateMissingSwiftWrappers.outputs.use_compatible_android_ci).toBe("false");
    expect(releaseCandidateMissingSwiftWrappers.outputs.run_ios_build).toBe("false");
    expect(releaseCandidateMissingSwiftWrappers.outputs.run_macos_swift).toBe("true");

    const releaseCandidateMissingIosBuild = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: false,
      iosCapabilities: false,
      iosBuildCapability: false,
      releaseCandidateCompatibility: true,
    });
    expect(releaseCandidateMissingIosBuild.status).toBe(0);
    expect(releaseCandidateMissingIosBuild.outputs.run_ios_build).toBe("false");

    const frozenTargetContext = runCiManifestFixture({
      bundledPlanner: false,
      historicalCompatibility: false,
      targetContextCompatibility: true,
    });
    expect(frozenTargetContext.status, frozenTargetContext.output).toBe(0);
    expect(frozenTargetContext.outputs.compatibility_target).toBe("true");
    expect(
      readJsonOutput(frozenTargetContext.outputs, "checks_node_core_nondist_matrix").include,
    ).toContainEqual(expect.objectContaining({ check_name: "legacy-node-plan" }));

    const pullRequestMissingProtocolCoverage = runBundledManifest({
      changedPaths: ["package.json"],
      eventName: "pull_request",
      protocolCoverage: false,
    });
    expect(pullRequestMissingProtocolCoverage.outputs.historical_target).toBe("false");
    expect(pullRequestMissingProtocolCoverage.outputs.run_protocol_event_coverage).toBe("true");

    const currentMissingPlanner = runCiManifestFixture({
      bundledPlanner: false,
      eventName: "pull_request",
    });
    expect(currentMissingPlanner.status).not.toBe(0);
    expect(currentMissingPlanner.output).toContain(
      "CI target does not export a supported Node test shard planner",
    );

    const workflow = readCiWorkflow();
    const historicalTargetStep = requiredWorkflowStep(
      workflow.jobs.preflight.steps,
      "Validate historical release target",
    );
    expect(historicalTargetStep.if).toBe("inputs.historical_target_tag != ''");
    expect(historicalTargetStep.run).toContain('[[ "$tag_sha" != "$EXPECTED_SHA" ]]');
    const releaseCandidateStep = requiredWorkflowStep(
      workflow.jobs.preflight.steps,
      "Validate release candidate target",
    );
    expect(releaseCandidateStep.if).toBe("inputs.release_candidate_ref != ''");
    expect(releaseCandidateStep.run).toContain('[[ "$branch_sha" != "$EXPECTED_SHA" ]]');
    expect(workflow.jobs["qa-smoke-ci-profile"].if).toBe(
      "${{ !cancelled() && needs.preflight.result == 'success' && needs.preflight.outputs.run_qa_smoke_ci == 'true' }}",
    );
    expect(workflow.jobs["checks-fast-channel-contracts-shard"].if).toBe(
      "needs.preflight.outputs.run_channel_contracts_shards == 'true'",
    );
    const swiftInstall = requiredWorkflowStep(
      workflow.jobs["macos-swift"].steps,
      "Install XcodeGen / SwiftLint / SwiftFormat",
    );
    const swiftLint = requiredWorkflowStep(workflow.jobs["macos-swift"].steps, "Swift lint");
    const openClawKitTests = requiredWorkflowStep(
      workflow.jobs["macos-swift"].steps,
      "OpenClawKit tests",
    );
    expect(swiftInstall.run).toContain("brew install xcodegen swiftlint");
    expect(swiftInstall.run).not.toContain("brew install xcodegen swiftlint swiftformat");
    expect(swiftInstall.run).toContain(
      "https://github.com/nicklockwood/SwiftFormat/releases/download/$swiftformat_version/swiftformat.zip",
    );
    expect(swiftInstall.run).toContain(
      'swiftformat_checksum="b990400779aceb7d7020796eb9ba814d4480543f671d38fc0ff48cb72f04c584"',
    );
    expect(swiftInstall.run).toContain(
      'swiftformat_checksum="7cb1cb1fae04932047c7015441c543848e8e60e1572d808d080e0a1f1661114a"',
    );
    expect(swiftInstall.run).toContain(
      'swiftformat_min_version="$(awk \'$1 == "--min-version" { print $2; exit }\' config/swiftformat)"',
    );
    expect(swiftInstall.run).toContain(
      'echo "Unsupported frozen-target SwiftFormat minimum: $swiftformat_min_version" >&2',
    );
    expect(swiftInstall.run).toContain('echo "$swift_tools_dir" >> "$GITHUB_PATH"');
    expect(swiftInstall.run).toContain(
      '[[ "$("$swift_tools_dir/swiftformat" --version)" == "$swiftformat_version" ]]',
    );
    expect(workflow.jobs["macos-swift"].env.HISTORICAL_TARGET).toBe(
      "${{ needs.preflight.outputs.compatibility_target }}",
    );
    expect(swiftInstall.run).toContain('elif [[ "$HISTORICAL_TARGET" == "true" ]]');
    expect(swiftLint.run).toContain("swiftlint lint --config config/swiftlint.yml");
    expect(swiftLint.run).toContain('elif [[ "$HISTORICAL_TARGET" == "true" ]]');
    expect(openClawKitTests.if).toContain("!cancelled()");
    expect(openClawKitTests.if).toContain("steps.select-xcode.outcome == 'success'");
    expect(openClawKitTests.if).toContain(
      "matrix.phase == 'packages' && needs.preflight.outputs.run_openclawkit_tests == 'true'",
    );

    const checkShard = requiredWorkflowStep(workflow.jobs["check-shard"].steps, "Run check shard");
    expect(checkShard.env.HISTORICAL_TARGET).toBe(
      "${{ needs.preflight.outputs.compatibility_target }}",
    );
    const uiInstall = requiredWorkflowStep(
      workflow.jobs["checks-ui"].steps,
      "Install Playwright Chromium",
    );
    const uiTest = requiredWorkflowStep(workflow.jobs["checks-ui"].steps, "Test Control UI");
    expect(workflow.jobs["checks-ui"].env.COMPATIBILITY_TARGET).toBe(
      "${{ needs.preflight.outputs.compatibility_target }}",
    );
    expect(uiInstall).toMatchObject({
      uses: "./.ci-harness/.github/actions/setup-playwright-chromium",
      with: {
        "cache-mode": "${{ needs.preflight.outputs.cache_mode }}",
        "compatibility-target": "${{ needs.preflight.outputs.compatibility_target }}",
      },
    });
    const commandRoot = tempDirs.make("openclaw-ui-runtime-command-");
    for (const command of ["node", "pnpm"]) {
      writeExecutable(path.join(commandRoot, command), [
        "#!/bin/sh",
        `printf '%s' '${command}'`,
        'printf " %s" "$@"',
        'printf "\\n"',
      ]);
    }
    for (const compatibilityTarget of [false, true]) {
      for (const policy of ["node", "bun-all", "dual-all"]) {
        const result = runWorkflowShellScript(uiTest.run, {
          cwd: commandRoot,
          env: {
            ...process.env,
            PATH: `${commandRoot}${path.delimiter}${process.env.PATH ?? ""}`,
            COMPATIBILITY_TARGET: String(compatibilityTarget),
            OPENCLAW_CI_TEST_RUNTIME_POLICY: policy,
          },
        });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toBe(
          compatibilityTarget && policy !== "bun-all" && policy !== "dual-all"
            ? "pnpm --dir ui test --testTimeout=30000 --isolate\n"
            : "node --import tsx scripts/ci-run-node-test-shard.mts\n",
        );
      }
    }
  });

  it.each<
    { label: string; selected: boolean; frozen: boolean } & Partial<
      Parameters<typeof runCiManifestFixture>[0]
    >
  >([
    { label: "frozen target without native test", selected: false, frozen: true },
    {
      label: "frozen target with native test",
      androidAccessNativeCapability: true,
      selected: false,
      frozen: true,
    },
    {
      label: "current PR without native test",
      eventName: "pull_request",
      selected: true,
      frozen: false,
    },
    { label: "current push without native test", eventName: "push", selected: true, frozen: false },
    {
      label: "same-source dispatch without native test",
      scopeEnv: { OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40) },
      selected: false,
      frozen: false,
    },
    {
      label: "Android disabled",
      androidAccessNativeCapability: true,
      scopeEnv: { OPENCLAW_CI_RUN_ANDROID: "false" },
      selected: false,
      frozen: true,
    },
    {
      label: "noncanonical repository",
      androidAccessNativeCapability: true,
      repository: "fixture/openclaw",
      selected: false,
      frozen: true,
    },
    {
      label: "docs-only target",
      androidAccessNativeCapability: true,
      scopeEnv: { OPENCLAW_CI_DOCS_ONLY: "true" },
      selected: false,
      frozen: true,
    },
    {
      label: "historical compatibility",
      androidAccessNativeCapability: true,
      historicalCompatibility: true,
      selected: false,
      frozen: true,
    },
    {
      label: "release-candidate compatibility",
      androidAccessNativeCapability: true,
      releaseCandidateCompatibility: true,
      selected: false,
      frozen: true,
    },
    {
      label: "target-context compatibility",
      androidAccessNativeCapability: true,
      targetContextCompatibility: true,
      selected: false,
      frozen: true,
    },
  ])(
    "binds native Access job and gate selection to $label",
    ({ label: _label, selected, frozen, ...options }) => {
      const manifest = runBundledManifest({
        eventName: "workflow_dispatch",
        historicalCompatibility: false,
        androidAccessNativeCapability: false,
        changedPaths: [],
        ...options,
      });
      expect(manifest.outputs.frozen_target).toBe(String(frozen));
      const context = {
        eventName: options.eventName ?? ("workflow_dispatch" as const),
        repository: options.repository ?? "openclaw/openclaw",
        runAttempt: 1,
        preflightOutputs: manifest.outputs,
      };
      const job = readCiWorkflow().jobs["android-access-native"];
      expect(evaluateWorkflowCondition(job.if, context)).toBe(selected);
      expect(manifest.outputs.run_android_access_native).toBe(String(selected));
      for (const result of ["success", "skipped", "failure", "cancelled"]) {
        const gate = runCiGateFixture(
          renderCiGateEnvironment(context, { "android-access-native": result }),
        );
        expect(gate.status, `${result}: ${gate.stdout}${gate.stderr}`).toBe(
          result === "success" || (!selected && result === "skipped") ? 0 : 1,
        );
      }
    },
  );

  it.each([
    { patterns: ["ui/src/e2e/connection-settings.e2e.test.ts"], discover: false },
    { patterns: [], discover: false },
    { patterns: ["ui/src/e2e/logs-scroll.e2e.test.ts"], discover: true },
    { patterns: ["ui/src/e2e/stale-build-recovery.production.e2e.test.ts"], discover: true },
    { patterns: ["ui/src/e2e/*.e2e.test.ts"], discover: true },
    { patterns: null, discover: true },
  ])(
    "discovers E2E requirements only for potentially selected suites: $patterns",
    ({ patterns, discover }) => {
      const root = tempDirs.make("openclaw-ui-e2e-requirements-");
      for (const file of [
        "ui/src/e2e/logs-scroll.e2e.test.ts",
        "ui/src/e2e/stale-build-recovery.production.e2e.test.ts",
        "node_modules/vitest/node.mjs",
      ]) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), 'throw new Error("discovery required");');
      }
      writeFileSync(
        path.join(root, "node_modules/vitest/package.json"),
        JSON.stringify({
          type: "module",
          exports: { "./node": "./node.mjs" },
        }),
      );
      mkdirSync(path.join(root, "test/vitest"), { recursive: true });
      symlinkSync(
        path.resolve("test/vitest/vitest.pattern-file.ts"),
        path.join(root, "test/vitest/vitest.pattern-file.ts"),
      );
      const includeFile = path.join(root, "include.json");
      if (patterns !== null) {
        writeFileSync(includeFile, JSON.stringify(patterns));
      }
      const outputFile = path.join(root, "output");
      const job = readCiWorkflow().jobs["checks-ui-e2e"];
      const discovery = requiredWorkflowStep(job.steps, "Discover Control UI E2E requirements");
      const result = runWorkflowShellScript(`set -e\n${discovery.run}`, {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_OUTPUT: outputFile,
          OPENCLAW_UI_E2E_WEBKIT_FILES: job.env.OPENCLAW_UI_E2E_WEBKIT_FILES,
          OPENCLAW_VITEST_INCLUDE_FILE: patterns === null ? "" : includeFile,
        },
      });
      if (discover) {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("discovery required");
      } else {
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(readFileSync(outputFile, "utf8")).toBe("requirements=\n");
      }
    },
  );

  it("uses the target-owned UI project capability for frozen manual matrices and commands", () => {
    for (const [runnerBackend, legacyJobCount] of [
      ["blacksmith", 4],
      ["github", 14],
      ["hybrid", 14],
    ] as const) {
      for (const uiE2eProjectsCapability of [false, true]) {
        const jobCount = uiE2eProjectsCapability ? 13 : legacyJobCount;
        const manifest = runBundledManifest({
          eventName: "workflow_dispatch",
          historicalCompatibility: false,
          runnerBackend,
          uiE2eProjectsCapability,
          scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "true" },
        });
        expect(manifest.outputs.frozen_target).toBe("true");
        expect(manifest.outputs.compatibility_target).toBe("false");
        expect(manifest.outputs.ui_test_groups_gzip_base64).toBe("");
        expect(manifest.outputs.ui_e2e_test_groups_gzip_base64).toBe("");
        expect(readJsonOutput(manifest.outputs, "ui_real_gateway_matrix")).toEqual({
          include: [
            {
              shard: 1,
              shard_count: 1,
              run_desktop: true,
              run_tests: true,
              test_groups_gzip_base64: "",
            },
          ],
        });
        expect(readJsonOutput(manifest.outputs, "ui_e2e_matrix")).toEqual({
          include: Array.from({ length: jobCount }, (_, index) => {
            const shard = index + 1;
            return {
              shard,
              shard_count: jobCount,
              task: shard === jobCount ? "browser-extension" : "control-ui",
              vitest_shard_count: jobCount - 1,
              vitest_max_workers: 2,
            };
          }),
        });
      }
    }

    const uiE2E = readCiWorkflow().jobs["checks-ui-e2e"];
    const scenario = requiredWorkflowStep(uiE2E.steps, "Test Control UI end-to-end");
    const commandRoot = tempDirs.make("openclaw-ui-e2e-project-command-");
    const commandBin = path.join(commandRoot, "bin");
    const commandArgs = path.join(commandRoot, "args");
    const commandInclude = path.join(commandRoot, "include-path");
    const commandNativeWorkers = path.join(commandRoot, "native-workers");
    const workerEnvKey = expectDefined(
      Object.entries(scenario.env ?? {}).find(
        ([, value]) => value === "${{ matrix.vitest_max_workers || 2 }}",
      )?.[0],
      "Control UI E2E worker count",
    );
    mkdirSync(commandBin);
    mkdirSync(path.join(commandRoot, "test/vitest"), { recursive: true });
    symlinkSync(
      path.resolve("test/vitest/vitest.pattern-file.ts"),
      path.join(commandRoot, "test/vitest/vitest.pattern-file.ts"),
    );
    writeExecutable(path.join(commandBin, "node"), [
      "#!/bin/sh",
      'printf "%s\\n" "$@" > "$UI_E2E_COMMAND_ARGS"',
      'printf "%s" "${OPENCLAW_VITEST_INCLUDE_FILE:-}" > "$UI_E2E_COMMAND_INCLUDE"',
      'printf "%s" "${VITEST_MAX_WORKERS:-}" > "$UI_E2E_COMMAND_NATIVE_WORKERS"',
    ]);
    const runCommand = (env: Record<string, string>) => {
      const result = runControlUiE2eWorkflow({
        cwd: commandRoot,
        env: {
          ...process.env,
          OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: "",
          OPENCLAW_VITEST_INCLUDE_FILE: "",
          OPENCLAW_VITEST_MAX_WORKERS: undefined,
          VITEST_MAX_WORKERS: undefined,
          RUNNER_TEMP: commandRoot,
          ...env,
          PATH: `${commandBin}:${process.env.PATH ?? ""}`,
          UI_E2E_COMMAND_ARGS: commandArgs,
          UI_E2E_COMMAND_INCLUDE: commandInclude,
          UI_E2E_COMMAND_NATIVE_WORKERS: commandNativeWorkers,
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readFileSync(commandNativeWorkers, "utf8")).toBe("");
      return readFileSync(commandArgs, "utf8").trim().split("\n");
    };
    const shardEnv = { VITEST_SHARD_COUNT: "3", VITEST_SHARD_INDEX: "1" };
    const expectedArgs = [
      "scripts/run-vitest.mjs",
      "run",
      "--config",
      "test/vitest/vitest.ui-e2e.config.ts",
      "--configLoader",
      "runner",
      "--maxWorkers",
      "2",
      "--shard",
      "1/3",
    ];
    expect(runCommand(shardEnv)).toEqual(expectedArgs);
    expect(runCommand({ ...shardEnv, [workerEnvKey]: "3" })).toEqual(
      expectedArgs.with(expectedArgs.indexOf("--maxWorkers") + 1, "3"),
    );
    expect(readFileSync(commandInclude, "utf8")).toBe("");

    const codec = "scripts/lib/ci-node-test-groups-codec.mts";
    mkdirSync(path.dirname(path.join(commandRoot, codec)), { recursive: true });
    copyFileSync(codec, path.join(commandRoot, codec));
    const group = {
      configs: ["test/vitest/vitest.ui-e2e.config.ts"],
      shard_name: "test/vitest/vitest.ui-e2e.config.ts",
    };
    const includePatterns = [
      "ui/src/e2e/chat-flow.navigation-presentation.e2e.test.ts",
      "ui/src/e2e/chat-session-entry.e2e.test.ts",
    ];
    expect(
      runCommand({
        ...shardEnv,
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: encodeNodeTestGroups([
          { ...group, includePatterns },
        ]),
      }),
    ).toEqual(expectedArgs);
    const includeFile = readFileSync(commandInclude, "utf8");
    expect(includeFile).toBe(path.join(commandRoot, "ui-e2e-include.json"));
    expect(JSON.parse(readFileSync(includeFile, "utf8"))).toEqual(includePatterns);
    expect(
      runCommand({
        ...shardEnv,
        OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: encodeNodeTestGroups([group]),
        OPENCLAW_VITEST_INCLUDE_FILE: includeFile,
      }),
    ).toEqual(expectedArgs);
    expect(readFileSync(commandInclude, "utf8")).toBe("");

    expect(
      evaluateWorkflowCondition(uiE2E.if, {
        eventName: "workflow_dispatch",
        preflightOutputs: { compatibility_target: "true", run_ui_tests: "true" },
        repository: "openclaw/openclaw",
        runAttempt: 1,
      }),
    ).toBe(false);
  });

  it.each([
    {
      label: "unshared UI unit leaf",
      selector: "true",
      full: false,
      eventName: "pull_request",
      rows: 1,
      unit: true,
      selectedUnit: true,
    },
    {
      label: "shared UI unit entry",
      selector: "false",
      full: false,
      eventName: "pull_request",
      rows: 3,
      unit: true,
    },
    {
      label: "unshared E2E leaf",
      selector: "true",
      full: false,
      eventName: "pull_request",
      rows: 0,
    },
    {
      label: "shared E2E entry",
      selector: "false",
      full: false,
      eventName: "pull_request",
      rows: 3,
    },
    {
      label: "selected unit consumer",
      selector: "true",
      full: false,
      eventName: "pull_request",
      rows: 1,
      selectedUnit: true,
    },
    {
      label: "missing target capability",
      selector: undefined,
      full: false,
      eventName: "pull_request",
      rows: 3,
    },
    {
      label: "full PR validation",
      selector: "true",
      full: true,
      eventName: "pull_request",
      rows: 3,
    },
    {
      label: "manual validation",
      selector: "true",
      full: false,
      eventName: "workflow_dispatch",
      rows: 3,
    },
  ] as const)("retains E2E coverage while selecting UI unit owners: $label", (scenario) => {
    const selectedUnit = expectDefined(CI_MANIFEST_FIXTURE_TARGETS.ui[0], "UI fixture");
    const target = "unit" in scenario ? selectedUnit : "ui/src/e2e/fixture-1.e2e.test.ts";
    const manifest = runBundledManifest({
      historicalCompatibility: false,
      eventName: scenario.eventName,
      changedPaths: [target],
      selectedTestTargets: [target, ...("selectedUnit" in scenario ? [selectedUnit] : [])],
      changedPlannerSource: `export const createChangedNodeTestShards = () => [];
        ${scenario.selector === undefined ? "" : `export const hasOnlyUnsharedUi${"unit" in scenario ? "Unit" : "E2e"}TestChanges = () => ${scenario.selector};`}`,
      scopeEnv: {
        OPENCLAW_CI_RUN_UI_TESTS: "true",
        OPENCLAW_CI_FULL: String(scenario.full),
        OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
      },
    });
    expect(readJsonOutput(manifest.outputs, "ui_test_matrix").include).toHaveLength(scenario.rows);
    expect(manifest.outputs.run_ui_tests).toBe(String(scenario.rows > 0));
    if ("selectedUnit" in scenario) {
      expect(
        resolveSelectedUiIncludes(
          expectDefined(manifest.outputs.ui_test_groups_gzip_base64, "UI selection"),
        ).flat(),
      ).toEqual([selectedUnit]);
    }
    if (!("unit" in scenario)) {
      expect(
        resolveSelectedUiIncludes(
          expectDefined(manifest.outputs.ui_e2e_test_groups_gzip_base64, "E2E selection"),
        ).flat(),
      ).toContain(target);
    }
  });

  it.each([
    { files: 4, rows: 2 },
    { files: 6, rows: 2 },
    { files: 10, rows: 3 },
  ])("packs partial UI unit selections: $files files into $rows rows", ({ files, rows }) => {
    const selected = Array.from({ length: files }, (_, index) => `ui/src/unit-${index}.test.ts`);
    const manifest = runBundledManifest({
      historicalCompatibility: false,
      eventName: "pull_request",
      changedPaths: ["src/owner.ts"],
      selectedTestTargets: selected,
      targetFiles: selected,
      uiTestGroupsSource: `export const createUiTestShardGroups = () => ({
        ui: [{configs: ["ui/vitest.config.ts"], includePatterns: ${JSON.stringify(selected)}}], e2e: [],
      });`,
    });
    expect(readJsonOutput(manifest.outputs, "ui_test_matrix").include).toHaveLength(rows);
    expect(
      resolveSelectedUiIncludes(
        expectDefined(manifest.outputs.ui_test_groups_gzip_base64, "UI selection"),
      ).flat(),
    ).toEqual(selected);
  });

  it.each(
    [
      {
        label: "all selected families",
        emptyDesktopCarrier: true,
        windowsArea: true,
        unitOwner: false,
        ui: [0],
        mocked: [2],
        real: [1],
        browser: [0],
        windows: [2],
      },
      {
        label: "small unit selection without Windows ownership",
        windowsArea: false,
        unitOwner: false,
        ui: [0, 1, 2],
        mocked: [],
        real: [],
        browser: [],
        windows: [0],
      },
      {
        label: "Windows owner without UI",
        windowsArea: true,
        unitOwner: false,
        ui: [],
        mocked: [],
        real: [],
        browser: [],
        windows: [],
      },
      {
        label: "full unit owner with one selected test",
        windowsArea: false,
        unitOwner: true,
        ui: [0],
        mocked: [],
        real: [],
        browser: [],
        windows: [],
      },
    ].flatMap((scenario) =>
      (["pull_request", "workflow_dispatch"] as const).map((eventName) =>
        Object.assign({}, scenario, { eventName }),
      ),
    ),
  )("projects one selected test set into dedicated jobs: $label $eventName", (scenario) => {
    const isPr = scenario.eventName === "pull_request";
    const selected = {
      ui: scenario.ui.map((index) =>
        expectDefined(CI_MANIFEST_FIXTURE_TARGETS.ui[index], "UI fixture"),
      ),
      mocked: scenario.mocked.map((index) =>
        expectDefined(CI_MANIFEST_FIXTURE_TARGETS.mocked[index], "mocked fixture"),
      ),
      real: scenario.real.map((index) =>
        expectDefined(CI_MANIFEST_FIXTURE_TARGETS.real[index], "real-Gateway fixture"),
      ),
      browser: scenario.browser.map((index) =>
        expectDefined(CI_MANIFEST_FIXTURE_TARGETS.browser[index], "browser fixture"),
      ),
      windows: scenario.windows.map((index) =>
        expectDefined(CI_MANIFEST_FIXTURE_TARGETS.windows[index], "Windows fixture"),
      ),
    };
    const selectedTestTargets = ["src/owner.test.ts", ...Object.values(selected).flat()];
    const manifest = runBundledManifest({
      historicalCompatibility: false,
      eventName: scenario.eventName,
      releaseGate: !isPr,
      changedPaths: ["src/owner.ts"],
      selectedTestTargets,
      scopeEnv: {
        OPENCLAW_CI_RUN_WINDOWS: String(!isPr && scenario.windowsArea),
        OPENCLAW_CI_RUN_UI_TESTS: String(scenario.unitOwner),
      },
      changedPlannerSource: `
      export const hasUiE2eAffectingChange = () => false;
      export const createChangedNodeTestShards = (_paths, options) => {
        console.log("selected-projection:" + JSON.stringify(options));
        return [];
      };`,
    });
    const plannerOptions = JSON.parse(
      expectDefined(
        manifest.output.match(/selected-projection:(.+)/u)?.[1],
        "Node selection receipt",
      ),
    );
    expect(plannerOptions.selectedTestTargets).toEqual(
      isPr
        ? selectedTestTargets.filter((file) => !selected.real.includes(file))
        : selectedTestTargets,
    );
    const expectedUi = scenario.unitOwner ? CI_MANIFEST_FIXTURE_TARGETS.ui : selected.ui;
    expect(plannerOptions.dedicatedUiTests).toBe(expectedUi.length > 0);
    expect(manifest.outputs.run_ui_tests).toBe(String(expectedUi.length > 0));
    expect(
      manifest.outputs.run_ui_e2e === "true" ||
        manifest.outputs.reuse_browser_extension_build === "true",
    ).toBe(selected.mocked.length + selected.browser.length > 0);
    expect(manifest.outputs.run_ui_real_gateway).toBe(String(!isPr && selected.real.length > 0));
    const expectedUiRows =
      isPr && !scenario.unitOwner && expectedUi.length > 0 ? 1 : Math.min(3, expectedUi.length);
    expect(readJsonOutput(manifest.outputs, "ui_test_matrix").include).toEqual(
      Array.from({ length: expectedUiRows }, (_, index) => ({ shard: index + 1 })),
    );
    expect(manifest.outputs.ui_test_shard_count).toBe(String(expectedUiRows));
    expect(
      resolveSelectedUiIncludes(
        expectDefined(manifest.outputs.ui_test_groups_gzip_base64, "UI selection"),
      ).flat(),
    ).toEqual(expectedUi);
    expect(
      resolveSelectedUiIncludes(
        expectDefined(manifest.outputs.ui_e2e_test_groups_gzip_base64, "E2E selection"),
      ).flat(),
    ).toEqual([...selected.mocked, ...(isPr ? [] : selected.real)]);
    const e2eRows = readJsonOutput(manifest.outputs, "ui_e2e_matrix").include;
    expect(e2eRows.map((row: { task: string }) => row.task)).toEqual([
      ...selected.mocked.map(() => "control-ui"),
      ...(manifest.outputs.reuse_browser_extension_build === "true"
        ? []
        : selected.browser.map(() => "browser-extension")),
    ]);
    const workflow = readCiWorkflow();
    const selectionContext = {
      eventName: scenario.eventName,
      repository: "openclaw/openclaw",
      runAttempt: 1,
      steps: { manifest: { outputs: manifest.outputs } },
    };
    const preflightOutputs = Object.fromEntries(
      [
        "ui_test_groups_gzip_base64",
        "ui_e2e_test_groups_gzip_base64",
        "ui_real_gateway_matrix",
      ].map((output) => [
        output,
        evaluateWorkflowExpression(workflow.jobs.preflight.outputs[output], selectionContext),
      ]),
    );
    for (const [output, job, stepName] of [
      ["ui_test_groups_gzip_base64", "checks-ui", "Test Control UI"],
      ["ui_e2e_test_groups_gzip_base64", "checks-ui-e2e", "Decode Control UI E2E selection"],
    ] as const) {
      const step = requiredWorkflowStep(workflow.jobs[job].steps, stepName);
      expect(
        evaluateWorkflowExpression(step.env.OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64, {
          ...selectionContext,
          preflightOutputs,
        }),
      ).toBe(manifest.outputs[output]);
    }
    expect(preflightOutputs.ui_real_gateway_matrix).toBe(manifest.outputs.ui_real_gateway_matrix);
    const realJob = workflow.jobs["checks-ui-e2e-real-gateway"];
    const realRows = evaluateWorkflowExpression(realJob.strategy.matrix, {
      ...selectionContext,
      preflightOutputs,
    }).include as Array<{
      run_desktop: boolean;
      run_tests: boolean;
      test_groups_gzip_base64: string;
    }>;
    expect(
      realRows.flatMap((row) => resolveSelectedUiIncludes(row.test_groups_gzip_base64).flat()),
    ).toEqual(isPr ? [] : selected.real);
    if ("emptyDesktopCarrier" in scenario) {
      expect(realRows.some((row) => row.run_desktop && !row.run_tests)).toBe(!isPr);
    }
    const suiteStep = requiredWorkflowStep(
      realJob.steps,
      "Test Control UI suites with a real Gateway",
    );
    const desktopStep = requiredWorkflowStep(
      realJob.steps,
      "Prove desktop resize over node and SSH",
    );
    for (const row of realRows) {
      const groups = resolveSelectedUiIncludes(row.test_groups_gzip_base64);
      const hasSuiteTargets = groups.some((files) => files.length > 0);
      expect(row.run_tests).toBe(hasSuiteTargets);
      expect(groups.every((files) => files.length > 0)).toBe(true);
      const context = {
        eventName: scenario.eventName,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        matrix: row,
        steps: {
          real_gateway_build: { outputs: {}, outcome: "success" as const },
          ui_chromium: { outputs: {}, outcome: "success" as const },
        },
      };
      expect(evaluateWorkflowCondition(suiteStep.if, context)).toBe(hasSuiteTargets);
      expect(
        evaluateWorkflowExpression(suiteStep.env.OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64, context),
      ).toBe(row.test_groups_gzip_base64);
      expect(evaluateWorkflowCondition(desktopStep.if, context)).toBe(
        row.run_desktop && !hasSuiteTargets,
      );
      if (!hasSuiteTargets) {
        expect(row.run_desktop).toBe(true);
      }
    }
    const windowsRows = readJsonOutput(manifest.outputs, "checks_windows_matrix").include as Array<{
      targets: string[];
    }>;
    expect(windowsRows.flatMap((row) => row.targets)).toEqual(
      !isPr && scenario.windowsArea ? CI_MANIFEST_FIXTURE_TARGETS.windows : [],
    );
    expect(windowsRows).toHaveLength(
      !isPr && scenario.windowsArea ? CI_MANIFEST_FIXTURE_TARGETS.windows.length : 0,
    );
    expect(manifest.outputs.run_checks_windows).toBe(String(!isPr && scenario.windowsArea));
  });

  it.each(
    [
      { control: false, browser: false, real: false },
      { control: true, browser: false, real: true },
      { control: false, browser: true, real: false },
      { control: true, browser: true, real: true },
      { control: false, browser: false, real: true },
    ].flatMap((scenario) =>
      (["pull_request", "workflow_dispatch"] as const).map((eventName) =>
        Object.assign({}, scenario, { eventName }),
      ),
    ),
  )(
    "routes browser owners independently (control=$control, browser=$browser, real=$real, event=$eventName)",
    ({ control, browser, real, eventName }) => {
      const admittedReal = eventName !== "pull_request" && real;
      const manifest = runBundledManifest({
        selectedTestTargets: ["src/owner.test.ts"],
        eventName,
        releaseGate: eventName === "workflow_dispatch",
        changedPaths: ["src/gateway/control-ui.ts"],
        uiE2eProjectsCapability: true,
        uiReleaseTier: true,
        nodeTestGroupsCodec: true,
        scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "false" },
        changedPlannerSource: `
        export const hasUiE2eAffectingChange = (_paths, { family }) => family === "browser-extension" ? ${browser} : family === "real-gateway" ? ${real} : ${control};
        export const createChangedNodeTestShards = () => [];
        export const createChangedExtensionFallbackShards = () => [];
      `,
      });
      expect(manifest.outputs.run_ui_tests).toBe("false");
      expect(
        manifest.outputs.run_ui_e2e === "true" ||
          manifest.outputs.reuse_browser_extension_build === "true",
      ).toBe(control || browser);
      expect(manifest.outputs.run_ui_real_gateway).toBe(String(admittedReal));
      expect(
        resolveSelectedUiIncludes(
          expectDefined(manifest.outputs.ui_e2e_test_groups_gzip_base64, "owned E2E inventory"),
        ).flat(),
      ).toEqual([
        ...(control ? CI_MANIFEST_FIXTURE_TARGETS.mocked : []),
        ...(admittedReal ? CI_MANIFEST_FIXTURE_TARGETS.real : []),
      ]);
      if (real) {
        expect(manifest.outputs.ui_e2e_test_groups_gzip_base64).not.toBe("");
      }
      const rows = readJsonOutput(manifest.outputs, "ui_e2e_matrix").include;
      expect(rows.map((row: { shard: number }) => row.shard)).toEqual([
        ...(control ? [1, 2, 3, 4, 5, 6, 7, 8, 9] : []),
        ...(browser && manifest.outputs.reuse_browser_extension_build !== "true"
          ? [control ? 10 : 1]
          : []),
      ]);
      for (const row of rows) {
        expect(row).toMatchObject({
          shard_count: control ? 10 : 1,
          vitest_shard_count: control ? 9 : 0,
          vitest_max_workers: 4,
        });
      }
      for (const name of ["checks-ui-e2e", "checks-ui-e2e-real-gateway"]) {
        expect(
          evaluateWorkflowCondition(readCiWorkflow().jobs[name].if, {
            eventName,
            repository: "openclaw/openclaw",
            runAttempt: 1,
            preflightOutputs: manifest.outputs,
          }),
        ).toBe(
          name === "checks-ui-e2e"
            ? control || (browser && manifest.outputs.reuse_browser_extension_build !== "true")
            : admittedReal,
        );
      }
    },
  );

  it.each([
    { paths: ["extensions/telegram/src/send.ts"], selected: false },
    { paths: ["src/process/exec.ts", "ui/src/styles/chat.css"], selected: true },
  ])(
    "keeps exact-head PR Windows/browser jobs scoped to their owners ($selected)",
    ({ paths, selected }) => {
      const scope = detectChangedScope(paths);
      const step = readCiWorkflow().jobs.preflight.steps.find(
        (candidate: WorkflowStep) => candidate.id === "manifest",
      );
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        eventName: "workflow_dispatch",
        releaseGate: true,
        repository: "openclaw/openclaw",
        runAttempt: 1,
        steps: {
          changed_scope: {
            outputs: {
              run_windows: String(scope.runWindows),
              run_ui_tests: String(scope.runUiTests),
            },
          },
          runner_profile: {
            outputs: { node_runner_backend: "blacksmith", ci_qualification: "false" },
          },
        },
      };
      const scopeEnv = Object.fromEntries(
        ["OPENCLAW_CI_RUN_WINDOWS", "OPENCLAW_CI_RUN_UI_TESTS"].map((key) => [
          key,
          String(evaluateWorkflowExpression(step.env[key], context)),
        ]),
      );
      expect(Object.values(scopeEnv)).toEqual([String(selected), String(selected)]);
      const planner = pathToFileURL(path.resolve("scripts/lib/ci-changed-node-test-plan.mts")).href;
      const manifest = runBundledManifest({
        selectedTestTargets: selected
          ? Object.values(CI_MANIFEST_FIXTURE_TARGETS).flat()
          : ["src/owner.test.ts"],
        checkFamilyScope: true,
        historicalCompatibility: false,
        eventName: "workflow_dispatch",
        releaseGate: true,
        changedPaths: paths,
        scopeEnv,
        changedPlannerSource: `export { hasUiE2eAffectingChange } from ${JSON.stringify(planner)};
          export const createChangedNodeTestShards = () => [];`,
      });
      expect(manifest.outputs.run_checks_windows).toBe(String(selected));
      expect(manifest.outputs.run_ui_e2e).toBe(String(selected));
      expect(manifest.outputs.run_ui_real_gateway).toBe(String(selected));
      expect(manifest.outputs.run_check_plan).toBe("true");
    },
  );

  it.each([
    { paths: ["scripts/lib/ci-test-runtime.mts"], selected: true },
    { paths: ["scripts/lib/ci-test-native-bun-qualification.json"], selected: false },
  ])(
    "selects the complete Bun UI unit shards for the UI runtime owner ($selected)",
    ({ paths, selected }) => {
      const workflow = readCiWorkflow();
      const step = workflow.jobs.preflight.steps.find(
        (candidate: WorkflowStep) => candidate.id === "manifest",
      );
      const runUiTests = evaluateWorkflow(step.env.OPENCLAW_CI_RUN_UI_TESTS, {
        steps: {
          changed_scope: {
            outputs: { run_ui_tests: String(detectChangedScope(paths).runUiTests) },
          },
          runner_profile: {
            outputs: { node_runner_backend: "blacksmith", ci_qualification: "false" },
          },
        },
      });
      const manifest = runBundledManifest({
        bunTestRuntime: true,
        bunUiTestRuntime: true,
        historicalCompatibility: false,
        eventName: "pull_request",
        changedPaths: paths,
        selectedTestTargets: ["src/owner.test.ts"],
        scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: String(runUiTests) },
      });
      const expectedUi = selected ? CI_MANIFEST_FIXTURE_TARGETS.ui : [];
      expect(manifest.outputs.run_ui_tests).toBe(String(selected));
      expect(readJsonOutput(manifest.outputs, "ui_test_matrix").include).toEqual(
        expectedUi.slice(0, 3).map((_, index) => ({ shard: index + 1 })),
      );
      expect(
        resolveSelectedUiIncludes(
          expectDefined(manifest.outputs.ui_test_groups_gzip_base64, "UI selection"),
        ).flat(),
      ).toEqual(expectedUi);
      expect(manifest.outputs.ui_test_runtime_policy).toBe("bun-all");
      const ui = workflow.jobs["checks-ui"];
      const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
        eventName: "pull_request",
        repository: "openclaw/openclaw",
        runAttempt: 1,
        preflightOutputs: manifest.outputs,
        steps: { node_setup: { outputs: {}, outcome: "success" } },
      };
      const bunSetup = requiredWorkflowStep(ui.steps, "Setup pinned Bun test runtime");
      expect(evaluateWorkflowCondition(ui.if, context)).toBe(selected);
      expect(evaluateWorkflowCondition(bunSetup.if, context)).toBe(true);
    },
  );

  it.each([
    { buildSelected: true, reuse: true },
    { buildSelected: false, reuse: false },
  ])(
    "keeps one browser proof with pull_request build=$buildSelected",
    ({ buildSelected, reuse }) => {
      const manifest = runBundledManifest({
        historicalCompatibility: false,
        eventName: "pull_request",
        changedPaths: ["extensions/browser/chrome-extension/bootstrap.chromium.test.ts"],
        selectedTestTargets: [
          ...CI_MANIFEST_FIXTURE_TARGETS.browser,
          ...(buildSelected
            ? ["extensions/browser/src/browser/extension-install.native-host.e2e.test.ts"]
            : []),
        ],
        scopeEnv: { OPENCLAW_CI_RUN_UI_TESTS: "false" },
      });
      expect(manifest.outputs.reuse_browser_extension_build).toBe(String(reuse));
      const rows = readJsonOutput(manifest.outputs, "ui_e2e_matrix").include as Array<{
        task: string;
      }>;
      expect(rows.filter((row) => row.task === "browser-extension")).toHaveLength(reuse ? 0 : 1);
      const workflow = readCiWorkflow();
      const browserProof = requiredWorkflowStep(
        workflow.jobs["build-artifacts"].steps,
        "Test browser extension bootstrap end-to-end",
      );
      expect(browserProof.env?.OPENCLAW_VITEST_WORKER_CACHE).toBe("1");
      for (const [buildOutcome, cacheHit, chromiumOutcome, expected] of [
        ["success", "false", "success", reuse],
        ["skipped", "true", "success", reuse],
        ["failure", "false", "success", false],
        ["success", "false", "failure", false],
      ] as const) {
        expect(
          evaluateWorkflowCondition(browserProof.if, {
            eventName: "pull_request",
            repository: "openclaw/openclaw",
            runAttempt: 1,
            preflightOutputs: manifest.outputs,
            steps: {
              dist_build: { outputs: {}, outcome: buildOutcome },
              dist_build_cache: { outputs: { "cache-hit": cacheHit } },
              browser_chromium: { outputs: {}, outcome: chromiumOutcome },
            },
          }),
        ).toBe(expected);
      }
    },
  );

  it.each([false, true])(
    "runs production artifact fixtures only when the target owns the split (supported: %s)",
    (supported) => {
      const step = requiredWorkflowStep(
        readCiWorkflow().jobs["build-artifacts"].steps,
        "Test production Control UI deployment fixtures",
      );
      const root = tempDirs.make("openclaw-production-artifact-command-");
      mkdirSync(path.join(root, "test/vitest"), { recursive: true });
      mkdirSync(path.join(root, "scripts"), { recursive: true });
      const configPath = "test/vitest/vitest.ui-e2e.config.ts";
      writeFileSync(
        path.join(root, configPath),
        supported ? readFileSync(configPath) : "export default {};",
      );
      const receipt = path.join(root, "invocation.json");
      writeFileSync(
        path.join(root, "scripts/run-vitest.mjs"),
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ args: process.argv.slice(2), cache: process.env.OPENCLAW_VITEST_WORKER_CACHE }));`,
      );
      const result = runWorkflowShellScript(step.run, {
        cwd: root,
        env: { ...process.env, ...step.env },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(existsSync(receipt)).toBe(supported);
      if (supported) {
        expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({
          cache: "1",
          args: [
            "run",
            "--config",
            "test/vitest/vitest.ui-e2e.config.ts",
            "--configLoader",
            "runner",
            "--maxWorkers",
            "2",
          ],
        });
      }
    },
  );

  it.each([true, false])(
    "caches Discord workers while validating its proof report (passed: %s)",
    (passed) => {
      const run = requiredWorkflowStep(
        readCiWorkflow().jobs["build-artifacts"].steps,
        "Run built artifact checks",
      ).run;
      const start = run.indexOf("run_discord_component_attachments() {");
      const end = run.indexOf("\n# A missing startup asset", start);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      const root = tempDirs.make("openclaw-discord-cache-command-");
      mkdirSync(path.join(root, "scripts"), { recursive: true });
      const file = "test/e2e/qa-lab/plugins/discord-show-widget-contextual-presenter.e2e.test.ts";
      const fullName =
        "Discord show_widget contextual presenter process proof preserves component attachment filenames through the public Gateway message action";
      const report = {
        success: passed,
        numFailedTestSuites: passed ? 0 : 1,
        numFailedTests: passed ? 0 : 1,
        numPassedTests: passed ? 1 : 0,
        testResults: [
          {
            name: path.join(root, file),
            status: passed ? "passed" : "failed",
            assertionResults: [{ fullName, status: passed ? "passed" : "failed" }],
          },
        ],
      };
      writeFileSync(
        path.join(root, "scripts/run-vitest.mjs"),
        `
      import { writeFileSync } from "node:fs";
      const args = process.argv.slice(2);
      writeFileSync("invocation.json", JSON.stringify({ args, cache: process.env.OPENCLAW_VITEST_WORKER_CACHE }));
      writeFileSync(args[args.indexOf("--outputFile.json") + 1], ${JSON.stringify(JSON.stringify(report))});
    `,
      );
      const result = runWorkflowShellScript(
        `${run.slice(start, end)}\nrun_discord_component_attachments`,
        {
          cwd: root,
          env: { ...process.env, RUNNER_TEMP: root, FROZEN_TARGET: "false" },
        },
      );
      expect(result.status, result.stdout + result.stderr).toBe(passed ? 0 : 1);
      expect(JSON.parse(readFileSync(path.join(root, "invocation.json"), "utf8"))).toEqual({
        cache: "1",
        args: [
          "run",
          "--config",
          "test/vitest/vitest.e2e.config.ts",
          file,
          "--testNamePattern",
          fullName.replace("Discord show_widget contextual presenter process proof ", ""),
          "--reporter=default",
          "--reporter=json",
          "--outputFile.json",
          path.join(root, "discord-component-attachments.json"),
        ],
      });
    },
  );

  it("gates current Control UI changes on ordinary and real-Gateway Chromium E2E", () => {
    const workflow = readCiWorkflow();
    const ui = workflow.jobs["checks-ui"];
    const uiE2e = workflow.jobs["checks-ui-e2e"];
    const uiE2eRealGateway = workflow.jobs["checks-ui-e2e-real-gateway"];

    expect(readFileSync("test/vitest/vitest.ui-e2e.config.ts", "utf8")).toContain(
      "ui-e2e-projects-contract-v1",
    );

    expect(uiE2e.permissions).toEqual({ contents: "read" });
    expect(uiE2e.needs).toEqual(["preflight"]);
    expect(uiE2e.if).toBe(
      "needs.preflight.outputs.run_ui_e2e == 'true' && needs.preflight.outputs.compatibility_target != 'true'",
    );
    expect(uiE2e["runs-on"]).not.toBe(ui["runs-on"]);
    expect(uiE2e["timeout-minutes"]).toBe(25);
    expect(uiE2e.env).toEqual({
      OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY: "1",
      OPENCLAW_UI_E2E_WEBKIT_FILES: expect.stringMatching(/\S/u),
      OPENCLAW_UI_E2E_SKIP_PRODUCTION_ARTIFACT:
        "${{ needs.preflight.outputs.reuse_browser_extension_build == 'true' && needs.preflight.outputs.run_ui_e2e == 'true' && needs.preflight.outputs.compatibility_target != 'true' && '1' || '0' }}",
    });
    expect(uiE2e.strategy["fail-fast"]).toBe(false);
    expect(uiE2e.strategy["max-parallel"]).toBe(14);
    expect(uiE2e.strategy.matrix).toBe("${{ fromJson(needs.preflight.outputs.ui_e2e_matrix) }}");
    const expectedUiE2eMatrices = (
      [
        [8, 3],
        [9, 4],
        [12, 2],
      ] as const
    ).map(([vitestShardCount, workers]) => ({
      include: Array.from({ length: vitestShardCount + 1 }, (_, index) => {
        const shard = index + 1;
        return {
          shard,
          shard_count: vitestShardCount + 1,
          task: shard === vitestShardCount + 1 ? "browser-extension" : "control-ui",
          vitest_shard_count: vitestShardCount,
          vitest_max_workers: workers,
        };
      }),
    }));
    expect(workflow.jobs["ci-gate"].needs).toContain("checks-ui-e2e");
    expect(workflow.jobs["ci-gate"].needs).toContain("build-artifacts");
    expect(workflow.jobs["checks-ui-browser-extension"]).toBeUndefined();
    expect(workflow.jobs["ci-gate"].needs).toContain("checks-ui-e2e-real-gateway");
    const artifactSteps = workflow.jobs["build-artifacts"].steps as WorkflowStep[];
    const browserScenario = requiredWorkflowStep(
      artifactSteps,
      "Test browser extension bootstrap end-to-end",
    );
    expect(browserScenario.run).toContain(
      "extensions/browser/chrome-extension/bootstrap.chromium.test.ts",
    );
    expect(browserScenario.run).toContain(
      "--config test/vitest/vitest.extension-browser.config.ts",
    );
    expect(browserScenario.run).not.toContain("qaRuntime");
    expect(browserScenario.env).toEqual({
      OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY: "1",
      OPENCLAW_BROWSER_EXTENSION_E2E: "1",
      OPENCLAW_E2E_WORKERS: "1",
      OPENCLAW_VITEST_WORKER_CACHE: "1",
    });
    const productionScenario = requiredWorkflowStep(
      artifactSteps,
      "Test production Control UI deployment fixtures",
    );
    expect(productionScenario.env).toMatchObject({
      OPENCLAW_UI_E2E_SKIP_REAL_GATEWAY: "1",
      OPENCLAW_VITEST_WORKER_CACHE: "1",
      OPENCLAW_UI_E2E_PRODUCTION_ARTIFACT_ROOT: "${{ github.workspace }}/dist/control-ui",
    });
    expect(productionScenario.run).toContain("ui-e2e-production-artifact-contract-v1");
    expect(productionScenario.run).toContain("--config test/vitest/vitest.ui-e2e.config.ts");
    expect(productionScenario.run).toContain("--maxWorkers 2");
    const productionCondition = expectDefined(
      productionScenario.if,
      "production fixture condition",
    );
    for (const reuse of [false, true]) {
      for (const runUi of [false, true]) {
        for (const compatibility of [false, true]) {
          const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
            eventName: "pull_request",
            repository: "openclaw/openclaw",
            runAttempt: 1,
            preflightOutputs: {
              reuse_browser_extension_build: String(reuse),
              run_ui_e2e: String(runUi),
              compatibility_target: String(compatibility),
            },
            steps: {
              dist_build: { outputs: {}, outcome: "success" },
              dist_build_cache: { outputs: { "cache-hit": "false" } },
              browser_chromium: { outputs: {}, outcome: "success" },
            },
          };
          const delegated = reuse && runUi && !compatibility;
          expect(
            evaluateWorkflowExpression(uiE2e.env.OPENCLAW_UI_E2E_SKIP_PRODUCTION_ARTIFACT, context),
          ).toBe(delegated ? "1" : "0");
          expect(evaluateWorkflowCondition(productionCondition, context)).toBe(delegated);
        }
      }
    }
    const buildIndex = artifactSteps.findIndex((step) => step.id === "dist_build");
    const checksIndex = artifactSteps.findIndex((step) => step.id === "built_artifact_checks");
    for (const scenario of [browserScenario, productionScenario]) {
      expect(artifactSteps.indexOf(scenario)).toBeGreaterThan(buildIndex);
      expect(artifactSteps.indexOf(scenario)).toBeLessThan(checksIndex);
    }

    expect(uiE2eRealGateway.permissions).toEqual(uiE2e.permissions);
    expect(uiE2eRealGateway.needs).toEqual(uiE2e.needs);
    expect(uiE2eRealGateway.if).toBe(
      "needs.preflight.outputs.run_ui_real_gateway == 'true' && needs.preflight.outputs.compatibility_target != 'true'",
    );
    expect(uiE2eRealGateway.env).toBeUndefined();
    expect({
      ...uiE2eRealGateway.strategy,
      "max-parallel": evaluateWorkflow(uiE2eRealGateway.strategy["max-parallel"], {
        preflightOutputs: { validation_tier: "full" },
      }),
    }).toEqual({
      "fail-fast": false,
      "max-parallel": 2,
      matrix: "${{ fromJson(needs.preflight.outputs.ui_real_gateway_matrix) }}",
    });

    const uiE2eSetup = requiredWorkflowStep(uiE2e.steps, "Setup Node environment");
    expect(uiE2eSetup.uses).toBe("./.ci-harness/.github/actions/setup-node-env");
    const expectedSharedUiE2eSetup = {
      "cache-mode": "${{ needs.preflight.outputs.cache_mode }}",
      "node-version": "24.24.0",
      "install-bun": "false",
      "dependency-cache": expect.any(String),
    } as const;
    const expectedUiE2eSetup = {
      ...expectedSharedUiE2eSetup,
      "restore-test-caches":
        "${{ (needs.preflight.outputs.runner_profile == 'github' || needs.preflight.outputs.runner_profile == 'hybrid') && 'true' || 'false' }}",
    } as const;
    expect(uiE2eSetup.with).toEqual(expectedUiE2eSetup);
    const realGatewaySetup = requiredWorkflowStep(uiE2eRealGateway.steps, "Setup Node environment");
    expect(realGatewaySetup).toMatchObject({
      uses: uiE2eSetup.uses,
      with: expectedSharedUiE2eSetup,
    });
    expect(realGatewaySetup.with).toEqual({
      ...expectedSharedUiE2eSetup,
      "build-all-cache-scope": "full",
    });

    const routedRealGatewayJobs = [
      { shard: 1, shard_count: 2, run_desktop: true },
      { shard: 2, shard_count: 2, run_desktop: false },
      { shard: 1, shard_count: 1, run_desktop: true },
    ].map((matrix) => ({
      job: uiE2eRealGateway,
      name:
        matrix.shard_count === 1
          ? "checks-ui-e2e-real-gateway"
          : `checks-ui-e2e-real-gateway (${matrix.shard}/${matrix.shard_count})`,
      setup: realGatewaySetup,
      matrix,
      blacksmithRunner: "blacksmith-4vcpu-ubuntu-2404",
    }));
    const routedUiE2eJobs = [
      ...expectedUiE2eMatrices
        .flatMap(({ include }) => include)
        .map((matrix) => ({
          job: uiE2e,
          name: `checks-ui-e2e (${matrix.shard}/${matrix.shard_count})`,
          setup: uiE2eSetup,
          matrix,
          blacksmithRunner:
            matrix.task === "control-ui"
              ? "blacksmith-4vcpu-ubuntu-2404"
              : "blacksmith-2vcpu-ubuntu-2404",
        })),
      ...routedRealGatewayJobs,
    ] as const;
    expect(new Set(routedUiE2eJobs.map((job) => job.name)).size).toBe(routedUiE2eJobs.length);
    const sameRepo = { headRepository: "openclaw/openclaw" };
    const fork = { headRepository: "contributor/openclaw" };
    const routingScenarios = [
      [sameRepo, true, "true"],
      [{ ...sameRepo, runnerBackend: "github" }, false, "false"],
      [{ ...sameRepo, runnerBackend: "hybrid" }, true, "true"],
      [{ ...sameRepo, runAttempt: 2 }, false, "false"],
      [{ ...sameRepo, runnerBackend: "hybrid", runAttempt: 2 }, false, "false"],
      [{ eventName: "push", runnerBackend: "hybrid", runAttempt: 2 }, false, "false"],
      [{ ...fork, authorAssociation: "CONTRIBUTOR" }, true, "false"],
      [{ ...fork, authorAssociation: "NONE" }, true, "false"],
      [{ eventName: "workflow_dispatch" }, false, "false"],
      [{ eventName: "push", runAttempt: 2 }, true, "true"],
    ] as const;
    for (const { blacksmithRunner, job, matrix, name: jobName, setup } of routedUiE2eJobs) {
      for (const [context, blacksmith, dependencyCache] of routingScenarios) {
        const assertionName = `${jobName}: ${JSON.stringify(context)}`;
        expect(
          String(job.name).replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) =>
            String(evaluateWorkflow(expression, { ...context, matrix })),
          ),
          assertionName,
        ).toBe(jobName);
        expect(evaluateWorkflow(job["runs-on"], { ...context, matrix }), assertionName).toBe(
          blacksmith ? blacksmithRunner : "ubuntu-24.04",
        );
        expect(
          evaluateWorkflow(setup.with?.["dependency-cache"], {
            ...context,
            matrix,
            runnerEnvironment: blacksmith ? "self-hosted" : "github-hosted",
          }),
          assertionName,
        ).toBe(dependencyCache);
        expect(setup.with?.["cache-mode"], assertionName).toBe(
          "${{ needs.preflight.outputs.cache_mode }}",
        );
      }
    }

    const chromiumInstall = requiredWorkflowStep(uiE2e.steps, "Install Playwright Chromium");
    expect(chromiumInstall.uses).toBe("./.ci-harness/.github/actions/setup-playwright-chromium");
    const realGatewayChromiumInstall = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Install Playwright Chromium",
    );
    expect(realGatewayChromiumInstall).toEqual(chromiumInstall);
    const scenario = requiredWorkflowStep(uiE2e.steps, "Test Control UI end-to-end");
    const selection = requiredWorkflowStep(uiE2e.steps, "Decode Control UI E2E selection");
    expect(selection.if).toBe("matrix.task == 'control-ui'");
    expect(selection.env).toEqual({
      OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64:
        "${{ needs.preflight.outputs.ui_e2e_test_groups_gzip_base64 }}",
    });
    const discovery = requiredWorkflowStep(uiE2e.steps, "Discover Control UI E2E requirements");
    expect(discovery["timeout-minutes"]).toBe(20);
    expect(scenario.if).toBe("matrix.task == 'control-ui'");
    expect(scenario["timeout-minutes"]).toBe(20);
    expect(scenario.env).toEqual({
      OPENCLAW_UI_E2E_DIAGNOSTIC_DIR:
        ".artifacts/control-ui-e2e-timeouts/shard-${{ matrix.shard }}-attempt-${{ github.run_attempt }}",
      VITEST_SHARD_INDEX: "${{ matrix.shard }}",
      VITEST_SHARD_COUNT: "${{ matrix.vitest_shard_count }}",
      OPENCLAW_VITEST_MAX_WORKERS: "${{ matrix.vitest_max_workers || 2 }}",
    });
    expect(scenario.run).not.toContain("--project");
    const timeoutDiagnostics = requiredWorkflowStep(
      uiE2e.steps,
      "Upload Control UI E2E timeout diagnostics",
    );
    expect(timeoutDiagnostics).toEqual({
      name: "Upload Control UI E2E timeout diagnostics",
      if: "failure() && matrix.task == 'control-ui'",
      uses: UPLOAD_ARTIFACT_V7,
      with: {
        name: "control-ui-e2e-timeout-${{ matrix.shard }}-${{ github.run_attempt }}",
        path: ".artifacts/control-ui-e2e-timeouts/shard-${{ matrix.shard }}-attempt-${{ github.run_attempt }}/failure-*/failure.public.json",
        "if-no-files-found": "ignore",
        "retention-days": 7,
      },
    });
    const browserExtension = requiredWorkflowStep(
      uiE2e.steps,
      "Test browser extension bootstrap end-to-end",
    );
    expect(browserExtension.if).toBe("matrix.task == 'browser-extension'");
    expect(browserExtension.run).toBe("pnpm test:e2e:browser-extension");
    for (const { job } of routedUiE2eJobs) {
      const jobContract = JSON.stringify(job);
      expect(jobContract).not.toContain("OPENCLAW_UI_E2E_ALLOW_MISSING_CHROMIUM");
      expect(jobContract).not.toContain("OPENCLAW_VITEST_NO_OUTPUT_RETRY");
    }

    const realGatewaySteps = uiE2eRealGateway.steps.filter((step: WorkflowStep) =>
      step.name?.includes("with a real Gateway"),
    );
    expect(realGatewaySteps).toHaveLength(1);
    const realGatewayStep = expectDefined(
      realGatewaySteps[0],
      "combined real-Gateway Control UI E2E suite",
    );
    expect(realGatewayStep.run).not.toContain("--retry");
    expect(realGatewayStep.run).not.toContain("--hookTimeout");
    expect(realGatewayStep.run).not.toContain("--testTimeout");

    const proofUploadIndex = uiE2eRealGateway.steps.findIndex(
      (step: WorkflowStep) => step.name === "Upload sanitized Control UI real-Gateway proof",
    );
    const proofUpload = uiE2eRealGateway.steps[proofUploadIndex];
    const realGatewayIndex = uiE2eRealGateway.steps.indexOf(realGatewayStep);
    const realGatewayFailureDiagnostics = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Upload Control UI real-Gateway failure diagnostics",
    );
    expect(realGatewayFailureDiagnostics).toEqual({
      name: "Upload Control UI real-Gateway failure diagnostics",
      if: "failure()",
      uses: UPLOAD_ARTIFACT_V7,
      with: {
        name: "control-ui-real-gateway-timeout-${{ github.run_attempt }}-${{ matrix.shard }}",
        path: [
          ".artifacts/control-ui-e2e-timeouts/real-gateway-attempt-${{ github.run_attempt }}/failure-*/failure.public.json",
          ".artifacts/control-ui-e2e-timeouts/real-gateway-attempt-${{ github.run_attempt }}/service-child-*.jsonl",
          "",
        ].join("\n"),
        "if-no-files-found": "ignore",
        "retention-days": 7,
      },
    });
    expect(uiE2eRealGateway.steps.indexOf(realGatewayFailureDiagnostics)).toBeGreaterThan(
      realGatewayIndex,
    );
    const quotaDiagnostics = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Upload quota auth and transport diagnostics",
    );
    expect(quotaDiagnostics).toEqual({
      name: "Upload quota auth and transport diagnostics",
      if: "always()",
      uses: UPLOAD_ARTIFACT_V7,
      with: {
        name: "control-ui-quota-diagnostics-${{ github.run_attempt }}-${{ matrix.shard }}",
        path: ".artifacts/control-ui-e2e/real-gateway/quota-refresh-*/quota.public.json",
        "if-no-files-found": "ignore",
        "retention-days": 7,
      },
    });
    expect(uiE2eRealGateway.steps.indexOf(quotaDiagnostics)).toBeGreaterThan(realGatewayIndex);
    const realGatewayBuild = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Build runtime and Control UI artifacts for real-Gateway tests",
    );
    expect(realGatewayBuild.run).toBe("pnpm build");
    expect(realGatewayBuild.if).toBe(
      "${{ !cancelled() && steps.node_setup.outcome == 'success' }}",
    );
    expect(realGatewayBuild["continue-on-error"]).toBeUndefined();
    expect(realGatewayBuild.env).toEqual({
      OPENCLAW_BUILD_PRIVATE_QA: "1",
      OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1",
    });
    const realGatewayBuildIndex = uiE2eRealGateway.steps.indexOf(realGatewayBuild);
    expect(realGatewayBuildIndex).toBeGreaterThan(uiE2eRealGateway.steps.indexOf(realGatewaySetup));
    expect(realGatewayBuildIndex).toBeLessThan(realGatewayIndex);
    const desktopProof = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Prove desktop resize over node and SSH",
    );
    expect(desktopProof).toEqual({
      name: "Prove desktop resize over node and SSH",
      if: "${{ !cancelled() && steps.real_gateway_build.outcome == 'success' && matrix.run_desktop && (needs.preflight.outputs.frozen_target == 'true' || !matrix.run_tests || steps.ui_chromium.outcome != 'success') }}",
      env: {
        FROZEN_TARGET: "${{ needs.preflight.outputs.frozen_target }}",
        DESKTOP_PROOF_CHECKOUT_SHA: "${{ needs.preflight.outputs.checkout_revision }}",
        DESKTOP_PROOF_PR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
        DESKTOP_PROOF_PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
        DESKTOP_PROOF_WORKFLOW_SHA: "${{ github.workflow_sha }}",
      },
      run: expect.stringContaining('node --import tsx "$bootstrap"'),
    });
    expect(uiE2eRealGateway.steps.indexOf(desktopProof)).toBeGreaterThan(realGatewayBuildIndex);
    expect(uiE2eRealGateway.steps.indexOf(desktopProof)).toBeLessThan(realGatewayIndex);
    for (const frozen of [false, true]) {
      for (const chromiumReady of [false, true]) {
        for (const runTests of [false, true]) {
          expect(
            evaluateWorkflowCondition(desktopProof.if, {
              eventName: "push",
              repository: "openclaw/openclaw",
              runAttempt: 1,
              preflightOutputs: { frozen_target: String(frozen) },
              matrix: { run_desktop: true, run_tests: runTests },
              steps: {
                real_gateway_build: { outputs: {}, outcome: "success" },
                ui_chromium: { outputs: {}, outcome: chromiumReady ? "success" : "failure" },
              },
            }),
          ).toBe(frozen || !runTests || !chromiumReady);
        }
      }
    }
    const desktopUpload = requiredWorkflowStep(
      uiE2eRealGateway.steps,
      "Upload sanitized desktop resize proof",
    );
    expect(desktopUpload).toEqual({
      name: "Upload sanitized desktop resize proof",
      if: "always() && matrix.run_desktop",
      uses: UPLOAD_ARTIFACT_V7,
      with: {
        name: "desktop-resize-proof-${{ github.run_id }}-${{ github.run_attempt }}",
        path: ".artifacts/control-ui-e2e/real-gateway/desktop-resize",
        "if-no-files-found": "warn",
        "retention-days": 14,
      },
    });
    expect(uiE2eRealGateway.steps.indexOf(desktopUpload)).toBeGreaterThan(realGatewayIndex);
    expect(realGatewayStep.env).toEqual({
      FROZEN_TARGET: "${{ needs.preflight.outputs.frozen_target }}",
      OPENCLAW_CAPTURE_UI_PROOF:
        "${{ github.event_name == 'workflow_dispatch' && inputs.capture_ui_proof && '1' || '0' }}",
      OPENCLAW_UI_E2E_ARTIFACT_DIR: proofUpload.with.path,
      OPENCLAW_UI_E2E_DIAGNOSTIC_DIR:
        "${{ github.workspace }}/.artifacts/control-ui-e2e-timeouts/real-gateway-attempt-${{ github.run_attempt }}",
      OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: "${{ matrix.test_groups_gzip_base64 }}",
      OPENCLAW_UI_E2E_RUN_DESKTOP: "${{ matrix.run_desktop }}",
      DESKTOP_PROOF_CHECKOUT_SHA: "${{ needs.preflight.outputs.checkout_revision }}",
      DESKTOP_PROOF_PR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
      DESKTOP_PROOF_PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
      DESKTOP_PROOF_WORKFLOW_SHA: "${{ github.workflow_sha }}",
    });
    expect(proofUploadIndex).toBeGreaterThan(realGatewayIndex);
    expect(proofUpload.with.name).toBe(
      "control-ui-real-gateway-proof-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}",
    );
    const realGatewayRows = routedRealGatewayJobs.filter((row) => row.matrix.shard_count === 2);
    for (const step of [desktopProof, desktopUpload]) {
      expect(
        realGatewayRows.filter(({ matrix }) =>
          evaluateWorkflowCondition(step.if, {
            eventName: "push",
            repository: "openclaw/openclaw",
            runAttempt: 1,
            matrix,
            steps: { real_gateway_build: { outputs: {}, outcome: "success" } },
          }),
        ),
      ).toHaveLength(1);
    }
    for (const step of uiE2eRealGateway.steps.filter(
      (candidate: WorkflowStep) =>
        candidate.uses === UPLOAD_ARTIFACT_V7 && candidate !== desktopUpload,
    )) {
      const names = realGatewayRows.map(({ matrix }) =>
        String(step.with.name).replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) =>
          String(
            evaluateWorkflow(expression, {
              eventName: "push",
              runId: 2,
              matrix,
            }),
          ),
        ),
      );
      expect(new Set(names).size, step.name).toBe(2);
    }
  });

  it("keeps automatic source-only Control UI locale drift advisory and manual CI strict", () => {
    const workflow = readCiWorkflow();
    const workflowSource = readFileSync(".github/workflows/ci.yml", "utf8");
    const buildArtifactSteps = workflow.jobs["build-artifacts"].steps;
    const localeJob = workflow.jobs["control-ui-i18n"];
    const sourceStep = requiredWorkflowStep(localeJob.steps, "Verify Control UI i18n source");
    const localeStep = requiredWorkflowStep(localeJob.steps, "Check Control UI locale parity");

    const builtSource = buildArtifactSteps.find(
      (step: WorkflowStep) => step.id === "control_ui_i18n_source",
    );
    const builtParity = buildArtifactSteps.find(
      (step: WorkflowStep) => step.id === "control_ui_i18n_parity",
    );
    expect(builtSource.run).toBe(sourceStep.run);
    expect(builtParity.run).toBe(localeStep.run);
    expect(builtSource["continue-on-error"]).toBe(true);
    expect(builtParity["continue-on-error"]).toBe(true);
    expect(buildArtifactSteps.indexOf(builtSource)).toBeLessThan(
      buildArtifactSteps.findIndex((step: WorkflowStep) => step.name === "Build dist"),
    );
    expect(
      buildArtifactSteps.findIndex((step: WorkflowStep) => step.id === "control_ui_i18n_result"),
    ).toBeGreaterThan(
      buildArtifactSteps.findIndex((step: WorkflowStep) => step.id === "built_artifact_checks"),
    );
    expect(JSON.parse(readFileSync("package.json", "utf8")).scripts["test:ui"]).not.toContain(
      "ui:i18n:check",
    );
    expect(workflowSource.match(/pnpm ui:i18n:verify/gu)).toHaveLength(1);
    expect(workflowSource.match(/pnpm ui:i18n:check/gu)).toHaveLength(1);
    expect(readFileSync("ui/src/i18n/test/translate.test.ts", "utf8")).not.toContain(
      "keeps shipped locales structurally aligned with English",
    );
    expect(localeJob.needs).toEqual(["preflight"]);
    expect(localeJob.if).toBe(
      "needs.preflight.outputs.run_control_ui_i18n == 'true' && needs.preflight.outputs.reuse_control_ui_i18n_setup != 'true'",
    );
    expect(localeJob["continue-on-error"]).toBeUndefined();
    expect(localeJob.env.COMPATIBILITY_TARGET).toBe(
      "${{ needs.preflight.outputs.compatibility_target }}",
    );
    expect(workflow.jobs.preflight.outputs.strict_control_ui_i18n).toBe(
      "${{ github.event_name == 'workflow_dispatch' && !inputs.release_gate && 'true' || steps.changed_scope.outputs.strict_control_ui_i18n }}",
    );
    expect(
      evaluateWorkflow(
        "${{ github.event_name == 'workflow_dispatch' && !inputs.release_gate && 'true' || 'false' }}",
        {
          eventName: "workflow_dispatch",
          releaseGate: false,
        },
      ),
    ).toBe("true");
    expect(
      evaluateWorkflow(
        "${{ github.event_name == 'workflow_dispatch' && !inputs.release_gate && 'true' || 'false' }}",
        {
          eventName: "workflow_dispatch",
          releaseGate: true,
        },
      ),
    ).toBe("false");
    expect(sourceStep["continue-on-error"]).toBeUndefined();
    const compatibilityWithoutVerify = runControlUiI18nSourceFixture({
      compatibilityTarget: true,
      hasVerifyScript: false,
    });
    expect(compatibilityWithoutVerify.status, compatibilityWithoutVerify.output).toBe(0);
    expect(compatibilityWithoutVerify.calls).toEqual([]);
    expect(compatibilityWithoutVerify.summary).toContain(
      "Skipping ui:i18n:verify: unavailable on the selected compatibility target.",
    );

    const currentWithoutVerify = runControlUiI18nSourceFixture({
      compatibilityTarget: false,
      hasVerifyScript: false,
    });
    expect(currentWithoutVerify.status).toBe(1);
    expect(currentWithoutVerify.calls).toEqual([]);
    expect(currentWithoutVerify.output).toContain(
      "ui:i18n:verify is required for non-compatibility targets.",
    );

    const currentWithVerify = runControlUiI18nSourceFixture({
      compatibilityTarget: false,
      hasVerifyScript: true,
    });
    expect(currentWithVerify.status, currentWithVerify.output).toBe(0);
    expect(currentWithVerify.calls).toEqual(["ui:i18n:verify"]);
    expect(localeStep["continue-on-error"]).toBe(
      "${{ needs.preflight.outputs.strict_control_ui_i18n != 'true' }}",
    );
    expect(localeStep.run).toBe("pnpm ui:i18n:check");
    expect(readFileSync(".github/workflows/full-release-validation.yml", "utf8")).toContain(
      'dispatch_child ci.yml "$dispatch_run_name"',
    );
  });

  it.each([
    { source: "success", parity: "success", strict: "true", result: "success" },
    { source: "success", parity: "failure", strict: "false", result: "success" },
    { source: "success", parity: "failure", strict: "true", result: "failure" },
    { source: "failure", parity: "success", strict: "false", result: "failure" },
    { source: "skipped", parity: "skipped", strict: "false", result: "failure" },
    { source: "success", parity: "skipped", strict: "false", result: "failure" },
    { source: "", parity: "success", strict: "false", result: "failure" },
    { source: "success", parity: "", strict: "false", result: "failure" },
  ])("settles shared i18n proof ($source/$parity, strict=$strict)", (entry) => {
    const step = readCiWorkflow().jobs["build-artifacts"].steps.find(
      (candidate: WorkflowStep) => candidate.id === "control_ui_i18n_result",
    );
    const root = tempDirs.make("openclaw-ci-shared-i18n-result-");
    const output = path.join(root, "output");
    const summary = path.join(root, "summary");
    const run = runWorkflowShellScript(step.run, {
      env: {
        ...process.env,
        SOURCE_RESULT: entry.source,
        PARITY_RESULT: entry.parity,
        STRICT_PARITY: entry.strict,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(entry.result === "success" ? 0 : 1);
    const outputs = readWorkflowOutputs(output);
    expect(outputs).toEqual({ result: entry.result });
    expect(readFileSync(summary, "utf8")).toContain(
      `source=${entry.source}, parity=${entry.parity}, strict=${entry.strict}`,
    );
    const gateRow = renderCiGateEnvironment(
      {
        preflightOutputs: {
          run_control_ui_i18n: "true",
          reuse_control_ui_i18n_setup: "true",
        },
        additionalNeeds: {
          "build-artifacts": {
            result: "success",
            outputs: { control_ui_i18n_result: expectDefined(outputs.result, "i18n result") },
          },
        },
      },
      { "control-ui-i18n": "skipped" },
    )
      .split("\n")
      .find((row) => row.startsWith("control-ui-i18n="));
    const gate = runCiGateFixture(
      `preflight=success|true\n${expectDefined(gateRow, "i18n gate row")}`,
    );
    expect(gate.status, `${gate.stdout}${gate.stderr}`).toBe(entry.result === "success" ? 0 : 1);
  });

  it.each([
    { reuse: "false", selected: "true", dedicated: "success", built: "failure", exitCode: 0 },
    { reuse: "false", selected: "true", dedicated: "failure", built: "success", exitCode: 1 },
    { reuse: "false", selected: "true", dedicated: "skipped", built: "success", exitCode: 1 },
    { reuse: "true", selected: "true", dedicated: "success", built: "", exitCode: 1 },
    { reuse: "true", selected: "true", dedicated: "success", built: "skipped", exitCode: 1 },
    { reuse: "false", selected: "false", dedicated: "skipped", built: "", exitCode: 0 },
  ])(
    "gates i18n selected=$selected reuse=$reuse dedicated=$dedicated built=$built",
    ({ reuse, selected, dedicated, built, exitCode }) => {
      const gateRow = renderCiGateEnvironment(
        {
          preflightOutputs: {
            run_control_ui_i18n: selected,
            reuse_control_ui_i18n_setup: reuse,
          },
          additionalNeeds: {
            "build-artifacts": {
              result: "success",
              outputs: { control_ui_i18n_result: built },
            },
          },
        },
        { "control-ui-i18n": dedicated },
      )
        .split("\n")
        .find((row) => row.startsWith("control-ui-i18n="));
      const gate = runCiGateFixture(
        `preflight=success|true\n${expectDefined(gateRow, "i18n gate row")}`,
      );
      expect(gate.status, `${gate.stdout}${gate.stderr}`).toBe(exitCode);
    },
  );

  it.each([
    { selected: false, exitCode: 0 },
    { selected: true, exitCode: 0 },
    { selected: true, exitCode: 1 },
    { selected: true, exitCode: 143 },
  ])(
    "runs the built SQLite verifier (selected=$selected, exit=$exitCode)",
    ({ selected, exitCode }) => {
      const workflow = readCiWorkflow();
      const additionalJob = workflow.jobs["check-additional-shard"];
      const additionalRunStep = requiredWorkflowStep(
        additionalJob.steps,
        "Run additional check shard",
      );
      const verifier = requiredWorkflowStep(
        workflow.jobs["build-artifacts"].steps,
        "Run built artifact checks",
      );
      const selection = expectDefined(
        verifier.run.match(
          /if \[ "\$RUN_SQLITE_SESSION_LIFECYCLE" = "true" \]; then\n[\s\S]*?\nfi/u,
        )?.[0],
        "scoped SQLite verifier invocation",
      );

      expect(readFrozenAdditionalCheckRows()).not.toContainEqual(
        expect.objectContaining({ group: "sqlite-session-flip-proof" }),
      );
      expect(additionalRunStep.run).toBe("bash .ci-harness/scripts/ci-additional-checks.sh");
      expect(readTrackedText("scripts/ci-additional-checks.sh")).not.toContain(
        "sqlite-session-flip-proof)",
      );
      expect(workflow.jobs["sqlite-session-lifecycle"]).toBeUndefined();
      expect(verifier.env.RUN_SQLITE_SESSION_LIFECYCLE).toBe(
        "${{ needs.preflight.outputs.run_sqlite_session_lifecycle }}",
      );
      expect(workflow.jobs["ci-gate"].needs).toContain("build-artifacts");
      expect(workflow.jobs["ci-gate"].needs).not.toContain("sqlite-session-lifecycle");
      const memoryBarrier = verifier.run.indexOf(
        "\nwait_checks\n",
        verifier.run.indexOf('run_verifier "startup-memory"'),
      );
      expect(verifier.run.indexOf(selection)).toBeGreaterThan(memoryBarrier);
      expect(verifier.run.indexOf(selection)).toBeLessThan(
        verifier.run.indexOf('start_check "channels"'),
      );
      const root = tempDirs.make("openclaw-sqlite-verifier-");
      mkdirSync(path.join(root, "scripts"));
      writeFileSync(
        path.join(root, "scripts/run-vitest.mjs"),
        `
      import { writeFileSync } from "node:fs";
      writeFileSync("invocation.json", JSON.stringify({
        args: process.argv.slice(2),
        prebuilt: process.env.OPENCLAW_E2E_USE_PREBUILT_DIST,
        watchdog: process.env.OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS,
      }));
      process.exit(${exitCode});
    `,
      );
      const result = runWorkflowShellScript(
        `
      run_verifier() {
        printf '%s\\n' "$1" > verifier-name
        shift
        "$@"
      }
      ${selection}
    `,
        { cwd: root, env: { ...process.env, RUN_SQLITE_SESSION_LIFECYCLE: String(selected) } },
      );
      expect(result.status, result.stderr).toBe(selected ? exitCode : 0);
      expect(existsSync(path.join(root, "invocation.json"))).toBe(selected);
      if (selected) {
        expect(readFileSync(path.join(root, "verifier-name"), "utf8").trim()).toBe(
          "sqlite-session-lifecycle",
        );
        expect(JSON.parse(readFileSync(path.join(root, "invocation.json"), "utf8"))).toEqual({
          args: [
            "run",
            "--config",
            "test/vitest/vitest.e2e.config.ts",
            "test/scripts/sqlite-sessions-transcripts-flip-proof.built-cli.e2e.test.ts",
          ],
          prebuilt: "1",
          watchdog: "660000",
        });
      }
    },
  );

  it("keeps docs i18n CI on the workflow-owned Go toolchain", () => {
    const workflow = readCiWorkflow();
    const nodeTestJob = workflow.jobs["checks-node-core-test-nondist-shard"];
    const setupGoStep = requiredWorkflowStep(nodeTestJob.steps, "Setup Go for docs i18n");
    const verifyGoStep = requiredWorkflowStep(nodeTestJob.steps, "Verify docs i18n Go toolchain");
    const resolveGoCacheStep = requiredWorkflowStep(
      nodeTestJob.steps,
      "Resolve docs i18n Go cache",
    );
    const restoreGoCacheStep = requiredWorkflowStep(
      nodeTestJob.steps,
      "Restore docs i18n Go cache",
    );
    const saveGoCacheStep = requiredWorkflowStep(nodeTestJob.steps, "Save docs i18n Go cache");
    expect(setupGoStep).toMatchObject({
      if: "matrix.requires_go == true",
      uses: SETUP_GO_V6,
      with: {
        cache: false,
        "go-version": "1.27.3",
      },
    });
    expect(setupGoStep.with).not.toHaveProperty("go-version-file");
    expect(resolveGoCacheStep).toMatchObject({
      if: "matrix.requires_go == true && needs.preflight.outputs.cache_mode != 'off'",
      env: {
        DEPENDENCY_HASH: "${{ hashFiles('scripts/docs-i18n/go.sum') }}",
      },
    });
    expect(resolveGoCacheStep.run).toContain(
      "key=setup-go-${RUNNER_OS}-${arch}-${image_prefix}go-${version#go}-${DEPENDENCY_HASH}",
    );
    expect(restoreGoCacheStep).toMatchObject({
      if: "matrix.requires_go == true && needs.preflight.outputs.cache_mode != 'off'",
      uses: CACHE_V5,
    });
    expect(saveGoCacheStep).toMatchObject({
      if: expect.stringContaining("needs.preflight.outputs.cache_write_allowed == 'true'"),
      uses: CACHE_SAVE_V5,
    });
    expect(verifyGoStep).toMatchObject({
      if: "matrix.requires_go == true",
      run: 'test "$(go env GOVERSION)" = "go1.27.3"',
    });

    const goMod = readTrackedText("scripts/docs-i18n/go.mod");
    expect(goMod).toMatch(/^go 1\.26\.0$/mu);
    expect(goMod).toMatch(/^toolchain go1\.27\.3$/mu);

    const tooling = {
      configs: ["test/vitest/vitest.tooling.config.ts"],
      shard_name: "core-tooling-1",
    };
    const goTest = "test/scripts/docs-i18n.test.ts";
    const otherTest = "test/scripts/ci-git-owner.test.ts";
    const selections = [
      { includePatterns: [goTest] },
      { includePatterns: [otherTest] },
      { includePatterns: ["test/scripts/docs-*.test.ts"] },
      { targets: [goTest] },
      { targets: [otherTest] },
      {},
      { groups: [{ ...tooling, includePatterns: [otherTest] }] },
      {
        groups: [
          { ...tooling, includePatterns: [otherTest] },
          { ...tooling, includePatterns: [goTest] },
        ],
      },
      { groups: [{ ...tooling, configs: ["test/vitest/legacy-tooling.config.ts"] }] },
      { groups: [{ ...tooling, configs: ["test/vitest/vitest.tooling-isolated.config.ts"] }] },
      { groups: [{ ...tooling, configs: ["test/vitest/vitest.tooling-docker.config.ts"] }] },
      {
        groups: [
          {
            ...tooling,
            configs: [
              "test/vitest/vitest.tooling-docker.config.ts",
              "test/vitest/vitest.tooling-isolated.config.ts",
            ],
          },
        ],
      },
      {
        groups: [
          {
            ...tooling,
            configs: [...tooling.configs, "test/vitest/vitest.tooling-isolated.config.ts"],
          },
        ],
      },
      {
        groups: [
          {
            ...tooling,
            configs: [
              "test/vitest/vitest.tooling-isolated.config.ts",
              "test/vitest/legacy-tooling.config.ts",
            ],
          },
        ],
      },
      { groups: [{ ...tooling, configs: undefined }] },
      {
        groups: [
          {
            ...tooling,
            configs: ["test/vitest/vitest.tooling-isolated.config.ts"],
            includePatterns: [goTest],
          },
        ],
      },
    ];
    const result = runBundledManifest({
      nodeTestShards: selections.map((selection, index) =>
        Object.assign(
          {
            checkName: `tooling-${index}`,
            configs: tooling.configs,
            requiresDist: false,
            runner: "ubuntu-24.04",
            shardName: "groups" in selection ? "compact-small-1" : "core-tooling-1",
          },
          selection,
        ),
      ),
    });
    const matrix = readJsonOutput(result.outputs, "checks_node_core_nondist_matrix") as {
      include: { requires_go: boolean }[];
    };
    expect(matrix.include.map((row) => row.requires_go)).toEqual([
      true,
      false,
      true,
      true,
      false,
      true,
      false,
      true,
      true,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
    ]);
  });

  it("captures all iOS families in one native job and retains phase and resource diagnostics", () => {
    const capture = readCiWorkflow().jobs["ios-screenshot-capture"];
    expect(capture.strategy).toBeUndefined();
    const step = capture.steps.find(
      (candidate: WorkflowStep) => candidate.id === "device_screenshots",
    );
    expect(step.run.trim()).toBe(
      'node scripts/ios-resource-timeline.mjs --output "$RUNNER_TEMP/ios-resource-timeline.jsonl" -- \\\n  pnpm ios:screenshots',
    );
    expect(step.env).toEqual({ OPENCLAW_SNAPSHOT_DIAGNOSTICS: "1" });
    const diagnostics = requiredWorkflowStep(
      capture.steps,
      "Upload iOS screenshot timing diagnostics",
    );
    expect(diagnostics.if).toBe("always()");
    expect(diagnostics.with.path.trim().split("\n")).toEqual([
      "apps/ios/build/SnapshotLogs/*.log",
      "apps/ios/build/screenshot-diagnostics.json",
      "${{ runner.temp }}/ios-resource-timeline.jsonl",
    ]);
  });

  it("reduces iOS screenshots only after the combined capture succeeded", () => {
    const reducer = readCiWorkflow().jobs["ios-screenshot-evidence"];
    expect(reducer.needs).toContain("ios-screenshot-capture");
    expect(reducer.if).not.toMatch(/\b(?:always|cancelled|failure|success)\(\)/u);
  });

  it.skipIf(process.platform === "win32").each<{
    label: string;
    context: Partial<Parameters<typeof evaluateWorkflowExpression>[1]>;
    expected: Record<string, boolean>;
  }>([
    {
      label: "same-repo Blacksmith PR with screenshot inputs",
      context: { eventName: "pull_request" },
      expected: {
        "checks-node-compat": false,
        "ios-build": true,
        "ios-screenshot-capture": true,
      },
    },
    {
      label: "targeted core test PR",
      context: {
        eventName: "pull_request",
        runnerProfile: "hybrid",
        preflightOutputs: { changed_core_test_paths_json: '["src/commands/doctor.test.ts"]' },
      },
      expected: {
        "check-shard": true,
        "check-additional-shard": true,
        "check-lint-hosted-core-shard": true,
        "check-lint-hosted-extension-shard": true,
        "check-test-types-hosted-core-shard": true,
      },
    },
    {
      label: "compatibility target",
      context: { preflightOutputs: { compatibility_target: "true" } },
      expected: {
        "checks-ui": true,
        "checks-ui-e2e": false,
        "checks-ui-e2e-real-gateway": false,
        "ios-screenshot-capture": false,
      },
    },
    {
      label: "UI performance without runtime artifact changes",
      context: {
        preflightOutputs: { run_control_ui_performance: "true", run_build_artifacts: "false" },
      },
      expected: { "control-ui-performance": true },
    },
    {
      label: "unrelated runtime build skips UI performance",
      context: {
        preflightOutputs: { run_control_ui_performance: "false", run_build_artifacts: "true" },
      },
      expected: { "control-ui-performance": false },
    },
    {
      label: "Android capture on relevant PR",
      context: { eventName: "pull_request", preflightOutputs: { run_android_screenshots: "true" } },
      expected: { "android-screenshots": true },
    },
    {
      label: "Android capture excludes compatibility targets",
      context: {
        preflightOutputs: { compatibility_target: "true", run_android_screenshots: "true" },
      },
      expected: { "android-screenshots": false },
    },
    {
      label: "release gate retains changed-input screenshots",
      context: { releaseGate: true },
      expected: { "ios-build": true, "ios-screenshot-capture": true },
    },
  ])("ci-gate preserves eligibility: $label", ({ context, expected }) => {
    const jobResults = renderCiGateEnvironment(context);
    const selections = Object.fromEntries(
      jobResults
        .trim()
        .split("\n")
        .map((row) => {
          const [job, , selected] = row.split(/[=|]/u);
          return [expectDefined(job, row), expectDefined(selected, row)];
        }),
    );
    for (const [job, selected] of Object.entries(expected)) {
      expect(selections[job], job).toBe(String(selected));
    }
    expect(selections["ios-screenshot-evidence"]).toBe(selections["ios-screenshot-capture"]);
    const results = Object.fromEntries(
      Object.entries(selections).map(([job, selected]) => [
        job,
        selected === "true" ? "success" : "skipped",
      ]),
    );
    const outcome = runCiGateFixture(renderCiGateEnvironment(context, results));
    expect(outcome.status, `${outcome.stdout}\n${outcome.stderr}`).toBe(0);
    if (expected["android-screenshots"]) {
      for (const terminal of ["failure", "cancelled", "skipped"]) {
        const failedCapture = runCiGateFixture(
          renderCiGateEnvironment(context, { ...results, "android-screenshots": terminal }),
        );
        expect(failedCapture.status, failedCapture.stdout).toBe(1);
      }
    }
    if (expected["ios-build"]) {
      for (const terminal of ["failure", "cancelled", "skipped"]) {
        const missingSmoke = runCiGateFixture(
          renderCiGateEnvironment(context, { ...results, "ios-build": terminal }),
        );
        expect(missingSmoke.status, missingSmoke.stdout).toBe(1);
      }
    }
    if (context.preflightOutputs?.changed_core_test_paths_json) {
      for (const owner of ["check-shard", "check-test-types-hosted-core-shard"]) {
        for (const terminal of ["failure", "skipped"]) {
          const missingOwner = runCiGateFixture(
            renderCiGateEnvironment(context, { ...results, [owner]: terminal }),
          );
          expect(missingOwner.status, `${owner}: ${terminal}`).not.toBe(0);
        }
      }
    }
  });

  it.skipIf(process.platform === "win32").each(["full", "npm-stable", "npm-beta"])(
    "excludes candidate-source mobile builds from %s Gateway release dispatch",
    (scope) => {
      const workflow = readWorkflow(".github/workflows/full-release-validation.yml");
      const step = requiredWorkflowStep(workflow.jobs.normal_ci.steps, "Dispatch CI");
      const branch = step.run.split('case "$CHILD_WORKFLOW_KIND" in')[1].split(";;")[0];
      const result = runWorkflowCommand(
        "/bin/bash",
        ["-eu", "-c", 'dispatch_child() { printf "%s\\n" "$@"; }; case ci in' + branch + ";; esac"],
        {
          env: {
            TARGET_REF: "release/2026.9.1",
            TARGET_SHA: "a".repeat(40),
            CI_RELEASE_SCOPE: scope,
            GITHUB_RUN_ID: "1",
            GITHUB_RUN_ATTEMPT: "1",
            GITHUB_STEP_SUMMARY: "/dev/null",
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("include_mobile=");
      expect(result.stdout).toContain("dispatch_id=full-release-validation-1-1-ci");
      expect(result.stdout).not.toContain("include_android=");
      expect(result.stdout).toContain("release_scope=" + scope);
    },
  );
});
