import path from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { withContextHandoff } from "../harness/context-handoff.js";
import { SessionManager } from "../sessions/session-manager.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../stream-message-shared.js";
import { cliBackendLog } from "./log.js";
import {
  loadCliSessionContextEngineMessages,
  loadCliSessionPromptContext,
  prepareCliSessionHistoryInput,
} from "./session-history.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    for (const stateDir of tempDirs.dirs) {
      await cleanupSessionStateForTest({ stateDir });
    }
    cleanup();
    clearRuntimeConfigSnapshot();
  });
});

async function createSession() {
  const dir = tempDirs.make("openclaw-cli-reset-gap-");
  setRuntimeConfigSnapshot({});
  const target = {
    agentId: "main",
    sessionId: "history-session",
    sessionKey: "agent:main:history",
    storePath: path.join(dir, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
  return {
    target,
    manager: await SessionManager.openAsync(target, dir),
    params: { sessionTarget: target },
  };
}

describe("Claude session gaps after a reset", () => {
  const assistant = (provider: string, timestamp: number) => ({
    ...buildAssistantMessage({
      model: { api: "cli", provider, id: "test-model" },
      content: [{ type: "text", text: "acknowledged" }],
      stopReason: "stop",
      usage: buildUsageWithNoCost({}),
    }),
    timestamp,
  });

  it.each([false, true])(
    "keeps the first short request in a fresh CLI prompt after 100 messages (summary=%s)",
    async (compacted) => {
      const { target, params, manager } = await createSession();
      const first = await manager.appendMessageAsync(
        makeUserMessage("The project code is JADE-HERON.", 1),
      );
      await manager.appendMessageAsync(assistant("mock", 2));
      if (compacted) {
        assert(first);
        await manager.appendCompactionAsync("Earlier work summarized.", first, 100);
      }
      for (let turn = 1; turn <= 51; turn++) {
        await manager.appendMessageAsync(makeUserMessage(`Check ${turn}.`, turn * 2 + 1));
        await manager.appendMessageAsync(assistant("mock", turn * 2 + 2));
      }
      const context = await loadCliSessionPromptContext({
        ...params,
        sessionKey: target.sessionKey,
        provider: "claude-cli",
        switchRoute: "claude-cli/test-model",
        contextTokens: 200_000,
        allowRawTranscriptReseed: true,
        rawTranscriptReseedReason: "missing-transcript",
      });
      const input = await prepareCliSessionHistoryInput({
        messages: context.reseedMessages,
        prompt: "What is the project code?",
        maxHistoryChars: 64_000,
        workspaceDir: path.dirname(target.storePath),
        config: {},
      });
      expect(input?.openClawHistoryPrompt).toContain("The project code is JADE-HERON.");
      if (compacted) {
        expect(input?.openClawHistoryPrompt).toContain("Earlier work summarized.");
      }
    },
  );

  it.each([4_000, 4_001, 4_002, 4_003])(
    "keeps escaped file references inside a %i character history",
    async (maxHistoryChars) => {
      const input = await prepareCliSessionHistoryInput({
        messages: [{ role: "user", content: "@a ".repeat(4_000) }],
        prompt: "see @current.txt",
        maxHistoryChars,
        escapeFileReferences: true,
        workspaceDir: tempDirs.make("openclaw-cli-escaped-history-"),
        config: {},
      });
      const [, history = "", rest = ""] =
        input?.openClawHistoryPrompt.split(/<\/?conversation_history>\n/u) ?? [];
      expect(history).toContain("reseed history truncated");
      expect(history.length).toBeLessThanOrEqual(maxHistoryChars + 1);
      expect(history).not.toMatch(/(?<!\\)@/u);
      expect(rest).toContain("see @current.txt");
    },
  );

  it("reseeds a fresh Claude session with the scheduler notice as quoted user data", async () => {
    const { target, params, manager } = await createSession();
    const mirror = {
      openclawDeliveryMirror: { kind: "plugin-notice", pluginId: "cron", type: "system-notice" },
    };
    for (const [text, timestamp, marker] of [
      ["OLDER_PAUSED_JOB was paused.", 500, mirror],
      [
        "UNRELATED_PLUGIN_NOTICE",
        700,
        { openclawDeliveryMirror: { kind: "plugin-notice", pluginId: "other", type: "notice" } },
      ],
      ["PAUSED_FLEET_JOB was paused.", 1_000, mirror],
    ] as const) {
      await manager.appendMessageAsync({
        ...buildAssistantMessage({
          model: { api: "openclaw-transcript", provider: "openclaw", id: "delivery-mirror" },
          content: [{ type: "text", text }],
          stopReason: "stop",
          usage: buildUsageWithNoCost({}),
        }),
        timestamp,
        ...marker,
      });
    }
    const context = await loadCliSessionPromptContext({
      ...params,
      userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
        target: { ...target, sessionEntry: undefined },
        input: { text: "Fix it", timestamp: 2_000 },
        updateMode: "none",
      }),
      sessionKey: target.sessionKey,
      provider: "claude-cli",
      contextTokens: 200_000,
      allowRawTranscriptReseed: true,
      rawTranscriptReseedReason: "missing-transcript",
    });
    const input = await prepareCliSessionHistoryInput({
      messages: context.reseedMessages,
      prompt: "Fix it",
      maxHistoryChars: 64_000,
      workspaceDir: path.dirname(target.storePath),
      config: {},
    });
    const prompt = input?.openClawHistoryPrompt ?? "";
    expect(prompt.split("PAUSED_FLEET_JOB")).toHaveLength(2);
    expect(prompt).toMatch(/User: Scheduler notice shown to the user[^\n]*source: cron/);
    expect(prompt).not.toContain("Assistant: PAUSED_FLEET_JOB");
    expect(prompt).not.toMatch(/OLDER_PAUSED_JOB|UNRELATED_PLUGIN_NOTICE/);

    const fitted = [
      ...context.reseedMessages,
      { role: "assistant" as const, content: "x".repeat(600) },
    ];
    for (let maxHistoryChars = 700; maxHistoryChars < 2_200; maxHistoryChars += 23) {
      const bounded =
        (
          await prepareCliSessionHistoryInput({
            messages: fitted,
            prompt: "Fix it",
            maxHistoryChars,
            workspaceDir: path.dirname(target.storePath),
            config: {},
          })
        )?.openClawHistoryPrompt ?? "";
      if (bounded.includes("PAUSED_FLEET_JOB") || bounded.includes("</prompt-data>")) {
        expect(bounded).toMatch(/Scheduler notice shown to the user[^\n]*source: cron/);
      }
    }
  });

  it.each([true, false])(
    "keeps a switch view on a later fresh Claude session only when it was recorded (%s)",
    async (recorded) => {
      const { target, params, manager } = await createSession();
      await manager.appendMessageAsync(makeUserMessage("ORIGINAL_GOAL", 1));
      await manager.appendMessageAsync(assistant("mock", 2));
      await manager.appendMessageAsync(makeUserMessage("界".repeat(30_000), 3));
      await manager.appendMessageAsync(assistant("mock", 4));
      await manager.appendMessageAsync(makeUserMessage("LATEST_REQUEST", 5));
      await manager.appendMessageAsync(assistant("mock", 6));
      const load = () =>
        loadCliSessionPromptContext({
          ...params,
          sessionKey: target.sessionKey,
          provider: "claude-cli",
          switchRoute: "claude-cli/test-model",
          contextTokens: 200_000,
          allowRawTranscriptReseed: true,
          rawTranscriptReseedReason: "missing-transcript",
        });
      const switched = await load();
      expect(switched.contextHandoff).toMatchObject({ previousModel: "mock/test-model" });
      expect(JSON.stringify(switched.reseedMessages)).toContain("[OpenClaw context handoff]");
      expect(JSON.stringify(switched.reseedMessages)).not.toContain("界");
      // The switched turn's reply records the view only when it was served one.
      await manager.appendMessageAsync(makeUserMessage("OWN_TURN", 7));
      const reply = assistant("claude-cli", 8);
      await manager.appendMessageAsync(
        recorded ? withContextHandoff(reply, switched.contextHandoff!) : reply,
      );
      await manager.appendMessageAsync(makeUserMessage("NEXT_TURN", 9));
      await manager.appendMessageAsync(assistant("claude-cli", 10));
      const later = JSON.stringify((await load()).reseedMessages);
      expect(later.includes("[OpenClaw context handoff]")).toBe(recorded);
      expect(later.includes("界")).toBe(!recorded);
    },
  );

  it.each([
    ["new", false],
    ["new", true],
    ["reset", false],
    ["reset", true],
  ] as const)("counts only post-/%s messages (memory=%s)", async (reason, memory) => {
    const { target, params, manager } = await createSession();
    const admission = prepareSystemAgentRunAdmission({}, `reset-gap-${reason}`, "main", "test");
    const admittedRunContext = await admission.admit("embedded");
    try {
      for (const [index, provider] of ["claude-cli", "mock"].entries()) {
        await manager.appendMessageAsync(
          makeUserMessage(`PRE-RESET-${index}`, index * 2000 + 1000),
        );
        await manager.appendMessageAsync(assistant(provider, index * 2000 + 2000));
      }
      await manager.appendResetBoundaryAsync(reason);
      const load = async (nativeSessionId?: string) =>
        (
          await loadCliSessionPromptContext({
            ...params,
            ...(memory ? { sessionManager: await SessionManager.openAsync(target) } : {}),
            sessionKey: target.sessionKey,
            sessionId: target.sessionId,
            admittedRunContext,
            provider: "claude-cli",
            nativeSessionId,
            rawTranscriptReseedReason: "auth-unknown",
            tools: [{ name: "sessions_history" }],
          })
        ).sessionGapContext;
      await expect(load()).resolves.toBeUndefined();
      await manager.appendMessageAsync(makeUserMessage("POST-RESET", 5000));
      await manager.appendMessageAsync(assistant("mock", 6000));
      const after =
        /^\[OpenClaw: 2 (earlier messages in this chat|messages occurred outside this Claude session) from \S+ to \S+, using "mock\/test-model"\. /;
      expect(await load()).toMatch(after);
      expect(await load()).toContain("earlier messages in this chat");
      if (!memory) {
        expect(await load("native-session")).toMatch(after);
        expect(await load("native-session")).toContain("outside this Claude session");
      }
    } finally {
      admission.close();
    }
  });

  it("reports withheld raw history only when a fresh Claude session starts without it", async () => {
    const { target, params } = await createSession();
    const warn = vi.spyOn(cliBackendLog, "warn").mockImplementation(() => undefined);
    const load = (nativeSessionId?: string) =>
      loadCliSessionPromptContext({
        ...params,
        sessionKey: target.sessionKey,
        sessionId: target.sessionId,
        provider: "claude-cli",
        nativeSessionId,
        rawTranscriptReseedReason: "auth-unknown",
      });
    const refusals = () =>
      warn.mock.calls.filter(([message]) => message.startsWith("cli session history refused"));
    try {
      await load("native-session");
      expect(refusals()).toHaveLength(0);
      await load();
      expect(refusals()).toStrictEqual([
        ["cli session history refused across auth boundary: reason=auth-unknown"],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps a retained reset prefix in the chat window", async () => {
    const { target, params, manager } = await createSession();
    const admission = prepareSystemAgentRunAdmission({}, "reset-gap-retained", "main", "test");
    const admittedRunContext = await admission.admit("embedded");
    try {
      await manager.appendMessageAsync(makeUserMessage("DROPPED", 1000));
      await manager.appendMessageAsync(assistant("mock", 2000));
      const kept = await manager.appendMessageAsync(makeUserMessage("RETAINED", 3000));
      await manager.appendMessageAsync(assistant("mock", 4000));
      await manager.appendResetBoundaryAsync("idle", kept);
      const context = await loadCliSessionPromptContext({
        ...params,
        sessionKey: target.sessionKey,
        sessionId: target.sessionId,
        admittedRunContext,
        provider: "claude-cli",
        rawTranscriptReseedReason: "auth-unknown",
      });
      expect(context.sessionGapContext).toMatch(
        /^\[OpenClaw: 2 earlier messages in this chat from \S+ to \S+, using "mock\/test-model"\. /,
      );
    } finally {
      admission.close();
    }
  });
});

it("replays the scheduler notice before the user's reply as quoted data", async ({
  onTestFinished,
}) => {
  const { target, manager } = await createSession();
  const assistant = (provider: string, model: string, text: string) =>
    buildAssistantMessage({
      model: { api: "cli", provider, id: model },
      content: [{ type: "text", text }],
      stopReason: "stop",
      usage: buildUsageWithNoCost({}),
    });
  await manager.appendMessageAsync(makeUserMessage("Keep the fleet healthy.", 1_000));
  const imported = {
    __openclaw: {
      runId: "run-0",
      importedFrom: "claude-cli",
      cliSessionId: "native-session",
      externalId: "run-0",
    },
  };
  await manager.appendMessageAsync({
    ...assistant("claude-cli", "test-model", "Watching it."),
    ...imported,
  });
  const mirror = {
    openclawDeliveryMirror: {
      kind: "plugin-notice",
      pluginId: "cron",
      type: "system-notice",
      data: {},
    },
  };
  await manager.appendMessageAsync({
    ...assistant("openclaw", "delivery-mirror", "PAUSED_FLEET_JOB"),
    ...mirror,
  });
  const fixIt = await manager.appendMessageAsync(makeUserMessage("Fix it", 4_000));
  assert(fixIt);
  await manager.appendMessageAsync(assistant("openai", "gpt", "Which job?"));
  const admission = prepareSystemAgentRunAdmission({}, "notice", "main", "history-test");
  onTestFinished(() => admission.close());

  const { resumeContext } = await loadCliSessionPromptContext({
    ...target,
    admittedRunContext: await admission.admit("embedded"),
    runId: "notice",
    sessionTarget: target,
    provider: "claude-cli",
    nativeSessionId: "native-session",
  });
  const notice = resumeContext?.indexOf("Scheduler notice shown to the user") ?? -1;
  expect(notice).toBeGreaterThan(-1);
  expect(resumeContext?.indexOf("PAUSED_FLEET_JOB")).toBeGreaterThan(notice);
  expect(resumeContext?.indexOf("Fix it")).toBeGreaterThan(
    resumeContext?.indexOf("PAUSED_FLEET_JOB") ?? -1,
  );
  expect(resumeContext).not.toContain('"role":"assistant","content":"PAUSED_FLEET_JOB"');

  const fork = await loadCliSessionPromptContext({
    ...target,
    admittedRunContext: await admission.admit("embedded"),
    runId: "notice-fork",
    sessionTarget: target,
    provider: "claude-cli",
    nativeSessionId: "native-session",
    forkRequesterUserEntryId: fixIt,
    cliSessionBinding: {
      sessionId: "native-session",
      resumeCheckpointId: "run-0",
      forkNextResume: true,
    },
  });
  const forked = fork.resumeContext ?? "";
  const forkedNotice = forked.indexOf("Scheduler notice shown to the user");
  expect(forkedNotice, forked).toBeGreaterThan(-1);
  expect(forked.indexOf("Fix it")).toBeGreaterThan(forkedNotice);
  expect(forked).not.toContain("Which job?");
});

it("keeps the notice with its reply at the ordinary resume turn limit", async ({
  onTestFinished,
}) => {
  const { target, manager } = await createSession();
  const assistant = (provider: string, model: string, text: string) =>
    buildAssistantMessage({
      model: { api: "cli", provider, id: model },
      content: [{ type: "text", text }],
      stopReason: "stop",
      usage: buildUsageWithNoCost({}),
    });
  await manager.appendMessageAsync(makeUserMessage("Keep the fleet healthy.", 1_000));
  const imported = {
    __openclaw: {
      runId: "run-0",
      importedFrom: "claude-cli",
      cliSessionId: "native-session",
      externalId: "run-0",
    },
  };
  await manager.appendMessageAsync({
    ...assistant("claude-cli", "test-model", "Watching it."),
    ...imported,
  });
  const mirror = {
    openclawDeliveryMirror: {
      kind: "plugin-notice",
      pluginId: "cron",
      type: "system-notice",
      data: {},
    },
  };
  await manager.appendMessageAsync({
    ...assistant("openclaw", "delivery-mirror", "PAUSED_FLEET_JOB"),
    ...mirror,
  });
  await manager.appendMessageAsync(makeUserMessage("Fix it", 4_000));
  for (let index = 0; index < 7; index += 1) {
    await manager.appendMessageAsync(
      index % 2
        ? makeUserMessage(`Follow-up ${index}`, 5_000 + index)
        : assistant("openai", "gpt", `Answer ${index}`),
    );
  }
  const admission = prepareSystemAgentRunAdmission({}, "notice-limit", "main", "history-test");
  onTestFinished(() => admission.close());

  const { resumeContext } = await loadCliSessionPromptContext({
    ...target,
    admittedRunContext: await admission.admit("embedded"),
    runId: "notice-limit",
    sessionTarget: target,
    provider: "claude-cli",
    nativeSessionId: "native-session",
  });
  const context = resumeContext ?? "";
  const notice = context.indexOf("Scheduler notice shown to the user");
  expect(notice, context).toBeGreaterThan(-1);
  expect(context.split("PAUSED_FLEET_JOB")).toHaveLength(2);
  expect(context.indexOf("Fix it")).toBeGreaterThan(notice);
  expect(context).toContain("Answer 6");
});

it("keeps the notice for a separately supplied reply without evicting unseen turns", async ({
  onTestFinished,
}) => {
  const { target, manager } = await createSession();
  const assistant = (provider: string, model: string, text: string) =>
    buildAssistantMessage({
      model: { api: "cli", provider, id: model },
      content: [{ type: "text", text }],
      stopReason: "stop",
      usage: buildUsageWithNoCost({}),
    });
  await manager.appendMessageAsync(makeUserMessage("Keep the fleet healthy.", 1_000));
  const imported = {
    __openclaw: {
      runId: "run-0",
      importedFrom: "claude-cli",
      cliSessionId: "native-session",
      externalId: "run-0",
    },
  };
  await manager.appendMessageAsync({
    ...assistant("claude-cli", "test-model", "Watching it."),
    ...imported,
  });
  for (let index = 0; index < 8; index += 1) {
    await manager.appendMessageAsync(
      index % 2
        ? assistant("openai", "gpt", `Unseen answer ${index}`)
        : makeUserMessage(`Unseen request ${index}`, 2_000 + index),
    );
  }
  const mirror = {
    openclawDeliveryMirror: {
      kind: "plugin-notice",
      pluginId: "cron",
      type: "system-notice",
      data: {},
    },
  };
  await manager.appendMessageAsync({
    ...assistant("openclaw", "delivery-mirror", "PAUSED_FLEET_JOB"),
    ...mirror,
  });
  const admission = prepareSystemAgentRunAdmission({}, "notice-current", "main", "history-test");
  onTestFinished(() => admission.close());

  const { resumeContext } = await loadCliSessionPromptContext({
    ...target,
    admittedRunContext: await admission.admit("embedded"),
    runId: "notice-current",
    sessionTarget: target,
    provider: "claude-cli",
    nativeSessionId: "native-session",
    userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
      target: { ...target, sessionEntry: undefined },
      input: { text: "Fix it", timestamp: 9_000 },
      updateMode: "none",
    }),
  });
  const context = resumeContext ?? "";
  expect(context).toContain("Scheduler notice shown to the user");
  expect(context.split("PAUSED_FLEET_JOB")).toHaveLength(2);
  expect(context).toContain("Unseen request 0");
  expect(context).toContain("Unseen answer 7");
  expect(context).not.toContain("Fix it");
});

/** A chat whose replaced part alone is larger than the read limit of a CLI reply. */
async function createLongChat() {
  const { target, manager } = await createSession();
  const reply = (timestamp: number) => ({
    ...buildAssistantMessage({
      model: { api: "cli", provider: "mock", id: "test-model" },
      content: [{ type: "text", text: "acknowledged" }],
      stopReason: "stop",
      usage: buildUsageWithNoCost({}),
    }),
    timestamp,
  });
  for (let turn = 0; turn < 6; turn++) {
    await manager.appendMessageAsync(
      makeUserMessage(`REPLACED ${turn} ${"x".repeat(1024 * 1024)}`, turn * 2 + 1),
    );
    await manager.appendMessageAsync(reply(turn * 2 + 2));
  }
  const kept = await manager.appendMessageAsync(makeUserMessage("KEPT", 101));
  await manager.appendMessageAsync(reply(102));
  assert(kept);
  return { target, manager, kept, reply };
}

it("gives a CLI reply the current conversation of a long chat after a reset", async () => {
  const { target, manager, kept, reply } = await createLongChat();
  await manager.appendResetBoundaryAsync("idle", kept);
  await manager.appendMessageAsync(makeUserMessage("AFTER", 201));
  await manager.appendMessageAsync(reply(202));

  const text = JSON.stringify(await loadCliSessionContextEngineMessages({ sessionTarget: target }));
  expect(text).toContain("KEPT");
  expect(text).toContain("AFTER");
  expect(text).not.toContain("REPLACED");

  const admission = prepareSystemAgentRunAdmission({}, "long-chat-reset", "main", "test");
  try {
    const context = await loadCliSessionPromptContext({
      sessionTarget: target,
      sessionKey: target.sessionKey,
      sessionId: target.sessionId,
      admittedRunContext: await admission.admit("embedded"),
      provider: "claude-cli",
      rawTranscriptReseedReason: "auth-unknown",
    });
    expect(context.sessionGapContext).toMatch(/^\[OpenClaw: 4 earlier messages in this chat /);
  } finally {
    admission.close();
  }
});

it("gives a CLI reply the summary and the kept messages of a long chat after a compaction", async () => {
  const { target, manager, kept, reply } = await createLongChat();
  await manager.appendCompactionAsync("Earlier work summarized.", kept, 100);
  await manager.appendMessageAsync(makeUserMessage("AFTER", 201));
  await manager.appendMessageAsync(reply(202));

  const messages = await loadCliSessionContextEngineMessages({ sessionTarget: target });
  expect(messages[0]).toMatchObject({
    role: "compactionSummary",
    summary: "Earlier work summarized.",
  });
  const text = JSON.stringify(messages);
  expect(text).toContain("KEPT");
  expect(text).toContain("AFTER");
  expect(text).not.toContain("REPLACED");
});

it("quotes the turns a resumed Claude session missed when its last reply is older than a compaction in a long chat", async ({
  onTestFinished,
}) => {
  const { target, manager } = await createSession();
  const assistant = (provider: string, model: string, text: string) =>
    buildAssistantMessage({
      model: { api: "cli", provider, id: model },
      content: [{ type: "text", text }],
      stopReason: "stop",
      usage: buildUsageWithNoCost({}),
    });
  for (let turn = 0; turn < 6; turn++) {
    await manager.appendMessageAsync(
      makeUserMessage(`REPLACED ${turn} ${"x".repeat(1024 * 1024)}`, 2_000 + turn),
    );
    await manager.appendMessageAsync(assistant("openai", "gpt", `Old answer ${turn}`));
    if (turn === 2) {
      await manager.appendMessageAsync(makeUserMessage("First question", 1_000));
      await manager.appendMessageAsync({
        ...assistant("claude-cli", "test-model", "Claude answer."),
        __openclaw: {
          runId: "run-0",
          importedFrom: "claude-cli",
          cliSessionId: "native-session",
          externalId: "run-0",
        },
      });
    }
  }
  const kept = await manager.appendMessageAsync(makeUserMessage("KEPT question", 3_000));
  await manager.appendMessageAsync(assistant("openai", "gpt", "KEPT answer"));
  assert(kept);
  await manager.appendCompactionAsync("Earlier work summarized.", kept, 100);
  await manager.appendMessageAsync(makeUserMessage("MISSED question", 4_000));
  await manager.appendMessageAsync(assistant("openai", "gpt", "MISSED answer"));
  const admission = prepareSystemAgentRunAdmission({}, "edge", "main", "history-test");
  onTestFinished(() => admission.close());
  // The long read stays after a compaction: the place where Claude last stood is before it.
  const context = await loadCliSessionPromptContext({
    ...target,
    admittedRunContext: await admission.admit("embedded"),
    runId: "edge",
    sessionTarget: target,
    provider: "claude-cli",
    nativeSessionId: "native-session",
  });
  expect(context.resumeContext).toContain("KEPT question");
  expect(context.resumeContext).toContain("MISSED answer");
});
