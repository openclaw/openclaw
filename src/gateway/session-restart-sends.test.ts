import fs from "node:fs";
import path from "node:path";
import { Value } from "typebox/value";
import { expect, it, vi } from "vitest";
import { readSentTo, sentSessionMessages } from "../../ui/src/lib/chat/sent-session-messages.js";
import { resolveSessionsSendRunId } from "../agents/tools/sessions-send-run-id.js";
import { SessionsSendOutputSchema } from "../agents/tools/sessions-send-tool.schema.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { stageSessionPendingInput } from "../config/sessions/session-accessor.pending-inputs.js";
import { StateDatabaseReadAdmissionInvalidatedError } from "../state/openclaw-state-db-async-lifecycle.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { settleInterruptedSends } from "./session-restart-sends.js";
import { readSessionMessagesAsync } from "./session-transcript-readers.js";
import * as storeWorker from "./session-utils-store-worker.js";

vi.mock("./session-utils-store-worker.js", { spy: true });

const RUN = "sender-run";
const CALL = "call_1";
const TEXT = "  Please check the login page.\n- twice";
const SENDER = "agent:main:dashboard:sender";
const RECEIVER = "agent:main:dashboard:receiver";
const CRON_RUN = "agent:main:cron:job:run:one";
const sendRunId = resolveSessionsSendRunId(RUN, CALL, { sessionKey: RECEIVER, message: TEXT })!;
const changedRunId = resolveSessionsSendRunId(RUN, CALL, {
  sessionKey: RECEIVER,
  message: "changed by a plugin",
})!;
const otherRunId = resolveSessionsSendRunId(RUN, "call_2", {
  sessionKey: RECEIVER,
  message: "another message",
})!;

type Case = {
  name: string;
  arrived?: {
    runId: string;
    waiting: boolean;
    text?: string;
    cancelled?: true;
    asPerson?: "sent" | "typed";
  };
  args?: Record<string, unknown>;
  owner?: string;
  earlierResult?: true;
  reset?: true;
  laterMessages?: number;
  laterBytes?: number;
  laterWaiting?: number;
  state: "sent" | "queued" | "failed" | undefined;
};

const cases: Case[] = [
  { name: "arrived", arrived: { runId: sendRunId, waiting: false }, state: "sent" },
  { name: "still waiting", arrived: { runId: sendRunId, waiting: true }, state: "queued" },
  { name: "never arrived", state: "failed" },
  { name: "never arrived, call ID used by an earlier turn", earlierResult: true, state: "failed" },
  {
    name: "arrived under an older run ID",
    arrived: { runId: "random-run", waiting: false },
    state: undefined,
  },
  {
    name: "arrived, then the receiving chat was reset",
    arrived: { runId: sendRunId, waiting: false },
    reset: true,
    state: undefined,
  },
  {
    name: "arrived under an older run ID, many messages ago",
    arrived: { runId: "random-run", waiting: false },
    laterMessages: 50,
    state: undefined,
  },
  {
    name: "arrived under an older run ID, before large messages",
    arrived: { runId: "random-run", waiting: false },
    laterMessages: 40,
    laterBytes: 400_000,
    state: undefined,
  },
  { name: "never arrived, long receiving chat", laterMessages: 20, state: "failed" },
  {
    name: "waiting under an older run ID",
    arrived: { runId: "random-run", waiting: true },
    state: undefined,
  },
  {
    name: "waiting under an older run ID, before 20 other messages",
    arrived: { runId: "random-run", waiting: true },
    laterWaiting: 20,
    state: undefined,
  },
  {
    name: "arrived with a text the saved call does not show",
    arrived: { runId: changedRunId, waiting: false, text: "changed by a plugin" },
    state: undefined,
  },
  {
    name: "waiting with a text the saved call does not show",
    arrived: { runId: changedRunId, waiting: true, text: "changed by a plugin" },
    state: undefined,
  },
  {
    name: "arrived under an older run ID with a text the saved call does not show",
    arrived: { runId: "random-run", waiting: false, text: "changed by a plugin" },
    state: undefined,
  },
  {
    name: "waiting under an older run ID with a text the saved call does not show",
    arrived: { runId: "random-run", waiting: true, text: "changed by a plugin" },
    state: undefined,
  },
  {
    name: "arrived as a person's message under an older run ID with a text the saved call does not show",
    arrived: {
      runId: "random-run",
      waiting: false,
      text: "changed by a plugin",
      asPerson: "sent",
    },
    state: undefined,
  },
  {
    name: "waiting as a person's message under an older run ID with a text the saved call does not show",
    arrived: {
      runId: "random-run",
      waiting: true,
      text: "changed by a plugin",
      asPerson: "sent",
    },
    state: undefined,
  },
  {
    name: "never arrived, a person typed in the receiving chat",
    arrived: { runId: "random-run", waiting: false, text: "typed", asPerson: "typed" },
    state: "failed",
  },
  {
    name: "cancelled while waiting under an older run ID with a text the saved call does not show",
    arrived: {
      runId: "random-run",
      waiting: true,
      text: "changed by a plugin",
      cancelled: true,
    },
    state: "failed",
  },
  {
    name: "never arrived, another message from the same chat did",
    arrived: { runId: otherRunId, waiting: false, text: "another message" },
    state: "failed",
  },
  { name: "addressed by session ID", args: { sessionKey: "receiver-id" }, state: undefined },
  {
    name: "addressed by label",
    args: { sessionKey: undefined, label: "Receiver" },
    state: undefined,
  },
  { name: "addressed by a short name", args: { sessionKey: "main" }, state: undefined },
  { name: "passive notice", args: { mode: "notify" }, state: undefined },
  { name: "automation run", args: { sessionKey: CRON_RUN }, state: undefined },
  { name: "report to the chat that started it", owner: RECEIVER, state: undefined },
];

