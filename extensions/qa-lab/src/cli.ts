import type { Command } from "commander";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  collectString,
  invalidQaCliArgument,
  parseQaCliPositiveIntegerOption,
  qaCliAction,
} from "./cli-options.js";
import type {
  QaLabSelfCheckCommandOptions,
  QaProfileCommandOptions,
  QaSuiteCommandOptions,
} from "./cli.runtime.js";
import { listLiveTransportQaCliRegistrations } from "./live-transports/cli.js";
import { registerMantisCli } from "./mantis/cli.js";
import {
  DEFAULT_QA_LIVE_PROVIDER_MODE,
  formatQaProviderModeHelp,
  listQaStandaloneProviderCommands,
} from "./providers/index.js";
import {
  QA_FRONTIER_PARITY_BASELINE_LABEL,
  QA_FRONTIER_PARITY_CANDIDATE_LABEL,
} from "./providers/live-frontier/parity.js";
import type { ReleaseDifferentialOptions } from "./release-differential.runtime.js";
import type { QaProviderModeInput } from "./run-config.js";
import { hasQaScenarioPack } from "./scenario-catalog.js";

type QaScenarioRunCliOptions = {
  repoRoot?: QaSuiteCommandOptions["repoRoot"];
  outputDir?: QaSuiteCommandOptions["outputDir"];
  transport?: QaSuiteCommandOptions["transportId"];
  providerMode?: QaSuiteCommandOptions["providerMode"];
  model?: QaSuiteCommandOptions["primaryModel"];
  altModel?: QaSuiteCommandOptions["alternateModel"];
  concurrency?: QaSuiteCommandOptions["concurrency"];
  allowFailures?: QaSuiteCommandOptions["allowFailures"];
  failFast?: QaSuiteCommandOptions["failFast"];
  dockerCandidate?: QaSuiteCommandOptions["dockerCandidate"];
  fast?: QaSuiteCommandOptions["fastMode"];
  scenario?: QaSuiteCommandOptions["scenarioIds"];
};

type QaRunCliOptions = QaLabSelfCheckCommandOptions &
  QaScenarioRunCliOptions & {
    qaProfile?: QaProfileCommandOptions["profile"];
    surface?: QaProfileCommandOptions["surface"];
    category?: QaProfileCommandOptions["category"];
    evidenceMode?: QaProfileCommandOptions["evidenceMode"];
    excludeTestExecutionEvidence?: boolean;
  };

const MAX_QA_CLI_TCP_PORT = 65_535;

type QaSuiteCliOptions = QaScenarioRunCliOptions & {
  channelDriver?: QaSuiteCommandOptions["channelDriver"];
  channel?: QaSuiteCommandOptions["channel"];
  runner?: QaSuiteCommandOptions["runner"];
  thinking?: QaSuiteCommandOptions["thinking"];
  cliAuthMode?: QaSuiteCommandOptions["cliAuthMode"];
  parityPack?: QaSuiteCommandOptions["parityPack"];
  enablePlugin?: QaSuiteCommandOptions["enabledPluginIds"];
  image?: QaSuiteCommandOptions["image"];
  cpus?: QaSuiteCommandOptions["cpus"];
  memory?: QaSuiteCommandOptions["memory"];
  disk?: QaSuiteCommandOptions["disk"];
  preflight?: QaSuiteCommandOptions["preflight"];
  runtimePair?: QaSuiteCommandOptions["runtimePair"];
  runtimePairLane?: QaSuiteCommandOptions["runtimePairLane"];
  tokenEfficiency?: boolean;
};

const loadQaLabCliRuntime = createLazyRuntimeModule(() => import("./cli.runtime.js"));
const loadQaLabReportRuntime = createLazyRuntimeModule(() => import("./cli-report.runtime.js"));

function tcpPort(flag: string) {
  return (value: string) => {
    const parsed = parseQaCliPositiveIntegerOption(value, flag);
    if (parsed > MAX_QA_CLI_TCP_PORT) {
      throw invalidQaCliArgument(`${flag} must be a TCP port between 1 and 65535.`);
    }
    return parsed;
  };
}

