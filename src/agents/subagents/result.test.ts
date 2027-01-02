import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { readSessionEventTargetProducingRunModel } from "../../auto-reply/reply/session-event-target.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/io.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { appendTranscriptMessage } from "../../config/sessions/session-accessor.sqlite-transcript-write.js";
import { resolvePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import {
  bindGatewayContextResolver,
  hasGatewayContextOwner,
} from "../../plugins/runtime/gateway-request-scope.js";
import type { Owed, OwedResult } from "../../sessions/owed.js";
import type { OwedWake } from "../../sessions/wake.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import * as execNotify from "../bash-tools.exec-notify.js";
import type { ModelRef } from "../model-ref-shared.js";
import {
  createSubagentRunRecord,
  type SubagentRunRecordOverrides,
} from "../subagent-test-fixtures.test-helpers.js";
import { normalizeSubagentRunState, resultsBeingRead } from "./registry/subagent-delivery-state.js";
import {
  SUBAGENT_ENDED_REASON_GATEWAY_RESTART,
  SUBAGENT_ENDED_REASON_KILLED,
} from "./registry/subagent-lifecycle-events.js";
import { subagentRuns } from "./registry/subagent-registry-memory.js";
import { seedSubagentRunForReadTest } from "./registry/subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./registry/subagent-registry.types.js";
import {
  deliverSubagentPauseNotice,
  deliverSubagentResult,
  findInterruptedResult,
  saveResultAndWake,
  withdrawSubagentResult,
} from "./result.js";

const sessions = vi.hoisted(() => ({
  saved: [] as Owed[],
  wakes: [] as OwedWake[],
  settled: undefined as Promise<boolean> | undefined,
  parentGone: false,
  withdraw: vi.fn(() => true),
  running: new Map<string, object>(),
  steered: [] as Array<{ operation: unknown; text: string }>,
}));

vi.mock("../../sessions/owed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/owed.js")>()),
  owe: async (item: Owed) => {
    sessions.saved.push(item);
    return !sessions.parentGone;
  },
}));
vi.mock("../../sessions/session-controller.queries.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-controller.queries.js")>()),
  resolveActiveReplyOperationForSessionId: (sessionId: string) => sessions.running.get(sessionId),
}));
vi.mock("../../sessions/session-controller.steer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-controller.steer.js")>()),
  steerSessionControllerOperation: async (steer: { operation: unknown; text: string }) => {
    sessions.steered.push(steer);
    return { status: "accepted" };
  },
}));
// mock-isolation: These cases inspect the saved result's wake without starting a parent turn.
vi.mock("../../sessions/wake.js", () => ({
  wakeForOwed: (wake: OwedWake) => {
    sessions.wakes.push(wake);
    return { withdraw: sessions.withdraw, settled: sessions.settled ?? Promise.resolve(true) };
  },
}));
vi.mock("./announce/subagent-announce.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./announce/subagent-announce.runtime.js")>()),
  readSubagentSessionEntry: async () => ({ inputTokens: 1_200, outputTokens: 300 }),
}));

const telegram = { channel: "telegram", to: "telegram:42" };
const thread = { channel: "discord", to: "channel:777", threadId: "777" };

function finishedRun(overrides: Partial<SubagentRunRecordOverrides> = {}) {
  const runId = overrides.runId ?? "helper";
  seedSubagentRunForReadTest(
    createSubagentRunRecord({
      runId,
      childSessionKey: `agent:main:subagent:${runId}`,
      childAgentId: "main",
      requesterSessionKey: "agent:main:main",
      requesterAgentId: "main",
      requesterStorePath: "/tmp/subagent-result-store",
      label: "Weather check",
      createdAt: 1_000,
      startedAt: 1_000,
      endedAt: 6_000,
      outcome: { status: "ok" },
      expectsCompletionMessage: true,
      completion: { required: true, resultText: "It rains." },
      ...overrides,
    }),
  );
  return subagentRuns.get(runId)!;
}

