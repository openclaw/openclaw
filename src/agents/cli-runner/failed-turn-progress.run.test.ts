import { describe, expect, it, vi } from "vitest";

const persistMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./cli-run-transcript.js", () => ({ persistCliAssistantTranscript: persistMock }));

const {
  attachCliFailedTurnProgress,
  persistCliFailedTurnProgress,
  prependCliFailedTurnProgress,
  takeCliRunFailedTurnProgress,
} = await import("./failed-turn-progress.js");
import type { RunCliAgentParams } from "./types.js";

function runParams(runId: string): RunCliAgentParams {
  return { runId } as RunCliAgentParams;
}

describe("CLI failed-turn progress per run", () => {
  it("keeps progress of an earlier attempt when a later fallback attempt fails bare", async () => {
    const opus = attachCliFailedTurnProgress(new Error("weekly limit"), {
      failedTurnProgressText: "Server bought.\n\nForgejo is up.",
    });
    await persistCliFailedTurnProgress(runParams("run-a"), "opus", opus);
    await persistCliFailedTurnProgress(runParams("run-a"), "sonnet", new Error("weekly limit"));
    expect(takeCliRunFailedTurnProgress("run-a")).toBe("Server bought.\n\nForgejo is up.");
    // Taking forgets it, so a retry of the reply never repeats the block.
    expect(takeCliRunFailedTurnProgress("run-a")).toBeUndefined();
  });

  it("joins progress from several failed attempts and isolates runs", async () => {
    for (const [model, text] of [
      ["opus", "Step one."],
      ["sonnet", "Step two."],
    ] as const) {
      const error = attachCliFailedTurnProgress(new Error("limit"), {
        failedTurnProgressText: text,
      });
      await persistCliFailedTurnProgress(runParams("run-b"), model, error);
    }
    expect(takeCliRunFailedTurnProgress("run-c")).toBeUndefined();
    expect(takeCliRunFailedTurnProgress(undefined)).toBeUndefined();
    expect(takeCliRunFailedTurnProgress("run-b")).toBe("Step one.\n\nStep two.");
  });

  it("evicts the oldest runs once the bound is reached", async () => {
    for (let i = 0; i < 70; i += 1) {
      const error = attachCliFailedTurnProgress(new Error("limit"), {
        failedTurnProgressText: `p${i}`,
      });
      await persistCliFailedTurnProgress(runParams(`bulk-${i}`), "opus", error);
    }
    expect(takeCliRunFailedTurnProgress("bulk-0")).toBeUndefined();
    expect(takeCliRunFailedTurnProgress("bulk-69")).toBe("p69");
  });

  it("puts the progress block before the failure notice", () => {
    expect(prependCliFailedTurnProgress(" Server bought. ", "⚠️ Weekly limit reached.")).toBe(
      "Progress before the turn was interrupted:\nServer bought.\n\n⚠️ Weekly limit reached.",
    );
    expect(prependCliFailedTurnProgress("Server bought.", "  ")).toBe(
      "Progress before the turn was interrupted:\nServer bought.",
    );
  });
});
