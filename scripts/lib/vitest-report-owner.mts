import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CliOptions, JsonTestResults } from "vitest/node";
import { getVitestSubcommand, vitestOptionConsumesNextArg } from "./vitest-cli-mode.mts";
import { nativeHelpRequested, parseVitestExecutionArgs } from "./vitest-cli.mts";
import { VitestUsageError, vitestInfrastructureExitCode } from "./vitest-outcome.mts";
import type { VitestReportCapture } from "./vitest-report-capture.mts";

export type VitestReportOutcome = {
  code: number;
  signal: NodeJS.Signals | null;
  noOutputTimedOut?: boolean;
};
type Invocation = { config: string; args: string[]; includePatterns?: string[] | null };
type Attempt = { json: string; blob: string; outcome?: VitestReportOutcome; error?: string };

const captureReporter = fileURLToPath(new URL("./vitest-report-capture.mts", import.meta.url));
const reporterConfigModule = new URL("../../test/vitest/vitest.reporters.ts", import.meta.url).href;
const consoleReporters = new Set([
  "default",
  "verbose",
  "dot",
  "agent",
  "minimal",
  "tree",
  "hanging-process",
]);

function canonicalReportPath(file: string): string {
  let existing = file;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
    existing = path.dirname(existing);
  }
  const resolved = path.resolve(fs.realpathSync.native(existing), path.relative(existing, file));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export async function writeEmptyVitestListing(args: string[], cwd: string): Promise<number | null> {
  if (getVitestSubcommand(args) !== "list") {
    return null;
  }
  const { parseCLI } = await import("vitest/node");
  let options: ReturnType<typeof parseCLI>["options"];
  try {
    const help = nativeHelpRequested(args, parseCLI);
    ({ options } = parseCLI(["vitest", ...args]));
    if (help) {
      return 0;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (options.listTags) {
    console.error("Tag discovery requires a selected project.");
    return 1;
  }
  if (typeof options.json === "string") {
    const destination = path.resolve(cwd, options.root ?? ".", options.json);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, "[]");
  } else if (typeof options.json === "boolean") {
    process.stdout.write("[]\n");
  }
  return 0;
}

export function canParallelizeVitestOutput(
  options: Pick<CliOptions, "coverage" | "outputFile" | "reporter" | "reporters">,
  reportOwner: boolean,
  consoleDefaults = false,
) {
  const reporters = [options.reporter ?? [], options.reporters ?? []].flat();
  return (
    (consoleDefaults || reporters.length > 0) &&
    reporters.every(
      (reporter) =>
        typeof reporter === "string" &&
        (consoleReporters.has(reporter) || (reportOwner && reporter === "json")),
    ) &&
    (reportOwner ||
      ((options.coverage ? options.coverage.enabled === false : consoleDefaults) &&
        !options.outputFile))
  );
}

function withoutOutputArgs(args: string[]) {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") {
      return [...result, ...args.slice(index)];
    }
    if (/^--(?:output(?:File|-file)(?:\.[^=]+)?|coverage\.reportsDirectory)(?:=|$)/u.test(arg)) {
      index += vitestOptionConsumesNextArg(arg, args[index + 1]) ? 1 : 0;
    } else {
      result.push(arg);
    }
  }
  return result;
}

function caseInventory(reports: JsonTestResults[]) {
  return reports
    .flatMap((report) =>
      report.testResults.flatMap((file) =>
        file.assertionResults.map((test) =>
          JSON.stringify([file.name, test.fullName, test.status]),
        ),
      ),
    )
    .toSorted();
}

