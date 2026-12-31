import { Type } from "typebox";
import { expect, it } from "vitest";
import { handleMcpJsonRpc } from "../../gateway/mcp-http.handlers.js";
import type { McpLoopbackToolCallOutcome } from "../../gateway/mcp-http.loopback-runtime.js";
import { buildMcpToolSchema } from "../../gateway/mcp-http.schema.js";
import { createDeferredCore } from "../../shared/deferred.js";
import type { AnyAgentTool } from "../tools/common.js";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";
import { endLoopbackToolWaitsUntilRead, runLoopbackTool } from "./loopback-tool-interruption.js";

const RUN_ID = "cli-run";
const WAIT_ENDED =
  "This wait ended early because a new message arrived. What it was waiting for keeps running; do not start it again.";

it("only a user message ends the current tool waits of a CLI run", async () => {
  const stop = new AbortController();
  const outcomes: Record<string, McpLoopbackToolCallOutcome> = {};
  const waits: { signal?: AbortSignal; finish: () => void }[] = [];
  const tool: AnyAgentTool = {
    name: "wait",
    label: "wait",
    description: "Wait for a command.",
    parameters: Type.Object({ action: Type.String() }),
    interruptible: (args) => (args as { action: string }).action !== "write",
    execute: async (_toolCallId, args, signal) => {
      const { action } = args as { action: string };
      const done = createDeferredCore<string>();
      signal?.addEventListener("abort", () => {
        if (action === "sleep") {
          done.reject(signal.reason);
        } else if (action === "stoppable") {
          stop.signal.addEventListener("abort", () => done.reject(new Error("Run stopped.")));
        } else {
          done.resolve("Process still running.");
        }
      });
      waits.push({ signal, finish: () => done.resolve("Process exited.") });
      return {
        content: [{ type: "text", text: await done.promise }],
        details: {},
      };
    },
  };
  const call = async (action: string, runId = RUN_ID, signal?: AbortSignal) => {
    const response = await handleMcpJsonRpc({
      message: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: tool.name, arguments: { action } },
      },
      tools: [tool],
      toolSchema: buildMcpToolSchema([tool]),
      hookContext: { runId },
      signal,
      onToolCallResult: (result) => {
        outcomes[action] = result;
      },
    });
    return (response as { result: unknown }).result;
  };
  const acknowledged = createDeferredCore();
  const written = createDeferredCore();
  let write: "succeeds" | "succeeds at once" | "fails" | "is not reported" = "succeeds";
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent, options) => {
        await withCurrent(() => {
          if (write === "succeeds at once") {
            options?.onInputWritten?.();
          }
        });
        if (write === "fails") {
          throw new Error("write EPIPE");
        }
        if (write === "succeeds") {
          await written.promise;
          options?.onInputWritten?.();
        }
        await acknowledged.promise;
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { runId: RUN_ID, workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
    },
  });
  const steer = (options: {
    isInboundUserMessage?: boolean;
    isInboundUserReply?: boolean;
    steeringTiming?: "after-step";
  }) => injection.queueMessage("steer", options, () => {}, "run");

  const poll = call("poll");
  const sleep = call("sleep");
  const stopped = call("stoppable", RUN_ID, stop.signal);
  const untouched = [call("write"), call("poll", "other-run")];
  await expect.poll(() => waits.length).toBe(5);

  const internal = steer({});
  await new Promise(setImmediate);
  write = "fails";
  await expect(steer({ isInboundUserMessage: true })).rejects.toThrow("write EPIPE");
  write = "is not reported";
  const unreported = steer({ isInboundUserMessage: true });
  await new Promise(setImmediate);
  write = "succeeds";
  expect(waits.filter(({ signal }) => signal?.aborted)).toEqual([]);

  const user = steer({ isInboundUserReply: true });
  await new Promise(setImmediate);
  const beforeWrite = call("poll");
  await expect.poll(() => waits.length).toBe(6);
  written.resolve();
  await expect(beforeWrite).resolves.toMatchObject({
    content: [{ text: "Process still running." }, { text: WAIT_ENDED }],
  });
  await expect(call("poll")).resolves.toMatchObject({
    content: [{ text: "Process still running." }, { text: WAIT_ENDED }],
  });
  untouched.push(call("write"));
  await expect.poll(() => waits.length).toBe(8);
  await expect(poll).resolves.toEqual({
    content: [
      { type: "text", text: "Process still running." },
      { type: "text", text: WAIT_ENDED },
    ],
    isError: false,
  });
  await expect(sleep).resolves.toEqual({
    content: [{ type: "text", text: WAIT_ENDED }],
    isError: false,
  });

  expect(outcomes).toMatchObject({
    poll: { outcome: "cancelled", result: { details: { status: "interrupted" } } },
    sleep: { outcome: "cancelled", result: { details: { status: "interrupted" } } },
  });

  stop.abort();
  await expect(stopped).resolves.toEqual({
    content: [{ type: "text", text: "Run stopped." }],
    isError: true,
  });

  acknowledged.resolve();
  await Promise.all([internal, unreported, user]);
  untouched.push(call("poll"));
  await expect.poll(() => waits.length).toBe(9);
  for (const { finish } of waits) {
    finish();
  }
  await expect(Promise.all(untouched)).resolves.toEqual(
    untouched.map(() => ({
      content: [{ type: "text", text: "Process exited." }],
      isError: false,
    })),
  );

  write = "succeeds at once";
  const next = call("sleep");
  await expect.poll(() => waits.length).toBe(10);
  await steer({ isInboundUserMessage: true, steeringTiming: "after-step" });
  expect(waits.at(-1)?.signal?.aborted).toBe(false);
  await steer({ isInboundUserMessage: true });
  await expect(next).resolves.toMatchObject({
    content: [{ text: WAIT_ENDED }],
  });
});

it.each([
  { name: "process", args: { action: "log" }, failure: undefined },
  { name: "agents_wait", args: {}, failure: new Error("ids required") },
])("an unread message leaves the $name result alone when it is not a wait", async (scenario) => {
  const output = { content: [{ type: "text" as const, text: "Output" }], details: {} };
  const tool: AnyAgentTool = {
    name: scenario.name,
    label: scenario.name,
    description: "Read or fail at once.",
    parameters: Type.Object({}),
    interruptible: true,
    execute: async () => {
      if (scenario.failure) {
        throw scenario.failure;
      }
      return output;
    },
  };
  const messageRead = endLoopbackToolWaitsUntilRead(RUN_ID);
  const call = runLoopbackTool(tool, RUN_ID, "call", scenario.args);
  if (scenario.failure) {
    await expect(call).rejects.toBe(scenario.failure);
  } else {
    await expect(call).resolves.toEqual({ result: output, interrupted: false });
  }
  messageRead();
});
