import assert from "node:assert/strict";
import { loadavg } from "node:os";
import { getPublishedRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import {
  createBrowserToolSchema,
  resolveBrowserToolCapabilities,
} from "../../extensions/browser/src/browser-tool.schema.js";
import { finalizeAgentTools } from "../../src/agents/agent-tools.finalize.js";
import type { AnyAgentTool } from "../../src/agents/agent-tools.types.js";
import { execSchema, processSchema } from "../../src/agents/bash-tools.schemas.js";
import { createCronToolSchema } from "../../src/agents/tools/cron-tool-schema.js";
import { createShowWidgetTool } from "../../src/canvas/widget-tool.js";
import { createPluginMetadataSnapshotFixture } from "../../src/plugins/plugin-metadata.test-support.js";
import { setPluginToolMeta } from "../../src/plugins/tool-metadata.js";

const schemas = [
  ["exec", execSchema],
  ["process", processSchema],
  ["automations", createCronToolSchema({ management: true })],
  ["browser", createBrowserToolSchema(resolveBrowserToolCapabilities())],
] as const;
const staticTools: AnyAgentTool[] = schemas.map(([name, parameters]) => ({
  name,
  label: name,
  description: name,
  parameters,
  execute: async () => ({ content: [], details: {} }),
}));
setPluginToolMeta(staticTools[3]!, { pluginId: "browser", optional: false });

function measure(
  index: number,
  metadataSnapshot: ReturnType<typeof createPluginMetadataSnapshotFixture>,
) {
  const sessionId = `schema-bench-${index % 80}`;
  const tools = [
    ...staticTools,
    createShowWidgetTool({ sessionId, agentSessionKey: `agent:main:webchat:${sessionId}` }),
  ];
  const start = performance.now();
  const finalized = finalizeAgentTools({
    tools,
    modelProvider: "anthropic",
    preparedModelRuntime: { metadataSnapshot },
    hookContext: { agentId: "main", sessionId },
    wrapBeforeToolCallHook: false,
  });
  const fingerprints = finalized.map(({ parameters }) => {
    const published = getPublishedRuntimeToolInputSchema(parameters);
    assert(published);
    return [published.json, published.fingerprint, published.canonicalFingerprint];
  });
  return { microseconds: (performance.now() - start) * 1000, fingerprints };
}

function summarize(samples: number[]) {
  samples.sort((a, b) => a - b);
  return {
    min: samples[0],
    median: samples[Math.floor(samples.length * 0.5)],
    p95: samples[Math.ceil(samples.length * 0.95) - 1],
    max: samples.at(-1),
  };
}

const snapshot = () => createPluginMetadataSnapshotFixture({ plugins: [{ id: "browser" }] });
const generation = snapshot();
const expected = measure(0, generation).fingerprints;
for (let index = 0; index < 200; index++) {
  measure(index, generation);
}
const warm = Array.from({ length: 1000 }, (_, index) => {
  const result = measure(index, generation);
  assert.deepEqual(result.fingerprints, expected);
  return result.microseconds;
});
const cold = Array.from({ length: 50 }, (_, index) => {
  const result = measure(index, snapshot());
  assert.deepEqual(result.fingerprints, expected);
  return result.microseconds;
});
console.log(
  JSON.stringify({
    node: process.version,
    load: loadavg(),
    cold: summarize(cold),
    warm: summarize(warm),
    fingerprints: expected.map(([, raw, canonical]) => [raw, canonical]),
  }),
);
