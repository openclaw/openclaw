import { performance } from "node:perf_hooks";
import { booleanFlag, parseFlagArgs, stringFlag, stringListFlag } from "./lib/arg-utils.mts";
import { printTimingSummary } from "./lib/check-timing-summary.mts";
import { runManagedCommand } from "./lib/managed-child-process.mts";

type CheckCommand = { name: string; args: string[]; usesBase?: boolean };
type RunManagedCheck = (options: { args: string[]; bin: string }) => Promise<number>;

export const PREFLIGHT_CHECKS: CheckCommand[] = [
  { name: "conflict markers", args: ["check:no-conflict-markers"] },
  { name: "script TypeScript erasability", args: ["check:script-erasability"] },
  { name: "SQLite worker ratchet", args: ["check:database-worker-ratchet"], usesBase: true },
  { name: "SQLite dialect ratchet", args: ["check:database-dialect-ratchet"], usesBase: true },
  { name: "environment variable count ratchet", args: ["check:env-var-count"], usesBase: true },
  { name: "blanket lint disables", args: ["check:lint-disables"] },
  { name: "assertion SAFETY comment ratchet", args: ["check:assertion-safety"], usesBase: true },
  { name: "configurable timeouts", args: ["check:configurable-timeouts"], usesBase: true },
  { name: "test timeout race ratchet", args: ["check:test-timeout-race-ratchet"], usesBase: true },
  { name: "first-party mock export ratchet", args: ["check:test-mock-exports"], usesBase: true },
  { name: "changelog attributions", args: ["check:changelog-attributions"] },
  { name: "AGENTS.md bootstrap size", args: ["check:agents-md-size"] },
  { name: "database-first legacy-store guard", args: ["check:database-first-legacy-stores"] },
  { name: "doctor deprecation registry", args: ["check:doctor-deprecation-registry"] },
  {
    name: "guarded extension wildcard re-exports",
    args: ["lint:extensions:no-guarded-wildcard-reexports"],
  },
  {
    name: "plugin-sdk wildcard re-exports",
    args: ["lint:extensions:no-plugin-sdk-wildcard-reexports"],
  },
  {
    name: "deprecated channel access seams",
    args: ["lint:extensions:no-deprecated-channel-access"],
  },
  { name: "media download helper guard", args: ["check:media-download-helpers"] },
  { name: "runtime sidecar loader guard", args: ["check:runtime-sidecar-loaders"] },
  { name: "tool display", args: ["tool-display:check"] },
  { name: "host env policy", args: ["check:host-env-policy:swift"] },
  { name: "browser inspect script", args: ["check:browser-inspect-script:swift"] },
  { name: "iOS theme palettes", args: ["check:ios-theme-palettes:swift"] },
  { name: "native conversation privacy defaults", args: ["native-catalogs:check"] },
  { name: "opengrep rule metadata", args: ["check:opengrep-rule-metadata"] },
  { name: "duplicate scan target coverage", args: ["dup:check:coverage"] },
  { name: "npm package-lock guard", args: ["deps:npm-lock:check"] },
  { name: "package patch guard", args: ["deps:patches:check"] },
];

export function usage() {
  return [
    "Usage: node --import tsx scripts/check.mts [--base <ref>] [--stage <name>] [--timed] [--include-architecture] [--include-test-types]",
    "",
    "Runs the local check graph: guard preflights, typecheck, lint, and policy guards.",
    "",
    "Options:",
    "  --base <ref>            Compare ratchets against the fork with this Git ref.",
    "  --stage <name>          Select preflight, typecheck, lint, or policy (repeatable).",
    "  --timed                 Print timing summary even when checks pass.",
    "  --include-architecture  Run architecture import-cycle checks instead of runtime cycles.",
    "  --include-test-types    Typecheck production and test sources.",
    "  -h, --help              Show this help.",
  ].join("\n");
}

