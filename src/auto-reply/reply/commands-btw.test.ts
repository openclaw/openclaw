import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import {
  SideQuestionUnavailableError,
  type runSessionSideFork,
} from "../../agents/session-side-fork.js";
import { resolveMessageActionTurnCapability } from "../../gateway/message-action-turn-capability.js";
import { applyMediaUnderstanding } from "../../media-understanding/apply.js";
import {
  prepareSessionParticipantInput,
  sessionParticipantInput,
  type SessionParticipantInputContext,
} from "../../sessions/session-participant-input.js";
import { mockFirstObjectArg } from "../../test-utils/mock-call-assertions.js";
import { resolveAgentDirMock } from "./commands-agent-scope.test-support.js";
import { buildCommandContextForTest } from "./commands-context.test-support.js";
import { buildCommandTestParams } from "./commands.test-harness.js";
import { createMockTypingController } from "./test-helpers.js";

const runSessionSideForkMock = vi.hoisted(() => vi.fn<typeof runSessionSideFork>());

// mock-isolation: Capture the side-question request without starting a model turn.
vi.mock("../../agents/session-side-fork.js", async (importOriginal) => ({
  ...(await importOriginal()),
  runSessionSideFork: runSessionSideForkMock,
}));

const { handleBtwCommand } = await import("./commands-btw.js");

const session = (sessionId = "session-1") => ({ sessionId, updatedAt: Date.now() });
function buildParams(commandBody = "/btw what changed?") {
  const cfg = { commands: { text: true }, channels: { whatsapp: { allowFrom: ["*"] } } };
  return buildCommandTestParams(commandBody, cfg, undefined, { workspaceDir: "/tmp/workspace" });
}
function activeParams(commandBody?: string): ReturnType<typeof buildParams> {
  return { ...buildParams(commandBody), agentDir: "/tmp/agent", sessionEntry: session() };
}
const run = (params: ReturnType<typeof buildParams>) => handleBtwCommand(params, true);
const runnerArgs = () => mockFirstObjectArg(runSessionSideForkMock);
function expectReply(result: Awaited<ReturnType<typeof run>>, text: string, question?: string) {
  expect(result).toEqual({
    shouldContinue: false,
    reply: { text, ...(question ? { btw: { question } } : {}) },
  });
}

