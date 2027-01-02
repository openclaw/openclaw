import { expect, it } from "vitest";
import { readForkOwnerDiagnostics } from "./session-fork-comparison-diagnostics.test-support.js";

it("exports only allowlisted database timing fields from structured Gateway log output", async () => {
  const output = [
    { type: "meta", file: "private-path" },
    {
      type: "log",
      raw: JSON.stringify({
        "0": { subsystem: "sqlite/transaction" },
        "1": "slow SQLite transaction hold",
        "2": {
          operation: "session.parent-fork.commit",
          elapsedMs: 1234,
          threadId: 2,
          isMainThread: false,
          database: "private-path",
          context: { message: "private-message", tool: "private-tool" },
          phases: { sqlMs: 1200, commitMs: 4, arbitrary: "private-content" },
        },
      }),
    },
    {
      type: "log",
      raw: JSON.stringify({
        "0": "slow database statement",
        "1": {
          id: "abcdef0123456789",
          operation: "INSERT",
          durationMs: 1100,
          changes: 13614,
          sql: "private-sql",
          bindings: ["private-binding"],
        },
      }),
    },
    { type: "log", raw: JSON.stringify({ message: "private-message" }) },
    { type: "notice", message: "private-notice" },
  ]
    .map((entry) => JSON.stringify(entry))
    .join("\n");
  const diagnostics = await readForkOwnerDiagnostics({ runCli: async () => output });
  expect(diagnostics).toEqual({
    available: true,
    notices: 1,
    records: [
      {
        kind: "transaction",
        operation: "session.parent-fork.commit",
        elapsedMs: 1234,
        threadId: 2,
        isMainThread: false,
        phases: { sqlMs: 1200, commitMs: 4 },
      },
      {
        kind: "statement",
        id: "abcdef0123456789",
        operation: "INSERT",
        durationMs: 1100,
        changes: 13614,
      },
    ],
  });
});

it("reports unavailable log access without exposing errors or interrupting cleanup", async () => {
  const diagnostics = await readForkOwnerDiagnostics({
    runCli: async () => {
      throw new Error("private-error");
    },
  });
  expect(diagnostics).toEqual({ available: false, notices: 0, records: [] });
});
