import { expect, it, vi } from "vitest";
import { runDispatch } from "./dispatch-acp.test-support.js";
import { createAcpSessionMeta } from "./test-fixtures/acp-runtime.js";

const { runTurn, persistTranscript } = vi.hoisted(() => ({
  runTurn: vi.fn(async ({ onEvent }: { onEvent: (event: unknown) => Promise<void> }) => {
    await onEvent({ type: "text_delta", text: "No analysis.", tag: "agent_message_chunk" });
    await onEvent({ type: "done" });
  }),
  persistTranscript: vi.fn(async () => {}),
}));

vi.mock("./dispatch-acp-manager.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dispatch-acp-manager.runtime.js")>()),
  getAcpSessionManager: () => ({
    resolveSessionAsync: async () => ({
      kind: "ready",
      sessionKey: "agent:codex-acp:session-1",
      agentId: "codex-acp",
      meta: createAcpSessionMeta(),
    }),
    runTurn,
    getObservabilitySnapshot: () => ({ turns: { queueDepth: 0 } }),
  }),
  readAcpSessionEntryAsync: async () => null,
}));

vi.mock("./dispatch-acp-transcript.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dispatch-acp-transcript.runtime.js")>()),
  persistAcpDispatchTranscript: persistTranscript,
}));

it("passes the media notice to ACP without recording it as user text", async () => {
  const caption = "Can you review this clip?";
  const notice = "[Video attachment not analyzed: no video-understanding model is configured]";
  const text = `${caption}\n\n${notice}`;
  await runDispatch({
    bodyForAgent: text,
    ctxOverrides: { MediaUnderstandingTranscriptText: caption },
  });

  expect(runTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text }));
  expect(persistTranscript).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ promptText: text, transcriptPromptText: caption }),
  );
});
