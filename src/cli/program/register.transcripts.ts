import type { Command } from "commander";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { TranscriptSessionAmbiguousError } from "../../transcripts/store-errors.js";
import { formatRecoveryCommand } from "../command-format.js";
import { ExpectedCliError, throwExpectedCliError } from "../expected-cli-error.js";
import { applyParentDefaultHelpAction } from "./parent-default-help.js";

type TranscriptsCliOptions = {
  json?: boolean;
};

type TranscriptsPathOptions = TranscriptsCliOptions & {
  dir?: boolean;
  metadata?: boolean;
  transcript?: boolean;
};

function reportAmbiguity(error: unknown): never {
  if (!(error instanceof TranscriptSessionAmbiguousError)) {
    throw error;
  }
  const failure = new ExpectedCliError({
    message: error.message,
    machineOutput: error.message,
    humanOutputWritten: true,
    humanOutput: [
      "Several meetings match. Retry with a dated selector:",
      ...error.selectors.map((selector) => `  ${sanitizeTerminalText(selector)}`),
      `For all dates, run \`${formatRecoveryCommand("openclaw transcripts list")}\`.`,
    ].join("\n"),
  });
  process.stderr.write(`${failure.humanOutput}\n`);
  throw failure;
}

function writeLine(value: string): void {
  process.stdout.write(`${value}\n`);
}

function writeJson(value: unknown): void {
  writeLine(
    JSON.stringify(value, null, 2).replace(
      /[\u007f-\u009f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ),
  );
}

export function registerTranscriptsCli(program: Command): void {
  const transcripts = program.command("transcripts").description("Inspect stored transcripts");
  applyParentDefaultHelpAction(transcripts.helpCommand(true));

  transcripts
    .command("list")
    .description("List stored transcript sessions")
    .option("--json", "Print JSON")
    .action(async (options: TranscriptsCliOptions): Promise<void> => {
      const { listLocalTranscripts } = await import("../../transcripts/local-library.js");
      const sessions = await listLocalTranscripts();
      if (options.json) {
        writeJson(
          sessions.map((entry) => ({
            sessionId: entry.session.sessionId,
            selector: entry.selector,
            date: entry.selector.slice(0, 10),
            title: entry.session.title,
            startedAt: entry.session.startedAt,
            stoppedAt: entry.session.stoppedAt,
            source: entry.session.source,
            path: entry.sessionDir,
            summaryPath: entry.summaryPath,
            hasSummary: entry.hasSummary,
          })),
        );
        return;
      }
      if (sessions.length === 0) {
        writeLine("No transcripts found.");
        return;
      }
      for (const session of sessions) {
        const title = sanitizeTerminalText(session.session.title?.trim() || "Transcripts");
        const started = sanitizeTerminalText(session.session.startedAt || "unknown");
        const summary = sanitizeTerminalText(
          session.hasSummary ? session.summaryPath : "no summary.md",
        );
        writeLine(`${session.selector}\t${started}\t${title}\t${summary}`);
      }
    });

  transcripts
    .command("show")
    .description("Print and materialize a transcript summary")
    .argument("<session>", "Transcripts session id or YYYY-MM-DD/session selector")
    .option("--json", "Print JSON")
    .action(async (sessionSelector: string, options: TranscriptsCliOptions): Promise<void> => {
      const { showLocalTranscript } = await import("../../transcripts/local-library.js");
      const result = await showLocalTranscript(sessionSelector).catch(reportAmbiguity);
      if (!result) {
        throwExpectedCliError(`transcripts session not found: ${sessionSelector}`);
      }
      const { entry, markdown } = result;
      if (options.json) {
        writeJson({
          session: entry.session,
          selector: entry.selector,
          path: entry.sessionDir,
          summaryPath: entry.summaryPath,
          summary: markdown ?? null,
        });
        return;
      }
      if (markdown === undefined) {
        throwExpectedCliError(`summary.md not found for transcripts session: ${sessionSelector}`);
      }
      process.stdout.write(markdown.split("\n").map(sanitizeTerminalText).join("\n"));
    });

  transcripts
    .command("path")
    .description("Materialize and print a stored transcripts artifact path")
    .argument("<session>", "Transcripts session id or YYYY-MM-DD/session selector")
    .option("--dir", "Materialize all artifacts and print the session directory")
    .option("--metadata", "Materialize and print metadata.json")
    .option("--transcript", "Materialize and print transcript.jsonl")
    .option("--json", "Print JSON")
    .action(async (selector: string, options: TranscriptsPathOptions): Promise<void> => {
      if ([options.dir, options.metadata, options.transcript].filter(Boolean).length > 1) {
        throwExpectedCliError("Choose at most one of --dir, --metadata, or --transcript");
      }
      const { materializeLocalTranscript } = await import("../../transcripts/local-library.js");
      const kind = options.dir
        ? "all"
        : options.metadata
          ? "metadata"
          : options.transcript
            ? "transcript"
            : "summary";
      const result = await materializeLocalTranscript(selector, kind).catch(reportAmbiguity);
      if (!result) {
        throwExpectedCliError(`transcripts session not found: ${selector}`);
      }
      const { entry, artifacts } = result;
      if (kind === "all" && artifacts.unreadableSummaryJson) {
        process.stderr.write(
          "Skipped summary.json because the stored JSON is unreadable. Any existing copy is from an earlier export.\n",
        );
      }
      const selectedPath = kind === "all" ? artifacts.sessionDir : artifacts[`${kind}Path`];
      const exists = kind !== "summary" || artifacts.hasSummary;
      if (options.json) {
        writeJson({
          sessionId: entry.session.sessionId,
          selector: entry.selector,
          path: selectedPath,
          exists,
        });
        return;
      }
      if (!exists) {
        throwExpectedCliError(`summary.md not found for transcripts session: ${selector}`);
      }
      writeLine(selectedPath);
    });
}
