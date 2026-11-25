import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { describe, expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { retainCodexAppServerLiveThread } from "./client-runtime.js";
import { itemNotification, turnCompleted } from "./protocol.test-helpers.js";
import {
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks();

describe("native background command outcomes", () => {
  it.each([
    ["retained", "52627"],
    ["silent retained", "52627"],
    ["foreign item", "52627"],
    ["foreign process", "52627"],
    ["completion during inventory", "52627"],
    ["revoked during inventory", "52627"],
    ["inventory unavailable", "52627"],
    ["retained", null],
  ] as const)("projects owner outcome: %s (%s)", async (scenario, startProcessId) => {
    const accepted = createDeferred<void>();
    const abort = new AbortController();
    const params = createTestParams();
    params.abortSignal = abort.signal;
    const source = new AbortController();
    const releaseSource = vi.fn();
    params.hostCapabilities = {
      ...params.hostCapabilities,
      retainSourceAuthority: () => ({
        signal: source.signal,
        modelPolicyRequired: false,
        bindModelExecution: () => ({
          signal: source.signal,
          assertCurrent: () => source.signal.throwIfAborted(),
          release: () => {},
        }),
        assertCurrent: () => source.signal.throwIfAborted(),
        release: releaseSource,
      }),
    };
    params.onExecutionPhase = ({ phase }) => {
      if (phase === "turn_accepted") {
        accepted.resolve();
      }
    };
    const command = {
      type: "commandExecution",
      id: "retained-command",
      command: "synthetic-controlled-command",
      cwd: "/workspace",
      processId: startProcessId,
      status: "inProgress",
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
    };
    const harness = createStartedThreadHarness(async (method, input) => {
      if (method !== "thread/backgroundTerminals/list") {
        return undefined;
      }
      expect(input).toMatchObject({ threadId: "thread-1" });
      if (abort.signal.aborted) {
        return { data: [], nextCursor: null };
      }
      if (scenario === "inventory unavailable") {
        throw new Error("Synthetic inventory unavailable");
      }
      if (scenario === "completion during inventory") {
        await harness.notify(
          itemNotification("item/completed", {
            ...command,
            processId: "52627",
            status: "failed",
            exitCode: 7,
            aggregatedOutput: "Synthetic command failed after yielding",
            durationMs: 1,
          }),
        );
      }
      if (scenario === "revoked during inventory") {
        abort.abort(new Error("Synthetic source revoked during inventory"));
      }
      return {
        data: [
          {
            itemId: scenario === "foreign item" ? "another-command" : command.id,
            processId: scenario === "foreign process" ? "another-process" : "52627",
          },
        ],
        nextCursor: null,
      };
    });
    const run = runCodexAppServerAttempt(params);
    try {
      await Promise.race([
        accepted.promise,
        run.then(() => {
          throw new Error("Attempt ended before native turn acceptance");
        }),
      ]);
      await harness.notify(itemNotification("item/started", command));
      await harness.notify(
        turnCompleted({
          id: "turn-1",
          status: "completed",
          items: [
            {
              id: "answer",
              type: "agentMessage",
              phase: "final_answer",
              text: scenario === "silent retained" ? "NO_REPLY" : "Retained handle 52627.",
            },
          ],
        }),
      );
      const result = await run;
      const tool = result.messagesSnapshot.find(
        (message) => message.role === "toolResult" && message.toolCallId === command.id,
      );
      if (scenario === "retained" || scenario === "silent retained") {
        expect(readAttemptTerminal(result).promptError).toBeNull();
        expect(tool).toMatchObject({
          isError: false,
          content: [{ type: "text", text: expect.stringContaining("still running") }],
          __openclaw: { toolOutput: { outcome: "unknown" } },
        });
        expect(JSON.stringify(tool)).toContain("52627");
        const unsubscribe = { method: "thread/unsubscribe", params: { threadId: "thread-1" } };
        for (let index = 0; index < 65; index += 1) {
          await retainCodexAppServerLiveThread(harness.client, `idle-before-${index}`);
        }
        expect(harness.requests).not.toContainEqual(unsubscribe);
        await harness.notify({
          ...itemNotification("item/completed", { ...command, processId: "52627" }),
          params: {
            threadId: "thread-1",
            turnId: "foreign-turn",
            item: { ...command, processId: "52627" },
          },
        });
        await harness.notify(
          itemNotification("item/completed", { ...command, processId: "foreign-process" }),
        );
        for (let index = 0; index < 65; index += 1) {
          await retainCodexAppServerLiveThread(harness.client, `idle-foreign-${index}`);
        }
        expect(harness.requests).not.toContainEqual(unsubscribe);
        if (startProcessId === null) {
          source.abort(new Error("Synthetic retained source revoked"));
        } else {
          await harness.notify(
            itemNotification("item/completed", {
              ...command,
              processId: "52627",
              status: "completed",
              exitCode: 0,
            }),
          );
        }
        for (let index = 0; index < 65; index += 1) {
          await retainCodexAppServerLiveThread(harness.client, `idle-after-${index}`);
        }
        expect(harness.requests).toContainEqual(unsubscribe);
        expect(releaseSource).toHaveBeenCalled();
      } else if (scenario === "completion during inventory") {
        expect(tool).toMatchObject({
          isError: true,
          content: [{ type: "text", text: "Synthetic command failed after yielding" }],
        });
        expect(JSON.stringify(tool)).not.toContain('"outcome":"unknown"');
      } else {
        expect(tool).toMatchObject({ isError: true });
        expect(JSON.stringify(tool)).not.toContain('"outcome":"unknown"');
      }
    } finally {
      source.abort(new Error("fixture cleanup"));
      abort.abort(new Error("fixture cleanup"));
      harness.close();
      await Promise.allSettled([run]);
    }
  });
});
