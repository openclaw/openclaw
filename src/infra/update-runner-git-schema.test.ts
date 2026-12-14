import { expect, it, vi } from "vitest";
import {
  CommandProcessCleanupError,
  readCommandProcessFailure,
  recordCommandProcessFailure,
} from "../process/exec-result.js";
import { createCommandResult } from "../test-utils/process-result.js";
import { createAbortError } from "./abort-signal.js";
import { readGitTargetSchemaVersions } from "./update-runner-git-schema.js";
import type { CommandRunner } from "./update-runner-types.js";

it.each([
  new CommandProcessCleanupError(),
  createAbortError("inspection cancelled"),
  recordCommandProcessFailure(new Error("inspection signalled"), {
    code: null,
    cleanup: "normal",
    termination: "signal",
    killIssuedByAbort: false,
    outputLimitExceeded: false,
  }),
])("preserves manifest inspection lifecycle failure identity (%s)", async (failure) => {
  await expect(
    readGitTargetSchemaVersions({
      root: "/checkout",
      revision: "a".repeat(40),
      timeoutMs: 1000,
      runCommand: async () => {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
});

it("does not turn an expired inspection signal into unreadable metadata", async () => {
  const controller = new AbortController();
  const failure = new Error("inspection deadline");
  const runCommand = vi.fn<CommandRunner>(async (_argv, options) => {
    expect(options.signal).toBe(controller.signal);
    controller.abort(failure);
    return createCommandResult({ stdout: '{"version":"2026.9.2"}' });
  });
  await expect(
    readGitTargetSchemaVersions({
      root: "/checkout",
      revision: "a".repeat(40),
      timeoutMs: 1000,
      signal: controller.signal,
      runCommand,
    }),
  ).rejects.toBe(failure);
  expect(runCommand).toHaveBeenCalledTimes(1);
});

it("keeps ordinary launch and malformed-manifest failures unreadable", async () => {
  const params = { root: "/checkout", revision: "a".repeat(40), timeoutMs: 1000 };
  await expect(
    readGitTargetSchemaVersions({
      ...params,
      runCommand: async () => {
        throw new Error("Git unavailable");
      },
    }),
  ).resolves.toMatchObject({ status: "unreadable" });
  await expect(
    readGitTargetSchemaVersions({
      ...params,
      runCommand: async () => createCommandResult({ stdout: "{" }),
    }),
  ).resolves.toMatchObject({ status: "unreadable" });
});

it("preserves a resolved native signal instead of reporting a stale manifest", async () => {
  const failure = await readGitTargetSchemaVersions({
    root: "/checkout",
    revision: "a".repeat(40),
    timeoutMs: 1000,
    runCommand: async (_argv, options) => {
      expect(options.terminateOnOutputLimit).toBe(true);
      return createCommandResult({
        code: null,
        signal: "SIGTERM",
        killed: true,
        termination: "signal",
        stdout: "private-placeholder",
      });
    },
  }).catch((error: unknown) => error);
  expect(readCommandProcessFailure(failure)?.termination).toBe("signal");
  expect(String(failure)).not.toContain("private-placeholder");
});