describe("handleBtwCommand", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  beforeEach(() => {
    runSessionSideForkMock.mockReset();
    resolveAgentDirMock.mockReset();
    resolveAgentDirMock.mockImplementation(
      (_cfg: unknown, agentId: string) => `/tmp/workspace/.openclaw/agents/${agentId}/agent`,
    );
  });

  it("returns usage when the side question is missing", async () => {
    expectReply(await run(buildParams("/btw")), "Type your side question after /btw.");
  });

  it("ignores /btw when text commands are disabled", async () => {
    expect(await handleBtwCommand(buildParams(), false)).toBeNull();
    expect(runSessionSideForkMock).not.toHaveBeenCalled();
  });

  it("requires an active session context", async () => {
    const params = buildParams();
    params.sessionEntry = undefined;
    expectReply(await run(params), "There’s no active session for this side question.");
  });

  it("returns an actionable visible error before running a restricted side question", async () => {
    const params = activeParams();
    params.ctx.ConversationToolPolicy = { deny: ["exec"] };
    expect(await run(params)).toEqual({
      shouldContinue: false,
      reply: {
        text: "Side questions can’t follow this chat’s tool restrictions. Ask your question in the chat without /btw.",
        btw: { question: "what changed?" },
        isError: true,
      },
    });
    expect(runSessionSideForkMock).not.toHaveBeenCalled();
  });

  it("shows the runtime's own reason when this chat's runtime cannot answer side questions", async () => {
    const reason = "/btw can't answer in this chat: its runtime does not support it.";
    runSessionSideForkMock.mockRejectedValue(
      new SideQuestionUnavailableError("runtime-unsupported", reason),
    );
    expect(await run(activeParams())).toEqual({
      shouldContinue: false,
      reply: { text: reason, btw: { question: "what changed?" }, isError: true },
    });
    runSessionSideForkMock.mockRejectedValue(
      new AgentHarnessPreflightError("internal detail", { userMessage: "Send a message first." }),
    );
    expect((await run(activeParams()))?.reply).toMatchObject({
      text: "Send a message first.",
      isError: true,
    });
    runSessionSideForkMock.mockRejectedValue(new Error("provider refused"));
    expect((await run(activeParams()))?.reply).toMatchObject({
      text: expect.stringContaining("Couldn't answer that side question."),
    });
  });

  it("keeps the reply, extracted text and image together without changing the displayed question", async () => {
    const params = activeParams("/btw describe this");
    const dir = tempDirs.make("openclaw-btw-images-");
    const data =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";
    const file = path.join(dir, "photo.png");
    await writeFile(file, Buffer.from(data, "base64"));
    const note = path.join(dir, "note.txt");
    await writeFile(note, "Room 42");
    params.ctx.media = [
      { path: file, contentType: "image/png", kind: "image", workspaceDir: dir },
      { path: note, contentType: "text/plain", workspaceDir: dir },
    ];
    params.ctx.agentText = "/side describe this";
    params.renderMediaBody = (
      await applyMediaUnderstanding({
        ctx: params.ctx,
        cfg: params.cfg,
        processingMode: "files-only",
      })
    ).renderMediaBody;
    params.ctx.ReplyToBody = "Which room?";
    params.ctx.ReplyToStructuredContext = [{ label: "Building", payload: { name: "Annex" } }];
    await run(params);
    const args = runnerArgs();
    expect(args.question).toBe("describe this");
    expect(args.prompt).toEqual({
      sideQuestion: expect.stringMatching(/Which room\?.*Annex.*describe this.*<file.*Room 42/s),
    });
    expect(args.images).toEqual([{ type: "image", data, mimeType: "image/png" }]);
  });

  it("reads a document in a native reply without interpreting commands inside the question", async () => {
    const params = activeParams("/btw What does /status show?");
    const dir = tempDirs.make("openclaw-btw-reply-");
    const note = path.join(dir, "note.txt");
    await writeFile(note, "Room 42");
    params.ctx.CommandSource = "native";
    params.ctx.media = [
      { path: note, source: "quote", contentType: "text/plain", workspaceDir: dir },
    ];
    await run(params);
    expect(runnerArgs().prompt).toEqual({
      sideQuestion: expect.stringMatching(/What does \/status show\?.*Room 42/s),
    });
  });

  it("counts whoever asks from the command menu as being in the chat", async () => {
    const params = {
      ...activeParams(),
      storePath: path.join(tempDirs.make("btw-"), "sessions.json"),
    };
    const ctx: SessionParticipantInputContext = params.ctx;
    prepareSessionParticipantInput(ctx, { type: "profile", id: "ben" });
    runSessionSideForkMock.mockImplementation(async () => {
      expect(ctx[sessionParticipantInput]).toMatchObject([{ recorded: true }]);
      return { text: "nothing important" };
    });
    expectReply(await run(params), "nothing important", "what changed?");
  });

  it("passes the bare Telegram chat ID and topic through to side questions", async () => {
    const params = activeParams();
    params.command.channel = "telegram";
    params.ctx.Provider = "telegram";
    params.ctx.OriginatingTo = "telegram:-123";
    params.ctx.NativeChannelId = "-123";
    params.ctx.MessageThreadId = "7";
    params.ctx.SenderId = "42";
    await run(params);
    expect(runnerArgs()).toMatchObject({
      messageChannel: "telegram",
      messageProvider: "telegram",
      currentChannelId: "-123",
      chatId: "-123",
      messageThreadId: "7",
      senderId: "42",
    });
  });

  it("delegates to the side-question runner", async () => {
    const params = activeParams();
    const typing = createMockTypingController();
    params.typing = typing;
    params.command.senderId = "sender-1";
    params.command.senderIsOwner = true;
    params.command.to = "slash:transport";
    params.ctx.AccountId = "account-1";
    params.ctx.RuntimePolicySessionKey = "agent:main:runtime-policy";
    params.runtimePolicySessionKey = "agent:main:runtime-policy";
    params.ctx.GroupChannel = "#ops";
    params.ctx.GroupSpace = "workspace-1";
    params.ctx.SenderId = "sender-1";
    params.ctx.SenderName = "Rosita";
    params.ctx.SenderUsername = "rosita";
    params.ctx.SenderE164 = "+15550001";
    params.ctx.MessageThreadId = "thread-1";
    params.ctx.OriginatingTo = "source-target";
    params.ctx.NativeChannelId = "native:source";
    params.ctx.ChatType = "channel";
    params.sessionEntry = {
      ...session(),
      groupId: "group-1",
      parentSessionKey: "agent:main:parent",
    };
    let resolvedTurnContext: ReturnType<typeof resolveMessageActionTurnCapability> | undefined;
    runSessionSideForkMock.mockImplementation(async (input) => {
      resolvedTurnContext = resolveMessageActionTurnCapability({
        token: input.messageActionTurnCapability,
        agentId: "main",
        runId: input.authorityRunId,
        sessionKey: "agent:main:runtime-policy",
        sessionId: "session-1",
      });
      return { text: "nothing important" };
    });
    expectReply(await run(params), "nothing important", "what changed?");
    const args = runnerArgs();
    expect(typing.startTypingLoop).toHaveBeenCalledTimes(1);
    expect(args).toMatchObject({
      owner: "btw",
      concurrentOwner: true,
      prompt: { sideQuestion: "what changed?" },
      tools: [],
      requester: {
        messageChannel: "whatsapp",
        agentAccountId: "account-1",
        groupId: "group-1",
        senderId: "sender-1",
        senderIsOwner: true,
      },
      question: "what changed?",
      agentId: params.agentId,
      agentDir: params.agentDir,
      resolvedThinkLevel: "off",
      resolvedReasoningLevel: "off",
      messageChannel: "whatsapp",
      messageProvider: "whatsapp",
      agentAccountId: "account-1",
      messageThreadId: "thread-1",
      chatId: "native:source",
      chatType: "channel",
      messageTo: "source-target",
      currentChannelId: "native:source",
      sandboxSessionKey: "agent:main:runtime-policy",
      groupId: "group-1",
      groupChannel: "#ops",
      groupSpace: "workspace-1",
      spawnedBy: "agent:main:parent",
      senderIsOwner: true,
      senderId: "sender-1",
      senderName: "Rosita",
      senderUsername: "rosita",
      senderE164: "+15550001",
      messageActionTurnCapability: expect.any(String),
      authorityRunId: expect.any(String),
      opts: { runId: expect.any(String) },
    });
    expect(args.optionalTools).toEqual(expect.arrayContaining(["read"]));
    expect(args.optionalTools).not.toEqual(expect.arrayContaining(["write"]));
    expect(args.optionalTools).not.toEqual(expect.arrayContaining(["exec"]));
    expect(args.sessionEntry).toEqual(params.sessionEntry);
    expect(resolveAgentDirMock).not.toHaveBeenCalled();
    expect(args.authorityRunId).not.toBe((args.opts as { runId?: string } | undefined)?.runId);
    expect(resolvedTurnContext).toMatchObject({
      requesterAccountId: "account-1",
      requesterSenderId: "sender-1",
      toolContext: { currentChannelProvider: "whatsapp" },
    });
  });

  it("keeps a long side question's reply authority until the command settles", async () => {
    const params = activeParams();
    let lookup: Parameters<typeof resolveMessageActionTurnCapability>[0] | undefined;
    let resolvedMidRun: ReturnType<typeof resolveMessageActionTurnCapability>;
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, "now");
    onTestFinished(() => clock.mockRestore());
    runSessionSideForkMock.mockImplementation(async (input) => {
      lookup = {
        token: input.messageActionTurnCapability,
        agentId: "main",
        runId: input.authorityRunId,
        sessionKey: params.sessionKey,
        sessionId: "session-1",
      };
      clock.mockReturnValue(startedAt + 16 * 60_000);
      resolvedMidRun = resolveMessageActionTurnCapability(lookup);
      return { text: "slow answer" };
    });
    expectReply(await run(params), "slow answer", "what changed?");
    expect(lookup?.token).toEqual(expect.any(String));
    expect(resolvedMidRun).toBeDefined();
    expect(resolveMessageActionTurnCapability(lookup!)).toBeUndefined();
  });

  it("does not mint current-turn context for Gateway chat with an explicit origin", async () => {
    const params = activeParams();
    params.ctx.Provider = "webchat";
    params.ctx.OriginatingChannel = "matrix";
    params.ctx.OriginatingTo = "!room:example.org";
    params.command.channel = "matrix";
    params.command.to = "!room:example.org";
    runSessionSideForkMock.mockResolvedValue({ text: "origin answer" });
    await run(params);
    expect(runnerArgs().messageActionTurnCapability).toBeUndefined();
  });

  it("prefers the target session entry for side-question context", async () => {
    const params = buildParams();
    params.sessionKey = "agent:worker-1:whatsapp:direct:12345";
    params.runtimePolicySessionKey = params.sessionKey;
    params.sessionEntry = session("wrapper-session");
    params.sessionStore = {
      "agent:worker-1:whatsapp:direct:12345": session("target-session"),
    };
    runSessionSideForkMock.mockResolvedValue({ text: "target context" });
    expectReply(await run(params), "target context", "what changed?");
    expect(runnerArgs().sessionEntry).toMatchObject({ sessionId: "target-session" });
  });

  it("sends no final reply when every block of the answer already reached the channel", async () => {
    runSessionSideForkMock.mockResolvedValue({ text: "streamed answer", deliveredAsBlocks: true });
    expect(await run(activeParams())).toEqual({ shouldContinue: false, reply: undefined });
  });

  it("sends only the blocks that were not sent when earlier blocks reached the channel", async () => {
    runSessionSideForkMock.mockResolvedValue({
      text: "first block\n\nsecond block",
      deliveredAsBlocks: true,
      undeliveredText: "second block",
    });
    expectReply(await run(activeParams()), "second block", "what changed?");
  });

  it("sends the full answer when no block reached the channel", async () => {
    runSessionSideForkMock.mockResolvedValue({ text: "streamed answer" });
    expectReply(await run(activeParams()), "streamed answer", "what changed?");
  });

  it("passes every line of a multi-line side question to the runner", async () => {
    const question = "why does this fail?\nError: ENOSPC\n  at write";
    runSessionSideForkMock.mockResolvedValue({ text: "answer" });
    expectReply(await run(activeParams(`/btw\n${question}`)), "answer", question);
    expect(runnerArgs().question).toBe(question);
  });

  it("passes every line of a side question asked in a group", async () => {
    runSessionSideForkMock.mockResolvedValue({ text: "answer" });
    const body = "@openclaw /btw why does this fail?\n\nError: ENOSPC\n    at write (app.js:3:5)";
    const params = activeParams(body);
    params.cfg = { ...params.cfg, messages: { groupChat: { mentionPatterns: ["@openclaw"] } } };
    params.isGroup = true;
    params.command = buildCommandContextForTest({
      ctx: params.ctx,
      cfg: params.cfg,
      isGroup: true,
      triggerBodyNormalized: body,
      commandAuthorized: true,
    });

    await run(params);

    expect(runnerArgs().question).toBe(
      "why does this fail?\n\nError: ENOSPC\n    at write (app.js:3:5)",
    );
  });
});