async function deliver(
  overrides?: Partial<SubagentRunRecordOverrides>,
  replyAfterChildren?: string,
) {
  await deliverSubagentResult(finishedRun(overrides), replyAfterChildren);
  const saved = sessions.saved.at(-1);
  const wake = sessions.wakes.at(-1);
  return { text: saved?.text ?? "", options: wake?.options, saved, wake };
}

beforeEach(() => {
  setRuntimeConfigSnapshot({});
  sessions.saved.length = 0;
  sessions.wakes.length = 0;
  sessions.settled = undefined;
  sessions.parentGone = false;
  sessions.withdraw.mockClear();
  sessions.running.clear();
  sessions.steered.length = 0;
});

afterEach(() => {
  subagentRuns.clear();
  resultsBeingRead.clear();
  resetGlobalHookRunner();
  clearRuntimeConfigSnapshot();
});

it("ends without a turn when the parent chat no longer exists", async () => {
  sessions.parentGone = true;

  const { saved, wake } = await deliver();

  expect(saved?.id).toBe("subagent:helper");
  expect(wake).toBeUndefined();
});

describe("what the parent reads", () => {
  it.each([
    ["finished", { outcome: { status: "ok" } }, "status: completed", "It rains."],
    [
      "failed after an early reply",
      { outcome: { status: "error", error: "model is down" } },
      "status: error: model is down",
      "It rains.",
    ],
    ["ran out of time", { outcome: { status: "timeout" } }, "status: timeout", "It rains."],
    [
      "stopped",
      {
        endedReason: SUBAGENT_ENDED_REASON_KILLED,
        outcome: { status: "error", error: "stopped by the user" },
      },
      "status: killed: stopped by the user",
      "It rains.",
    ],
    [
      "cut off by a restart",
      {
        endedReason: SUBAGENT_ENDED_REASON_GATEWAY_RESTART,
        outcome: { status: "error", error: "the Gateway restarted" },
      },
      "status: interrupted: the Gateway restarted",
      "It rains.",
    ],
    [
      "finished without a word",
      { completion: { required: true, resultText: null } },
      "status: completed",
      "(no output)",
    ],
  ] satisfies [string, Partial<SubagentRunRecordOverrides>, string, string][])(
    "a helper that %s",
    async (_name, overrides, status, result) => {
      const { text } = await deliver(overrides);

      expect(text).toContain("task:\n<prompt-data>\nWeather check\n</prompt-data>");
      expect(text).toContain(status);
      expect(text).toContain(result);
      expect(text).toContain("Stats: runtime 5s • tokens 1.5k (in 1.2k / out 300)");
    },
  );

  it.each([
    ["a restart", SUBAGENT_ENDED_REASON_GATEWAY_RESTART, "the Gateway restarted", "interrupted"],
    ["an older version's shutdown", "subagent-error", "Gateway stopped", "killed"],
  ] as const)(
    "tells the chat that %s ended the helper",
    async (_name, endedReason, error, outcome) => {
      const { options } = await deliver({ endedReason, outcome: { status: "error", error } });

      expect(options?.subagentCompletions).toMatchObject([{ label: "Weather check", outcome }]);
    },
  );

  it("cuts a very long result and says where the rest is", async () => {
    const { text } = await deliver({
      completion: { required: true, resultText: `${"a".repeat(160_000)}TAIL` },
    });

    expect(text).toContain("a".repeat(160_000));
    expect(text).not.toContain("TAIL");
    expect(text).toContain('sessions_history sessionKey="agent:main:subagent:helper"');
  });

  it("offers a quiet ending only for a helper that succeeded", async () => {
    expect((await deliver()).text).toContain("reply with exactly NO_REPLY");
    expect((await deliver({ outcome: { status: "timeout" } })).text).not.toContain("NO_REPLY");
  });

  it("asks a parent that is a helper itself to update its own parent", async () => {
    const { text } = await deliver({ requesterSessionKey: "agent:main:subagent:outer" });

    expect(text).toContain("update for your parent agent");
    expect(text).not.toContain("tell the user");
  });

  it.each([
    ["shared channel", telegram, "Keep the model-route change notice internal"],
    ["app", { channel: "webchat" }, "Preserve the model-route change notice"],
  ])("names a model change in the %s", async (_name, requesterOrigin, instruction) => {
    const { text } = await deliver({
      requesterOrigin,
      completion: {
        required: true,
        resultText: "It rains.",
        terminalReply: {
          disposition: "visible",
          text: "It rains.",
          modelRouteChange: "Model changed from a to b.",
        },
      },
    });

    expect(text).toContain("Model changed from a to b.");
    expect(text).toContain(instruction);
  });

  it("marks an answer given after its own children as possibly from the web", async () => {
    const { text, options } = await deliver(undefined, "Both children agree.");

    expect(text).toContain("Both children agree.");
    expect(text).not.toContain("It rains.");
    expect(options?.turnTainted).toBe(true);
  });

  it("says that a waiting helper isn't done", async () => {
    await deliverSubagentPauseNotice(finishedRun());

    expect(sessions.saved[0]).toMatchObject({ id: "subagent:helper:paused" });
    expect(sessions.saved[0]?.text).toContain("this is not a completion");
    expect(sessions.saved[0]?.text).toContain("sessions_send to agent:main:subagent:helper");
  });
});

