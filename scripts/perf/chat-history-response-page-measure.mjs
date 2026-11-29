/**
 * Compare response budgeting on two source revisions (not end-to-end RPC latency):
 * node --expose-gc --import ./scripts/tsx.mjs scripts/perf/chat-history-response-page-measure.mjs \
 *   --base-source <baseline-module.ts> [--iterations 400] [--pairs 5] [--allocation]
 * The baseline module must export prepareChatHistoryResponsePage with its own budget owner.
 * Use an unchanged source snapshot with relative imports resolved to its checkout.
 * Run timing and allocation separately; --reverse counterbalances the initial arm.
 * An unchanged source is an A/A control only without --fullness, which compares
 * two different operations even when both modules come from the same revision.
 * Pages contain text, tool calls/results, images, activity, and transcript positions.
 * Before timing, compare full JSON responses for fit/tail/anchor/oversized cases.
 * Add --encode to include worker response encoding; --messages 300 --text-repeats 512
 * models repeated large-tool-result pages. Allocation is sampled separately from CPU.
 * Use --response-bytes 524288 for the transport page cap (default: 6 MiB).
 * Use --messages 20000 --group-size 50 --anchor to model an anchored long history.
 * Use --count-json to count measured items, their UTF-8 bytes, and sequence lookups.
 * Use --fullness to compare the discarded full-response budget check with the
 * candidate selection-only predicate. This measures the owner check, not RPC latency.
 * Example: --fullness --messages 600 --text-repeats 120 --response-bytes 524288
 *   --iterations 500 --pairs 2 (repeat with --allocation for sampled allocation).
 * Accept only equivalent responses/fullness decisions with lower CPU or allocation;
 * report absolute GC deltas separately and use matched controls before alleging harm.
 */
import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { loadavg } from "node:os";
import { resolve } from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import * as candidate from "../../src/gateway/chat-history-response-page.ts";
import { jsonUtf8Bytes } from "../../src/infra/json-utf8-bytes.ts";

const { values } = parseArgs({
  options: {
    "base-source": { type: "string" },
    iterations: { type: "string", default: "400" },
    pairs: { type: "string", default: "5" },
    allocation: { type: "boolean", default: false },
    reverse: { type: "boolean", default: false },
    encode: { type: "boolean", default: false },
    fullness: { type: "boolean", default: false },
    "differential-only": { type: "boolean", default: false },
    messages: { type: "string" },
    "group-size": { type: "string", default: "1" },
    anchor: { type: "boolean", default: false },
    "count-json": { type: "boolean", default: false },
    "text-repeats": { type: "string", default: "64" },
    "response-bytes": { type: "string", default: String(6 * 1024 * 1024) },
  },
});
assert(global.gc, "Run with --expose-gc");
assert(values["base-source"], "Provide --base-source");
const iterations = Number(values.iterations);
const pairs = Number(values.pairs);
const groupSize = Number(values["group-size"]);
assert(Number.isSafeInteger(iterations) && iterations > 0);
assert(Number.isSafeInteger(pairs) && pairs > 0);
assert(Number.isSafeInteger(groupSize) && groupSize > 0);
assert(!(values.encode && values.fullness), "Choose either --encode or --fullness");
assert(!(values["count-json"] && (values.encode || values.fullness)));
const method = values.encode ? "encodeChatHistoryResponsePage" : "prepareChatHistoryResponsePage";
const base = await import(pathToFileURL(resolve(values["base-source"])).href);
const arms = values.fullness
  ? {
      base: (page, options) =>
        base.prepareChatHistoryResponsePage(page, options).omission?.byteLimited === true,
      candidate: candidate.isChatHistoryResponsePageByteLimited,
    }
  : { base: base[method], candidate: candidate[method] };
