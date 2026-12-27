import { expect, it, vi } from "vitest";
import { assertSessionTurnAcceptedResult } from "./session-turn-predicate.js";

// mock-isolation: The accepted-result policy has a standalone owner, not the lifecycle facade.
vi.mock("./lifecycle.js", () => {
  throw new Error("Turn predicates must not load host lifecycle operations");
});

it("rejects an accepted result after its session or writer changes", () => {
  const options = {
    sessionFile: "agent:main:predicate",
    expectedSessionId: "session",
    messages: [],
    acceptedResultGuard: { expectedWriterRunId: "run", errorMessage: "writer changed" },
  };
  const entry = { sessionId: "session", updatedAt: 1, activeWriterRunId: "run" };
  expect(() => assertSessionTurnAcceptedResult(options.sessionFile, entry, options)).not.toThrow();
  expect(() =>
    assertSessionTurnAcceptedResult(
      options.sessionFile,
      { ...entry, sessionId: "rebound" },
      options,
    ),
  ).toThrow(/changed while starting work/);
  expect(() =>
    assertSessionTurnAcceptedResult(
      options.sessionFile,
      { ...entry, activeWriterRunId: "other" },
      options,
    ),
  ).toThrow("writer changed");
});
