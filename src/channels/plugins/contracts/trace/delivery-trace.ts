import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, vi } from "vitest";

export type TraceEventDir = "in" | "out";

export type TraceEvent = {
  seq: number;
  at: number;
  dir: TraceEventDir;
  kind: string;
  data?: unknown;
};

export type TraceNormalizer = (event: TraceEvent) => TraceEvent;

export type DeliveryTraceInStep =
  | { kind: "reply-start" }
  | { kind: "partial"; text: string }
  | { kind: "block-final"; text: string }
  | { kind: "tool-progress"; name: string; phase: "start" | "result" }
  | { kind: "final"; text?: string; mediaUrls?: string[]; isError?: boolean }
  | { kind: "cancel" }
  | { kind: "idle" }
  | { kind: "wire-fault"; fault: "rate-limit"; retryAfterMs: number }
  | { kind: "wire-fault"; fault: "write-error"; errorName: string };

export type DeliveryTraceStep = DeliveryTraceInStep | { kind: "advance"; ms: number };

export type DeliveryTraceScenario = {
  name: DeliveryTraceScenarioName | (string & {});
  steps: readonly DeliveryTraceStep[];
};

export type DeliveryTraceScenarioName =
  | "streaming-happy"
  | "final-only"
  | "cancel-mid-stream"
  | "rate-limit-during-preview"
  | "media-with-caption"
  | "overflow-pagination";

export type WireRecorder = {
  recordWireCall: (call: {
    method: string;
    target?: string;
    payload?: unknown;
    result?: unknown;
  }) => void;
  recordInEvent: (kind: string, data?: unknown) => void;
  finish: () => TraceEvent[];
};

export function createWireRecorder(): WireRecorder {
  const events: TraceEvent[] = [];
  const baseAtMs = Date.now();
  const record = (dir: TraceEventDir, kind: string, data?: unknown) => {
    events.push({
      seq: events.length + 1,
      at: Date.now() - baseAtMs,
      dir,
      kind,
      ...(data === undefined ? {} : { data }),
    });
  };
  return {
    recordWireCall: ({ method, ...data }) => {
      record("out", method, data);
    },
    recordInEvent: (kind, data) => {
      record("in", kind, data);
    },
    finish: () => events.slice(),
  };
}

function overflowFinalText(): string {
  const lines: string[] = [];
  for (let index = 1; index <= 180; index += 1) {
    lines.push(
      `${String(index).padStart(4, "0")} overflow pagination line with deterministic filler text.`,
    );
  }
  return lines.join("\n");
}

const STREAMING_BLOCK_ONE = "Deploy status: build is green.";
const STREAMING_BLOCK_TWO = "Rolling out to production now.";

export const deliveryTraceScenarios: Record<DeliveryTraceScenarioName, DeliveryTraceScenario> = {
  "streaming-happy": {
    name: "streaming-happy",
    steps: [
      { kind: "reply-start" },
      { kind: "partial", text: "Deploy status:" },
      { kind: "advance", ms: 300 },
      { kind: "partial", text: STREAMING_BLOCK_ONE },
      { kind: "advance", ms: 300 },
      { kind: "block-final", text: STREAMING_BLOCK_ONE },
      { kind: "partial", text: STREAMING_BLOCK_TWO },
      { kind: "advance", ms: 300 },
      { kind: "final", text: `${STREAMING_BLOCK_ONE}\n\n${STREAMING_BLOCK_TWO}` },
      { kind: "idle" },
    ],
  },
  "final-only": {
    name: "final-only",
    steps: [
      { kind: "reply-start" },
      { kind: "final", text: "All checks passed." },
      { kind: "idle" },
    ],
  },
  "cancel-mid-stream": {
    name: "cancel-mid-stream",
    steps: [
      { kind: "reply-start" },
      { kind: "partial", text: "Working on the fix" },
      { kind: "advance", ms: 300 },
      { kind: "partial", text: "Working on the fix: patching now." },
      { kind: "advance", ms: 300 },
      { kind: "cancel" },
      { kind: "idle" },
    ],
  },
  "rate-limit-during-preview": {
    name: "rate-limit-during-preview",
    steps: [
      { kind: "reply-start" },
      { kind: "partial", text: "Collecting logs" },
      { kind: "advance", ms: 300 },
      { kind: "wire-fault", fault: "rate-limit", retryAfterMs: 1000 },
      { kind: "partial", text: "Collecting logs from the gateway." },
      { kind: "advance", ms: 1100 },
      { kind: "partial", text: "Collecting logs from the gateway. Found the failure." },
      { kind: "advance", ms: 300 },
      { kind: "final", text: "Collecting logs from the gateway. Found the failure." },
      { kind: "idle" },
    ],
  },
  "media-with-caption": {
    name: "media-with-caption",
    steps: [
      { kind: "reply-start" },
      {
        kind: "final",
        text: "Here is the requested chart.",
        mediaUrls: ["https://example.com/chart.png"],
      },
      { kind: "idle" },
    ],
  },
  "overflow-pagination": {
    name: "overflow-pagination",
    steps: [
      { kind: "reply-start" },
      { kind: "partial", text: "Generating the full report." },
      { kind: "advance", ms: 300 },
      { kind: "final", text: overflowFinalText() },
      { kind: "idle" },
    ],
  },
};