const params = {
  entry: undefined,
  maxHistoryBytes: 6 * 1024 * 1024,
  responseHistoryBytes: Number(values["response-bytes"]),
  encodeResponse: true,
};
const fixtures = (values.messages ? [Number(values.messages)] : [200, 2000]).map((count) => {
  const messages = Array.from({ length: count }, (_, index) => ({
    role: index % 3 === 0 ? "user" : index % 3 === 1 ? "assistant" : "toolResult",
    timestamp: 1_700_000_000_000 + index,
    content: [
      {
        type: "text",
        text: `Synthetic history ${index}: ${"output 🦞 ".repeat(Number(values["text-repeats"]))}`,
      },
      ...(index % 3 === 1
        ? [{ type: "toolCall", id: `call-${index}`, name: "read", arguments: { path: "fixture" } }]
        : []),
      ...(index % 20 === 0
        ? [{ type: "image", mimeType: "image/png", data: "YWJj".repeat(1024) }]
        : []),
    ],
    __openclaw: {
      id: `message-${index}`,
      seq: Math.floor(index / groupSize) + 1,
      transcriptPosition: {
        source: "synthetic",
        rawSeq: index + 1,
        ...(values.fullness && index % 3 === 2
          ? {
              activity: {
                afterRawSeq: index - 1,
                scopeId: `scope-${Math.floor(index / 30)}`,
                startOrder: index % 30,
              },
            }
          : {}),
      },
    },
  }));
  return {
    messages,
    activity: messages.flatMap((message, index) =>
      index % 3 === 2 ? [{ messageId: message["__openclaw"].id, items: [] }] : [],
    ),
    pagination: {
      offset: 0,
      totalMessages: Math.ceil(count / groupSize),
      rawPageMessages: Math.ceil(count / groupSize),
    },
  };
});
// The retired input-byte diagnostic is not part of the client response. Every
// other field, including omission counts and all continuation fields, stays exact.
function responseJson(result) {
  const value = structuredClone(result);
  delete value.omission?.normalizedBytes;
  delete value.encodedResponse?.omission?.normalizedBytes;
  return JSON.stringify(value);
}
let byteComparisons = 0;
for (const fixture of fixtures) {
  const oversized = structuredClone(fixture);
  for (const index of [0, 1, 2, fixture.messages.length - 1]) {
    oversized.messages[index].content = [{ type: "text", text: "x".repeat(150_000) }];
  }
  oversized.messages[1]["__openclaw"].seq = oversized.messages[2]["__openclaw"].seq = 1;
  for (const page of [fixture, oversized]) {
    const inputBytes = JSON.stringify(page);
    for (const responseHistoryBytes of [512 * 1024, 6 * 1024 * 1024]) {
      for (const messageId of [undefined, "message-1"]) {
        const options = { ...params, responseHistoryBytes, messageId };
        assert.equal(
          responseJson(candidate[method](page, options)),
          responseJson(base[method](page, options)),
        );
        if (values.fullness) {
          const full = arms.candidate(page, options);
          assert.equal(typeof full, "boolean");
          assert.equal(full, arms.base(page, options));
        }
        assert.equal(JSON.stringify(page), inputBytes);
        byteComparisons++;
      }
    }
  }
}
// Exercise lazy selection across both cursor directions, replacement-induced
// group splits, missing anchors and sequence maps, at exact and tiny budgets.
if (values["differential-only"]) {
  const savedNow = Date.now;
  Date.now = () => 1_700_000_000_000;
  try {
    for (let variant = 0; variant < 8; variant++) {
      const page = structuredClone(fixtures[0]);
      page.messages = page.messages.slice(0, variant === 0 ? 0 : 24);
      page.pagination = { offset: 0, totalMessages: 24, rawPageMessages: page.messages.length };
      for (const [index, message] of page.messages.entries()) {
        message["__openclaw"].seq = variant % 2 ? Math.floor(index / 3) + 1 : index + 1;
        message.content[0].text = ['short 漢字🦞\n"\\', "t".repeat(60_000), "z".repeat(180_000)][
          index % 3
        ];
        if (variant === 3 && index % 3 === 1) {
          // The unavailable sentinel loses its sequence and splits this source group.
          message["__openclaw"].id = "i".repeat(140_000) + index;
        }
        if (variant === 4) {
          delete message["__openclaw"].seq;
        }
        if (variant === 5) {
          (page.pagination.messageSequences ??= {})[`id:${message["__openclaw"].id}`] =
            Math.floor(index / 4) + 1;
        }
        if (variant === 6) {
          message.content = [{ type: "image", data: "YWJj".repeat(index % 2 ? 40_000 : 512) }];
        }
      }
      const exactBytes = base.prepareChatHistoryResponsePage(page, {
        ...params,
        responseHistoryBytes: 6 * 1024 * 1024,
      }).messagesBytes;
      for (const responseHistoryBytes of [
        64,
        512,
        4096,
        32768,
        131072,
        524288,
        6 * 1024 * 1024,
        exactBytes - 1,
        exactBytes,
        exactBytes + 1,
      ]) {
        for (const messageId of [undefined, "message-0", "message-10", "message-23", "missing"]) {
          for (const direction of [undefined, "older", "newer"]) {
            page.anchor = {
              sessionId: "fixture",
              source: "synthetic",
              direction,
              hasOlder: false,
              hasNewer: false,
              oldestMessageId: page.messages[0]?.["__openclaw"].id,
              newestMessageId: page.messages.at(-1)?.["__openclaw"].id,
            };
            const options = { ...params, responseHistoryBytes, messageId };
            assert.equal(
              responseJson(candidate[method](page, options)),
              responseJson(base[method](page, options)),
              `variant=${variant} budget=${responseHistoryBytes} anchor=${messageId} direction=${direction}`,
            );
            assert.equal(
              candidate.isChatHistoryResponsePageByteLimited(page, options),
              base.prepareChatHistoryResponsePage(page, options).omission?.byteLimited === true,
            );
            byteComparisons++;
          }
        }
      }
    }
  } finally {
    Date.now = savedNow;
  }
  console.log(JSON.stringify({ byteComparisons }));
  process.exit(0);
}
function sampledBytes(node) {
  return node.selfSize + node.children.reduce((sum, child) => sum + sampledBytes(child), 0);
}
const rows = [];
for (const fixture of fixtures) {
  const options = {
    ...params,
    messageId: values.anchor ? `message-${Math.floor(fixture.messages.length / 2)}` : undefined,
  };
  if (values["count-json"]) {
    for (const [arm, prepare] of Object.entries(arms)) {
      const measured = new Set();
      let calls = 0;
      let bytes = 0;
      let sequenceReads = 0;
      const page = prepare(
        fixture,
        options,
        (message) => {
          sequenceReads++;
          return message?.["__openclaw"]?.seq;
        },
        (value) => {
          calls++;
          measured.add(value);
          const size = jsonUtf8Bytes(value);
          bytes += size;
          return size;
        },
      );
      rows.push({
        messages: fixture.messages.length,
        arm,
        calls,
        bytes,
        repeatedInputs: calls - measured.size,
        sequenceReads,
        messagesBytes: page.messagesBytes,
      });
    }
    continue;
  }
  for (const prepare of Object.values(arms)) {
    for (let index = 0; index < 50; index++) {
      prepare(fixture, options);
    }
  }
  for (let pair = 0; pair < pairs; pair++) {
    const order =
      (pair + Number(values.reverse)) % 2 === 0 ? ["base", "candidate"] : ["candidate", "base"];
    for (const arm of order) {
      global.gc();
      await setImmediate();
      const hostLoad = loadavg();
      const pauses = [];
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          pauses.push({ ms: entry.duration, kind: entry.detail.kind });
        }
      });
      observer.observe({ entryTypes: ["gc"] });
      let inspector;
      if (values.allocation) {
        inspector = new Session();
        inspector.connect();
        await inspector.post("HeapProfiler.startSampling", {
          samplingInterval: 32768,
          includeObjectsCollectedByMajorGC: true,
          includeObjectsCollectedByMinorGC: true,
        });
      }
      const cpuStart = process.threadCpuUsage();
      const start = performance.now();
      let bytes = 0;
      let fullPages = 0;
      for (let index = 0; index < iterations; index++) {
        const result = arms[arm](fixture, options);
        if (values.fullness) {
          fullPages += Number(result);
        } else {
          bytes += values.encode
            ? result.encodedResponse.messages.byteLength
            : result.messagesBytes;
        }
      }
      const elapsedMs = performance.now() - start;
      const cpu = process.threadCpuUsage(cpuStart);
      let allocatedBytes;
      if (inspector) {
        allocatedBytes = sampledBytes(
          (await inspector.post("HeapProfiler.stopSampling")).profile.head,
        );
        inspector.disconnect();
      }
      await setImmediate();
      await setImmediate();
      observer.disconnect();
      rows.push({
        messages: fixture.messages.length,
        pair: pair + 1,
        arm,
        iterations,
        hostLoad,
        ...(values.fullness ? { fullPages } : { bytes }),
        ...(values.allocation
          ? { allocatedBytes }
          : {
              elapsedMs,
              threadCpuUs: cpu.user + cpu.system,
              pauses,
            }),
      });
    }
  }
}
console.log(
  JSON.stringify(
    {
      node: process.version,
      responseHistoryBytes: params.responseHistoryBytes,
      mode: values["count-json"] ? "counts" : values.allocation ? "allocation" : "timing",
      operation: values.fullness ? "fullness" : method,
      byteComparisons,
      rows,
    },
    null,
    2,
  ),
);
