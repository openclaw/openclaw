// Run with node --expose-gc --import ./scripts/tsx.mjs scripts/perf/codex-retained-request-stringify.ts
// Pass full|mixed allocation|timing [directory with base-inference-{context,dispatch}.ts].
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { HeapProfiler } from "node:inspector/promises";
import { Session } from "node:inspector/promises";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { loadavg } from "node:os";
import { join } from "node:path";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

const [workload = "full", mode = "allocation", baseline] = process.argv.slice(2);
assert(workload === "full" || workload === "mixed");
assert(mode === "allocation" || mode === "timing");
const ownerUrl = (file: string) =>
  new URL(`../../extensions/codex/src/app-server/${file}.ts?baseline`, import.meta.url).href;
const owners = new Map(
  ["inference-context", "inference-dispatch"].map((file) => [ownerUrl(file), file]),
);
const hooks = baseline
  ? registerHooks({
      load(url, context, nextLoad) {
        const file = owners.get(url);
        return file
          ? {
              format: "module",
              source: stripTypeScriptTypes(readFileSync(join(baseline, `base-${file}.ts`), "utf8")),
              shortCircuit: true,
            }
          : nextLoad(url, context);
      },
    })
  : undefined;
const candidate = {
  context: await import("../../extensions/codex/src/app-server/inference-context.js"),
  dispatch: await import("../../extensions/codex/src/app-server/inference-dispatch.js"),
};
const revisions = new Map<string, typeof candidate>();
if (baseline) {
  revisions.set("baseline", {
    context: await import(ownerUrl("inference-context")),
    dispatch: await import(ownerUrl("inference-dispatch")),
  });
}
hooks?.deregister();
revisions.set("candidate", candidate);

const tools = Array.from({ length: 128 }, (_, index) => ({
  type: "function",
  name: `tool_${index}`,
  description: "Synthetic function with detailed input and output. ".repeat(6),
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, limit: { type: "integer" } },
    required: ["path"],
    additionalProperties: false,
  },
}));
async function makeWorkload(api: typeof candidate) {
  const { CODEX_INFERENCE_GENERATION_KEY, createCodexInferenceContext } = api.context;
  const context = createCodexInferenceContext(() => {});
  const dispatch = api.dispatch.createCodexInferenceDispatch({ context, assertCurrent: () => {} });
  const signal = new AbortController().signal;
  const threadId = "synthetic";
  const text = "Local guidance and workspace context.\n".repeat(128);
  const turn = await context.register({ threadId, text, signal, assertCurrent: () => {} });
  const request = {
    type: "response.create",
    model: "synthetic-model",
    tools,
    prompt_cache_key: threadId,
    client_metadata: {
      "x-codex-turn-metadata": JSON.stringify({
        thread_id: threadId,
        request_kind: "turn",
        [CODEX_INFERENCE_GENERATION_KEY]: turn.generation,
      }),
    },
  };
  const result = { type: "function_call_output", call_id: "call", output: "Synthetic result\n" };
  const full = Buffer.from(
    JSON.stringify({
      ...request,
      input: [
        { type: "additional_tools", role: "developer", tools: tools.slice(0, 24) },
        ...Array.from({ length: 32 }, (_, index) => ({
          ...result,
          call_id: `call_${index}`,
          output: "Synthetic request history output, including escaped text.\n".repeat(84),
        })),
      ],
    }),
  );
  const delta = Buffer.from(
    JSON.stringify({ ...request, previous_response_id: "response", input: [result] }),
  );
  return {
    context,
    fullBytes: full.length,
    deltaBytes: delta.length,
    async send(count: number) {
      let forwardedBytes = 0;
      for (let index = 0; index < count; index++) {
        const wire = workload === "mixed" && index % 2 === 1 ? delta : full;
        const prepared = await dispatch.prepare(wire, "/responses", {}, signal, "websocket");
        forwardedBytes += prepared.bytes.length;
        prepared.release();
      }
      return forwardedBytes;
    },
  };
}

function retentionBytes(node: HeapProfiler.SamplingHeapProfileNode): number {
  return node.callFrame.functionName === "retainRequest"
    ? sumSampledHeapBytes(node)
    : node.children.reduce((sum, child) => sum + retentionBytes(child), 0);
}

const count = 320;
for (let sample = 0; sample < 7; sample++) {
  for (const [revision, api] of revisions) {
    const run = await makeWorkload(api);
    const warmForwardedBytes = await run.send(48);
    globalThis.gc?.();
    const inspector = new Session();
    if (mode === "allocation") {
      await startCollectedHeapSampling(inspector, 1024);
    }
    const start = performance.now();
    const forwardedBytes = await run.send(count);
    const elapsedMs = performance.now() - start;
    let sampled: { total: number; retention: number } | undefined;
    if (mode === "allocation") {
      try {
        const { profile } = await inspector.post("HeapProfiler.stopSampling");
        sampled = {
          total: sumSampledHeapBytes(profile.head),
          retention: retentionBytes(profile.head),
        };
      } finally {
        inspector.disconnect();
      }
    }
    run.context.close();
    assert.equal(forwardedBytes / count, warmForwardedBytes / 48);
    console.log(
      JSON.stringify({
        revision,
        workload,
        mode,
        sample,
        count,
        fullBytes: run.fullBytes,
        deltaBytes: run.deltaBytes,
        forwardedBytes,
        sampled,
        elapsedMs: mode === "timing" ? elapsedMs : undefined,
        load: loadavg(),
      }),
    );
  }
}