function parseQaEvidenceModeOption(value: string): QaProfileCommandOptions["evidenceMode"] {
  const evidenceMode = value.trim();
  if (evidenceMode === "full" || evidenceMode === "slim") {
    return evidenceMode;
  }
  if (evidenceMode === "compact") {
    return "slim";
  }
  throw invalidQaCliArgument("--evidence-mode must be one of full, slim.");
}

function resolveQaEvidenceModeOptions(opts: QaRunCliOptions) {
  if (opts.excludeTestExecutionEvidence !== true) {
    return opts.evidenceMode;
  }
  if (opts.evidenceMode === "full") {
    throw new Error("--exclude-test-execution-evidence conflicts with --evidence-mode full.");
  }
  return "slim";
}

function validateQaRunMode(opts: QaRunCliOptions, command: Command) {
  const hasQaProfile = Boolean(opts.qaProfile?.trim());
  if (command.getOptionValueSource("qaProfile") === "cli" && !hasQaProfile) {
    throw new Error("--qa-profile must not be empty.");
  }

  if (hasQaProfile) {
    if (command.getOptionValueSource("output") === "cli") {
      throw new Error(
        "qa run --output is only valid for the self-check mode without --qa-profile.",
      );
    }
    return;
  }

  const profileFlags = command.options
    .filter(
      (option) =>
        !["repoRoot", "output", "qaProfile"].includes(option.attributeName()) &&
        command.getOptionValueSource(option.attributeName()) === "cli",
    )
    .map((option) => option.long);
  if (profileFlags.length > 0) {
    throw new Error(
      `qa run ${profileFlags.join(", ")} requires --qa-profile; without --qa-profile, qa run only executes the self-check.`,
    );
  }
}

function validateQaScenarioSelection(opts: QaScenarioRunCliOptions, command: Command) {
  if (command.getOptionValueSource("scenario") === "cli" && opts.scenario?.length === 0) {
    throw new Error("--scenario must name at least one non-empty scenario id.");
  }
}

export function isQaLabCliAvailable(): boolean {
  return hasQaScenarioPack();
}

function assertNoQaSubcommandCollision(qa: Command, commandName: string) {
  if (qa.commands.some((command) => command.name() === commandName)) {
    throw new Error(`QA runner command "${commandName}" conflicts with an existing qa subcommand`);
  }
}

function addQaDockerRuntimeOptions(command: Command, imageDescription: string) {
  return command
    .option("--gateway-port <port>", "Gateway host port", tcpPort("--gateway-port"))
    .option("--qa-lab-port <port>", "QA lab host port", tcpPort("--qa-lab-port"))
    .option("--provider-base-url <url>", "Provider base URL for the QA gateway")
    .option("--image <name>", imageDescription, "openclaw:qa-local-prebaked")
    .option("--use-prebuilt-image", "Use image: instead of build: in docker-compose", false)
    .option(
      "--bind-ui-dist",
      "Bind-mount extensions/qa-lab/web/dist into the qa-lab container for faster UI refresh",
      false,
    );
}

