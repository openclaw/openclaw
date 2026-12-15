import { expect, it, vi } from "vitest";
import * as chunkImports from "../../app/stale-chunk-reload.ts";
import { sessionsResult } from "./session-capability.test-support.ts";
import { sessionRow, sessionRpcHarness } from "./session-rpc.test-support.ts";

it("retries a missing category write runtime but not a failed patch", async () => {
  const row = sessionRow("move", { category: "Planning" });
  const failure = new TypeError("Failed to fetch dynamically imported module");
  const write = vi.fn().mockRejectedValue(failure);
  const h = sessionRpcHarness({
    "sessions.subscribe": () => ({ subscribed: true }),
    "sessions.list": () => sessionsResult([row]),
    "sessions.patch": write,
  });
  await h.sessions.refresh({ agentId: "main" });
  const probe = vi.fn(async () => new Response());
  vi.stubGlobal("fetch", probe);
  const retry = chunkImports.retryControlUiImport;
  const recovery = vi
    .spyOn(chunkImports, "retryControlUiImport")
    .mockImplementationOnce((load) => retry(vi.fn(load).mockRejectedValueOnce(failure)));
  try {
    const pending = h.sessions.patch(
      row.key,
      { category: "Ready" },
      {
        agentId: "main",
        expectedSessionId: row.sessionId,
      },
    );
    expect(h.sessions.state.result?.sessions[0]?.category).toBe("Ready");
    await expect(pending).rejects.toThrow(failure.message);
    expect(probe).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
  } finally {
    recovery.mockRestore();
    vi.unstubAllGlobals();
  }
});
