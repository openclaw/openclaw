import { describe, expect, it } from "vitest";
import { FailoverError } from "../failover-error.js";
import { cliAssistantItemId, cliFailedProgressItemId } from "./assistant-identity.js";
import {
  attachCliFailedTurnProgress,
  formatCliFailedTurnProgress,
  getCliFailedTurnProgress,
} from "./failed-turn-progress.js";

describe("CLI failed-turn progress", () => {
  it("carries streamed narration on the thrown failover error", () => {
    const error = new FailoverError("weekly limit", { reason: "rate_limit" });
    const thrown = attachCliFailedTurnProgress(error, {
      failedTurnProgressText: "  Server bought.\n\nForgejo is up.  ",
    });
    expect(thrown).toBe(error);
    expect(getCliFailedTurnProgress(thrown)).toBe("Server bought.\n\nForgejo is up.");
  });

  it("attaches nothing for blank or missing progress", () => {
    const blank = attachCliFailedTurnProgress(new Error("x"), { failedTurnProgressText: "  " });
    const missing = attachCliFailedTurnProgress(new Error("y"), null);
    expect(getCliFailedTurnProgress(blank)).toBeUndefined();
    expect(getCliFailedTurnProgress(missing)).toBeUndefined();
    expect(getCliFailedTurnProgress("not an object")).toBeUndefined();
    expect(attachCliFailedTurnProgress("plain", { failedTurnProgressText: "p" })).toBe("plain");
  });

  it("formats progress followed by the first line of the failure", () => {
    expect(
      formatCliFailedTurnProgress(
        "Server bought.",
        "You've hit your weekly limit · resets Dec 4 at 2am (Europe/Warsaw)\nstack...",
      ),
    ).toBe(
      "Server bought.\n\n[Turn interrupted before a final reply: You've hit your weekly limit · resets Dec 4 at 2am (Europe/Warsaw)]",
    );
    expect(formatCliFailedTurnProgress("Done A.", "  ")).toBe(
      "Done A.\n\n[Turn interrupted before a final reply.]",
    );
  });

  it("keys each model attempt apart from the final answer", () => {
    const opus = cliFailedProgressItemId("run-1", "claude-opus");
    expect(opus).not.toBe(cliAssistantItemId("run-1"));
    expect(opus).not.toBe(cliFailedProgressItemId("run-1", "claude-sonnet"));
    expect(opus.startsWith(cliAssistantItemId("run-1"))).toBe(true);
  });
});
