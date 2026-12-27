import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadavg } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import type { ChatItem } from "../src/lib/chat/chat-types.ts";
import type { groupChatDisplayItems } from "../src/pages/chat/chat-thread-display.ts";

const props = { messages: [], showToolCalls: true, stream: null, streamStartedAt: null };
const modes = ["fresh", "cached", "live", "liveFresh"] as const;
const root = fileURLToPath(new URL("../", import.meta.url));
const server = await createServer({
  root,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true, include: [] },
});

function workload(
  ids: string[],
  mode: (typeof modes)[number],
  display: typeof groupChatDisplayItems,
) {
  const fields = { timestamp: 1700000000000, runId: "run" };
  const text = (id: string) => ({ type: "text", text: `line ${id}` });
  const assistant = {
    role: "assistant",
    ...fields,
    ...(mode.startsWith("live") ? { __openclawToolStreamLive: true } : {}),
    activity: ids.map((id) => ({
      itemId: `tool:${id}`,
      toolCallId: id,
      name: "custom",
      kind: "tool",
      title: `Check ${id}`,
      phase: "end",
      status: "completed",
    })),
    content: [
      ...ids.flatMap((id) => [
        text(id),
        { type: "tool_call", id, name: "custom", arguments: { id } },
      ]),
      text("end"),
    ],
  };
  const results = ids.map((id) => ({
    role: "toolResult",
    ...fields,
    content: [
      { type: "tool_result", id, name: "custom", text: JSON.stringify({ exitCode: 0, id }) },
    ],
  }));
  const wrap = (source: typeof assistant): ChatItem[] =>
    [source, ...results].map((message, i) => ({ kind: "message", message, key: `k${i}` }));
  if (mode !== "fresh") {
    display(props, wrap(assistant));
  }
  return wrap(mode === "liveFresh" ? structuredClone(assistant) : assistant);
}

try {
  const thread = await server.ssrLoadModule("/src/pages/chat/chat-thread-display.ts");
  const display: typeof groupChatDisplayItems = thread.groupChatDisplayItems;
  assert.equal(typeof display, "function");
  const loadBefore = loadavg();
  const rows = [];
  for (const calls of [1, 32, 128]) {
    const ids = Array.from({ length: calls }, (_, i) => `id${i}`);
    const expected = ids.flatMap((id) => [
      { messages: [{ message: { content: [{ type: "text", text: `line ${id}` }] } }] },
      {
        messages: [
          {
            message: {
              activity: [{ toolCallId: id }],
              content: [
                { type: "tool_call", id },
                { type: "tool_result", id, exitCode: 0 },
              ],
            },
          },
        ],
      },
    ]);
    expected.push({ messages: [{ message: { content: [{ type: "text", text: "line end" }] } }] });
    for (const mode of modes) {
      const samples: number[] = [];
      let digest: string | undefined;
      for (let i = -5; i < 20; i++) {
        const input = workload(ids, mode, display);
        const start = performance.now();
        const groups = display(props, input);
        const elapsed = performance.now() - start;
        if (i === -5) {
          assert.equal(groups.length, expected.length);
          assert.partialDeepStrictEqual(groups, expected);
        }
        const hash = createHash("sha256").update(JSON.stringify(groups)).digest("hex");
        digest ??= hash;
        assert.equal(hash, digest);
        if (i >= 0) {
          samples.push(elapsed);
        }
      }
      const sorted = samples.toSorted((a, b) => a - b);
      rows.push({ calls, mode, digest, medianMs: sorted[9], p95Ms: sorted[18], samples });
    }
  }
  console.log(JSON.stringify({ node: process.version, loadBefore, loadAfter: loadavg(), rows }));
} finally {
  await server.close();
}
