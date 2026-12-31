import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { resetAgentEventsForTest } from "../../infra/agent-events.js";
import { resetDiagnosticEventsForTest } from "../../infra/diagnostic-events.js";
import type { CliBackendPlugin } from "../../plugins/cli-backend.types.js";
import { createOwnedTestInstance } from "../../plugins/plugin-instance.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import type { getProcessSupervisor } from "../../process/supervisor/index.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { CLI_STREAM_JSON_OUTPUT_LIMITS } from "../cli-output-stream-limits.js";
import { runPreparedCliAgent as runPreparedCliAgentImpl } from "../cli-runner.js";
import * as cliTranscript from "../command/attempt-execution.helpers.js";
import { hasModelFallbackStop } from "../failover-error.js";
import { buildContext } from "./execute-events.tool-result-args.test-support.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";
import { CLI_BACKEND_LOG_OUTPUT_ENV, cliBackendLog } from "./log.js";
import { createPreparedCliContext } from "./prepared-context.test-support.js";
import type { PreparedCliRunContext } from "./types.js";

const runPreparedCliAgent = wrapPreparedCliRunWithTestAdmission(runPreparedCliAgentImpl);

// mock-isolation: The supervisor fixture owns execution; never spawn host CLI processes.
vi.mock("../../process/supervisor/adapters/child.js", () => ({
  createChildAdapter: vi.fn(),
}));

type SupervisorSpawnInput = Parameters<ReturnType<typeof getProcessSupervisor>["spawn"]>[0];

const { maxPendingLineChars, maxTurnRawChars } = CLI_STREAM_JSON_OUTPUT_LIMITS;

function buildClaudeStreamJsonRunContext(runId: string): PreparedCliRunContext {
  const context = buildContext(runId);
  Object.assign(context.preparedBackend.backend, {
    serialize: false,
    jsonlDialect: "claude-stream-json",
  });
  context.params.timeoutMs = 60_000;
  return context;
}

beforeEach(() => {
  resetAgentEventsForTest();
  resetDiagnosticEventsForTest();
  supervisorSpawnMock.mockReset();
  const registry = createEmptyPluginRegistry();
  registry.providers.push({
    pluginId: "fixture-cli-provider",
    provider: {
      id: "fixture-cli-provider",
      label: "Fixture CLI provider",
      hookAliases: ["claude-cli"],
      auth: [],
    },
    source: "test",
  });
  setActivePluginRegistry(registry);
});

