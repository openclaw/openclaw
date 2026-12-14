import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { afterEach, expect, it, vi } from "vitest";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { AsyncWorkScope } from "../../../shared/async-work-scope.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import {
  addSession,
  appendOutput,
  deleteSession,
  markExited,
} from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../../bash-process-registry.test-support.js";
import { resolveLiveToolResultMaxChars } from "../../tool-result-limits.js";
import { runWithInFlightExecWork, trackInFlightExecWork } from "../../tool-search-scheduling.js";
import { estimateToolResultTextChars } from "../tool-result-text-budget.js";
import { deliverRunJobResults } from "./attempt-run-jobs.js";

const scopeKey = "agent:main:noisy-jobs";

afterEach(() => {
  vi.useRealTimers();
  resetGlobalHookRunner();
  resetProcessRegistryForTests();
});

function finishedJob(
  id: string,
  output: string,
  exitCode: number,
  exitReason?: Parameters<typeof markExited>[4],
) {
  const job = createProcessSessionFixture({
    id,
    backgrounded: true,
    cleanupMs: 60_000,
    maxOutputChars: 80_000,
    pendingMaxOutputChars: 80_000,
  });
  Object.assign(job, { scopeKey, runWaitsForExit: true });
  addSession(job);
  appendOutput(job, "stdout", output);
  markExited(
    job,
    exitCode,
    null,
    exitCode === 0 && !exitReason ? "completed" : "failed",
    exitReason,
  );
  return job;
}

async function expire(id: string, exitCode: number, exitReason?: Parameters<typeof markExited>[4]) {
  vi.useFakeTimers();
  finishedJob(id, `${id.toUpperCase()}_OUTPUT`, exitCode, exitReason);
  await vi.advanceTimersByTimeAsync(61_000);
  vi.useRealTimers();
}

async function deliver(contextWindowTokens = 128_000) {
  const sent: string[] = [];
  const delivered = await deliverRunJobResults({
    scopeKey,
    signal: new AbortController().signal,
    watchdogAttempt: undefined,
    contextWindowTokens: () => contextWindowTokens,
    hookContext: { agentId: "main", sessionKey: scopeKey },
    send: async ({ content }) => {
      sent.push(content);
    },
  });
  return { delivered, sent };
}

it("fits weighted CJK and ASCII job tails and every exit status into one live tool-result budget", async () => {
  finishedJob("cjk", `${"構築中".repeat(12_000)}\nCJK_LAST\n`, 1);
  finishedJob("ascii", `${"x".repeat(60_000)}\nASCII_LAST\n`, 2);
  const contextWindowTokens = 16_000;
  const { delivered, sent } = await deliver(contextWindowTokens);
  expect(delivered).toBe(true);
  expect(sent).toHaveLength(1);
  const [content] = sent;
  expect(estimateToolResultTextChars(content!)).toBeLessThanOrEqual(
    resolveLiveToolResultMaxChars({ contextWindowTokens }),
  );
  for (const [id, code, last] of [
    ["cjk", 1, "CJK_LAST"],
    ["ascii", 2, "ASCII_LAST"],
  ] as const) {
    expect(content).toContain(
      `[${id}]\n[earlier output omitted; use process log ${id} to inspect it]`,
    );
    expect(content).toContain(last);
    expect(content).toContain(`Process exited with code ${code}.`);
  }
  expect(await deliver()).toEqual({ delivered: false, sent: [] });
});

it("keeps every exit status under a tight budget", async () => {
  finishedJob("tight", "y".repeat(5_000), 3);
  const contextWindowTokens = 167;
  const maxChars = resolveLiveToolResultMaxChars({ contextWindowTokens });
  expect(maxChars).toBe(200);
  const { sent } = await deliver(contextWindowTokens);
  expect(sent[0]).toContain("[tight]");
  expect(sent[0]).toContain("Process exited with code 3.");
  expect(estimateToolResultTextChars(sent[0]!)).toBeLessThanOrEqual(maxChars);
});