export async function createVitestReportOwner(invocations: Invocation[], cwd: string) {
  if (
    invocations.length > 1 &&
    invocations.some(({ args }) => getVitestSubcommand(args) === "list")
  ) {
    const { parseCLI } = await import("vitest/node");
    let argumentError: VitestUsageError | undefined;
    const parsedListings = invocations.map(({ args }) => {
      try {
        return nativeHelpRequested(args, parseCLI) ? null : parseCLI(["vitest", ...args]);
      } catch (error) {
        argumentError ??= new VitestUsageError(
          error instanceof Error ? error.message : String(error),
        );
        return null;
      }
    });
    let jsonStdout = false;
    const listDestinations: string[] = [];
    const coverageDirectories: string[] = [];
    const destinations = parsedListings.flatMap((entry, index) => {
      if (!entry) {
        return [];
      }
      const { options } = entry;
      const listing = getVitestSubcommand(invocations[index]!.args) === "list";
      jsonStdout ||=
        ("json" in options && typeof options.json === "boolean") || options.listTags === "json";
      const outputs = listing
        ? "json" in options && typeof options.json === "string" && options.json
          ? [options.json]
          : []
        : typeof options.outputFile === "string"
          ? [options.outputFile]
          : Object.values(options.outputFile ?? {}).filter(
              (value): value is string => typeof value === "string",
            );
      const paths = outputs.map((output) =>
        canonicalReportPath(path.resolve(cwd, options.root ?? ".", output)),
      );
      if (listing) {
        listDestinations.push(...paths);
      } else if (options.coverage?.enabled !== false && options.coverage?.reportsDirectory) {
        coverageDirectories.push(
          canonicalReportPath(
            path.resolve(cwd, options.root ?? ".", options.coverage.reportsDirectory),
          ),
        );
      }
      return paths;
    });
    assert(
      !jsonStdout,
      "JSON stdout requires one project invocation. Select one config or use separate commands.",
    );
    assert.equal(
      new Set(destinations).size,
      destinations.length,
      "Native lists across multiple projects require distinct report destinations. Run each project separately.",
    );
    assert(
      !listDestinations.some((file) =>
        coverageDirectories.some((directory) => {
          const relative = path.relative(directory, file);
          return (
            relative === "" ||
            (!relative.startsWith(`..${path.sep}`) &&
              relative !== ".." &&
              !path.isAbsolute(relative))
          );
        }),
      ),
      "Native list JSON requires a destination outside sibling coverage report directories.",
    );
    if (argumentError) {
      throw argumentError;
    }
    if (
      parsedListings.some(
        (entry, index) =>
          getVitestSubcommand(invocations[index]!.args) === "list" &&
          entry?.options.project?.length,
      )
    ) {
      throw new VitestUsageError(
        "Native --project filters require one selected config. Select that config before listing.",
      );
    }
    return null;
  }

  if (
    invocations.length < 2 ||
    invocations.some(({ args }) => getVitestSubcommand(args) !== "run") ||
    !invocations.some(({ args }) => args.some((arg) => /^--reporters?(?:=|$)/u.test(arg))) ||
    !invocations.some(({ args }) =>
      args.some((arg) => /^--output(?:File|-file)(?:\.|=|$)/u.test(arg)),
    )
  ) {
    return null;
  }
  const { parseCLI } = await import("vitest/node");
  const parsed = invocations.map(({ args }) => parseVitestExecutionArgs(args, parseCLI));
  if (parsed.some((entry) => !entry || entry.options.watch)) {
    return null;
  }
  const runOptions = parsed.map((entry) => entry!.options);
  const requests = runOptions.map((option) => {
    const reporters = (option as typeof option & { reporter?: string[] }).reporter ?? [];
    const output =
      typeof option.outputFile === "string" ? option.outputFile : option.outputFile?.json;
    return reporters.includes("json") && output && !option.watch ? { reporters, output } : null;
  });
  if (requests.every((request) => !request)) {
    return null;
  }
  assert(requests.every(Boolean), "Every invocation must share the explicit JSON file request");
  const request = requests[0]!;
  assert(
    requests.every((entry) => entry!.output === request.output),
    "JSON destinations differ across invocations",
  );
  assert(
    requests.every((entry) =>
      entry!.reporters.every(
        (name) => consoleReporters.has(name) || name === "json" || name === "github-actions",
      ),
    ),
    "Multi-invocation JSON supports native JSON plus console reporters. Run other file/custom reporters separately with unique destinations.",
  );
  const { readJsonFile, readVitestJsonReport } = await import("../test-report-utils.mts");
  function readNativeReport(file: string) {
    const report = readVitestJsonReport(file);
    assert(report.ok, report.ok ? "" : report.error);
    return report.value as unknown as JsonTestResults;
  }

  const requested = path.resolve(cwd, request.output);
  fs.mkdirSync(path.dirname(requested), { recursive: true });
  const directory = fs.mkdtempSync(`${requested}.reports-`);
  const entries = invocations.map(({ config, args, includePatterns }, invocation) => ({
    invocation: invocation + 1,
    config,
    args,
    includePatterns,
    state: "unstarted",
    acceptedAttempt: null as number | null,
    attempts: [] as Attempt[],
  }));
  const index = {
    requested,
    complete: false,
    entries,
    error: "",
    aggregate: "",
    publication: "",
    merge: null as VitestReportOutcome | null,
  };
  const save = () =>
    fs.writeFileSync(path.join(directory, "index.json"), JSON.stringify(index, null, 2));
  save();
  console.error(`[test] native report set: ${directory}`);

  return {
    attempt(invocation: number, args: string[]) {
      const entry = entries[invocation]!;
      const attemptDirectory = path.join(
        directory,
        `${invocation + 1}`,
        `${entry.attempts.length + 1}`,
      );
      fs.mkdirSync(attemptDirectory, { recursive: true });
      const attempt: Attempt = {
        json: path.join(attemptDirectory, "report.json"),
        blob: path.join(attemptDirectory, "blob.json"),
      };
      entry.attempts.push(attempt);
      entry.state = "started";
      save();
      const reportArgs = [
        `--outputFile.json=${attempt.json}`,
        `--outputFile.blob=${attempt.blob}`,
        `--coverage.reportsDirectory=${path.join(attemptDirectory, "coverage")}`,
        "--reporter=blob",
        `--reporter=${captureReporter}`,
      ];
      const original = withoutOutputArgs(args);
      const separator = original.indexOf("--");
      original.splice(separator < 0 ? original.length : separator, 0, ...reportArgs);
      return {
        args: original,
        complete(outcome: VitestReportOutcome) {
          attempt.outcome = outcome;
          entry.state = "finished";
          save();
        },
        fail(error: unknown) {
          attempt.error = String(error);
          entry.state = "error";
          save();
        },
      };
    },
    async finish(
      runMerge: (args: string[]) => Promise<VitestReportOutcome>,
      incompleteReason?: string,
    ) {
      let exitCode: number;
      const recordFailure = (error: unknown) => {
        index.error = String(error);
        console.error(`[test] report publication failed; retained ${directory}: ${index.error}`);
      };
      try {
        if (incompleteReason) {
          throw new Error(incompleteReason);
        }
        const attempts = entries.map((entry) => entry.attempts.at(-1));
        assert(
          attempts.every(
            (attempt) =>
              attempt?.outcome &&
              !attempt.error &&
              !attempt.outcome.signal &&
              !attempt.outcome.noOutputTimedOut,
          ),
          "Report set incomplete: unstarted, interrupted or unsuccessful attempt completion",
        );
        const accepted = attempts as Attempt[];
        entries.forEach((entry) => {
          entry.acceptedAttempt = entry.attempts.length;
        });
        const reports = accepted.map((attempt) => readNativeReport(attempt.json));
        const captures = accepted.map(
          (attempt) => readJsonFile(`${attempt.json}.capture.json`) as VitestReportCapture,
        );
        assert(
          captures.every(
            (capture) =>
              capture.ended && capture.ended.reason !== "interrupted" && !capture.processTimedOut,
          ),
          "Native report completion evidence missing or interrupted",
        );
        const taskIds = captures.flatMap((capture) =>
          capture.modules.map((module) => module.taskId),
        );
        assert.equal(
          new Set(taskIds).size,
          taskIds.length,
          "Native merge would replace overlapping task identities; originals retained. Run overlapping selections separately with unique output files.",
        );
        captures.forEach((capture, i) => {
          if (
            !capture.coverageDirectory ||
            (reports[i]!.numFailedTests > 0 && !capture.coverageOnFailure)
          ) {
            return;
          }
          for (const file of capture.coverageFiles) {
            assert(
              fs.statSync(path.join(capture.coverageDirectory, file)).isFile(),
              `Missing native coverage report: ${file}`,
            );
          }
        });
        const destinations = new Set(
          captures.map((capture) => path.resolve(capture.root, request.output)),
        );
        assert.equal(
          destinations.size,
          1,
          "Relative outputFile resolves to different project roots; use an absolute destination",
        );
        const destination = [...destinations][0]!;
        const projectConfigs = [
          ...new Map(
            captures
              .flatMap((capture) => capture.projects)
              .map((project) => [JSON.stringify(project), project]),
          ).values(),
        ].map((project) => {
          assert(typeof project.config === "string", "Missing native project configuration");
          assert(typeof project.namePrefix === "string", "Missing native project name prefix");
          return {
            config: project.config,
            root: project.root,
            namePrefix: project.namePrefix,
          };
        });
        const blobs = path.join(directory, "accepted-blobs");
        fs.mkdirSync(blobs);
        accepted.forEach((attempt, i) =>
          fs.copyFileSync(attempt.blob, path.join(blobs, `${i}.json`)),
        );
        const staged = path.join(directory, "aggregate.json");
        const config = path.join(directory, "vitest.merge.config.mjs");
        fs.writeFileSync(
          config,
          `import { createRedactingReporterPlugin } from ${JSON.stringify(reporterConfigModule)};\nconst config = ${JSON.stringify(
            {
              root: cwd,
              test: {
                projects: projectConfigs.length ? projectConfigs : undefined,
                coverage: { enabled: false },
                passWithNoTests: captures.every((capture) => capture.passWithNoTests),
                dangerouslyIgnoreUnhandledErrors: captures.every(
                  (capture) =>
                    capture.ignoreUnhandledErrors || capture.ended!.unhandledErrors === 0,
                ),
                reporters: [
                  ["json", {}],
                  [captureReporter, { expected: captures }],
                ],
              },
            },
          )};\nexport default { ...config, plugins: [createRedactingReporterPlugin()] };\n`,
        );
        const mergeArgs = [
          "run",
          "--mergeReports",
          blobs,
          "--config",
          config,
          "--fsModuleCache=false",
          `--outputFile.json=${staged}`,
        ];
        if (typeof runOptions[0]?.pool === "string") {
          mergeArgs.push("--pool", runOptions[0].pool);
        }
        index.merge = await runMerge(mergeArgs);
        const merged = readNativeReport(staged);
        const replay = readJsonFile(`${staged}.capture.json`) as VitestReportCapture;
        assert(
          replay.ended &&
            !replay.processTimedOut &&
            !index.merge.signal &&
            !index.merge.noOutputTimedOut,
          "Native merge did not complete",
        );
        assert.equal(
          replay.ended.unhandledErrors,
          captures.reduce((total, capture) => total + capture.ended!.unhandledErrors, 0),
          "Native merge added or lost unhandled errors",
        );
        const expectedFailure = captures.some(
          (capture) =>
            capture.ended!.reason === "failed" ||
            capture.ended!.failedModules ||
            (!capture.ignoreUnhandledErrors && capture.ended!.unhandledErrors),
        );
        assert(
          index.merge.code === 0 || (index.merge.code === 1 && expectedFailure),
          "Native merge failed",
        );
        assert.deepEqual(
          caseInventory([merged]),
          caseInventory(reports),
          "Native aggregate case inventory differs from accepted reports",
        );
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        const publication = fs.mkdtempSync(`${destination}.publish-`);
        index.publication = publication;
        save();
        const publicationFile = path.join(publication, "report.json");
        fs.copyFileSync(staged, publicationFile);
        fs.renameSync(publicationFile, destination);
        fs.rmdirSync(publication);
        index.publication = "";
        index.aggregate = destination;
        index.complete = true;
        console.error(
          `[test] native JSON aggregate: ${destination}; originals: ${directory}. Native merge omits snapshot summaries and JSON coverageMap; startTime is merge time. Use index.json for process outcomes.`,
        );
        exitCode = index.merge.code;
      } catch (error) {
        recordFailure(error);
        exitCode = vitestInfrastructureExitCode(index.merge?.code);
      }
      try {
        save();
      } catch (error) {
        recordFailure(error);
        exitCode = vitestInfrastructureExitCode(exitCode);
      }
      return exitCode;
    },
  };
}

export type VitestReportOwner = Awaited<ReturnType<typeof createVitestReportOwner>>;
