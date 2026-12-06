// Turns a Doctor child's existing startup-trace phases into one bounded step diagnostic.
import { StringDecoder } from "node:string_decoder";
import type { CommandOutputStream } from "../process/exec-output.js";
import type { CommandOptions } from "../process/exec.js";
import { parseDoctorProgressLine, parseDoctorRetirementWideningLine } from "./doctor-progress.js";
import { isTruthyEnvValue } from "./env.js";
import { UPDATE_RUN_TEXT_LIMIT } from "./update-run-limits.js";
import type { UpdateStepResult } from "./update-step-result.js";

const TRACE_ENV = "OPENCLAW_GATEWAY_STARTUP_TRACE";
export const UPDATE_DOCTOR_TIMING_ONLY_ENV = "OPENCLAW_UPDATE_DOCTOR_TIMING_ONLY";
const TRACE_MARKER = "[gateway] startup trace: ";
// measureGatewayBootstrapStep: `<name> <ms>ms total=…`; JSON console style embeds the same text.
const DOCTOR_TRACE = /\[gateway\] startup trace: doctor\.([^\s"]+) (\d+(?:\.\d+)?)ms(?=[\s"]|$)/u;
const CONTRIBUTION_PREFIX = "contribution.";
// `doctor.pending.<step>` records a step's work decision, not its duration. The trace keeps it;
// counting it here would spend the bounded sections line and phase slots on zero-length entries.
const PENDING_PREFIX = "pending.";
const MAX_PENDING_CHARS = 16 * 1024;
const MAX_PHASES = 256;
const SLOWEST_CONTRIBUTIONS = 5;

export type UpdateDoctorSectionTiming = {
  /** Enables the Doctor's existing trace phases in the child it is merged into. */
  readonly env: Readonly<Record<string, string>>;
  /** Observe one complete output line. */
  observeLine: (line: string) => void;
  /** Wrap a Doctor runner: observe stderr as it streams and drop trace lines from the result. */
  wrap: <R extends { stderr: string }>(
    run: (argv: string[], options: CommandOptions) => Promise<R>,
  ) => (argv: string[], options: CommandOptions) => Promise<R>;
  /** True for a trace line this updater enabled; operator-enabled tracing stays visible. */
  hidesLine: (line: string) => boolean;
  /** Remove trace lines this updater enabled. */
  stripTrace: (stderr: string) => string;
  /** Put the sections line first so diagnostic-count truncation keeps it. */
  annotate: <T extends Pick<UpdateStepResult, "diagnostics">>(step: T) => T;
};

/** Collects bounded diagnostics from the Doctor's existing startup trace. */
export function createUpdateDoctorSectionTiming(
  parentEnv: NodeJS.ProcessEnv = process.env,
  onPhase?: (line: string) => void,
): UpdateDoctorSectionTiming {
  const operatorTrace = isTruthyEnvValue(parentEnv[TRACE_ENV]);
  const phases = new Map<string, number>();
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let droppingLine = false;
  const retirementWidenings = new Set<string>();

  const observeLine = (line: string) => {
    const widening = parseDoctorRetirementWideningLine(line);
    if (widening) {
      retirementWidenings.add(widening);
    }
    const match = DOCTOR_TRACE.exec(line);
    if (!match) {
      return;
    }
    const [, name, value] = match;
    const milliseconds = Number(value);
    if (!name || name.startsWith(PENDING_PREFIX) || !Number.isFinite(milliseconds)) {
      return;
    }
    const previous = phases.get(name);
    if (previous !== undefined || phases.size < MAX_PHASES) {
      phases.set(name, (previous ?? 0) + milliseconds);
    }
  };

  const observeStderr = (chunk: Buffer) => {
    let text = decoder.write(chunk);
    if (droppingLine) {
      const newline = text.indexOf("\n");
      if (newline < 0) {
        return;
      }
      text = text.slice(newline + 1);
      droppingLine = false;
    }
    const lines = `${pending}${text}`.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      observeLine(line);
      const phase = onPhase && parseDoctorProgressLine(line);
      if (phase) {
        try {
          onPhase?.(phase);
        } catch {
          // Advisory display failures must not become child-observer cancellation.
          // The CLI's existing asynchronous broken-output exit policy still applies.
        }
      }
    }
    if (pending.length > MAX_PENDING_CHARS) {
      pending = "";
      droppingLine = true;
    }
  };

  const hidesLine = (line: string) => !operatorTrace && line.includes(TRACE_MARKER);
  const stripTrace = (stderr: string) =>
    operatorTrace || !stderr.includes(TRACE_MARKER)
      ? stderr
      : stderr
          .split("\n")
          .filter((line) => !hidesLine(line))
          .join("\n");

  const diagnostic = () => {
    if (pending) {
      observeLine(pending);
      pending = "";
    }
    const sections: string[] = [];
    const contributions: Array<[string, number]> = [];
    for (const [name, milliseconds] of phases) {
      if (name.startsWith(CONTRIBUTION_PREFIX)) {
        contributions.push([
          name.slice(CONTRIBUTION_PREFIX.length).replace(/^doctor:/u, ""),
          milliseconds,
        ]);
      } else {
        sections.push(`${name} ${(milliseconds / 1000).toFixed(1)} s`);
      }
    }
    const slowest = contributions
      .toSorted((left, right) => right[1] - left[1])
      .slice(0, SLOWEST_CONTRIBUTIONS)
      .map(([id, milliseconds]) => `${id} ${(milliseconds / 1000).toFixed(1)} s`);
    if (!sections.length && !slowest.length) {
      return undefined;
    }
    const line = [
      `Doctor sections: ${sections.length ? sections.join(", ") : "none"}`,
      ...(slowest.length ? [`slowest contributions: ${slowest.join(", ")}`] : []),
    ].join("; ");
    return line.length > UPDATE_RUN_TEXT_LIMIT
      ? `${line.slice(0, UPDATE_RUN_TEXT_LIMIT - 1)}…`
      : line;
  };

  return {
    // Older Doctor children still use the startup trace for section timings. Newer ones
    // can distinguish that request from an operator asking for a full diagnostic trace.
    env: { [TRACE_ENV]: "1", [UPDATE_DOCTOR_TIMING_ONLY_ENV]: operatorTrace ? "0" : "1" },
    observeLine,
    wrap: (run) => async (argv, options) => {
      const observer = options.onOutputChunk;
      const result = await run(argv, {
        ...options,
        onOutputChunk: (chunk: Buffer, stream: CommandOutputStream) => {
          if (stream === "stderr") {
            observeStderr(chunk);
          }
          return observer?.(chunk, stream);
        },
      });
      return { ...result, stderr: stripTrace(result.stderr) };
    },
    hidesLine,
    stripTrace,
    annotate: (step) => {
      const line = diagnostic();
      const diagnostics = [line, ...retirementWidenings].filter((value) => value !== undefined);
      if (diagnostics.length) {
        step.diagnostics = [...diagnostics, ...(step.diagnostics ?? [])];
      }
      return step;
    },
  };
}