export function registerQaLabCli(program: Command) {
  const qa = program
    .command("qa")
    .description("Run private QA automation flows and launch the QA debugger");
  registerMantisCli(qa);

  const qaRun = qa
    .command("run")
    .description("Run the bundled QA self-check and write a Markdown report")
    .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
    .option("--output <path>", "Report output path")
    .option("--output-dir <path>", "Profile run artifact directory")
    .option("--qa-profile <id>", "Run the QA profile from taxonomy.yaml")
    .option("--surface <id>", "Limit --qa-profile to a taxonomy surface id")
    .option("--category <id>", "Limit --qa-profile to a taxonomy category id")
    .option(
      "--scenario <id>",
      "Limit --qa-profile to a scenario id (repeatable)",
      collectString,
      [],
    )
    .option(
      "--evidence-mode <mode>",
      "Set profile qa-evidence.json mode: full or slim",
      parseQaEvidenceModeOption,
    )
    .option(
      "--exclude-test-execution-evidence",
      "Deprecated alias for --evidence-mode slim",
      false,
    );
  qaRun.options.at(-1)?.hideHelp();
  qaRun
    .option("--transport <id>", "QA transport id", "qa-channel")
    .option("--provider-mode <mode>", formatQaProviderModeHelp())
    .option("--model <ref>", "Primary provider/model ref")
    .option("--alt-model <ref>", "Alternate provider/model ref")
    .option("--concurrency <count>", "Scenario worker concurrency", (value: string) =>
      parseQaCliPositiveIntegerOption(value, "--concurrency"),
    )
    .option(
      "--allow-failures",
      "Write artifacts without setting a failing exit code when scenarios fail",
      false,
    )
    .option("--fail-fast", "Stop after the first failed QA scenario")
    .option(
      "--docker-candidate <manifest>",
      "Run Docker scenarios against this prepared candidate manifest instead of packing one",
    )
    .option("--fast", "Enable provider fast mode where supported");
  qaRun.action(
    qaCliAction(async (opts: QaRunCliOptions, command: Command) => {
      validateQaRunMode(opts, command);
      if (opts.qaProfile?.trim()) {
        const evidenceMode = resolveQaEvidenceModeOptions(opts);
        validateQaScenarioSelection(opts, command);
        const runtime = await loadQaLabCliRuntime();
        await runtime.runQaProfileCommand({
          repoRoot: opts.repoRoot,
          outputDir: opts.outputDir,
          profile: opts.qaProfile,
          surface: opts.surface,
          category: opts.category,
          scenarioIds: opts.scenario,
          evidenceMode,
          transportId: opts.transport,
          providerMode: opts.providerMode,
          primaryModel: opts.model,
          alternateModel: opts.altModel,
          concurrency: opts.concurrency,
          allowFailures: opts.allowFailures,
          ...(opts.failFast ? { failFast: true } : {}),
          ...(opts.dockerCandidate ? { dockerCandidate: opts.dockerCandidate } : {}),
          fastMode: opts.fast,
        });
        return;
      }
      const runtime = await loadQaLabCliRuntime();
      await runtime.runQaLabSelfCheckCommand({
        repoRoot: opts.repoRoot,
        output: opts.output,
      });
    }),
  );

  qa.command("differential")
    .description("Compare packaged update, onboarding, and Doctor behavior with the last release")
    .requiredOption("--candidate <tarball>", "Packed OpenClaw build to test")
    .option(
      "--baseline <version-or-tarball>",
      "Use a pinned release or a known-good .tgz for replay (default: latest stable)",
    )
    .option("--driver-version <version>", "Start both update journeys on this published release")
    .option("--lane <name>", "Replay only update, onboard, or doctor (default: all three)")
    .option("--output-dir <path>", "Empty repository-relative directory for evidence")
    .action(
      qaCliAction(async (opts: ReleaseDifferentialOptions) => {
        const { runReleaseDifferential } = await import("./release-differential.runtime.js");
        await runReleaseDifferential(opts);
      }),
    );

  qa.command("suite")
    .description("Run repo-backed QA scenarios against the QA gateway lane")
    .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
    .option("--output-dir <path>", "Suite artifact directory")
    .option("--runner <kind>", "Execution runner: host or multipass", "host")
    .option("--transport <id>", "QA transport id", "qa-channel")
    .option("--channel-driver <id>", "QA channel driver: qa-channel, crabline, or live")
    .option("--channel <id>", "Channel id for --channel-driver crabline or live")
    .option("--provider-mode <mode>", formatQaProviderModeHelp())
    .option("--model <ref>", "Primary provider/model ref")
    .option("--alt-model <ref>", "Alternate provider/model ref")
    .option(
      "--cli-auth-mode <mode>",
      "CLI backend auth mode for live Claude CLI runs: auto, api-key, or subscription",
    )
    .option("--parity-pack <name>", 'Preset scenario pack; currently only "agentic" is supported')
    .option("--scenario <id>", "Run only the named QA scenario (repeatable)", collectString, [])
    .option(
      "--enable-plugin <id>",
      "Enable an extra bundled plugin in the QA gateway config (repeatable)",
      collectString,
      [],
    )
    .option("--concurrency <count>", "Scenario worker concurrency", (value: string) =>
      parseQaCliPositiveIntegerOption(value, "--concurrency"),
    )
    .option("--preflight", "Run a single-scenario bootstrap preflight and stop", false)
    .option(
      "--allow-failures",
      "Write artifacts without setting a failing exit code when scenarios fail",
      false,
    )
    .option("--fail-fast", "Stop after the first failed QA scenario")
    .option(
      "--docker-candidate <manifest>",
      "Run Docker scenarios against this prepared candidate manifest instead of packing one",
    )
    .option("--fast", "Enable provider fast mode where supported")
    .option(
      "--thinking <level>",
      "Suite thinking default: off|minimal|low|medium|high|xhigh|adaptive|max",
    )
    .option("--image <alias>", "Multipass image alias")
    .option("--cpus <count>", "Multipass vCPU count", (value: string) =>
      parseQaCliPositiveIntegerOption(value, "--cpus"),
    )
    .option("--memory <size>", "Multipass memory size")
    .option("--disk <size>", "Multipass disk size")
    .option("--runtime-pair <pair>", "Run each scenario under both runtimes, e.g. openclaw,codex")
    .option(
      "--token-efficiency",
      "Collect paired token usage with each runtime selected by model config",
    )
    .option(
      "--runtime-pair-lane <lane>",
      "Add scenarios in a runtimePairLane (core, extended, soak; repeatable or comma-separated)",
      collectString,
      [],
    )
    .action(
      qaCliAction(async (opts: QaSuiteCliOptions, command: Command) => {
        validateQaScenarioSelection(opts, command);
        const runtime = await loadQaLabCliRuntime();
        await runtime.runQaSuiteCommand({
          repoRoot: opts.repoRoot,
          outputDir: opts.outputDir,
          transportId: opts.transport,
          channelDriver: opts.channelDriver,
          channel: opts.channel,
          runner: opts.runner,
          providerMode: opts.providerMode,
          primaryModel: opts.model,
          alternateModel: opts.altModel,
          fastMode: opts.fast,
          thinking: opts.thinking,
          cliAuthMode: opts.cliAuthMode,
          parityPack: opts.parityPack,
          scenarioIds: opts.scenario,
          enabledPluginIds: opts.enablePlugin,
          concurrency: opts.concurrency,
          allowFailures: opts.allowFailures,
          ...(opts.failFast ? { failFast: true } : {}),
          ...(opts.dockerCandidate ? { dockerCandidate: opts.dockerCandidate } : {}),
          image: opts.image,
          cpus: opts.cpus,
          memory: opts.memory,
          disk: opts.disk,
          preflight: opts.preflight,
          runtimePair: opts.runtimePair,
          runtimePairLane: opts.runtimePairLane,
          tokenEfficiency: opts.tokenEfficiency,
        });
      }),
    );

  qa.command("parity-report")
    .description("Write either a model-axis parity gate report or a runtime-axis parity report")
    .option("--candidate-summary <path>", "Candidate qa-suite-summary.json path")
    .option("--baseline-summary <path>", "Baseline qa-suite-summary.json path")
    .option("--runtime-axis", "Interpret --summary as a runtime-pair qa-suite-summary.json", false)
    .option("--summary <path>", "Runtime-axis qa-suite-summary.json path")
    .option(
      "--token-efficiency",
      "Also write the runtime token-efficiency report for --runtime-axis summaries",
      false,
    )
    .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
    .option(
      "--candidate-label <label>",
      "Candidate display label",
      QA_FRONTIER_PARITY_CANDIDATE_LABEL,
    )
    .option("--baseline-label <label>", "Baseline display label", QA_FRONTIER_PARITY_BASELINE_LABEL)
    .option("--output-dir <path>", "Artifact directory for the parity report")
    .action(
      qaCliAction(async (opts) => (await loadQaLabReportRuntime()).runQaParityReportCommand(opts)),
    );

  qa.command("coverage")
    .description("Print the YAML QA coverage inventory")
    .option("--repo-root <path>", "Repository root to target when writing --output")
    .option("--output <path>", "Write the coverage inventory to this path")
    .option("--json", "Print JSON instead of Markdown", false)
    .option("--tools", "Print runtime tool fixture coverage instead of scenario coverage", false)
    .option("--summary <path>", "Runtime qa-suite-summary.json to overlay on --tools coverage")
    .option(
      "--evidence <path>",
      "Report scorecard gaps from an existing qa-evidence.json without running QA",
    )
    .option(
      "--match <query>",
      "Search scenario metadata and print matching scenario refs (repeatable)",
      collectString,
      [],
    )
    .action(
      qaCliAction(async (opts) =>
        (await loadQaLabReportRuntime()).runQaCoverageReportCommand(opts),
      ),
    );

  qa.command("confidence-report")
    .description("Classify QA proof artifacts into a zero-unknown confidence report")
    .requiredOption("--manifest <path>", "Confidence profile manifest JSON")
    .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
    .option("--artifact-root <path>", "Root directory for relative artifact paths", ".")
    .option("--output-dir <path>", "Artifact directory for the confidence report")
    .option(
      "--strict-zero-unknowns",
      "Fail unless every lane passes or has an explicit non-unknown verdict",
      false,
    )
    .option(
      "--strict-global-pass",
      "Fail unless every lane passes with no blocked, missing, unknown, classified-fail, or unbackfilled skipped rows",
      false,
    )
    .action(
      qaCliAction(async (opts) => (await loadQaLabCliRuntime()).runQaConfidenceReportCommand(opts)),
    );

  qa.command("confidence-self-test")
    .description("Write seeded negative-control canaries proving the confidence gate detects drift")
    .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
    .option("--output-dir <path>", "Artifact directory for the confidence self-test")
    .action(
      qaCliAction(async (opts) =>
        (await loadQaLabCliRuntime()).runQaConfidenceSelfTestCommand(opts),
      ),
    );

  qa.command("jsonl-replay")
    .description("List curated JSONL transcripts and user turns without running either runtime")
    .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
    .option(
      "--transcripts <path>",
      "Directory of curated JSONL transcripts",
      "qa/scenarios/jsonl-replay",
    )
    .option("--runtime-pair <pair>", "Runtime pair label, e.g. openclaw,codex", "openclaw,codex")
    .option(
      "--provider-mode <mode>",
      `Provider mode (${formatQaProviderModeHelp()})`,
      "mock-openai",
    )
    .option("--output-dir <path>", "Artifact directory for the JSONL replay report")
    .action(
      qaCliAction(async (opts) => (await loadQaLabCliRuntime()).runQaJsonlReplayCommand(opts)),
    );

  qa.command("knowledge-eval")
    .description("Compare saved corrections and fresh-chat answers on two OpenClaw builds")
    .requiredOption("--baseline <checkout>", "Built baseline checkout")
    .requiredOption("--candidate <checkout>", "Built candidate checkout")
    .option("--output-dir <path>", "Repository-relative directory for trial results")
    .action(
      qaCliAction(async (opts: { baseline: string; candidate: string; outputDir?: string }) => {
        const { runKnowledgeEval } = await import("./knowledge-eval.js");
        await runKnowledgeEval(opts);
      }),
    );

  qa.command("character-eval")
    .description("Run the character QA scenario across live models and write a judged report")
    .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
    .option("--output-dir <path>", "Character eval artifact directory")
    .option(
      "--model <ref[,option]>",
      "Provider/model ref to evaluate; options: thinking=<level>, fast, no-fast, fast=<bool>",
      collectString,
      [],
    )
    .option("--scenario <id>", "Character scenario id", "character-vibes-gollum")
    .option("--fast", "Enable provider fast mode for all candidate runs")
    .option(
      "--thinking <level>",
      "Candidate thinking default: off|minimal|low|medium|high|xhigh|adaptive|max",
    )
    .option(
      "--model-thinking <ref=level>",
      "Deprecated: candidate thinking override for one model ref (repeatable)",
      collectString,
      [],
    )
    .option(
      "--judge-model <ref[,option]>",
      "Judge provider/model ref; options: thinking=<level>, fast, no-fast, fast=<bool> (repeatable)",
      collectString,
      [],
    )
    .option("--judge-timeout-ms <ms>", "Override judge wait timeout", (value: string) =>
      parseQaCliPositiveIntegerOption(value, "--judge-timeout-ms"),
    )
    .option(
      "--blind-judge-models",
      "Hide candidate model refs from judge prompts; reports still map rankings back to real refs",
    )
    .option("--concurrency <count>", "Candidate model run concurrency", (value: string) =>
      parseQaCliPositiveIntegerOption(value, "--concurrency"),
    )
    .option("--judge-concurrency <count>", "Judge model run concurrency", (value: string) =>
      parseQaCliPositiveIntegerOption(value, "--judge-concurrency"),
    )
    .action(
      qaCliAction(async (opts) => (await loadQaLabCliRuntime()).runQaCharacterEvalCommand(opts)),
    );

  qa.command("manual")
    .description("Run a one-off QA agent prompt against the selected provider/model lane")
    .requiredOption("--message <text>", "Prompt to send to the QA agent")
    .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
    .option("--transport <id>", "QA transport id", "qa-channel")
    .option("--provider-mode <mode>", formatQaProviderModeHelp(), DEFAULT_QA_LIVE_PROVIDER_MODE)
    .option("--model <ref>", "Primary provider/model ref (defaults by provider mode)")
    .option("--alt-model <ref>", "Alternate provider/model ref")
    .option("--fast", "Enable provider fast mode where supported")
    .option("--timeout-ms <ms>", "Override agent.wait timeout", (value: string) =>
      parseQaCliPositiveIntegerOption(value, "--timeout-ms"),
    )
    .action(
      qaCliAction(
        async (opts: {
          message: string;
          repoRoot?: string;
          transport?: string;
          providerMode?: QaProviderModeInput;
          model?: string;
          altModel?: string;
          fast?: boolean;
          timeoutMs?: number;
        }) => {
          const runtime = await loadQaLabCliRuntime();
          await runtime.runQaManualLaneCommand({
            repoRoot: opts.repoRoot,
            transportId: opts.transport,
            providerMode: opts.providerMode,
            primaryModel: opts.model,
            alternateModel: opts.altModel,
            fastMode: opts.fast,
            message: opts.message,
            timeoutMs: opts.timeoutMs,
          });
        },
      ),
    );

  const credentials = qa
    .command("credentials")
    .description("Manage pooled Convex live credentials used by QA lanes");

  credentials
    .command("doctor")
    .description("Check Convex credential broker env and admin reachability")
    .action(
      qaCliAction(async (opts) =>
        (await loadQaLabCliRuntime()).runQaCredentialsDoctorCommand(opts),
      ),
    );

  credentials
    .command("add")
    .description("Add one credential payload to the shared pool")
    .requiredOption("--kind <kind>", "Credential kind (for Telegram v1, use telegram)")
    .requiredOption("--payload-file <path>", "JSON object file containing the credential payload")
    .option("--repo-root <path>", "Repository root for resolving relative payload-file paths")
    .option("--note <text>", "Optional note stored with this credential row")
    .action(
      qaCliAction(async (opts) => (await loadQaLabCliRuntime()).runQaCredentialsAddCommand(opts)),
    );

  credentials
    .command("remove")
    .description("Remove one credential from active use by disabling it")
    .requiredOption("--credential-id <id>", "Credential row id from the Convex pool")
    .action(
      qaCliAction(async (opts) =>
        (await loadQaLabCliRuntime()).runQaCredentialsRemoveCommand(opts),
      ),
    );

  credentials
    .command("list")
    .description("List credential rows in the shared Convex pool")
    .option("--kind <kind>", "Filter by credential kind")
    .option("--status <status>", 'Filter by row status: "active", "disabled", or "all"', "all")
    .option("--limit <count>", "Max rows to return", (value: string) =>
      parseQaCliPositiveIntegerOption(value, "--limit"),
    )
    .option("--show-secrets", "Include credential payload JSON in output", false)
    .action(
      qaCliAction(async (opts) => (await loadQaLabCliRuntime()).runQaCredentialsListCommand(opts)),
    );

  for (const command of credentials.commands) {
    command
      .option("--site-url <url>", "Override OPENCLAW_QA_CONVEX_SITE_URL")
      .option("--endpoint-prefix <path>", "Override OPENCLAW_QA_CONVEX_ENDPOINT_PREFIX")
      .option("--actor-id <id>", "Optional admin actor id to include in broker audit events")
      .option("--json", "Emit machine-readable JSON output", false);
  }

  qa.command("ui")
    .description("Start the private QA debugger UI and local QA bus")
    .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
    .option("--host <host>", "Bind host", "127.0.0.1")
    .option("--port <port>", "Bind port", tcpPort("--port"))
    .option("--advertise-host <host>", "Optional public host to advertise in bootstrap payloads")
    .option(
      "--advertise-port <port>",
      "Optional public port to advertise",
      tcpPort("--advertise-port"),
    )
    .option("--control-ui-url <url>", "Optional Control UI URL to embed beside the QA panel")
    .option(
      "--control-ui-proxy-target <url>",
      "Optional upstream Control UI target for /control-ui proxying",
    )
    .option("--ui-dist-dir <path>", "Optional QA Lab UI asset directory override")
    .option("--auto-kickoff-target <kind>", "Kickoff default target (direct or channel)")
    .option("--embedded-gateway <mode>", "Embedded gateway mode hint", "enabled")
    .option(
      "--send-kickoff-on-start",
      "Inject the repo-backed kickoff task when the UI starts",
      false,
    )
    .action(qaCliAction(async (opts) => (await loadQaLabCliRuntime()).runQaLabUiCommand(opts)));

  addQaDockerRuntimeOptions(
    qa
      .command("docker-scaffold")
      .description("Write a prebaked Docker scaffold for the QA dashboard + gateway lane")
      .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
      .requiredOption("--output-dir <path>", "Output directory for docker-compose + state files"),
    "Prebaked image name",
  ).action(
    qaCliAction(async (opts) => (await loadQaLabCliRuntime()).runQaDockerScaffoldCommand(opts)),
  );

  qa.command("docker-build-image")
    .description("Build the prebaked QA Docker image with qa-channel + qa-lab bundled")
    .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
    .option("--image <name>", "Image tag", "openclaw:qa-local-prebaked")
    .action(
      qaCliAction(async (opts) => (await loadQaLabCliRuntime()).runQaDockerBuildImageCommand(opts)),
    );

  addQaDockerRuntimeOptions(
    qa
      .command("up")
      .description("Build the QA site, start the Docker-backed QA stack, and print the QA Lab URL")
      .option("--repo-root <path>", "Repository root to target when running from a neutral cwd")
      .option("--output-dir <path>", "Output directory for docker-compose + state files"),
    "Image tag",
  )
    .option("--skip-ui-build", "Skip pnpm qa:lab:build before starting Docker", false)
    .action(qaCliAction(async (opts) => (await loadQaLabCliRuntime()).runQaDockerUpCommand(opts)));

  for (const providerCommand of listQaStandaloneProviderCommands()) {
    qa.command(providerCommand.name)
      .description(providerCommand.description)
      .option("--host <host>", "Bind host", "127.0.0.1")
      .option("--port <port>", "Bind port", tcpPort("--port"))
      .action(
        qaCliAction(async (opts: { host?: string; port?: number }) => {
          const runtime = await loadQaLabCliRuntime();
          await runtime.runQaProviderServerCommand(providerCommand.providerMode, opts);
        }),
      );
  }

  for (const lane of listLiveTransportQaCliRegistrations()) {
    assertNoQaSubcommandCollision(qa, lane.commandName);
    lane.register(qa);
  }
}
