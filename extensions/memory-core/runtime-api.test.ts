import { expect, it, vi } from "vitest";

const historyLoaded = vi.hoisted(() => vi.fn());

// mock-isolation: Observe optional history-module evaluation without opening session storage.
vi.mock("./src/memory/manager-session-corpus.js", () => {
  historyLoaded();
  return {
    listMemorySessionCorpusEntries: async () => [],
    readMemorySessionSource: async () => null,
  };
});

it("keeps history import unloaded until a history capability is used", async () => {
  const runtime = await import("./runtime-api.js");
  expect(historyLoaded).not.toHaveBeenCalled();
  await runtime.listMemorySessionCorpusEntries({ config: {}, agentId: "main" });
  expect(historyLoaded).toHaveBeenCalledOnce();
});
