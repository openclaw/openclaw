import { createEffect, createRoot, flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadStreamingMarkdown } from "../../components/markdown-live-loader.ts";
import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";

vi.hoisted(() => {
  vi.resetModules();
});

it("refreshes live Find when the Markdown renderer finishes loading", async () => {
  const source = `- Use **blue** now ${"item ".repeat(10_000)}`;
  const stream = {
    kind: "stream",
    key: "find-while-renderer-loads",
    text: source,
    startedAt: 1_000,
    isStreaming: true,
  } satisfies Extract<ChatItem, { kind: "stream" }>;
  const search = compileTranscriptSearch("Use blue now");
  const found: boolean[] = [];
  const dispose = createRoot((disposeRoot) => {
    createEffect(
      () =>
        search.matchesStreams!([stream], () => ({
          message: { role: "assistant", content: [{ type: "text", text: source }] },
        })),
      (value) => {
        found.push(value);
      },
    );
    return disposeRoot;
  });
  onTestFinished(dispose);
  flush();
  expect(found.at(-1)).toBe(true);

  await loadStreamingMarkdown();
  flush();
  expect(found.at(-1)).toBe(false);
});
