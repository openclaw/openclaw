import { expect, it, vi } from "vitest";
import {
  createTurnHistoryHarness,
  registerTurnHistoryContract,
} from "../plugin-sdk/test-helpers/agents/turn-history-runtime-contract.js";
import type { CliNativeReplyCallbacks } from "./cli-output-contracts.js";
import {
  claudeMessageStart,
  claudeStopHookFeedback,
  claudeStreamEvent,
  createClaudeParser,
  joinJsonlFrames,
} from "./cli-output.test-helpers.js";
import { runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import { createAgentRunRestartAbortError } from "./run-termination.js";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
// mock-isolation: play Claude's stream without spawning it.
vi.mock("./cli-runner/execute.runtime.js", () => ({ executePreparedCliRun: execute }));

const harness = createTurnHistoryHarness<
  {
    send: (text: string, delivered: boolean) => void;
    read: (path: string) => void;
    complete: () => void;
    endMessage: () => void;
    rejectDraft: () => void;
    stream: (text: string) => void;
    yieldTurn: () => void;
  },
  { abortSignal?: AbortSignal; restartAfterResult?: AbortController; runId?: string },
  { terminal: { kind: string }; assistantTexts: string[] }
>(async (run, play, options) => {
  const context = buildPreparedCliRunContext({
    sessionTarget: run.scope,
    workspaceDir: run.workspaceDir,
    runId: options?.runId ?? run.runId,
  });
  Object.assign(context.params, {
    config: {},
    storePath: run.scope.storePath,
    persistAssistantTranscript: true,
    suppressNextUserMessagePersistence: true,
    userTurnTranscriptRecorder: run.promptRecorder,
    abortSignal: options?.abortSignal,
    assertCurrent: () => options?.restartAfterResult?.signal.throwIfAborted(),
  });
  execute.mockImplementationOnce(
    async (_context: unknown, _session: unknown, callbacks: CliNativeReplyCallbacks) => {
      const parser = createClaudeParser(callbacks);
      let count = 0;
      let response = 0;
      let text = "";
      let yielded = false;
      const sent: { text: string }[] = [];
      const assistant = (content: object) => ({
        type: "assistant",
        session_id: "native",
        uuid: `record-${++count}`,
        message: { id: `response-${response}`, role: "assistant", content: [content] },
      });
      const call = (id: string, name: string, input: object) => {
        parser.push(
          `${joinJsonlFrames(assistant({ type: "tool_use", id, name, input }), {
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: id, content: "done" }],
            },
          })}\n`,
        );
        response += 1;
      };
      await play({
        say: async (next) => {
          text = next;
          parser.push(`${joinJsonlFrames(assistant({ type: "text", text }))}\n`);
        },
        tool: async (id) => call(id, "Read", {}),
        send: (message, delivered) => {
          call("send", "mcp__openclaw__message", { action: "send", message });
          if (delivered) {
            sent.push({ text: message });
          }
        },
        read: (path) => call("read", "Read", { file_path: path }),
        endMessage: () =>
          parser.push(
            `${joinJsonlFrames(
              claudeStreamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
            )}\n`,
          ),
        rejectDraft: () => {
          parser.push(`${joinJsonlFrames(claudeStopHookFeedback)}\n`);
          response += 1;
        },
        stream: (next) => {
          text = next;
          parser.push(
            `${joinJsonlFrames(
              claudeMessageStart("streamed"),
              claudeStreamEvent({
                type: "content_block_delta",
                delta: { type: "text_delta", text: next },
              }),
            )}\n`,
          );
        },
        complete: () => {
          parser.push(
            `${joinJsonlFrames({
              type: "result",
              subtype: "success",
              openclaw_interim_result: true,
              result: text,
              session_id: "native",
            })}\n`,
          );
          response += 1;
        },
        steer: async (steer) => {
          const persist = () => run.steerRecorder(steer).persistApproved();
          await (callbacks.saveUserMessage?.(persist) ?? persist());
        },
        yieldTurn: () => {
          yielded = true;
        },
      });
      const aborted = options?.abortSignal?.aborted === true;
      if (!aborted && !yielded) {
        parser.push(
          joinJsonlFrames({
            type: "result",
            subtype: "success",
            result: text,
            session_id: "native",
          }),
        );
      }
      parser.finish();
      options?.restartAfterResult?.abort(createAgentRunRestartAbortError());
      return {
        ...parser.getOutput(),
        ...(aborted ? { terminalInterruption: { reason: "aborted" } } : {}),
        ...(yielded ? { yielded: true } : {}),
        ...(sent.length ? { messagingToolSourceReplyPayloads: sent } : {}),
      };
    },
  );
  const result = await runPreparedCliAgent(context);
  return {
    terminal: { kind: result.meta.aborted ? "aborted" : "ok" },
    assistantTexts: (result.payloads ?? []).flatMap((payload) =>
      payload.text ? [payload.text] : [],
    ),
  };
});

registerTurnHistoryContract(harness, { toolRows: false });

it.each(["result", "sent", "failed"])(
  "keeps unsaved text on restart at settlement: %s",
  async (mode) => {
    const restart = new AbortController();
    const run = harness.run(
      async ({ stream, complete, say, send }) => {
        if (mode === "result") {
          stream("First.");
          complete();
          stream("Done.");
        } else {
          await say("Progress.");
          send("Progress.", mode === "sent");
          stream("Tail");
        }
      },
      { abortSignal: restart.signal, restartAfterResult: restart },
    );
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    const expected = [
      "user:PROMPT",
      ...(mode === "failed" ? ["assistant:Progress."] : []),
      mode === "result" ? "assistant:First.\nDone." : "assistant:Tail",
    ];
    expect(await harness.rows()).toEqual(expected);
    expect((await harness.messages()).at(-1)).toMatchObject({ stopReason: "aborted" });
    if (mode === "result") {
      await harness.run(async ({ stream }) => stream("Resumed."), { runId: "recovered-run" });
      expect(await harness.rows()).toEqual([...expected, "assistant:Resumed."]);
    }
  },
);

it("saves each text once when the turn ends by yielding", async () => {
  await harness.run(async ({ say, tool, yieldTurn }) => {
    await say("LOOKING");
    await tool("t1");
    await say("WAITING");
    await tool("t2");
    yieldTurn();
  });
  expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:LOOKING", "assistant:WAITING"]);
});

it.each([
  { delivered: true, late: [] },
  { delivered: false, late: ["assistant:HELLO"] },
])(
  "leaves text that the message tool sends to its result: delivered $delivered",
  async ({ delivered, late }) => {
    await harness.run(async ({ say, tool, send, steer }) => {
      await say("LOOKING");
      await tool("t1");
      await say("HELLO");
      send("HELLO", delivered);
      await steer("STEER");
      expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:LOOKING", "user:STEER"]);
      await say("DONE");
    });
    expect(await harness.rows()).toEqual([
      "user:PROMPT",
      "assistant:LOOKING",
      "user:STEER",
      ...late,
      "assistant:DONE",
    ]);
  },
);

it("saves text that only matches the argument of another tool", async () => {
  await harness.run(async ({ say, read, steer }) => {
    await say("README.md");
    read("README.md");
    await steer("STEER");
    expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:README.md", "user:STEER"]);
    await say("DONE");
  });
});

it("saves a completed answer before the work that follows it", async () => {
  await harness.run(async ({ say, tool, complete }) => {
    await say("ALPHA");
    complete();
    await vi.waitFor(async () =>
      expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:ALPHA"]),
    );
    await say("CHECKING");
    await tool("t1");
    await say("DONE");
  });
  expect(await harness.rows()).toEqual([
    "user:PROMPT",
    "assistant:ALPHA",
    "assistant:CHECKING",
    "assistant:DONE",
  ]);
});

it("does not save a draft that Claude can still reject", async () => {
  await harness.run(async ({ say, endMessage, rejectDraft, steer }) => {
    await say("DRAFT");
    endMessage();
    await steer("STEER");
    rejectDraft();
    await say("REWRITE");
  });
  expect(await harness.rows()).toEqual(["user:PROMPT", "user:STEER", "assistant:REWRITE"]);
});

it("keeps an answer that repeats the text before a tool call", async () => {
  await harness.run(async ({ say, tool, stream }) => {
    await say("READY");
    await tool("t1");
    stream("READY");
  });
  expect(await harness.rows()).toEqual(["user:PROMPT", "assistant:READY", "assistant:READY"]);
});