describe("where the answer goes", () => {
  const moveToThread = () =>
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "subagent_delivery_target", handler: async () => ({ origin: thread }) },
      ]),
    );

  it("goes back to the chat that asked", async () => {
    expect((await deliver({ requesterOrigin: telegram })).options?.deliveryContext).toEqual(
      telegram,
    );
  });

  it("goes where a plugin sends it", async () => {
    moveToThread();

    expect((await deliver({ requesterOrigin: telegram })).options?.deliveryContext).toMatchObject(
      thread,
    );
  });

  it.each([
    ["a private result", { completionTarget: "parent" }],
    ["a parent that is a helper itself", { requesterSessionKey: "agent:main:subagent:outer" }],
  ] satisfies [string, Partial<SubagentRunRecordOverrides>][])(
    "isn't moved by a plugin for %s",
    async (_name, overrides) => {
      moveToThread();

      expect(
        (await deliver({ requesterOrigin: telegram, ...overrides })).options?.deliveryContext,
      ).toEqual(telegram);
    },
  );
});

function holdPermission(helper: SubagentRunRecord, model?: ModelRef) {
  const operatorAuthority = createTestOperatorAuthority({
    profileId: "owner",
    scopes: ["operator.write"],
  });
  const work = <T>(task: () => T): T => task();
  subagentRuns.bindCompletionAuthority(
    helper,
    {
      operatorAuthority,
      scopes: ["operator.write"],
      requesterOrigin: undefined,
      signal: new AbortController().signal,
      assertCurrent() {},
      release() {},
      run: work,
      runWithRequester: work,
    },
    undefined,
    undefined,
    model,
  );
  onTestFinished(() => subagentRuns.releaseCompletionAuthority(helper));
  return operatorAuthority;
}

it("runs the parent's turn on the model of the run that started the helper", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const helper = finishedRun();
    const model = { provider: "openai", model: "gpt-6.2-sol" };
    holdPermission(helper, model);

    await deliverSubagentResult(helper);
    const wake = expectDefined(sessions.wakes[0], "wake for the result");
    const { target } = await wake.admit((_requester, check) => check());
    expect(readSessionEventTargetProducingRunModel(target)).toEqual(model);
  }));

it("gives a reloaded helper's result turn to the Gateway that reads it", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const gateway = () => undefined;
    const helper = finishedRun();
    bindGatewayContextResolver(subagentRuns, gateway);

    await deliverSubagentResult(helper);

    const admit = expectDefined(sessions.wakes.at(-1), "result wake").admit;
    const { target, release } = await admit((_requester, check) => check());
    release?.();
    expect(hasGatewayContextOwner(target, gateway)).toBe(true);
  }));