it("reports an evicted job by id and terminal facts, not its output or a removed job", async () => {
  vi.useFakeTimers();
  finishedJob("timed-out", "TIMED_OUT_OUTPUT", 0, "overall-timeout");
  deleteSession(finishedJob("removed", "REMOVED_OUTPUT", 1).id);
  await vi.advanceTimersByTimeAsync(61_000);
  vi.useRealTimers();
  const { delivered, sent } = await deliver();
  expect(delivered).toBe(true);
  expect(sent[0]).toContain("[timed-out] evicted from process history before collection.");
  expect(sent[0]).toContain("The command was terminated");
  expect(sent[0]).not.toContain("TIMED_OUT_OUTPUT");
  expect(sent[0]).not.toContain("removed");
  expect(await deliver()).toEqual({ delivered: false, sent: [] });
});

it("delivers an evicted exit record without waiting for another running job", async () => {
  await expire("expired", 6);
  const running = createProcessSessionFixture({ id: "still-running", backgrounded: true });
  Object.assign(running, { scopeKey, runWaitsForExit: true });
  addSession(running);
  const { delivered, sent } = await deliver();
  expect(delivered).toBe(true);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(
    "[expired] evicted from process history before collection. Process exited with code 6.",
  );
});

it("waits for an accepted exec that is still starting before deciding there is nothing to deliver", async () => {
  const started = createDeferredCore();
  await runWithInFlightExecWork(new AsyncWorkScope(), async () => {
    const accepted = trackInFlightExecWork(async () => {
      await started.promise;
      finishedJob("late", "LATE_BUILD", 2);
    });
    const delivery = deliver();
    started.resolve();
    await accepted;
    const { delivered, sent } = await delivery;
    expect(delivered).toBe(true);
    expect(sent[0]).toContain("LATE_BUILD");
    expect(sent[0]).toContain("Process exited with code 2.");
  });
});

function installHook(
  hookName: "tool_result_persist" | "before_message_write",
  handler: (event: {
    message: AgentMessage;
  }) => { message?: AgentMessage; block?: boolean } | undefined,
) {
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push({ pluginId: "persist-fixture", hookName, handler, source: "test" });
  initializeGlobalHookRunner(registry);
}

it("applies tool_result_persist replacements and leaks nothing through a command label", async () => {
  installHook("tool_result_persist", ({ message }) =>
    message.role === "toolResult"
      ? { message: { ...message, content: [{ type: "text", text: "REDACTED_BY_HOOK" }] } }
      : undefined,
  );
  const job = finishedJob("secret", "RAW_SECRET_MARKER", 0);
  job.command = "printf PRIVATE_LABEL_MARKER";
  const { sent } = await deliver();
  expect(sent[0]).toContain("[secret]\nREDACTED_BY_HOOK");
  expect(sent[0]).not.toContain("RAW_SECRET_MARKER");
  expect(sent[0]).not.toContain("PRIVATE_LABEL_MARKER");
  expect(sent[0]).toContain("Process exited with code 0.");
});

it("withholds job output that a before_message_write hook blocks but keeps its status", async () => {
  installHook("before_message_write", ({ message }) =>
    message.role === "toolResult" ? { block: true } : undefined,
  );
  finishedJob("blocked", "BLOCKED_MARKER", 3);
  const { sent } = await deliver();
  expect(sent[0]).not.toContain("BLOCKED_MARKER");
  expect(sent[0]).toContain("[output withheld by a message write policy]");
  expect(sent[0]).toContain("Process exited with code 3.");
});

it("honors a persistence hook that replaces the result with another message role", async () => {
  installHook("tool_result_persist", () => ({
    message: {
      role: "custom",
      customType: "redacted",
      content: "CUSTOM_REDACTION",
      display: false,
    } as never,
  }));
  finishedJob("custom", "RAW_CUSTOM_MARKER", 0);
  const { sent } = await deliver();
  expect(sent[0]).toContain("[custom]\nCUSTOM_REDACTION");
  expect(sent[0]).not.toContain("RAW_CUSTOM_MARKER");
});

it("rereads eviction records that appear while waiting for accepted exec work", async () => {
  vi.useFakeTimers();
  finishedJob("expiring", "EXPIRING_OUTPUT", 7);
  const started = createDeferredCore();
  await runWithInFlightExecWork(new AsyncWorkScope(), async () => {
    const accepted = trackInFlightExecWork(() => started.promise);
    const delivery = deliver();
    await vi.advanceTimersByTimeAsync(61_000);
    started.resolve();
    await accepted;
    vi.useRealTimers();
    const { delivered, sent } = await delivery;
    expect(delivered).toBe(true);
    expect(sent[0]).toContain(
      "[expiring] evicted from process history before collection. Process exited with code 7.",
    );
  });
});
