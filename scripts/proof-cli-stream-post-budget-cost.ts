import "./proof-isolated-state.js";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Worker } from "node:worker_threads";
import { CLI_STREAM_JSON_OUTPUT_LIMITS } from "../src/agents/cli-output-stream-limits.js";
import { createCliJsonlStreamingParser } from "../src/agents/cli-output-stream.js";

const SESSION_ID = "proof-post-budget-cost";
const SUSTAINED_VOLUMES_BYTES = [16 * 1024 * 1024, 64 * 1024 * 1024, 256 * 1024 * 1024];
const HEADLINE_BYTES = 64 * 1024 * 1024;
const ROUNDS_PER_VOLUME = 3;
const RSS_SAMPLE_EVERY_ITERATIONS = 64;
const MAX_SECONDS_PER_MIB = 0.25;
const MAX_RSS_GROWTH_RATIO = 0.25;
const MAX_COST_SCALING_RATIO = 2;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`proof assertion failed: ${message}`);
  }
}

function forceGarbageCollection(): void {
  setFlagsFromString("--expose-gc");
  try {
    const gc = runInNewContext("gc") as () => void;
    gc();
    gc();
  } finally {
    setFlagsFromString("--no-expose-gc");
  }
}

const retainedForMeasurement: unknown[] = [];

function textDeltaFrame(text: string): string {
  return JSON.stringify({
    type: "stream_event",
    parent_tool_use_id: null,
    session_id: SESSION_ID,
    event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text } },
  });
}

function toolUseFrame(index: number, inputChars: number): string {
  return JSON.stringify({
    type: "assistant",
    parent_tool_use_id: null,
    session_id: SESSION_ID,
    message: {
      id: `msg_post_budget_${index}`,
      content: [
        {
          type: "tool_use",
          id: `toolu_post_budget_${index}`,
          name: "Bash",
          input: { command: `rg -n "pattern-${index}"`, description: "d".repeat(inputChars) },
        },
      ],
    },
  });
}

function toolResultFrame(index: number, payloadChars: number): string {
  return JSON.stringify({
    type: "user",
    parent_tool_use_id: null,
    session_id: SESSION_ID,
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: `toolu_post_budget_${index}`,
          content: [{ type: "text", text: "r".repeat(payloadChars) }],
        },
      ],
    },
  });
}

function assistantMessageFrame(index: number, textChars: number): string {
  return JSON.stringify({
    type: "assistant",
    parent_tool_use_id: null,
    session_id: SESSION_ID,
    message: {
      id: `msg_post_budget_${index}`,
      role: "assistant",
      content: [{ type: "text", text: `${index}:${"a".repeat(textChars)}` }],
    },
  });
}

type Sinks = {
  assistantDeltas: number;
  toolStarts: number;
  toolResults: number;
};

function createCountingParser(sinks: Sinks) {
  return createCliJsonlStreamingParser({
    backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
    providerId: "claude-cli",
    onAssistantDelta: () => {
      sinks.assistantDeltas += 1;
    },
    onToolUseStart: () => {
      sinks.toolStarts += 1;
    },
    onToolResult: () => {
      sinks.toolResults += 1;
    },
  });
}

type Parser = ReturnType<typeof createCountingParser>;

function exhaustBudget(parser: Parser): void {
  let streamed = 0;
  const cap = 4 * CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars;
  for (let index = 0; parser.getErrorText() === null && streamed <= cap; index += 1) {
    const chunk =
      `${textDeltaFrame(`step ${index} `)}\n` +
      `${toolResultFrame(index, 4_096)}\n` +
      `${assistantMessageFrame(index, 64 * 1024)}\n`;
    streamed += chunk.length;
    parser.push(chunk);
  }
  const errorText = parser.getErrorText();
  if (
    !errorText?.includes(`JSONL output exceeded ${CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars}`)
  ) {
    throw new Error(
      `exhaustBudget: ${streamed} characters streamed without spending the character budget (error text ${JSON.stringify(errorText)}); the measured window would start before exhaustion`,
    );
  }
}

type RoundSample = {
  label: string;
  targetBytes: number;
  streamedBytes: number;
  lines: number;
  seconds: number;
  rssBeforeBytes: number;
  rssPeakBytes: number;
  rssAfterBytes: number;
  heapAfterDeltaBytes: number;
  postBudgetAssistantDeltas: number;
  postBudgetToolStarts: number;
  postBudgetToolResults: number;
};