describe("whose permission a result is checked with", () => {
  const unsaved = { kind: "unavailable", reason: "device-no-token" } as const;
  const saved = {
    kind: "channel-owner",
    sender: { channelId: "telegram", accountId: "default", senderId: "42" },
  } as const;

  it.each([
    ["the held one if it couldn't be saved", unsaved, false, true],
    ["none once an unsaved one has ended", unsaved, true, false],
    ["the saved one while it is also held", saved, false, false],
  ])("%s", async (_name, requesterOperatorSource, ended, usesHeld) => {
    const checked = vi
      .spyOn(execNotify, "captureOwedRequesterTarget")
      .mockRejectedValue(new Error("not part of this test"));
    onTestFinished(() => checked.mockRestore());
    const helper = finishedRun({ requesterOperatorSource });
    const held = holdPermission(helper);

    await deliverSubagentResult(helper);
    if (ended) {
      subagentRuns.releaseCompletionAuthority(helper);
    }
    const wake = expectDefined(sessions.wakes[0], "wake for the result");
    await expect(wake.admit((_requester, check) => check())).rejects.toThrow();

    const check = expectDefined(checked.mock.calls[0], "permission check");
    const source = check[1];
    const requester = check[4];
    expect(source?.operatorSource).toEqual(requesterOperatorSource);
    expect(requester).toBe(usesHeld ? held : undefined);
  });
});

it.each([
  ["its own limit", { runTimeoutSeconds: 90 }, 90],
  ["no limit when it has none", {}, 0],
  [
    "the general limit after its chat was recreated",
    { childSessionIdentity: { sessionId: "older-session" } },
    undefined,
  ],
] satisfies [string, Partial<SubagentRunRecordOverrides>, number | undefined][])(
  "a helper that reads a result keeps %s",
  async (_name, overrides, seconds) => {
    const outer = finishedRun({
      runId: "outer",
      pauseReason: "sessions_yield",
      childSessionIdentity: { sessionId: "outer-session" },
      ...overrides,
    });

    const { options } = await deliver({
      requesterSessionKey: outer.childSessionKey,
      completionRequesterSessionId: "outer-session",
    });

    expect(options?.resumesRunId).toBe("outer");
    expect(options?.timeoutOverrideSeconds).toBe(seconds);
  },
);

describe("silent and private helpers", () => {
  const silent = { completion: { required: true, resultText: "NO_REPLY" } };

  it("a silent helper doesn't wake its parent", async () => {
    await deliver(silent);

    expect(sessions.saved).toEqual([]);
    expect(sessions.wakes).toEqual([]);
  });

  it("a silent helper still wakes a parent that paused for it", async () => {
    const { text, options } = await deliver({
      ...silent,
      requesterTurnRunId: "parent-turn",
      requesterTurnYielded: true,
    });

    expect(text).toContain("(no output)");
    expect(options?.resumesRunId).toBe("parent-turn");
  });

  it("a private result stays private", async () => {
    const { text, options } = await deliver({ completionTarget: "parent" });

    expect(text).toContain("Process this result privately.");
    expect(options).toMatchObject({ deliver: false, privateCompletion: true });
    expect(options?.unansweredText).toBeUndefined();
  });

  it("a private result in a chat an agent started can still reach its reader", async () => {
    const key = "agent:main:dashboard:child-chat";
    const { text, options } = await deliver({
      completionTarget: "parent",
      requesterSessionKey: key,
      requesterOrigin: { channel: "webchat", to: key },
    });

    expect(options).toMatchObject({
      deliver: false,
      deliveryContext: { channel: "webchat", to: key },
    });
    expect(text).toContain("send it through an available, permitted messaging tool");
  });

  it("a parent that paused for a private result answers its user", async () => {
    const { saved, wake, options } = await deliver({
      completionTarget: "parent",
      requesterTurnRunId: "parent-turn",
      requesterTurnYielded: true,
    });

    expect(options?.deliver).toBeUndefined();
    expect(options?.privateCompletion).toBeUndefined();
    expect(options?.replyExpectation).toBe("required");
    expect(options?.unansweredText).toContain("“Weather check” has finished");
    const revised = wake?.revise?.(saved!).text;
    expect(revised).toContain("tell the user");
    expect(revised).toContain("Speak to them directly");
    expect(revised).toContain(
      "use the message tool if replies in this conversation must go through it",
    );
    expect(revised).not.toContain("Process this result privately.");
  });
});