it.each(cases)("settles an interrupted send only from proof: $name", async (testCase) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const scope = (sessionKey: string, sessionId: string) => {
      const target = { agentId: "main", sessionKey, env: state.env };
      replaceSessionEntrySync(target, { sessionId, updatedAt: 1, sessionStartedAt: 1 });
      return { ...target, sessionId };
    };
    const sender = scope(SENDER, "sender-id");
    const receiver = scope(RECEIVER, "receiver-id");
    scope(CRON_RUN, "cron-id");
    scope("agent:main:main", "main-id");
    const append = (target: typeof sender, message: Record<string, unknown>) =>
      appendTranscriptMessage(target, { message: { timestamp: 1, ...message } });
    if (testCase.earlierResult) {
      await append(sender, {
        role: "toolResult",
        toolCallId: CALL,
        toolName: "read",
        content: [{ type: "text", text: "earlier" }],
        isError: false,
      });
    }
    await append(sender, {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: CALL,
          name: "sessions_send",
          arguments: { sessionKey: RECEIVER, message: TEXT, ...testCase.args },
        },
      ],
      __openclaw: { runId: RUN },
    });
    if (testCase.arrived) {
      const { runId, waiting, text, cancelled, asPerson } = testCase.arrived;
      const message = {
        role: "user" as const,
        content: text ?? TEXT,
        timestamp: 1,
        idempotencyKey: `${runId}:user`,
        ...(text
          ? {
              provenance: asPerson
                ? {
                    kind: "external_user" as const,
                    ...(asPerson === "sent" ? { sourceTool: "sessions_send" } : {}),
                  }
                : {
                    kind: "inter_session" as const,
                    sourceSessionKey: SENDER,
                    sourceTool: "sessions_send",
                  },
            }
          : {}),
      };
      if (waiting) {
        const receipt = await stageSessionPendingInput(receiver, {
          runId,
          assertCurrent: () => {},
          message,
        });
        if (cancelled) {
          receipt!.finish("cancelled", "failed");
          await receipt!.settled?.();
        }
      } else {
        await append(receiver, message);
      }
    }
    for (let index = 0; index < (testCase.laterMessages ?? 0); index += 1) {
      await append(receiver, {
        role: "user",
        content: `later ${index}`.padEnd(testCase.laterBytes ?? 0, "."),
        timestamp: 2,
      });
    }
    for (let index = 0; index < (testCase.laterWaiting ?? 0); index += 1) {
      const runId = `waiting-${index}`;
      await stageSessionPendingInput(receiver, {
        runId,
        assertCurrent: () => {},
        message: {
          role: "user",
          content: `waiting ${index}`,
          timestamp: 2,
          idempotencyKey: `${runId}:user`,
        },
      });
    }
    if (testCase.reset) {
      replaceSessionEntrySync(receiver, {
        sessionId: "receiver-after-reset",
        updatedAt: 2,
        sessionStartedAt: 2,
      });
    }
    const settle = async () => {
      await settleInterruptedSends({
        cfg: {},
        env: state.env,
        scope: { ...sender, storePath: state.agentDir("main") + "/openclaw-agent.sqlite" },
        runId: RUN,
        completionOwnerSessionKey: testCase.owner,
        assertCurrent: () => {},
      });
      const messages = await readSessionMessagesAsync(
        { ...sender, storePath: state.agentDir("main") + "/openclaw-agent.sqlite" },
        { mode: "recent", maxMessages: 50 },
      );
      const project = sentSessionMessages(() => false);
      return {
        results: messages.filter(
          (message) =>
            (message as { role?: string; toolName?: string }).role === "toolResult" &&
            (message as { toolName?: string }).toolName === "sessions_send",
        ),
        cards: messages
          .flatMap((message, index) => project({ kind: "message", key: String(index), message }))
          .map((item) =>
            Object.assign({}, readSentTo(item.message), {
              text: (item.message as { content: { text: string }[] }).content[0]!.text,
            }),
          ),
      };
    };
    await settle();
    const { results, cards } = await settle();
    expect(cards).toMatchObject(
      testCase.state
        ? [
            {
              state: testCase.state,
              runId: sendRunId,
              text: TEXT,
              recipient: { sessionKey: RECEIVER },
            },
          ]
        : [],
    );
    expect(results).toHaveLength(testCase.state ? 1 : 0);
    for (const result of results) {
      expect(Value.Check(SessionsSendOutputSchema, (result as { details: unknown }).details)).toBe(
        true,
      );
    }
  });
});