function measureRound(label: string, targetBytes: number): RoundSample {
  const sinks: Sinks = { assistantDeltas: 0, toolStarts: 0, toolResults: 0 };
  const parser = createCountingParser(sinks);
  retainedForMeasurement.push(parser);
  exhaustBudget(parser);
  const atBudget = { ...sinks };

  forceGarbageCollection();
  const rssBefore = process.memoryUsage.rss();
  const heapBefore = process.memoryUsage().heapUsed;
  let rssPeak = rssBefore;

  let streamedBytes = 0;
  let lines = 0;
  const startedAt = process.hrtime.bigint();
  for (let index = 0; streamedBytes < targetBytes; index += 1) {
    const chunk =
      `${textDeltaFrame(`late ${index} `)}\n` +
      `${toolUseFrame(index, 512)}\n` +
      `${toolResultFrame(index, 8_192)}\n`;
    streamedBytes += chunk.length;
    lines += 3;
    parser.push(chunk);
    if (index % RSS_SAMPLE_EVERY_ITERATIONS === 0) {
      const rss = process.memoryUsage.rss();
      if (rss > rssPeak) {
        rssPeak = rss;
      }
    }
  }
  const elapsedNs = process.hrtime.bigint() - startedAt;

  const rssAfterStream = process.memoryUsage.rss();
  if (rssAfterStream > rssPeak) {
    rssPeak = rssAfterStream;
  }
  forceGarbageCollection();
  const rssAfter = process.memoryUsage.rss();
  const heapAfterDelta = process.memoryUsage().heapUsed - heapBefore;

  return {
    label,
    targetBytes,
    streamedBytes,
    lines,
    seconds: Number(elapsedNs) / 1e9,
    rssBeforeBytes: rssBefore,
    rssPeakBytes: rssPeak,
    rssAfterBytes: rssAfter,
    heapAfterDeltaBytes: heapAfterDelta,
    postBudgetAssistantDeltas: sinks.assistantDeltas - atBudget.assistantDeltas,
    postBudgetToolStarts: sinks.toolStarts - atBudget.toolStarts,
    postBudgetToolResults: sinks.toolResults - atBudget.toolResults,
  };
}