describe("a parent that waits for several helpers", () => {
  const waiting = { requesterTurnRunId: "parent-turn", requesterTurnYielded: true } as const;

  it("goes on with the last result", async () => {
    const read = createDeferredCore<boolean>();
    sessions.settled = read.promise;
    const first = finishedRun({ runId: "first", ...waiting });
    const second = finishedRun({ runId: "second", ...waiting });

    const firstRead = deliverSubagentResult(first);
    await vi.waitFor(() => expect(sessions.wakes).toHaveLength(1));
    expect(sessions.wakes[0]?.options?.resumesRunId).toBeUndefined();
    expect(sessions.wakes[0]?.options?.replyExpectation).toBe("optional");

    const secondRead = deliverSubagentResult(second);
    await vi.waitFor(() => expect(sessions.wakes).toHaveLength(2));
    expect(sessions.wakes[1]?.options?.resumesRunId).toBe("parent-turn");
    expect(sessions.wakes[1]?.options?.replyExpectation).toBe("required");

    read.resolve(true);
    await Promise.all([firstRead, secondRead]);
    expect(sessions.saved.map(({ id }) => id)).toEqual(["subagent:first", "subagent:second"]);
  });
});

it("Stop takes back a result that still waits", async () => {
  const read = createDeferredCore<boolean>();
  sessions.settled = read.promise;
  const delivery = deliverSubagentResult(finishedRun());
  await vi.waitFor(() => expect(sessions.wakes).toHaveLength(1));

  withdrawSubagentResult("another-helper");
  expect(sessions.withdraw).not.toHaveBeenCalled();
  withdrawSubagentResult("helper");
  expect(sessions.withdraw).toHaveBeenCalledOnce();

  read.resolve(false);
  await delivery;
  withdrawSubagentResult("helper");
  expect(sessions.withdraw).toHaveBeenCalledOnce();
});

it.each([
  ["was still reading it", "pending", undefined, "old-turn", "Weather check"],
  ["was ticked off by an orderly stop", "delivered", 7_000, "old-turn", "Weather check"],
  ["was a different one", "pending", undefined, "another-turn", undefined],
])(
  "after an update, goes on with a result only if the cut-off turn %s",
  async (_name, status, announcedAt, interruptedRunId, label) => {
    const requesterDelivery = { state: "consumed", runId: "old-turn", at: 6_500 };
    const run = structuredClone(finishedRun({ requesterOrigin: telegram }));
    Object.assign(run, { delivery: { status, announcedAt, requesterDelivery } });
    normalizeSubagentRunState(run);
    normalizeSubagentRunState(run);
    seedSubagentRunForReadTest(run);

    const chat = {
      agentId: "main",
      sessionKey: "agent:main:main",
      storePath: "/tmp/subagent-result-store",
      sessionId: "parent-session",
    };
    const found = await findInterruptedResult(chat, interruptedRunId, undefined);
    expect(run.delivery?.status).toBe("delivered");
    expect(found?.owed.originFacts?.subagent?.label).toBe(label);
    expect(found?.options?.deliveryContext).toEqual(label && telegram);
  },
);