it("leaves only the call to an unreadable chat open", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg = { agents: { entries: { main: {}, other: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const sender = {
      agentId: "main",
      sessionKey: SENDER,
      sessionId: "sender-id",
      env: state.env,
    };
    for (const [sessionKey, sessionId] of [
      [SENDER, "sender-id"],
      [RECEIVER, "receiver-id"],
    ] as const) {
      replaceSessionEntrySync(
        { ...sender, sessionKey },
        { sessionId, updatedAt: 1, sessionStartedAt: 1 },
      );
    }
    const call = (id: string, sessionKey: string) => ({
      type: "toolCall",
      id,
      name: "sessions_send",
      arguments: { sessionKey, message: TEXT },
    });
    await appendTranscriptMessage(sender, {
      message: {
        role: "assistant",
        timestamp: 1,
        content: [call("unreadable", "agent:other:dashboard:receiver"), call("readable", RECEIVER)],
        __openclaw: { runId: RUN },
      },
    });
    const database = path.join(state.agentDir("other"), "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(database), { recursive: true });
    fs.writeFileSync(database, "not a database ".repeat(1000));
    const scope = {
      ...sender,
      storePath: path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
    };
    const settle = (assertCurrent: () => void) =>
      settleInterruptedSends({ cfg, env: state.env, scope, runId: RUN, assertCurrent });
    const settledCalls = async () =>
      (await readSessionMessagesAsync(scope, { mode: "recent", maxMessages: 10 })).flatMap(
        (message) => (message as { toolCallId?: string }).toolCallId ?? [],
      );

    await expect(
      settle(() => {
        throw new Error("The Gateway is stopping");
      }),
    ).rejects.toThrow("The Gateway is stopping");
    expect(await settledCalls()).toEqual([]);

    vi.mocked(storeWorker.resolveGatewaySessionStoreTargetInWorker).mockRejectedValueOnce(
      new StateDatabaseReadAdmissionInvalidatedError("The state lock was lost"),
    );
    await expect(settle(() => {})).rejects.toThrow("The state lock was lost");
    expect(await settledCalls()).toEqual([]);

    await settle(() => {});
    expect(await settledCalls()).toEqual(["readable"]);
  });
});
