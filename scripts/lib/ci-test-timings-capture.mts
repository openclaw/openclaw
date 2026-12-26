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
type CaptureScope = Pick<z.infer<typeof captureSchema>, "lower" | "upper" | "seedTooling">;

function validateWindow(capture: CaptureScope, invalid: (message: string) => void) {
  const lower = Date.parse(capture.lower);
  const upper = Date.parse(capture.upper);
  if (upper - lower !== 7 * 86_400_000) {
    invalid("Capture must retain its frozen seven-day UTC window");
  }
}

function validateRun(
  capture: CaptureScope,
  run: CapturedTimingRun,
  invalid: (message: string) => void,
) {
  if (
    Date.parse(run.created_at) < Date.parse(capture.lower) ||
    Date.parse(run.created_at) > Date.parse(capture.upper)
  ) {
    invalid(`Duplicate or out-of-window captured run ${run.id}`);
  }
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

const timingCaptureSchema = captureSchema.superRefine((capture, context) => {
  const ids = new Set<number>();
  const invalid = (message: string) => context.addIssue({ code: "custom", message });
  validateWindow(capture, invalid);
  for (const run of capture.runs) {
    if (ids.has(run.id)) {
      invalid(`Duplicate or out-of-window captured run ${run.id}`);
    }
    ids.add(run.id);
    validateRun(capture, run, invalid);
  }
});

export type TimingCapture = z.infer<typeof timingCaptureSchema>;
type TimingCaptureMetadata = Omit<TimingCapture, "version" | "complete" | "runs">;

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

export async function visitTimingCapture(
  file: string,
  visitor: {
    header: (metadata: TimingCaptureMetadata) => void | Promise<void>;
    run: (run: CapturedTimingRun) => void | Promise<void>;
  },
): Promise<TimingCaptureMetadata> {
  const input = createReadStream(file, { encoding: "utf8" });
  let header: TimingCaptureMetadata | undefined;
  let legacy: TimingCapture | undefined;
  let complete = false;
  let logs = 0;
  let runs = 0;
  const ids = new Set<number>();
  let current: CapturedTimingRun | undefined;
  const invalid = (message: string): never => {
    throw new Error(message);
  };
  const visitRun = async () => {
    if (!current || !header) {
      return;
    }
    validateRun(header, current, invalid);
    const run = current;
    current = undefined;
    await visitor.run(run);
  };
  const visitLegacy = async (capture: TimingCapture) => {
    const { version: _version, complete: _complete, runs: legacyRuns, ...metadata } = capture;
    await visitor.header(metadata);
    for (const run of legacyRuns) {
      await visitor.run(run);
    }
    return metadata;
  };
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
        input.destroy();
        return await visitLegacy(timingCaptureSchema.parse(JSON.parse(readFileSync(file, "utf8"))));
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
        const { type: _type, version: _version, ...metadata } = record;
        validateWindow(metadata, invalid);
        header = metadata;
        await visitor.header(header);
      } else if (!header) {
        throw new Error("Timing capture must start with its header");
      } else if (record.type === "run") {
        await visitRun();
        if (ids.has(record.run.id)) {
          invalid(`Duplicate or out-of-window captured run ${record.run.id}`);
        }
        ids.add(record.run.id);
        current = { ...record.run, logs: [] };
        runs += 1;
      } else if (record.type === "log") {
        if (!current) {
          throw new Error("Timing capture log has no run");
        }
        current.logs.push(record.log);
        logs += 1;
      } else {
        await visitRun();
        if (record.runs !== runs || record.logs !== logs) {
          throw new Error("Timing capture completion counts do not match its records");
        }
        complete = true;
      }
    }
    if (legacy) {
      return await visitLegacy(legacy);
    }
    if (!header || !complete) {
      throw new Error("Timing capture is incomplete: missing header or completion record");
    }
    return header;
  } finally {
    input.destroy();
  }
}

export async function readTimingCapture(file: string): Promise<TimingCapture> {
  const runs: CapturedTimingRun[] = [];
  const metadata = await visitTimingCapture(file, {
    header: () => {},
    run: (run) => {
      runs.push(run);
    },
  });
  return { ...metadata, version: 1, complete: true, runs };
}