export type DeliveryTraceDispatch = (step: DeliveryTraceInStep) => void | Promise<void>;

const DELIVERY_TRACE_EPOCH_MS = Date.UTC(2026, 0, 1);

export async function runDeliveryTraceScenario(params: {
  scenario: DeliveryTraceScenario;
  setup: (recorder: WireRecorder) => DeliveryTraceDispatch | Promise<DeliveryTraceDispatch>;
  normalize?: TraceNormalizer;
}): Promise<TraceEvent[]> {
  vi.useFakeTimers({ now: DELIVERY_TRACE_EPOCH_MS });
  try {
    const recorder = createWireRecorder();
    const dispatch = await params.setup(recorder);
    for (const step of params.scenario.steps) {
      if (step.kind === "advance") {
        await vi.advanceTimersByTimeAsync(step.ms);
        continue;
      }
      const { kind, ...data } = step;
      recorder.recordInEvent(kind, Object.keys(data).length > 0 ? data : undefined);
      await dispatch(step);
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(0);
    const events = recorder.finish();
    return params.normalize ? events.map(params.normalize) : events;
  } finally {
    vi.useRealTimers();
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

export function serializeDeliveryTrace(events: readonly TraceEvent[]): string {
  const lines = events.map((event) => {
    const data = event.data === undefined ? "" : `,"data":${canonicalJson(event.data)}`;
    return `{"seq":${event.seq},"at":${event.at},"dir":${JSON.stringify(event.dir)},"kind":${JSON.stringify(event.kind)}${data}}`;
  });
  return `${lines.join("\n")}\n`;
}

const TRACE_UPDATE_ENV = "OPENCLAW_TRACE_UPDATE";

export function expectDeliveryTraceMatchesGolden(params: {
  goldenUrl: URL;
  events: readonly TraceEvent[];
}): void {
  const goldenPath = fileURLToPath(params.goldenUrl);
  const actual = serializeDeliveryTrace(params.events);
  if (process.env[TRACE_UPDATE_ENV] === "1") {
    mkdirSync(path.dirname(goldenPath), { recursive: true });
    writeFileSync(goldenPath, actual, "utf8");
    return;
  }
  let golden: string;
  try {
    golden = readFileSync(goldenPath, "utf8");
  } catch {
    throw new Error(
      `Missing delivery trace golden ${goldenPath}. Record it with ${TRACE_UPDATE_ENV}=1.`,
    );
  }
  const normalizeEol = (text: string) => text.replace(/\r\n/g, "\n");
  expect(
    normalizeEol(actual),
    `delivery trace drifted from ${path.basename(goldenPath)}; if the new wire behavior is intended, refresh with ${TRACE_UPDATE_ENV}=1`,
  ).toBe(normalizeEol(golden));
}