function parseCheckArgs(argv: string[]) {
  return parseFlagArgs(
    argv,
    {
      base: "",
      help: false,
      includeArchitecture: false,
      includeTestTypes: false,
      stages: [] as string[],
      timed: false,
    },
    [
      stringFlag("--base", "base", { rejectShortOptions: true }),
      stringListFlag("--stage", "stages", { rejectShortOptions: true }),
      booleanFlag("--timed", "timed", true, { repeatable: true }),
      booleanFlag("--include-architecture", "includeArchitecture", true, { repeatable: true }),
      booleanFlag("--include-test-types", "includeTestTypes", true, { repeatable: true }),
      booleanFlag("--help", "help", true, { repeatable: true }),
      booleanFlag("-h", "help", true, { repeatable: true }),
    ],
    {
      ignoreDoubleDash: false,
      onUnhandledArg(arg: string) {
        throw new Error(`unknown argument: ${arg}\n\n${usage()}`);
      },
    },
  );
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseCheckArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }

  const selected = new Set(args.stages);
  const runsPreflight = selected.size === 0 || selected.has("preflight");
  const tailChecks = [
    { name: "webhook body guard", args: ["lint:webhook:no-low-level-body-read"] },
    { name: "runtime action config guard", args: ["check:no-runtime-action-load-config"] },
    !args.includeArchitecture
      ? {
          name: "deprecated API usage guard",
          args: ["check:deprecated-api-usage"],
        }
      : null,
    !args.includeArchitecture
      ? {
          name: "wrapper shadowing guard",
          args: ["check:wrapper-shadowing"],
        }
      : null,
    { name: "temp path guard", args: ["check:temp-path-guardrails"] },
    { name: "pairing store guard", args: ["lint:auth:no-pairing-store-group"] },
    { name: "pairing account guard", args: ["lint:auth:pairing-account-scope"] },
    args.includeArchitecture
      ? {
          name: "architecture import cycles",
          args: [runsPreflight ? "check:architecture:after-preflight" : "check:architecture"],
        }
      : { name: "runtime import cycles", args: ["check:import-cycles"] },
  ].filter((command) => command !== null);

  const stages = [
    {
      key: "preflight",
      name: "preflight guards",
      parallel: true,
      commands: PREFLIGHT_CHECKS.map((command) =>
        command.usesBase && args.base
          ? { name: command.name, args: [...command.args, "--base", args.base] }
          : command,
      ),
    },
    {
      key: "typecheck",
      name: "typecheck",
      parallel: false,
      commands: args.includeTestTypes
        ? [{ name: "typecheck all", args: ["tsgo:all"] }]
        : [
            { name: "typecheck prod", args: ["tsgo:prod"] },
            { name: "typecheck scripts", args: ["tsgo:scripts"] },
            { name: "typecheck test root", args: ["tsgo:test:root"] },
          ],
    },
    {
      key: "lint",
      name: "lint",
      parallel: false,
      commands: [
        { name: "lint", args: ["lint", ...(args.base ? ["--base", args.base] : [])] },
        { name: "format", args: ["format:check"] },
      ],
    },
    {
      key: "policy",
      name: "policy guards",
      parallel: true,
      commands: tailChecks,
    },
  ];

  const unknown = args.stages.find((key) => !stages.some((stage) => stage.key === key));
  if (unknown !== undefined) {
    console.error(`unknown stage: ${unknown}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }

  if (args.help) {
    console.log(usage());
    process.exitCode = 0;
    return;
  }

  const timings = [];
  let exitCode = 0;

  for (const stage of stages) {
    if (selected.size > 0 && !selected.has(stage.key)) {
      continue;
    }
    console.error(`\n[check] ${stage.name}`);
    const results = stage.parallel
      ? await Promise.all(stage.commands.map((command) => runCommand(command)))
      : await runSerial(stage.commands);

    timings.push(...results);
    const failed = results.find((result) => result.status !== 0);
    if (failed) {
      exitCode = failed.status;
      break;
    }
  }

  if (args.timed || exitCode !== 0) {
    printSummary(timings);
  }

  process.exitCode = exitCode;
}

async function runSerial(commands: CheckCommand[]) {
  const results: Array<Awaited<ReturnType<typeof runCommand>>> = [];
  for (const command of commands) {
    const result = await runCommand(command);
    results.push(result);
    if (result.status !== 0) {
      break;
    }
  }
  return results;
}

export async function runCommand(
  command: CheckCommand,
  runManagedCommandImpl: RunManagedCheck = runManagedCommand,
) {
  const startedAt = performance.now();
  let status = 1;
  try {
    status = await runManagedCommandImpl({
      args: command.args,
      bin: "pnpm",
    });
  } catch (error) {
    console.error(error);
  }
  return {
    name: command.name,
    durationMs: performance.now() - startedAt,
    status,
  };
}

function printSummary(timings: Array<Awaited<ReturnType<typeof runCommand>>>) {
  printTimingSummary("check", timings);
}

if (import.meta.main) {
  await main();
}