function mib(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function median(values: number[]): number {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

function startHeartbeat(): Worker {
  return new Worker(
    `const { parentPort } = require('node:worker_threads');
     const startedAt = Date.now();
     setInterval(() => {
       process.stdout.write('[post-budget-cost] still streaming, ' +
         Math.round((Date.now() - startedAt) / 1000) + 's elapsed\\n');
     }, 15_000).unref();
     setInterval(() => {}, 1 << 30);`,
    { eval: true },
  );
}

type VolumeSummary = {
  targetBytes: number;
  medianSeconds: number;
  medianSecondsPerMib: number;
  medianRssGrowthBytes: number;
};

function main(): void {
  const heartbeat = startHeartbeat();
  try {
    const warmup = measureRound("warm-up (discarded)", HEADLINE_BYTES);
    console.log(
      `[post-budget-cost] warm-up discarded: ${mib(warmup.streamedBytes)} MiB in ${warmup.seconds.toFixed(3)}s`,
    );
    console.log(
      `[post-budget-cost] ${SUSTAINED_VOLUMES_BYTES.map(mib).join("/")} MiB of post-budget stream-json, ` +
        `${ROUNDS_PER_VOLUME} rounds each; the ${CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars}-char turn budget ` +
        "is spent before the clock starts, so every sample is post-budget work only",
    );
    console.log(
      "volume_MiB\tround\tseconds\ts/MiB\tMiB/s\trss_before_MiB\trss_peak_MiB\trss_after_MiB\trss_growth_MiB\tlines\tdeltas\ttool_starts\ttool_results",
    );

    const rounds: RoundSample[] = [];
    const summaries: VolumeSummary[] = [];
    for (const targetBytes of SUSTAINED_VOLUMES_BYTES) {
      const volumeRounds: RoundSample[] = [];
      for (let round = 1; round <= ROUNDS_PER_VOLUME; round += 1) {
        const sample = measureRound(`round ${round}`, targetBytes);
        volumeRounds.push(sample);
        rounds.push(sample);
        const perMib = sample.seconds / (sample.streamedBytes / (1024 * 1024));
        console.log(
          [
            mib(sample.targetBytes),
            sample.label,
            sample.seconds.toFixed(3),
            perMib.toFixed(4),
            (1 / perMib).toFixed(1),
            mib(sample.rssBeforeBytes),
            mib(sample.rssPeakBytes),
            mib(sample.rssAfterBytes),
            mib(sample.rssPeakBytes - sample.rssBeforeBytes),
            String(sample.lines),
            String(sample.postBudgetAssistantDeltas),
            String(sample.postBudgetToolStarts),
            String(sample.postBudgetToolResults),
          ].join("\t"),
        );
      }
      const medianSeconds = median(volumeRounds.map((sample) => sample.seconds));
      summaries.push({
        targetBytes,
        medianSeconds,
        medianSecondsPerMib: medianSeconds / (targetBytes / (1024 * 1024)),
        medianRssGrowthBytes: median(
          volumeRounds.map((sample) => sample.rssPeakBytes - sample.rssBeforeBytes),
        ),
      });
    }

    for (const summary of summaries) {
      console.log(
        `[post-budget-cost] ${mib(summary.targetBytes)} MiB: median ${summary.medianSeconds.toFixed(3)}s ` +
          `(${summary.medianSecondsPerMib.toFixed(4)} s/MiB, ${(1 / summary.medianSecondsPerMib).toFixed(1)} MiB/s); ` +
          `median peak RSS growth ${mib(summary.medianRssGrowthBytes)} MiB`,
      );
    }

    const headline = summaries.find((summary) => summary.targetBytes === HEADLINE_BYTES);
    assert(headline, `no summary for the headline volume ${HEADLINE_BYTES}`);
    const costs = summaries.map((summary) => summary.medianSecondsPerMib);
    const scalingRatio = Math.max(...costs) / Math.min(...costs);
    console.log(
      `[post-budget-cost] cost per MiB across a ${Math.round(
        SUSTAINED_VOLUMES_BYTES[SUSTAINED_VOLUMES_BYTES.length - 1]! / SUSTAINED_VOLUMES_BYTES[0]!,
      )}x volume range: ${costs.map((cost) => cost.toFixed(4)).join(" -> ")} s/MiB ` +
        `(spread ${scalingRatio.toFixed(2)}x); heap delta after collection ` +
        `${rounds.map((sample) => sample.heapAfterDeltaBytes).join(", ")} bytes`,
    );

    for (const sample of rounds) {
      assert(
        sample.streamedBytes >= sample.targetBytes,
        `${sample.label}: only ${sample.streamedBytes} of ${sample.targetBytes} post-budget bytes streamed; the measurement window never filled`,
      );
      assert(
        sample.seconds > 0,
        `${sample.label}: elapsed time measured as ${sample.seconds}s; the clock did not run`,
      );
    }
    assert(
      rounds.every((sample) => sample.postBudgetToolStarts > 0 && sample.postBudgetToolResults > 0),
      `post-budget lines produced no tool events (${rounds
        .map((sample) => `${sample.postBudgetToolStarts}/${sample.postBudgetToolResults}`)
        .join(
          ", ",
        )}); the decode path under measurement did not run, so these timings describe dropped lines`,
    );
    assert(
      rounds.every((sample) => sample.postBudgetAssistantDeltas === 0),
      `post-budget lines assembled assistant text (${rounds
        .map((sample) => sample.postBudgetAssistantDeltas)
        .join(", ")}); recovery must not re-open the answer the budget closed`,
    );
    assert(
      headline.medianSecondsPerMib < MAX_SECONDS_PER_MIB,
      `post-budget decoding cost ${headline.medianSecondsPerMib.toFixed(4)} s/MiB, over the ${MAX_SECONDS_PER_MIB} s/MiB ceiling`,
    );
    for (const summary of summaries) {
      assert(
        summary.medianRssGrowthBytes < summary.targetBytes * MAX_RSS_GROWTH_RATIO,
        `peak RSS grew ${summary.medianRssGrowthBytes} bytes while streaming ${summary.targetBytes} post-budget bytes, over the ${MAX_RSS_GROWTH_RATIO} ratio`,
      );
    }
    assert(
      scalingRatio < MAX_COST_SCALING_RATIO,
      `cost per MiB varied ${scalingRatio.toFixed(2)}x across the volume sweep (${costs
        .map((cost) => cost.toFixed(4))
        .join(", ")} s/MiB); post-budget decoding is not linear in output size`,
    );

    console.log("All runtime assertions passed.");
  } finally {
    void heartbeat.terminate();
  }
}

try {
  main();
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
