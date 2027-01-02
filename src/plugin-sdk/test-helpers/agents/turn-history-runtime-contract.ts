import { afterEach, beforeEach, expect, it } from "vitest";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import type { AgentHarnessAttemptParamsV2 } from "../../agent-harness-runtime.js";
import { SessionManager } from "../../agent-sessions.js";
import { resolveStorePath, upsertSessionEntry } from "../../session-store-runtime.js";
import { readVisibleSessionTranscriptMessageEntries } from "../../session-transcript-runtime.js";
import { appendSqliteSessionTranscriptEventForTest } from "../../sqlite-runtime-testing.js";
import { createOpenClawTestState, type OpenClawTestState } from "../../test-state.js";

type Recorder = NonNullable<AgentHarnessAttemptParamsV2["userTurnTranscriptRecorder"]>;

export type TurnHistoryPlay<T extends object = object> = (
  turn: T & {
    say: (text: string) => Promise<void>;
    tool: (id: string) => Promise<void>;
    steer: (text: string) => Promise<void>;
  },
) => Promise<void>;

export type TurnHistoryRun = {
  scope: { agentId: string; sessionId: string; sessionKey: string; storePath: string };
  workspaceDir: string;
  runId: string;
  prompt: string;
  promptRecorder: Recorder;
  steerRecorder: (text: string, provenance?: InputProvenance) => Recorder;
};

export function createTurnHistoryHarness<T extends object, Options, Result>(
  runTurn: (run: TurnHistoryRun, play: TurnHistoryPlay<T>, options?: Options) => Promise<Result>,
) {
  const scope = {
    agentId: "main",
    sessionId: "turn-history",
    sessionKey: "agent:main:turn-history",
    storePath: "",
  };
  let state: OpenClawTestState;
  beforeEach(async () => {
    state = await createOpenClawTestState({ prefix: "turn-history-", applyEnv: true });
    scope.storePath = resolveStorePath(undefined, { agentId: scope.agentId });
    await upsertSessionEntry({ ...scope, entry: { sessionId: scope.sessionId, updatedAt: 1 } });
    await appendSqliteSessionTranscriptEventForTest({
      ...scope,
      event: { type: "session", id: scope.sessionId, version: 3, cwd: state.workspaceDir },
    });
  });
  afterEach(async () => {
    await state.cleanup();
  });
  const recorder = (text: string, runId: string, provenance?: InputProvenance): Recorder =>
    createUserTurnTranscriptRecorder({
      target: { ...scope, sessionEntry: undefined },
      input: { text, idempotencyKey: `${runId}:user`, provenance },
    });
  const messages = async () =>
    (await readVisibleSessionTranscriptMessageEntries(scope)).map(({ message }) => message);
  const modelMessages = async () =>
    (await SessionManager.openModelContextAsync(scope)).buildSessionContext().messages;
  return {
    messages,
    modelMessages,
    modelTexts: async () =>
      (await modelMessages()).flatMap((message) =>
        message.role === "assistant"
          ? message.content.flatMap((block) => (block.type === "text" ? [block.text] : []))
          : [],
      ),
    rows: async () => {
      const tools: string[] = [];
      const number = (id: string) => {
        if (!tools.includes(id)) {
          tools.push(id);
        }
        return tools.indexOf(id) + 1;
      };
      return (await messages()).flatMap((message) => {
        if (message.role === "toolResult") {
          return [`result:${number(message.toolCallId)}`];
        }
        if (message.role !== "user" && message.role !== "assistant") {
          return [];
        }
        const content =
          "openclawDisplayContent" in message && Array.isArray(message.openclawDisplayContent)
            ? (message.openclawDisplayContent as Exclude<typeof message.content, string>)
            : message.content;
        return typeof content === "string"
          ? [`${message.role}:${content}`]
          : content.flatMap((block) =>
              block.type === "text"
                ? [`${message.role}:${block.text}`]
                : block.type === "toolCall"
                  ? [`call:${number(block.id)}`]
                  : [],
            );
      });
    },
    run: async (play: TurnHistoryPlay<T>, options?: Options, provenance?: InputProvenance) => {
      const runId = "run-1";
      const promptRecorder = recorder("PROMPT", runId, provenance);
      await promptRecorder.persistApproved();
      return await runTurn(
        {
          scope: { ...scope },
          workspaceDir: state.workspaceDir,
          runId,
          prompt: "PROMPT",
          promptRecorder,
          steerRecorder: (text, source) => recorder(text, `run-steer-${text}`, source),
        },
        play,
        options,
      );
    },
  };
}

export function registerTurnHistoryContract<T extends object>(
  harness: ReturnType<
    typeof createTurnHistoryHarness<
      T,
      { abortSignal?: AbortSignal },
      { terminal: { kind: string }; assistantTexts: string[] }
    >
  >,
  { steering = true, toolRows = true }: { steering?: boolean; toolRows?: boolean } = {},
) {
  const saved = (rows: string[]) =>
    toolRows ? rows : rows.filter((row) => !/^(?:call|result):/u.test(row));
  it("saves every answer, tool call and steer once, in the order they happened", async () => {
    const beforeSteer = [
      "user:PROMPT",
      "assistant:LOOKING",
      "call:1",
      "result:1",
      "assistant:LONG ANSWER",
      ...(steering ? ["user:STEER"] : []),
    ];
    const result = await harness.run(async ({ say, tool, steer }) => {
      await say("LOOKING");
      await tool("t1");
      await say("LONG ANSWER");
      if (steering) {
        await steer("STEER");
      }
      expect(await harness.rows()).toEqual(saved(beforeSteer));
      await tool("t2");
      await say("SHORT ANSWER");
    });
    expect(result.terminal).toEqual({ kind: "ok" });
    expect(await harness.rows()).toEqual(
      saved([...beforeSteer, "call:2", "result:2", "assistant:SHORT ANSWER"]),
    );
    expect(result.assistantTexts.at(-1)).toMatch(/SHORT ANSWER$/u);
  });

  it("shows an answer once, and gives it to the model once, when only a tool follows", async () => {
    await harness.run(async ({ say, tool }) => {
      await say("ANSWER");
      await tool("t1");
    });
    expect(await harness.rows()).toEqual(
      saved(["user:PROMPT", "assistant:ANSWER", "call:1", "result:1"]),
    );
    expect(await harness.modelTexts()).toEqual(["ANSWER"]);
  });

  it("keeps finished work when the turn is stopped", async () => {
    const stop = new AbortController();
    const result = await harness.run(
      async ({ say, tool }) => {
        await say("LOOKING");
        await tool("t1");
        await say("ANSWER");
        await tool("t2");
        stop.abort();
      },
      { abortSignal: stop.signal },
    );
    expect(result.terminal.kind).toBe("aborted");
    expect(await harness.rows()).toEqual(
      saved([
        "user:PROMPT",
        "assistant:LOOKING",
        "call:1",
        "result:1",
        "assistant:ANSWER",
        "call:2",
        "result:2",
      ]),
    );
  });
}