describe("CLI stream-json output limit", () => {
  it("keeps the native summary checkpoint past the stdout capture limit", async () => {
    const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
      buildAnthropicCliBackend: () => CliBackendPlugin;
    }>({ pluginId: "anthropic", artifactBasename: "api.js" });
    const context = buildClaudeStreamJsonRunContext("large-manual-compaction");
    context.params.controlOperation = "compact";
    context.reusableCliSession = { mode: "reuse", sessionId: "native-session" };
    context.backendResolved.manualCompaction = buildAnthropicCliBackend().manualCompaction;
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      for (const row of [
        { type: "system", subtype: "compact_boundary" },
        {
          type: "user",
          isSynthetic: true,
          isReplay: false,
          message: { content: "x".repeat(1024 * 1024) },
          uuid: "summary",
        },
        { type: "result", subtype: "success", session_id: "native-session", result: "Compacted" },
      ]) {
        input.onStdout?.(JSON.stringify(row) + "\n");
      }
      return createManagedRun(createSuccessfulProcessExit());
    });
    const result = await runPreparedCliAgent(context);
    expect(result.meta.agentMeta?.cliSessionBinding?.resumeCheckpointId).toBe("summary");
  });

  it("accepts a control-only JSONL acknowledgement beyond the raw capture", async () => {
    const context = createPreparedCliContext(
      {
        provider: "fixture-cli",
        model: "fixture",
        runId: "large-control-only",
        controlOperation: "compact",
      },
      {
        id: "fixture-cli",
        config: { command: process.execPath, output: "jsonl" },
        bundleMcp: false,
      },
      { reusableCliSession: { mode: "reuse", sessionId: "native-session" } },
    );
    const acknowledgement = JSON.stringify({ type: "compaction_skipped" });
    const skip = { ok: true, compacted: false, reason: "Already compacted." } as const;
    const missing = { ok: false as const, reason: "Missing compaction acknowledgement" };
    context.backendResolved.manualCompaction = {
      input: "arg",
      buildPrompt: () => "/compact",
      validateOutput: (output) => (output.includes(acknowledgement) ? skip : missing),
      createJsonlValidator() {
        let skipped = false;
        return {
          observeLine(line) {
            skipped ||= line === acknowledgement;
          },
          finish: () => (skipped ? skip : missing),
        };
      },
    };
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      input.onStdout?.(JSON.stringify({ progress: "x".repeat(1024 * 1024) }) + "\n");
      input.onStdout?.(acknowledgement + "\n");
      return createManagedRun(createSuccessfulProcessExit());
    });
    const result = await runPreparedCliAgent(context);
    expect(result.meta.agentMeta).toMatchObject({
      compactionCount: 0,
      compactionSkipReason: "Already compacted.",
    });
  });

  it.each(["before", "after"] as const)(
    "stops a supervised CLI when the line limit trips %s spawn settles",
    async (when) => {
      const waiting = createDeferred();
      const exited = createDeferred();
      const cancelledExit = {
        ...createSuccessfulProcessExit(),
        reason: "manual-cancel" as const,
        exitCode: null,
        exitSignal: "SIGKILL" as const,
      };
      const managedRun = createManagedRun(cancelledExit);
      managedRun.wait.mockImplementation(async () => {
        waiting.resolve();
        await exited.promise;
        return cancelledExit;
      });
      managedRun.cancel.mockImplementation(() => exited.resolve());
      let spawnInput: SupervisorSpawnInput | undefined;
      const oversizedLine = "x".repeat(maxPendingLineChars + 1);
      supervisorSpawnMock.mockImplementationOnce(async (input) => {
        spawnInput = input;
        if (when === "before") {
          spawnInput.onStdout?.(oversizedLine);
        }
        return managedRun;
      });

      const run = runPreparedCliAgent(buildClaudeStreamJsonRunContext(`run-limit-${when}`));
      if (when === "after") {
        await waiting.promise;
        spawnInput?.onStdout?.(oversizedLine);
      }

      const failure = expect(run).rejects.toMatchObject({
        name: "FailoverError",
        reason: "format",
        message: `CLI JSONL line exceeded ${maxPendingLineChars} characters; refusing to parse output.`,
      });
      await waiting.promise;
      try {
        expect(managedRun.cancel).toHaveBeenCalledWith("manual-cancel");
      } finally {
        exited.resolve();
        await failure;
      }
    },
  );

  it("leaves a supervised CLI running past a spent turn budget and delivers its result", async () => {
    const waiting = createDeferred();
    const exited = createDeferred();
    const exit = createSuccessfulProcessExit();
    const managedRun = createManagedRun(exit);
    managedRun.wait.mockImplementation(async () => {
      waiting.resolve();
      await exited.promise;
      return exit;
    });
    let spawnInput: SupervisorSpawnInput | undefined;
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      spawnInput = input;
      return managedRun;
    });
    const padding = {
      type: "system",
      subtype: "fixture_padding",
      padding: "x".repeat(1024 * 1024),
    };
    const paddingLine = `${JSON.stringify(padding)}\n`;

    const run = runPreparedCliAgent(buildClaudeStreamJsonRunContext("run-budget-supervised"));
    await waiting.promise;
    for (let sent = 0; sent * paddingLine.length <= maxTurnRawChars; sent += 1) {
      spawnInput?.onStdout?.(paddingLine);
    }
    // The budget is spent, but the turn can still finish: the CLI is not killed.
    expect(managedRun.cancel).not.toHaveBeenCalled();
    spawnInput?.onStdout?.(
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" })}\n`,
    );
    exited.resolve();

    await expect(run).resolves.toMatchObject({ payloads: [{ text: "done" }] });
    expect(managedRun.cancel).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: "recovers the finished turn", finishes: true },
    { outcome: "fails a turn that never finishes", finishes: false },
  ])("keeps a plugin-owned turn running past a spent budget and $outcome", async ({ finishes }) => {
    const context = buildClaudeStreamJsonRunContext(`run-limit-plugin-${finishes}`);
    context.params.persistStoppedFirstCliSession = vi.fn();
    vi.spyOn(cliTranscript, "claudeCliSessionTranscriptHasContent").mockResolvedValue(true);
    const record = { type: "system", subtype: "fixture_padding", padding: "x".repeat(1024 * 1024) };
    const recordChars = JSON.stringify(record).length + 1;
    let yielded = 0;
    let closed = false;
    let aborted = false;
    let abortedWhileStreaming: boolean | undefined;
    context.preparedBackend.backend.command = process.execPath;
    context.executionTarget = {
      kind: "plugin",
      async *execute(execution) {
        execution.abortSignal?.addEventListener("abort", () => {
          aborted = true;
        });
        try {
          yield { type: "system", subtype: "init", session_id: "native-first-turn" };
          // Twelve records cross the 8 MiB budget; the CLI is still working past it.
          while (yielded < 12) {
            yielded += 1;
            yield record;
          }
          abortedWhileStreaming = aborted;
          if (finishes) {
            yield { type: "result", subtype: "success", is_error: false, result: "done" };
          }
        } finally {
          closed = true;
        }
      },
    };

    const run = runPreparedCliAgent(context);
    if (finishes) {
      // Assembly stopped at the budget, yet the terminal result still lands.
      await expect(run).resolves.toMatchObject({ payloads: [{ text: "done" }] });
    } else {
      // Without a terminal result the outcome is unknowable, so the turn fails.
      const failure = await run.catch((error: unknown) => error);
      expect(hasModelFallbackStop(failure)).toBe(false);
      expect(failure).toMatchObject({
        name: "FailoverError",
        reason: "format",
        message: expect.stringContaining(`CLI JSONL output exceeded ${maxTurnRawChars} characters`),
      });
      expect(context.params.persistStoppedFirstCliSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "native-first-turn" }),
      );
    }
    // The budget is spent well before the last record, and none of them is cut off.
    expect(Math.floor(maxTurnRawChars / recordChars) + 1).toBeLessThan(yielded);
    expect(yielded).toBe(12);
    expect(abortedWhileStreaming).toBe(false);
    expect(closed).toBe(true);
  });

  it("preserves an internal transport cancellation after the cumulative budget is spent", async () => {
    const context = buildClaudeStreamJsonRunContext("run-budget-internal-abort");
    context.preparedBackend.backend.command = process.execPath;
    context.executionTarget = {
      kind: "plugin",
      async *execute() {
        for (let i = 0; i < 12; i += 1) {
          yield { type: "system", subtype: "fixture_padding", padding: "x".repeat(1 << 20) };
        }
        throw new DOMException("transport cancelled", "AbortError");
      },
    };
    await expect(runPreparedCliAgent(context)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("accepts a large image echo only from the Anthropic Claude CLI transport", async () => {
    const freeze = <T>(value: T): T => {
      if (value && typeof value === "object") {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
      }
      return value;
    };
    const images = () =>
      Array.from({ length: 13 }, () => ({
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: "A".repeat(700_000) },
      }));
    async function* execute() {
      yield freeze({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu-images", content: images() }],
        },
        tool_use_result: images(),
      });
      yield { type: "result", subtype: "success", is_error: false, result: "inspected" };
    }

    const run = (origin: "bundled" | "config") => {
      const owner = createOwnedTestInstance("anthropic", origin);
      const context = buildClaudeStreamJsonRunContext(`large-image-echo-${origin}`);
      context.backendResolved.pluginId = owner.pluginId;
      context.preparedBackend.backend.command = process.execPath;
      context.executionTarget = { kind: "plugin", execute: owner.wrap(execute) };
      return runPreparedCliAgent(context);
    };

    using info = vi.spyOn(cliBackendLog, "info").mockImplementation(() => {});
    const result = await withEnvAsync({ [CLI_BACKEND_LOG_OUTPUT_ENV]: "1" }, () => run("bundled"));
    expect(result.payloads).toEqual([{ text: "inspected" }]);
    const stdout = info.mock.calls.find(([message]) => message.startsWith("cli stdout:"))?.[0];
    expect(stdout).toContain("inspected");
    expect(stdout?.includes("A".repeat(64))).toBe(false);
    await expect(run("config")).rejects.toMatchObject({
      reason: "format",
      message: `CLI JSONL line exceeded ${maxPendingLineChars} characters; refusing to parse output.`,
    });
  });

  it("stops model fallback when a turn that already ran a tool exceeds the output limit", async () => {
    const context = buildClaudeStreamJsonRunContext("run-limit-after-tool");
    const tool = { type: "tool_use", id: "toolu-1", name: "exec", input: { command: "true" } };
    const result = { type: "tool_result", tool_use_id: "toolu-1", content: "ok" };
    const padding = { type: "system", subtype: "fixture_padding", padding: "x".repeat(1 << 20) };
    context.preparedBackend.backend.command = process.execPath;
    context.executionTarget = {
      kind: "plugin",
      async *execute() {
        yield { type: "assistant", message: { id: "msg-1", role: "assistant", content: [tool] } };
        yield { type: "user", message: { role: "user", content: [result] } };
        for (let i = 0; i < 12; i += 1) {
          yield padding;
        }
      },
    };

    const failure = await runPreparedCliAgent(context).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      message: expect.stringContaining(`CLI JSONL output exceeded ${maxTurnRawChars} characters`),
    });
    expect(hasModelFallbackStop(failure)).toBe(true);
  });
});