it.each([
  ["the question", false, "Weather check"],
  ["a later message", true, undefined],
])("goes on with a helper's question only if the cut-off turn read %s", (_name, later, label) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const chat = { agentId: "main", sessionKey: "agent:main:main", sessionId: "parent-session" };
    replaceSessionEntrySync(chat, { sessionId: chat.sessionId, updatedAt: 100 });
    for (const idempotencyKey of ["subagent:helper:paused", ...(later ? ["later:user"] : [])]) {
      await appendTranscriptMessage(chat, {
        message: { role: "user", content: "Which one?", timestamp: 90, idempotencyKey },
      });
    }
    await appendTranscriptMessage(chat, {
      message: { role: "assistant", content: [{ type: "text", text: "Hm" }], timestamp: 95 },
    });
    finishedRun({
      outcome: undefined,
      pauseReason: "sessions_yield",
      waitForMessage: true,
      pauseMessage: "Which one?",
    });
    const storePath = resolvePhysicalSessionStorePath(chat);
    const found = await findInterruptedResult({ ...chat, storePath }, "cut-off", undefined);
    expect(found?.owed.originFacts?.subagent?.label).toBe(label);
  }),
);

it.each([
  ["result", {}],
  [
    "question",
    {
      outcome: undefined,
      pauseReason: "sessions_yield",
      waitForMessage: true,
      pauseMessage: "Which one?",
    },
  ],
] as const)("goes on with a helper's %s however often its reader is cut off", (kind, state) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const chat = { agentId: "main", sessionKey: "agent:main:main", sessionId: "parent-session" };
    replaceSessionEntrySync(chat, { sessionId: chat.sessionId, updatedAt: 100 });
    const say = (idempotencyKey: string) =>
      appendTranscriptMessage(chat, {
        message: { role: "user", content: "Go on", timestamp: 90, idempotencyKey },
      });
    await say(kind === "question" ? "subagent:helper:paused" : "subagent:helper");
    finishedRun(state);
    const storePath = resolvePhysicalSessionStorePath(chat);
    for (let cut = 1; cut <= 5; cut += 1) {
      const found = await findInterruptedResult({ ...chat, storePath }, "reader", undefined);
      expect(found?.owed.originFacts?.subagent?.label, `cut ${cut}`).toBe("Weather check");
      await found?.options?.onAdopted?.("reader");
      expect(subagentRuns.get("helper")?.delivery).toMatchObject({
        status: "pending",
        readByRunId: "reader",
      });
      await say(`restart-${cut}`);
    }
  }),
);

it("gives an automation the result only while it is still at work", async () => {
  const automation = {
    requesterSessionKey: "agent:main:cron:job:run:one",
    completionRequesterSessionId: "job-session",
  };
  await deliver(automation);
  await deliverSubagentPauseNotice(finishedRun(automation));
  expect(sessions.steered).toEqual([]);

  const operation = {};
  sessions.running.set("job-session", operation);
  await deliver(automation);
  expect(sessions.steered).toHaveLength(1);
  expect(sessions.steered[0]?.operation).toBe(operation);
  expect(sessions.steered[0]?.text).toContain("It rains.");
  expect(sessions.saved).toEqual([]);
  expect(sessions.wakes).toEqual([]);
});

it("saves nothing once Stop has dropped the helper", async () => {
  const { saved } = await deliver();
  sessions.wakes.length = 0;
  sessions.saved.length = 0;
  seedSubagentRunForReadTest(finishedRun({ suppressCompletionDelivery: true }));

  await saveResultAndWake(saved as OwedResult, "parent-session", undefined);
  expect(sessions.saved).toEqual([]);
  expect(sessions.wakes).toEqual([]);
});

it("saves a result before it wakes the parent", async () => {
  const { saved } = await deliver();
  sessions.wakes.length = 0;
  sessions.saved.length = 0;

  const waking = saveResultAndWake(saved as OwedResult, "parent-session", undefined);
  expect(sessions.saved).toHaveLength(1);
  expect(sessions.wakes).toHaveLength(0);
  await waking;
  expect(sessions.wakes).toHaveLength(1);
});
