import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect } from "vitest";
import {
  detectChangedScope,
  detectNodeFastScope,
  shouldRunNativeI18n,
  writeGitHubOutput,
} from "../../scripts/ci-changed-scope.mjs";
import { resolveShardPlans } from "../../scripts/ci-run-node-test-shard.mts";
import { decodeNodeTestGroups } from "../../scripts/lib/ci-node-test-groups-codec.mts";
import { createNodeTestShardBundles } from "../../scripts/lib/ci-node-test-plan.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runCiManifestFixture as runManifestFixture } from "./ci-workflow-manifest.test-support.js";
import {
  evaluateWorkflow,
  evaluateWorkflowCondition,
  evaluateWorkflowExpression,
  quoteShell,
  readCiWorkflow,
  readWorkflow,
  readWorkflowOutputs,
  requiredWorkflowStep,
  runGit,
  runWorkflowCommand,
  runWorkflowShellScript,
  testNodeExecPath,
  type WorkflowStep,
  writeExecutable,
} from "./ci-workflow.test-support.js";

export function createCiWorkflowPlanningFixtures(
  afterEach: Parameters<typeof useAutoCleanupTempDirTracker>[0],
  afterAll: Parameters<typeof useAutoCleanupTempDirTracker>[0],
) {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  const compilerTempDir = useAutoCleanupTempDirTracker(afterAll).make(
    "openclaw-ci-manifest-compiler-",
  );

  const runCiManifestFixture = (options: Parameters<typeof runManifestFixture>[0]) =>
    runManifestFixture(options, compilerTempDir);

  function runBundledManifest(
    options: Omit<Parameters<typeof runManifestFixture>[0], "bundledPlanner"> = {},
  ) {
    const result = runCiManifestFixture({ bundledPlanner: true, ...options });
    expect(result.status, result.output).toBe(0);
    return result;
  }

  function planningContext<
    Event extends Parameters<typeof evaluateWorkflowExpression>[1]["eventName"],
  >(eventName: Event, preflightOutputs?: Record<string, string>) {
    return {
      eventName,
      repository: "openclaw/openclaw",
      runAttempt: 1,
      ...(preflightOutputs && { preflightOutputs }),
    };
  }

  const volumeFullPlan = (
    changedPaths: string[],
    runnerBackend?: "blacksmith",
    includePrExemptRuntimeTests = false,
  ) =>
    createNodeTestShardBundles({
      changedPaths,
      includeReleaseOnlyRuntimeTests: false,
      includePrExemptRuntimeTests,
      includeReleaseOnlyPluginShards: false,
      includeReleaseOnlyToolingShards: false,
      includeProofTests: false,
      compactMode: "pull-request",
      runnerBackend,
    });

  function readJsonOutput(outputs: Record<string, string>, key: string) {
    return JSON.parse(expectDefined(outputs[key], key));
  }

  function installCollectChecks(root: string) {
    mkdirSync(path.join(root, ".ci-harness/scripts"), { recursive: true });
    copyFileSync(
      "scripts/ci-check-shard.sh",
      path.join(root, ".ci-harness/scripts/ci-check-shard.sh"),
    );
    copyFileSync(
      "scripts/ci-collect-checks.sh",
      path.join(root, ".ci-harness/scripts/ci-collect-checks.sh"),
    );
  }

  function successfulNativeSetup() {
    return Object.fromEntries(
      [
        "select-xcode",
        "node-env",
        "macos-swift-tools",
        "macos-native-assets",
        "swift-test-build",
        "native-test-cli",
        "macos-node-assets",
        "macos-node-tooling",
        "ios-swift-tools",
        "watch-rust-toolchain",
        "ios-configure",
        "ios-simulator",
        "ios-app-build",
        "ios-simulator-boot",
      ].map((id) => [id, { outputs: {}, outcome: "success" as const }]),
    );
  }

  function resolveSelectedUiIncludes(encoded: string): string[][] {
    const decoded = decodeNodeTestGroups(encoded);
    if (decoded.length === 0) {
      return [];
    }
    const plans = resolveShardPlans({ OPENCLAW_NODE_TEST_GROUPS_GZIP_BASE64: encoded });
    expect(plans).toHaveLength(decoded.length);
    return plans.map((entry) => {
      if (entry.kind !== "group" || !entry.plan.includePatterns) {
        throw new Error("Selected UI plans require an explicit group file filter");
      }
      return entry.plan.includePatterns;
    });
  }

  function runCiGateFixture(jobResults: string, env: Record<string, string> = {}) {
    const gateStep = requiredWorkflowStep(
      readCiWorkflow().jobs["ci-gate"].steps,
      "Verify selected CI lanes",
    );
    return runWorkflowCommand("bash", ["-c", gateStep.run], {
      env: {
        ...process.env,
        JOB_RESULTS: jobResults,
        ...env,
      },
    });
  }

  function renderCiGateEnvironment(
    context: Partial<Parameters<typeof evaluateWorkflowExpression>[1]> = {},
    results: Record<string, string> = {},
  ) {
    const workflow = readCiWorkflow();
    const step = requiredWorkflowStep(workflow.jobs["ci-gate"].steps, "Verify selected CI lanes");
    const preflightOutputs = {
      ...Object.fromEntries(
        Object.keys(workflow.jobs.preflight.outputs)
          .filter((key) => key.startsWith("run_"))
          .map((key) => [key, "true"]),
      ),
      run_check_plan: "false",
      reuse_browser_extension_build: "false",
      reuse_control_ui_i18n_setup: "false",
      shared_sdk_declarations: "false",
      share_docker_package: "false",
      compatibility_target: "false",
      release_scope: "full",
      ...context.preflightOutputs,
    };
    const jobResults: string = step.env.JOB_RESULTS;
    return jobResults.replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) => {
      const rendered = expression.replace(/\bneeds\.([\w-]+)\.result\b/gu, (_, job: string) =>
        JSON.stringify(results[job] ?? "success"),
      );
      return String(
        evaluateWorkflow(rendered, {
          eventName: "workflow_dispatch",
          failureReportResult: results["pr-failure-report"] ?? "success",
          jobResults: results,
          ...context,
          additionalNeeds: {
            "build-artifacts": {
              result: "success",
              outputs: { control_ui_i18n_result: "success" },
            },
            ...context.additionalNeeds,
          },
          preflightOutputs,
        }) ?? "",
      );
    });
  }

  function evaluateSdkCachePublication(
    writer: WorkflowStep,
    context: Parameters<typeof evaluateWorkflowExpression>[1],
  ) {
    const sdkAction = readWorkflow(".github/actions/sdk-declarations/action.yml");
    const packMain = sdkAction.runs.steps.find((step: WorkflowStep) => step.id === "main-pack");
    const inputs = Object.fromEntries(
      Object.entries(expectDefined(writer.with, "SDK publication inputs")).map(([key, value]) => [
        key,
        typeof value === "string" && value.startsWith("${{")
          ? String(evaluateWorkflowExpression(value, context))
          : String(value),
      ]),
    );
    const policy = packMain.if.replace(/inputs\.([a-z][a-z-]*)/gu, (_: string, name: string) =>
      JSON.stringify(inputs[name] ?? ""),
    );
    return (
      evaluateWorkflowCondition(expectDefined(writer.if, "SDK writer condition"), context) &&
      evaluateWorkflowExpression(`\${{ ${policy} }}`, {
        ...context,
        steps: {
          ...context.steps,
          identity: {
            outputs: {
              enabled: context.steps?.["extension-boundary-inputs"]?.outputs?.enabled ?? "true",
            },
          },
        },
      })
    );
  }

  function runPreflightNodeInvocation(
    script: string,
    options: {
      checkoutRevision: string;
      eventName: "pull_request" | "push" | "workflow_dispatch";
      workflowRevision: string;
    },
  ) {
    const root = tempDirs.make("openclaw-preflight-runtime-");
    const binDir = path.join(root, "bin");
    const argsPath = path.join(root, "node-args");
    mkdirSync(binDir, { recursive: true });
    const nodePath = path.join(binDir, "node");
    writeFileSync(
      nodePath,
      '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$OPENCLAW_NODE_ARGS"\ncat >/dev/null\n',
    );
    chmodSync(nodePath, 0o755);
    const result = runWorkflowCommand("bash", ["-c", script], {
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: options.eventName,
        OPENCLAW_CI_CHECKOUT_REVISION: options.checkoutRevision,
        OPENCLAW_CI_WORKFLOW_REVISION: options.workflowRevision,
        OPENCLAW_NODE_ARGS: argsPath,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    return readFileSync(argsPath, "utf8").trim().split("\n");
  }

  function runCiChangedScopeFixture(
    changedPaths: string[],
    workflowEventName = "",
    addedOrModified = changedPaths,
  ): Record<string, string> {
    const outputPath = path.join(tempDirs.make("openclaw-ci-scope-"), "scope.out");
    writeGitHubOutput(
      detectChangedScope(changedPaths, workflowEventName),
      outputPath,
      detectNodeFastScope(changedPaths),
      shouldRunNativeI18n(changedPaths),
      { paths: changedPaths, addedOrModified: new Set(addedOrModified) },
      workflowEventName,
    );
    return Object.fromEntries(
      readFileSync(outputPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const separator = line.indexOf("=");
          return [line.slice(0, separator), line.slice(separator + 1)];
        }),
    );
  }

  const readFullCheckOutputs = (() => {
    const outputs = new Map<boolean, Record<string, string>>();
    return (frozenTarget = true) => {
      if (!outputs.has(frozenTarget)) {
        const manifest = runBundledManifest({
          eventName: frozenTarget ? "workflow_dispatch" : "push",
          historicalCompatibility: frozenTarget,
          changedPaths: [],
          scopeEnv: {
            OPENCLAW_CI_CHECKOUT_REVISION: "a".repeat(40),
            OPENCLAW_CI_WORKFLOW_REVISION: "b".repeat(40),
          },
        });
        outputs.set(frozenTarget, manifest.outputs);
      }
      return { ...expectDefined(outputs.get(frozenTarget), "full check outputs") };
    };
  })();

  function readFrozenAdditionalCheckRows(): Array<{
    check_name: string;
    group: string;
    runner: string;
  }> {
    return readJsonOutput(readFullCheckOutputs(), "check_additional_matrix").include;
  }

  function runRunnerProfileFixture(options: {
    authorAssociation?: string;
    configuredProfile?: string;
    author?: string;
    starter?: string;
    eventName: "pull_request" | "pull_request_target" | "push" | "schedule" | "workflow_dispatch";
    headRepository?: string;
    repository?: string;
    runAttempt?: number;
    requestedProfile?: "default" | "hybrid" | "runson" | "boat";
    ciShape?: "default" | "main";
    qualificationDispatch?: boolean;
    boatLimits?: unknown;
    forceColor?: string;
    targetSupportsRunson?: boolean;
    targetSupportsContract: boolean;
  }) {
    const root = mkdtempSync(path.join(tmpdir(), "openclaw-ci-runner-profile-"));
    try {
      const workflowPath = path.join(root, ".github", "workflows", "ci.yml");
      mkdirSync(path.dirname(workflowPath), { recursive: true });
      writeFileSync(
        workflowPath,
        [
          options.targetSupportsContract ? "hosted-runner-profile-contract-v1" : "name: legacy",
          ...(options.targetSupportsRunson ? ["runson-runner-profile-contract-v1"] : []),
        ].join("\n"),
        "utf8",
      );
      const harnessScripts = path.join(root, ".ci-harness", "scripts");
      mkdirSync(harnessScripts, { recursive: true });
      copyFileSync(
        "scripts/ci-resolve-runner-profile.sh",
        path.join(harnessScripts, "ci-resolve-runner-profile.sh"),
      );
      if (options.boatLimits !== undefined) {
        const lib = path.join(harnessScripts, "lib");
        mkdirSync(lib);
        for (const file of ["ci-node-test-capacity.mts", "vitest-shard-metadata.mts"]) {
          copyFileSync(path.join("scripts/lib", file), path.join(lib, file));
        }
      }
      const outputPath = path.join(root, "profile.out");
      writeFileSync(outputPath, "", "utf8");
      const step = requiredWorkflowStep(
        readCiWorkflow().jobs.preflight.steps,
        "Resolve logical runner profile",
      );
      const result = runWorkflowShellScript(expectDefined(step.run, "runner profile script"), {
        cwd: root,
        env: {
          ...process.env,
          AUTHOR_ASSOCIATION: options.authorAssociation ?? "",
          CONFIGURED_RUNNER_PROFILE: options.configuredProfile ?? "",
          GITHUB_EVENT_NAME: options.eventName,
          GITHUB_ACTOR: options.starter ?? "vincentkoc",
          GITHUB_TRIGGERING_ACTOR: options.starter ?? "vincentkoc",
          SOURCE_AUTHOR: options.author ?? "vincentkoc",
          RUNNER_TEMP: root,
          GITHUB_OUTPUT: outputPath,
          GITHUB_REPOSITORY: options.repository ?? "openclaw/openclaw",
          HEAD_REPOSITORY: options.headRepository ?? options.repository ?? "openclaw/openclaw",
          GITHUB_RUN_ATTEMPT: String(options.runAttempt ?? 1),
          REQUESTED_RUNNER_PROFILE: options.requestedProfile ?? "default",
          QUALIFICATION_DISPATCH: String(options.qualificationDispatch ?? false),
          CI_SHAPE: options.ciShape ?? "default",
          BOAT_API_KEY: options.boatLimits === undefined ? "" : "fixture-key",
          BOAT_ORG: options.boatLimits === undefined ? "" : "fixture-org",
          ...(options.boatLimits === undefined
            ? {}
            : {
                FORCE_COLOR: "0",
                NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(
                  `globalThis.fetch = async () => ({ ok: true, json: async () => (${JSON.stringify(options.boatLimits)}) });`,
                )}`,
              }),
          ...(options.forceColor === undefined ? {} : { FORCE_COLOR: options.forceColor }),
        },
      });
      const outputs = Object.fromEntries(
        readFileSync(outputPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const separator = line.indexOf("=");
            return [line.slice(0, separator), line.slice(separator + 1)];
          }),
      );
      return { output: `${result.stdout}${result.stderr}`, outputs, status: result.status };
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }

  function runCandidateTrustClassification(options: {
    checkoutRevision: string;
    defaultRevision?: string;
    eventName: "pull_request" | "push" | "schedule" | "workflow_dispatch";
    ref?: string;
    releaseGate?: boolean;
    targetContextTarget?: boolean;
    targetRef?: string;
    workflowRevision?: string;
  }) {
    const root = tempDirs.make("openclaw-ci-candidate-trust-");
    const outputPath = path.join(root, "github-output");
    const binPath = path.join(root, "bin");
    const defaultRevision = options.defaultRevision ?? "b".repeat(40);
    mkdirSync(binPath);
    writeFileSync(outputPath, "", "utf8");
    for (const command of ["git", "gh"]) {
      writeExecutable(path.join(binPath, command), [
        "#!/bin/sh",
        "echo 'Cache trust must consume the resolved default SHA without another lookup' >&2",
        "exit 128",
      ]);
    }
    const step = requiredWorkflowStep(
      readCiWorkflow().jobs.preflight.steps,
      "Classify candidate cache trust",
    );
    const script = expectDefined(step.run, "candidate cache trust script");
    const run = runWorkflowCommand("bash", ["-c", script], {
      env: {
        ...process.env,
        CHECKOUT_REVISION: options.checkoutRevision,
        DEFAULT_SHA: defaultRevision,
        GITHUB_EVENT_NAME: options.eventName,
        GITHUB_OUTPUT: outputPath,
        GITHUB_REF: options.ref ?? "",
        HISTORICAL_TARGET: "false",
        RUNNER_TEMP: root,
        PATH: `${binPath}:${process.env.PATH ?? ""}`,
        RELEASE_CANDIDATE_TARGET: "false",
        RELEASE_GATE: String(options.releaseGate ?? false),
        TARGET_CONTEXT_TARGET: String(options.targetContextTarget ?? false),
        TARGET_REF: options.targetRef ?? "",
        WORKFLOW_REVISION: options.workflowRevision ?? "a".repeat(40),
      },
    });
    return {
      output: `${run.stdout}${run.stderr}`,
      outputs: readWorkflowOutputs(outputPath),
      status: run.status,
    };
  }

  function runDiffBaseFixture(options: {
    commitCount: 1 | 2 | 3;
    eventBaseSha: string;
    defaultBranch?: string;
    manual?: boolean;
    scheduled?: boolean;
    apiError?: "ref" | "comparison";
  }) {
    const root = tempDirs.make("openclaw-ci-diff-base-");
    runGit(root, ["init", "-q", "-b", "main"]);
    runGit(root, ["config", "commit.gpgsign", "false"]);
    runGit(root, ["config", "user.email", "ci-fixture@example.com"]);
    runGit(root, ["config", "user.name", "CI Fixture"]);
    for (let index = 1; index <= options.commitCount; index += 1) {
      writeFileSync(path.join(root, "fixture.txt"), `commit ${index}\n`, "utf8");
      runGit(root, ["add", "fixture.txt"]);
      runGit(root, ["commit", "-q", "-m", `fixture ${index}`]);
    }

    const headSha = runGit(root, ["rev-parse", "HEAD"]);
    const parentSha =
      options.commitCount > 1 ? runGit(root, ["rev-parse", "--verify", "HEAD^1"]) : null;
    const eventBaseSha = options.eventBaseSha === "parent" ? parentSha! : options.eventBaseSha;
    const outputPath = path.join(root, "github-output");
    writeFileSync(outputPath, "", "utf8");
    const diffBaseStep = requiredWorkflowStep(
      readCiWorkflow().jobs.preflight.steps,
      "Resolve exact diff base",
    );
    const defaultBranch = options.defaultBranch ?? "main";
    const fixtureEnv: NodeJS.ProcessEnv = {};
    if (options.manual) {
      const bin = path.join(root, "bin");
      mkdirSync(bin);
      writeFileSync(
        path.join(root, "ci-git-owner.py"),
        readFileSync(".github/actions/git-owner/owner.py"),
      );
      writeExecutable(path.join(bin, "git"), [
        "#!/bin/sh",
        'if [ "$1" = -C ]; then shift 2; fi',
        `[ "$*" = 'rev-parse HEAD' ] || { echo 'Anonymous Git transport is unavailable' >&2; exit 128; }`,
        `printf '%s\\n' '${headSha}'`,
      ]);
      writeExecutable(path.join(bin, "gh"), [
        "#!/bin/sh",
        '[ "$GH_TOKEN" = test-token ] || exit 4',
        '[ "$1" = api ] || exit 64',
        "shift",
        'if [ "$1" = --method ]; then [ "$2" = GET ] || exit 64; shift 2; fi',
        'case "$*" in',
        `  'repos/openclaw/openclaw/commits/${encodeURIComponent(`refs/heads/${defaultBranch}`)} --jq .sha') kind=ref ;;`,
        `  'repos/openclaw/openclaw/compare/${parentSha}...${headSha} --jq .merge_base_commit.sha') kind=comparison ;;`,
        "  *) exit 64 ;;",
        "esac",
        `printf '%s\\n' '${parentSha}'`,
        'if [ "$MOCK_API_ERROR" = "$kind" ]; then echo "gh: Service Unavailable (HTTP 503)" >&2; exit 1; fi',
      ]);
      fixtureEnv.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
      fixtureEnv.GH_TOKEN = evaluateWorkflow(diffBaseStep.env.GH_TOKEN, {
        eventName: "workflow_dispatch",
        workflowToken: "test-token",
      });
      fixtureEnv.RUNNER_TEMP = root;
      fixtureEnv.MOCK_API_ERROR = options.apiError ?? "";
    }
    const run = runWorkflowShellScript(diffBaseStep.run, {
      cwd: root,
      env: {
        ...process.env,
        DEFAULT_BRANCH: defaultBranch,
        EVENT_BASE_SHA: eventBaseSha,
        GITHUB_EVENT_NAME: options.scheduled
          ? "schedule"
          : options.manual
            ? "workflow_dispatch"
            : "push",
        GITHUB_OUTPUT: outputPath,
        GITHUB_REPOSITORY: "openclaw/openclaw",
        PULL_REQUEST_NUMBER: "",
        RELEASE_GATE: "false",
        ...fixtureEnv,
      },
    });
    const rawOutputs = readFileSync(outputPath, "utf8").trim();
    const outputs: Record<string, string> =
      rawOutputs === ""
        ? {}
        : Object.fromEntries(
            rawOutputs.split("\n").map((line) => {
              const separator = line.indexOf("=");
              return [line.slice(0, separator), line.slice(separator + 1)];
            }),
          );
    const emittedBaseIsCommit =
      typeof outputs.sha === "string" &&
      runWorkflowCommand("git", ["cat-file", "-e", `${outputs.sha}^{commit}`], { cwd: root })
        .status === 0;
    return {
      emittedBaseIsCommit,
      eventBaseSha,
      headSha,
      output: `${run.stdout}${run.stderr}`,
      outputs,
      parentSha,
      status: run.status,
    };
  }

  function runCheckShardFixture(options: {
    frozenTarget: boolean;
    scripts: string[];
    reportCommand?: string;
    task?:
      | "guards"
      | "guards-architecture"
      | "npm-lock"
      | "prod-types"
      | "test-types"
      | "dependencies";
    releaseToolingEntry?: boolean;
    earlyGuards?: boolean;
    splitPrGuards?: boolean;
    madgeImportCycles?: boolean;
    kyselyGuardrails?: boolean;
    failPackageScript?: string;
    checkoutBase?: string;
    types?: {
      compose?: boolean;
      profile?: "blacksmith" | "github" | "hybrid";
      eventName?: "pull_request" | "push" | "workflow_dispatch" | "schedule";
      stripeSupport?: boolean;
      rootStripeSupport?: boolean;
      hostedContract?: boolean;
      failStripe?: string;
      failPackageScript?: string;
      changedPathsJson?: string;
      narrowPathsJson?: string;
      preflightOutputs?: Record<string, string>;
      checkPlanOutputs?: Record<string, string>;
      matrix?: Record<string, unknown>;
      boundary?: boolean;
    };
  }): {
    calls: string[];
    output: string;
    status: number | null;
    typeCalls: { row: string; command: string; localCheck: string | null }[];
    rows: { name: string; status: number | null }[];
  } {
    const root = tempDirs.make("openclaw-ci-guards-");
    const fakeBin = path.join(root, "bin");
    const callsPath = path.join(root, "pnpm-calls.txt");
    const typeCallsPath = path.join(root, "type-calls.txt");
    const typeCheck = options.task === "test-types" || options.task === "prod-types";
    const additionalCheck = options.earlyGuards || options.task === "dependencies";
    mkdirSync(fakeBin);
    installCollectChecks(root);
    if (typeCheck) {
      mkdirSync(path.join(root, "scripts"));
      copyFileSync(
        new URL("../../scripts/ci-static-step.sh", import.meta.url),
        path.join(root, ".ci-harness/scripts/ci-static-step.sh"),
      );
      copyFileSync(
        new URL("../../scripts/ci-additional-checks.sh", import.meta.url),
        path.join(root, ".ci-harness/scripts/ci-additional-checks.sh"),
      );
      writeFileSync(
        path.join(root, "scripts/run-tsgo-core-test-shards.mts"),
        options.types?.stripeSupport === false
          ? "// legacy runner\n"
          : `// --stripe${options.types?.rootStripeSupport ? " --root-stripe" : ""}\n`,
      );
      writeExecutable(path.join(fakeBin, "node"), [
        "#!/bin/sh",
        'if [ "${1-}" != scripts/run-tsgo-core-test-shards.mjs ]; then',
        `  exec ${quoteShell(testNodeExecPath)} "$@"`,
        "fi",
        "shift",
        'printf "%s\\t%s\\tnode %s\\n" "$TYPE_ROW" "${OPENCLAW_LOCAL_CHECK-<unset>}" "$*" >> "$TYPE_CALLS"',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = --stripe ]; then',
        "    shift",
        '    [ "${1-}" != "${FAIL_TYPE_STRIPE-}" ] || exit 17',
        "    break",
        "  fi",
        "  shift",
        "done",
        "exit 0",
      ]);
    }
    if (options.types?.boundary) {
      writeFileSync(
        path.join(root, "scripts/run-additional-boundary-checks.mts"),
        readFileSync("scripts/run-additional-boundary-checks.mts"),
      );
      for (const directory of ["scripts/lib", "packages", "node_modules"]) {
        symlinkSync(path.resolve(directory), path.join(root, directory), "dir");
      }
      copyFileSync("scripts/tsx.mjs", path.join(root, "scripts/tsx.mjs"));
      writeFileSync(
        path.join(root, "scripts/check-extension-plugin-sdk-boundary.mts"),
        `
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const imports = process.execArgv.map((arg) => arg.startsWith("file:") ? "./" + path.relative(process.cwd(), fileURLToPath(arg)) : arg);
const command = ["node", ...imports, path.relative(process.cwd(), process.argv[1]), ...process.argv.slice(2)].join(" ");
appendFileSync(process.env.TYPE_CALLS, [process.env.TYPE_ROW, process.env.OPENCLAW_LOCAL_CHECK ?? "<unset>", command].join("\\t") + "\\n");
`,
      );
      writeFileSync(
        path.join(root, "scripts/check-native-state-schema-version.mjs"),
        `
import { appendFileSync } from "node:fs";
appendFileSync(process.env.TYPE_CALLS, [process.env.TYPE_ROW, process.env.OPENCLAW_LOCAL_CHECK ?? "<unset>", "node scripts/check-native-state-schema-version.mjs"].join("\\t") + "\\n");
`,
      );
    }
    const scripts = Object.fromEntries(options.scripts.map((name) => [name, "true"]));
    if (options.reportCommand) {
      scripts["deadcode:report"] = options.reportCommand;
    }
    if (options.types?.compose) {
      scripts["tsgo:test"] = (
        JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }
      ).scripts["tsgo:test"]!;
    }
    writeFileSync(path.join(root, "package.json"), `${JSON.stringify({ scripts })}\n`);
    if (options.releaseToolingEntry) {
      mkdirSync(path.join(root, "config"), { recursive: true });
      mkdirSync(path.join(root, "scripts"), { recursive: true });
      writeFileSync(
        path.join(root, "config/knip.config.ts"),
        "const repositoryScriptEntries = [\n] as const;\n",
      );
      writeFileSync(path.join(root, "scripts/generate-dependency-release-evidence.mts"), "");
    }
    writeExecutable(path.join(fakeBin, "pnpm"), [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'if [ "$*" = "run --silent" ]; then exit 1; fi',
      'if [ "${EXPECT_RELEASE_TOOLING_ENTRY:-false}" = "true" ] &&',
      "  ! grep -Fq '\"scripts/generate-dependency-release-evidence.mts!\"' config/knip.config.ts; then",
      '  echo "release-only helper is missing from Knip entries" >&2',
      "  exit 1",
      "fi",
      'printf "%s\\n" "$*" >> "$PNPM_CALLS"',
      ...(typeCheck
        ? [
            'printf "%s\\t%s\\tpnpm %s\\n" "$TYPE_ROW" "${OPENCLAW_LOCAL_CHECK-<unset>}" "$*" >> "$TYPE_CALLS"',
          ]
        : []),
      'if [ "$*" = "${FAIL_PACKAGE_SCRIPT:-}" ]; then exit 17; fi',
    ]);
    const workflow = readCiWorkflow();
    const checkShardStep = additionalCheck
      ? requiredWorkflowStep(
          workflow.jobs["check-additional-shard"].steps,
          "Run independent checks",
        )
      : requiredWorkflowStep(workflow.jobs["check-shard"].steps, "Run check shard");
    const context: Parameters<typeof evaluateWorkflowExpression>[1] = {
      eventName:
        options.types?.eventName ?? (options.frozenTarget ? "workflow_dispatch" : "pull_request"),
      repository: "openclaw/openclaw",
      runAttempt: 1,
      frozenTarget: options.frozenTarget,
      hostedRunnerProfileContract: options.types?.hostedContract ?? true,
      runnerProfile: options.types?.profile ?? "hybrid",
      additionalNeeds: options.types?.checkPlanOutputs
        ? { "check-plan": { outputs: options.types.checkPlanOutputs, result: "success" } }
        : undefined,
      steps: { "npm-lock-scope": { outputs: { skip: "false" } } },
      preflightOutputs: {
        compatibility_target: String(options.frozenTarget),
        run_format_check: "false",
        run_pr_madge_import_cycles: String(options.madgeImportCycles ?? false),
        run_pr_kysely_guardrails: String(options.kyselyGuardrails ?? false),
        split_pr_guards: String(options.splitPrGuards ?? false),
        changed_core_test_paths_json: options.types?.changedPathsJson ?? "",
        narrow_check_paths_json:
          options.types?.narrowPathsJson ?? (additionalCheck ? '["src/shared/runtime.ts"]' : ""),
        ...(options.types?.compose
          ? {
              core_type_matrix: expectDefined(
                readFullCheckOutputs(options.frozenTarget).core_type_matrix,
                "full core type matrix",
              ),
              pair_core_type_stripes: expectDefined(
                readFullCheckOutputs(options.frozenTarget).pair_core_type_stripes,
                "full core type stripe layout",
              ),
            }
          : {}),
        ...options.types?.preflightOutputs,
      },
    };
    const rows: { name: string; step: WorkflowStep; matrix: Record<string, unknown> }[] = [];
    const coreJob = workflow.jobs["check-test-types-hosted-core-shard"];
    if (options.types?.compose && evaluateWorkflowExpression(coreJob.if, context)) {
      const stripes = evaluateWorkflowExpression(coreJob.strategy.matrix, context).include;
      for (const matrix of stripes) {
        rows.push({
          name: `core-${matrix.stripe}`,
          step: requiredWorkflowStep(coreJob.steps, "Run hosted core test-types stripe"),
          matrix,
        });
      }
    }
    rows.push({
      name: "central",
      step: checkShardStep,
      matrix: {
        task: options.task ?? "guards",
        ...(additionalCheck ? { group: options.task ?? "guards" } : {}),
        ...options.types?.matrix,
      },
    });
    if (options.types?.boundary) {
      rows.push({
        name: "boundary",
        step: requiredWorkflowStep(
          workflow.jobs["check-additional-shard"].steps,
          "Run additional check shard",
        ),
        matrix: { group: "boundaries" },
      });
    }
    const runs = rows.map((row) => {
      const resolveValue = (value: unknown) =>
        typeof value === "string" && value.startsWith("${{")
          ? evaluateWorkflowExpression(value, { ...context, matrix: row.matrix })
          : value;
      const command = typeCheck
        ? row.step.run!.replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) =>
            String(resolveValue(expression)),
          )
        : row.step.run!;
      return Object.assign(
        runWorkflowShellScript(command, {
          cwd: root,
          linuxWorkflow: true,
          env: {
            ...process.env,
            EXPECT_RELEASE_TOOLING_ENTRY: options.releaseToolingEntry ? "true" : "false",
            FROZEN_TARGET: options.frozenTarget ? "true" : "false",
            FORMAT_CHECK: "false",
            GITHUB_EVENT_NAME: context.eventName,
            HISTORICAL_TARGET: options.frozenTarget ? "true" : "false",
            HOSTED_RUNNER_STRIPES: "true",
            CHECKOUT_BASE_SHA: options.checkoutBase ?? "",
            SKIP_NPM_LOCK: "false",
            PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
            PNPM_CALLS: callsPath,
            TASK: options.task ?? "guards",
            RUN_PR_MADGE_IMPORT_CYCLES: String(
              resolveValue(row.step.env?.RUN_PR_MADGE_IMPORT_CYCLES) ?? "",
            ),
            RUN_PR_KYSELY_GUARDRAILS: String(
              resolveValue(row.step.env?.RUN_PR_KYSELY_GUARDRAILS) ?? "",
            ),
            SPLIT_PR_GUARDS: String(resolveValue(row.step.env?.SPLIT_PR_GUARDS) ?? ""),
            ...(typeCheck || additionalCheck
              ? {
                  OPENCLAW_LOCAL_CHECK: undefined,
                  TYPE_ROW: row.name,
                  TYPE_CALLS: typeCallsPath,
                  FAIL_TYPE_STRIPE: options.types?.failStripe,
                  FAIL_PACKAGE_SCRIPT: options.types?.failPackageScript,
                  ...Object.fromEntries(
                    Object.entries(row.step.env ?? {}).map(([key, value]) => [
                      key,
                      String(resolveValue(value) ?? ""),
                    ]),
                  ),
                }
              : {}),
            FAIL_PACKAGE_SCRIPT: options.failPackageScript ?? options.types?.failPackageScript,
          },
        }),
        { name: row.name },
      );
    });
    const failed = runs.find((run) => run.status !== 0);
    return {
      calls: existsSync(callsPath)
        ? readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean)
        : [],
      output: runs.map((run) => `${run.stdout}${run.stderr}`).join("\n"),
      status: failed ? failed.status : 0,
      typeCalls: existsSync(typeCallsPath)
        ? readFileSync(typeCallsPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => {
              const [row, localCheck, command] = line.split("\t");
              return {
                row: row!,
                command: command!,
                localCheck: localCheck === "<unset>" ? null : localCheck!,
              };
            })
        : [],
      rows: runs.map(({ name, status }) => ({ name, status })),
    };
  }

  function runControlUiI18nSourceFixture(options: {
    compatibilityTarget: boolean;
    hasVerifyScript: boolean;
  }): { calls: string[]; output: string; summary: string; status: number | null } {
    const root = mkdtempSync(path.join(tmpdir(), "openclaw-ci-control-ui-i18n-"));
    try {
      const fakeBin = path.join(root, "bin");
      const callsPath = path.join(root, "pnpm-calls.txt");
      const summaryPath = path.join(root, "summary.md");
      mkdirSync(fakeBin);
      writeFileSync(
        path.join(root, "package.json"),
        `${JSON.stringify({
          scripts: options.hasVerifyScript ? { "ui:i18n:verify": "true" } : {},
        })}\n`,
      );
      writeExecutable(path.join(fakeBin, "pnpm"), [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'printf "%s\\n" "$*" >> "$PNPM_CALLS"',
      ]);
      const sourceStep = requiredWorkflowStep(
        readCiWorkflow().jobs["control-ui-i18n"].steps,
        "Verify Control UI i18n source",
      );
      const run = runWorkflowCommand("bash", ["-c", sourceStep.run], {
        cwd: root,
        env: {
          ...process.env,
          COMPATIBILITY_TARGET: options.compatibilityTarget ? "true" : "false",
          GITHUB_STEP_SUMMARY: summaryPath,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          PNPM_CALLS: callsPath,
        },
      });
      return {
        calls: existsSync(callsPath)
          ? readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean)
          : [],
        output: `${run.stdout}${run.stderr}`,
        status: run.status,
        summary: existsSync(summaryPath) ? readFileSync(summaryPath, "utf8") : "",
      };
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }
  return {
    tempDirs,
    compilerTempDir,
    runCiManifestFixture,
    runBundledManifest,
    planningContext,
    volumeFullPlan,
    readJsonOutput,
    installCollectChecks,
    successfulNativeSetup,
    resolveSelectedUiIncludes,
    runCiGateFixture,
    renderCiGateEnvironment,
    evaluateSdkCachePublication,
    runPreflightNodeInvocation,
    runCiChangedScopeFixture,
    readFullCheckOutputs,
    readFrozenAdditionalCheckRows,
    runRunnerProfileFixture,
    runCandidateTrustClassification,
    runDiffBaseFixture,
    runCheckShardFixture,
    runControlUiI18nSourceFixture,
  };
}
