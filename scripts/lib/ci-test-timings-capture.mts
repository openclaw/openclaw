import {
  closeSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type ReadStream,
} from "node:fs";
import path from "node:path";
import { z } from "zod";

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
export const timingRunSchema = z.object({
  id: z.number().int().positive(),
  run_attempt: z.number().int().positive(),
  created_at: z.iso.datetime(),
  status: z.literal("completed"),
  conclusion: z.string().nullable(),
  event: z.string(),
  head_branch: z.string().min(1),
  head_sha: sha,
});

const capturedLogSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["uiE2e", "repoE2e"]), text: z.string() }),
  z.object({
    kind: z.enum(["compact", "tooling", "direct", "release-packed"]),
    text: z.string(),
    labels: z.array(z.string()),
  }),
]);
const capturedRunSchema = timingRunSchema.extend({
  conclusion: z.enum(["success", "failure"]),
  source: z.enum(["main", "release", "pull-request", "tooling", "packed-release"]),
  logs: z.array(capturedLogSchema),
});

export type CapturedTimingRun = z.infer<typeof capturedRunSchema>;
export type TimingSource = CapturedTimingRun["source"];

// This is a same-job transport for raw observations, never a publication receipt.
const captureSchema = z.object({
  version: z.literal(1),
  complete: z.literal(true),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/u),
  collectorRevision: sha,
  lower: z.iso.datetime(),
  upper: z.iso.datetime(),
  seedTooling: z.boolean(),
  runs: z.array(capturedRunSchema),
});
export const timingCaptureSchema = captureSchema.superRefine((capture, context) => {
  const lower = Date.parse(capture.lower);
  const upper = Date.parse(capture.upper);
  const ids = new Set<number>();
  const invalid = (message: string) => context.addIssue({ code: "custom", message });
  if (upper - lower !== 7 * 86_400_000) {
    invalid("Capture must retain its frozen seven-day UTC window");
  }
  for (const run of capture.runs) {
    if (
      ids.has(run.id) ||
      Date.parse(run.created_at) < lower ||
      Date.parse(run.created_at) > upper
    ) {
      invalid(`Duplicate or out-of-window captured run ${run.id}`);
    }
    ids.add(run.id);
    const expectedEvent =
      run.source === "main"
        ? "schedule"
        : run.source === "pull-request" || run.source === "tooling"
          ? "pull_request"
          : "workflow_dispatch";
    if (
      run.event !== expectedEvent ||
      (run.source === "main" && run.head_branch !== "main") ||
      ((run.source === "release" || run.source === "tooling") && run.conclusion !== "success") ||
      capture.seedTooling !== (run.source === "tooling")
    ) {
      invalid(`Invalid captured source for run ${run.id}`);
    }
    const kinds =
      run.source === "main"
        ? ["compact", "uiE2e"]
        : run.source === "release"
          ? ["repoE2e"]
          : run.source === "pull-request"
            ? ["compact", "direct"]
            : run.source === "tooling"
              ? ["tooling", "direct"]
              : ["compact", "release-packed"];
    if (run.logs.some((log) => !kinds.includes(log.kind))) {
      invalid(`Invalid captured log kind for run ${run.id}`);
    }
  }
});

export type TimingCapture = z.infer<typeof timingCaptureSchema>;

// V2 frames carry the same observations; the logical v1 schema still owns cohort validation.
const headerSchema = captureSchema
  .omit({ version: true, complete: true, runs: true })
  .extend({ type: z.literal("header"), version: z.literal(2) });
const recordSchema = z.discriminatedUnion("type", [
  headerSchema,
  z.object({ type: z.literal("run"), run: capturedRunSchema.omit({ logs: true }) }),
  z.object({ type: z.literal("log"), log: capturedLogSchema }),
  z.object({
    type: z.literal("complete"),
    runs: z.number().int().nonnegative(),
    logs: z.number().int().nonnegative(),
  }),
]);
const legacyVersionSchema = z.object({ version: z.literal(1) });

export function writeTimingCapture(file: string, value: unknown): void {
  const capture = timingCaptureSchema.parse(value);
  mkdirSync(path.dirname(file), { recursive: true });
  const temporaryDirectory = mkdtempSync(path.join(path.dirname(file), ".ci-timing-capture-"));
  const temporaryFile = path.join(temporaryDirectory, "capture.jsonl");
  try {
    const descriptor = openSync(temporaryFile, "wx");
    try {
      // Each record contains at most one bounded GitHub log, never the combined capture.
      const write = (record: unknown) => writeFileSync(descriptor, `${JSON.stringify(record)}\n`);
      write({
        type: "header",
        version: 2,
        repository: capture.repository,
        collectorRevision: capture.collectorRevision,
        lower: capture.lower,
        upper: capture.upper,
        seedTooling: capture.seedTooling,
      });
      let logs = 0;
      for (const run of capture.runs) {
        const { logs: runLogs, ...metadata } = run;
        write({ type: "run", run: metadata });
        for (const log of runLogs) {
          write({ type: "log", log });
          logs += 1;
        }
      }
      write({ type: "complete", runs: capture.runs.length, logs });
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporaryFile, file);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function* captureLines(input: ReadStream): AsyncGenerator<string> {
  let pending = "";
  for await (const chunk of input) {
    const text = String(chunk);
    let start = 0;
    let end = text.indexOf("\n");
    // JSON permits U+2028/U+2029 inside strings; only LF separates capture records.
    while (end !== -1) {
      yield pending + text.slice(start, end);
      pending = "";
      start = end + 1;
      end = text.indexOf("\n", start);
    }
    pending += text.slice(start);
  }
  if (pending) {
    yield pending;
  }
}

export async function readTimingCapture(file: string): Promise<TimingCapture> {
  const input = createReadStream(file, { encoding: "utf8" });
  let header: z.infer<typeof headerSchema> | undefined;
  let legacy: TimingCapture | undefined;
  let complete = false;
  let logs = 0;
  const runs: CapturedTimingRun[] = [];
  let current: CapturedTimingRun | undefined;
  try {
    for await (const line of captureLines(input)) {
      if (!line.trim()) {
        continue;
      }
      if (complete || legacy) {
        throw new Error("Timing capture has records after completion");
      }
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch (error) {
        if (header) {
          throw error;
        }
        // An older collector can hand a v1 JSON capture to a freshly checked-out replay.
        input.destroy();
        return timingCaptureSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      }
      if (!header && legacyVersionSchema.safeParse(value).success) {
        legacy = timingCaptureSchema.parse(value);
        continue;
      }
      const record = recordSchema.parse(value);
      if (record.type === "header") {
        if (header) {
          throw new Error("Timing capture has more than one header");
        }
        header = record;
      } else if (!header) {
        throw new Error("Timing capture must start with its header");
      } else if (record.type === "run") {
        current = { ...record.run, logs: [] };
        runs.push(current);
      } else if (record.type === "log") {
        if (!current) {
          throw new Error("Timing capture log has no run");
        }
        current.logs.push(record.log);
        logs += 1;
      } else {
        if (record.runs !== runs.length || record.logs !== logs) {
          throw new Error("Timing capture completion counts do not match its records");
        }
        complete = true;
      }
    }
    if (legacy) {
      return legacy;
    }
    if (!header || !complete) {
      throw new Error("Timing capture is incomplete: missing header or completion record");
    }
    return timingCaptureSchema.parse({ ...header, version: 1, complete: true, runs });
  } finally {
    input.destroy();
  }
}
