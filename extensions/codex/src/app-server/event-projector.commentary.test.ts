import { onAgentEvent as subscribeAgentEvents } from "openclaw/plugin-sdk/agent-harness-runtime";
import { finalMessage as finalItem } from "./event-projector.compact.test-support.js";
import * as fixture from "./event-projector.compact.test-support.js";
import {
  describe,
  registerCodexEventProjectorTestLifecycle,
  expect,
  it,
  vi,
  TURN_ID,
  createParams,
  createProjector,
  forCurrentTurn,
  turnCompleted,
  THREAD_ID,
  requireRecord,
  findPlanEventWithSteps,
  type ProjectorNotification,
} from "./event-projector.test-harness.js";
import { prepareCodexServerNotification } from "./protocol-validators.js";
import { createClientHarness } from "./test-support.js";
import { getCodexAppServerTurnRouter } from "./turn-router.js";
import { readMirrorIdentity } from "./upstream-prompt-provenance.js";

registerCodexEventProjectorTestLifecycle();

function commentaryItem(id: string, text = "") {
  return fixture.message(id, text, "commentary");
}

function reviewedToolDetails(projector: Awaited<ReturnType<typeof createProjector>>) {
  const message = fixture
    .result(projector)
    .messagesSnapshot.find((entry) => entry.role === "toolResult");
  return requireRecord(message, "reviewed tool result").details;
}

describe("CodexAppServerEventProjector text and guardian projection", () => {
  it("keeps intermediate agentMessage items out of the final visible reply", async () => {
    const { onPartialReply, projector } = await fixture.observePartial();
    const draft = "checking thread context";
    const answer = "Final answer.";

    await fixture.delta(projector, draft, "msg-commentary");
    await fixture.delta(projector, answer, "msg-final");
    await fixture.finish(projector, [
      fixture.message("msg-commentary", draft),
      fixture.message("msg-final", answer),
    ]);

    const result = fixture.result(projector);

    // Unphased previews must remain replaceable, not append-only channel replies.
    expect(onPartialReply).not.toHaveBeenCalled();
    expect(result.assistantTexts).toEqual([answer]);
    expect(result.lastAssistant?.content).toEqual(fixture.text(answer));
    expect(JSON.stringify(result.messagesSnapshot)).not.toContain("checking thread context");
  });

  it("preserves an explicit raw empty stop without an id after a settled write", async () => {
    const { projector, onAgentEvent } = await fixture.observe();
    const priorAssistant = fixture.message("msg-before-write", "");
    await fixture.start(projector, priorAssistant);
    await fixture.complete(projector, priorAssistant);
    const item = {
      type: "dynamicToolCall",
      id: "call-write",
      tool: "write",
      arguments: { path: "note.txt", content: "written once" },
      status: "inProgress",
    };
    const contentItems = [{ type: "inputText" as const, text: "written once" }];
    await fixture.start(projector, item);
    projector.recordDynamicToolCall({
      callId: item.id,
      tool: item.tool,
      arguments: item.arguments,
    });
    projector.recordDynamicToolResult({
      callId: item.id,
      tool: item.tool,
      success: true,
      sideEffectEvidence: true,
      contentItems,
    });
    await fixture.complete(projector, {
      ...item,
      status: "completed",
      contentItems,
      success: true,
    });
    await fixture.rawAssistant(projector, " \n ");
    await fixture.finish(projector, []);

    const result = fixture.result(projector);
    expect(result.assistantTexts).toEqual([]);
    expect(result.lastAssistant).toBeUndefined();
    expect(result.currentAttemptAssistant).toMatchObject({
      stopReason: "stop",
      content: fixture.text(""),
    });
    expect(result.replayMetadata).toEqual({ hadPotentialSideEffects: true, replaySafe: false });
    expect(result.messagesSnapshot.filter((message) => message.role === "assistant")).toEqual([
      expect.objectContaining({ content: [expect.objectContaining({ type: "toolCall" })] }),
    ]);
    expect(onAgentEvent.mock.calls.some(([event]) => event.stream === "assistant")).toBe(false);
  });

  it.each([
    { label: "missing text", content: [{ type: "output_text" }] },
    { label: "non-text content", content: [{ type: "reasoning", text: "" }] },
  ])("does not fabricate a terminal assistant for $label", async ({ content }) => {
    const projector = await createProjector();
    await fixture.notify(projector, "rawResponseItem/completed", {
      item: { type: "message", role: "assistant", content },
    });
    await fixture.finish(projector, []);

    expect(fixture.result(projector).currentAttemptAssistant).toBeUndefined();
  });

  it.each(["started", "completed"])(
    "hands off formatted commentary identified at item/%s",
    async (phaseKnownAt) => {
      const { projector, onAgentEvent, onPartialReply } = await fixture.observePartial();
      const commentaryText =
        "Checking\n\n| Intent | Command |\n| --- | --- |\n| Session | `/model` |\n\n```text\nBEFORE → persistent\nAFTER → session\n```";

      await fixture.start(
        projector,
        phaseKnownAt === "started"
          ? commentaryItem("msg-commentary")
          : fixture.message("msg-commentary", ""),
      );
      await fixture.delta(projector, "Checking", "msg-commentary");
      await fixture.delta(projector, commentaryText.slice("Checking".length), "msg-commentary");
      if (phaseKnownAt === "completed") {
        expect(onAgentEvent.mock.calls.at(-1)?.[0]).toMatchObject({
          stream: "assistant",
          data: { itemId: "msg-commentary", text: commentaryText },
        });
      }
      // Identical completion snapshots must not dedupe the first buffered channel notification.
      await fixture.complete(projector, commentaryItem("msg-commentary", commentaryText));
      if (phaseKnownAt === "completed") {
        expect(
          onAgentEvent.mock.calls
            .map(([event]) => event)
            .filter((event) => event.stream === "assistant" || event.stream === "item")
            .slice(-2),
        ).toMatchObject([
          {
            stream: "assistant",
            data: { itemId: "msg-commentary", text: "", delta: "", replace: true },
          },
          {
            stream: "item",
            data: { kind: "preamble", itemId: "msg-commentary", progressText: commentaryText },
          },
        ]);
      }
      await fixture.finish(projector, [
        finalItem("msg-final", "final answer"),
        commentaryItem("msg-commentary", commentaryText),
      ]);

      const progressEvents = fixture.events(onAgentEvent, "item", "preamble");

      expect(onPartialReply).not.toHaveBeenCalled();
      const preamble = {
        itemId: "msg-commentary",
        kind: "preamble",
        title: "Preamble",
        source: "codex-app-server",
      };
      expect(progressEvents.map((event) => event.data)).toEqual([
        ...(phaseKnownAt === "started"
          ? [
              { ...preamble, phase: "update", progressText: "Checking" },
              { ...preamble, phase: "update", progressText: commentaryText },
            ]
          : []),
        { ...preamble, phase: "end", progressText: commentaryText },
      ]);

      const result = fixture.result(projector);
      expect(result.assistantTexts).toEqual(["final answer"]);
      const commentary = result.messagesSnapshot.find(
        (message) => readMirrorIdentity(message) === `${TURN_ID}:commentary:msg-commentary`,
      );
      expect(commentary).toMatchObject({
        role: "assistant",
        content: fixture.text(commentaryText),
        openclawStreamFallback: {
          replacementText: commentaryText,
          source: "segment",
          itemId: "msg-commentary",
        },
        __openclaw: { mirrorIdentity: `${TURN_ID}:commentary:msg-commentary` },
      });
      expect(requireRecord(commentary, "commentary message").phase).toBeUndefined();
    },
  );

  it("omits durable commentary when the operator explicitly disables persistence", async () => {
    const params = await createParams();
    params.config = { ui: { prefs: { chatPersistCommentary: false } } };
    const projector = await createProjector(params);

    await fixture.finish(projector, [
      commentaryItem("msg-commentary", "Checking the workspace"),
      finalItem("msg-final", "Done"),
    ]);

    const result = fixture.result(projector);
    expect(result.assistantTexts).toEqual(["Done"]);
    expect(
      result.messagesSnapshot.some(
        (message) =>
          (message as { openclawStreamFallback?: { itemId?: unknown } }).openclawStreamFallback
            ?.itemId === "msg-commentary",
      ),
    ).toBe(false);
  });

  it("mirrors commentary and tool activity in event order when timestamps collide", async () => {
    const projector = await createProjector();
    vi.spyOn(Date, "now").mockReturnValue(100);

    await fixture.start(projector, commentaryItem("msg-before-tool"));
    await fixture.delta(projector, "Before the tool", "msg-before-tool");

    projector.recordDynamicToolCall({ callId: "call-search", tool: "memory_search" });
    projector.recordDynamicToolResult({
      callId: "call-search",
      tool: "memory_search",
      success: true,
      contentItems: [{ type: "inputText", text: "found it" }],
    });

    await fixture.start(projector, commentaryItem("msg-after-tool"));
    await fixture.delta(projector, "After the tool", "msg-after-tool");
    await fixture.finish(projector, [
      commentaryItem("msg-before-tool", "Before the tool"),
      commentaryItem("msg-after-tool", "After the tool"),
      finalItem("msg-final", "Done"),
    ]);

    const result = fixture.result(projector);
    const identities = result.messagesSnapshot
      .map(readMirrorIdentity)
      .filter((identity) => identity?.includes(":commentary:") || identity?.includes(":tool:"));
    expect(identities).toEqual([
      `${TURN_ID}:commentary:msg-before-tool`,
      `${TURN_ID}:tool:call-search:call`,
      `${TURN_ID}:tool:call-search:result`,
      `${TURN_ID}:commentary:msg-after-tool`,
    ]);
  });

  it("pairs a raw commentary echo after an empty typed completion", async () => {
    const { projector, onAgentEvent } = await fixture.observe();

    await fixture.start(projector, commentaryItem("msg-commentary"));
    await fixture.complete(projector, commentaryItem("msg-commentary"));
    await fixture.rawAssistant(projector, "<oai-mem-citation>source</oai-mem-citation>", {
      id: "msg-commentary",
      phase: "commentary",
    });

    expect(fixture.events(onAgentEvent, "item", "preamble")).toEqual([]);

    await fixture.rawAssistant(projector, "Later raw-only note", { phase: "commentary" });
    await fixture.finish(projector, []);

    const result = fixture.result(projector);
    expect(result.assistantTexts).toEqual([]);
    expect(
      result.messagesSnapshot
        .filter((message) => message.role === "assistant")
        .map((message) => message.content),
    ).toEqual([fixture.text("Later raw-only note")]);
  });
  const guardianWarning = (message: string) =>
    prepareCodexServerNotification({
      method: "guardianWarning",
      params: { threadId: THREAD_ID, message },
    });

  function guardianReview({
    id,
    target = "cmd-1",
    phase = "completed",
    action,
    ...review
  }: {
    id: string;
    status: string;
    target?: string | null;
    phase?: "started" | "completed";
    riskLevel?: string;
    userAuthorization?: string;
    rationale?: string | null;
    action?: Record<string, unknown>;
  }): ProjectorNotification {
    return forCurrentTurn(`item/autoApprovalReview/${phase}`, {
      reviewId: id,
      targetItemId: target,
      ...(phase === "completed" ? { decisionSource: "agent" } : {}),
      review,
      action: action ?? { type: "execve", argv: ["printf", "hello"] },
    });
  }

  function commandItem(phase: "started" | "completed", id = "cmd-1"): ProjectorNotification {
    return forCurrentTurn(`item/${phase}`, {
      item: {
        type: "commandExecution",
        id,
        command: "printf hello",
        cwd: "/tmp",
        status: phase === "completed" ? "completed" : "inProgress",
        commandActions: [],
        ...(phase === "completed" ? { aggregatedOutput: "hello", exitCode: 0 } : {}),
      },
    });
  }

  it("projects guardian review lifecycle details into agent events", async () => {
    const { send, events, projector } = await fixture.observe();
    await send(
      commandItem("started"),
      guardianReview({ id: "review-1", status: "inProgress", phase: "started" }),
      forCurrentTurn("autoApprovalReview/strictReviewRequired", { startedAtMs: 1_787_273_600_000 }),
    );
    expect(events("codex_app_server.guardian", "strict_review_required")).toMatchObject([
      {
        method: "autoApprovalReview/strictReviewRequired",
        threadId: THREAD_ID,
        turnId: TURN_ID,
        reviewId: "review-1",
        targetItemId: "cmd-1",
        command: "printf hello",
        startedAtMs: 1_787_273_600_000,
      },
    ]);
    await send(
      guardianWarning(
        "Automatic approval review approved (risk: low, authorization: high): Benign local probe.",
      ),
      guardianReview({
        id: "review-1",
        status: "approved",
        riskLevel: "low",
        userAuthorization: "high",
        rationale: "Benign local probe.",
      }),
      commandItem("completed"),
    );
    expect(events("codex_app_server.guardian", "started")).toMatchObject([
      { reviewId: "review-1", targetItemId: "cmd-1", status: "inProgress" },
    ]);
    expect(events("codex_app_server.guardian", "completed")).toMatchObject([
      { reviewId: "review-1", targetItemId: "cmd-1", status: "approved", command: "printf hello" },
    ]);
    const reviews = events("tool", "review");
    expect(reviews.map((event) => event.review)).toEqual([
      { id: "review-1", label: "Guardian", status: "in_progress" },
      {
        id: "review-1",
        label: "Guardian",
        status: "approved",
        riskLevel: "low",
        userAuthorization: "high",
        rationale: "Benign local probe.",
      },
    ]);
    expect(
      reviews.map((event) => [
        event.toolCallId,
        event.approvalReviewOutcome,
        event.hideFromChannelProgress,
      ]),
    ).toEqual([
      ["cmd-1", "reviewing", true],
      ["cmd-1", "approved", true],
    ]);
    expect(reviewedToolDetails(projector)).toMatchObject({
      approvalReviews: [{ id: "review-1", status: "approved" }],
      approvalReviewOutcome: "approved",
    });
    expect(fixture.result(projector).didSendDeterministicApprovalPrompt).toBe(false);
  });

  it("flushes warnings at targetless, unrelated, and finalization boundaries", async () => {
    const { send, events, projector, onAgentEvent } = await fixture.observe();
    const approved =
      "Automatic approval review approved (risk: low, authorization: high): Network call.";
    const denied =
      "Automatic approval review denied (risk: high, authorization: low): Unsafe command.";
    const timeout = "Automatic approval review timed out while evaluating the requested approval.";
    await send(guardianWarning(approved));
    expect(onAgentEvent).not.toHaveBeenCalled();
    await send(
      guardianReview({
        id: "review-network",
        target: null,
        status: "approved",
        riskLevel: "low",
        userAuthorization: "high",
        rationale: "Network call.",
        action: {
          type: "networkAccess",
          target: "https://example.invalid",
        },
      }),
      guardianWarning(denied),
      forCurrentTurn("item/plan/delta", { itemId: "plan-1", delta: "continue" }),
      guardianWarning(timeout),
    );
    fixture.result(projector);
    expect(events("codex_app_server.guardian", "completed")).toMatchObject([
      { reviewId: "review-network", targetItemId: null, command: "https://example.invalid" },
    ]);
    expect(events("codex_app_server.guardian", "warning").map((event) => event.message)).toEqual([
      approved,
      denied,
      timeout,
    ]);
    expect(events("tool", "review")).toEqual([]);
  });

  it("bounds rows without losing a reviewing aggregate", async () => {
    const { send, events, projector } = await fixture.observe();
    await send(commandItem("started", "cmd-many-reviews"));
    for (let index = 0; index < 18; index += 1) {
      const status = index === 0 ? "inProgress" : "approved";
      await send(
        guardianReview({
          id: `review-${index}`,
          target: "cmd-many-reviews",
          status,
          ...(status === "inProgress" ? { phase: "started" as const } : {}),
        }),
      );
    }
    expect(events("tool", "review").at(-1)?.approvalReviewOutcome).toBe("reviewing");
    await send(commandItem("completed", "cmd-many-reviews"));
    expect(reviewedToolDetails(projector)).toMatchObject({
      approvalReviews: Array.from({ length: 16 }, (_, index) => ({ id: `review-${index + 2}` })),
      approvalReviewOutcome: "approved",
    });
    expect(events("tool", "result")[0]?.approvalReviewOutcome).toBe("approved");
  });

  it("keeps a targeted timed_out review command-owned", async () => {
    const { send, events } = await fixture.observe();
    const rationale =
      "Automatic approval review timed out while evaluating the requested approval.";
    await send(guardianWarning(rationale));
    await send(
      guardianReview({
        id: "review-timed_out",
        target: "cmd-terminal",
        status: "timedOut",
        rationale,
      }),
    );
    expect(events("codex_app_server.guardian", "warning")).toEqual([]);
    expect(events("tool", "review")).toMatchObject([
      { approvalReviewOutcome: "denied", review: { status: "timed_out" } },
    ]);
  });

  it("surfaces configuration warnings and ignores another thread", async () => {
    const { send, onAgentEvent } = await fixture.observe();
    await send(
      prepareCodexServerNotification({
        method: "configWarning",
        params: {
          summary: "Error parsing rules; custom rules not applied.",
          details: "rules.toml: unexpected token",
        },
      }),
      prepareCodexServerNotification({
        method: "warning",
        params: { threadId: "another-thread", message: "Other session warning." },
      }),
    );
    expect(onAgentEvent.mock.calls.map(([event]) => event)).toEqual([
      {
        stream: "notice",
        data: {
          phase: "warning",
          message: "Error parsing rules; custom rules not applied.\nrules.toml: unexpected token",
        },
      },
    ]);
  });

  it("projects streamed and structured plans without adding them to history", async () => {
    const { send, events, projector, onAgentEvent } = await fixture.observe();
    await send(
      forCurrentTurn("item/plan/delta", { itemId: "plan-1", delta: "- inspect\n" }),
      forCurrentTurn("turn/plan/updated", {
        explanation: "next",
        plan: [{ step: "patch", status: "inProgress" }],
      }),
      turnCompleted(),
    );
    expect(events("plan")).toHaveLength(2);
    expect(
      findPlanEventWithSteps(onAgentEvent, [{ step: "inspect", status: "pending" }]).steps,
    ).toEqual([{ step: "inspect", status: "pending" }]);
    expect(
      findPlanEventWithSteps(onAgentEvent, [{ step: "patch", status: "in_progress" }]),
    ).toMatchObject({ explanation: "next", steps: [{ step: "patch", status: "in_progress" }] });
    expect(JSON.stringify(fixture.result(projector).messagesSnapshot)).not.toContain("Codex plan:");
  });

  it("keeps a client-to-router reasoning burst linear for summary and content streams", async () => {
    const MARKER = "REASONING_BURST:";
    const chunks = Array.from({ length: 1024 }, (_, index) =>
      (index === 0 ? MARKER : "").padEnd(16, "x"),
    );
    const expected = chunks.join("");
    const ndjson =
      [
        ...chunks.map((delta) =>
          JSON.stringify({
            method: "item/reasoning/summaryTextDelta",
            params: {
              threadId: THREAD_ID,
              turnId: TURN_ID,
              itemId: "reason-summary",
              summaryIndex: 0,
              delta,
            },
          }),
        ),
        ...chunks.map((delta) =>
          JSON.stringify({
            method: "item/reasoning/textDelta",
            params: {
              threadId: THREAD_ID,
              turnId: TURN_ID,
              itemId: "reason-content",
              contentIndex: 0,
              delta,
            },
          }),
        ),
      ].join("\n") + "\n";
    const reasoningByItem = new Map<string, { text: string; deltas: string; events: number }>();
    const unsubscribe = subscribeAgentEvents((event) => {
      if (event.stream !== "thinking") {
        return;
      }
      const itemId = typeof event.data.itemId === "string" ? event.data.itemId : "";
      const observed = reasoningByItem.get(itemId) ?? { text: "", deltas: "", events: 0 };
      observed.text = typeof event.data.text === "string" ? event.data.text : "";
      observed.deltas += typeof event.data.delta === "string" ? event.data.delta : "";
      observed.events += 1;
      reasoningByItem.set(itemId, observed);
    });
    let snapshots = 0;
    let snapshotText = "";
    let longWork = 0;
    let collectLongWork = () => undefined;
    const projector = await createProjector({
      ...(await createParams()),
      onReasoningStream: ({ text }) => {
        snapshots += 1;
        snapshotText = text ?? "";
        collectLongWork();
      },
    });
    const harness = createClientHarness();
    const route = getCodexAppServerTurnRouter(harness.client).reserveThread({
      threadId: THREAD_ID,
      onNotification: (notification) => projector.handleNotification(notification),
    });

    try {
      route.armTurn();
      await route.bindTurn(TURN_ID);
      const trimProbe = vi.spyOn(String.prototype, "trim");
      const startsWithProbe = vi.spyOn(String.prototype, "startsWith");
      const joinProbe = vi.spyOn(Array.prototype, "join");
      try {
        collectLongWork = () => {
          for (const value of [...trimProbe.mock.contexts, ...startsWithProbe.mock.contexts]) {
            if (
              typeof value === "string" &&
              value.length > MARKER.length &&
              value.slice(0, MARKER.length) === MARKER
            ) {
              longWork += value.length;
            }
          }
          for (const result of joinProbe.mock.results) {
            const value = result.type === "return" ? result.value : undefined;
            if (
              typeof value === "string" &&
              value.length > MARKER.length &&
              value.slice(0, MARKER.length) === MARKER
            ) {
              longWork += value.length;
            }
          }
          // Retaining probe arguments would itself keep every historical snapshot alive.
          trimProbe.mockClear();
          startsWithProbe.mockClear();
          joinProbe.mockClear();
        };

        harness.process.stdout.write(ndjson);
        await route.drain();
        collectLongWork();
        expect(snapshots).toBe(2048);
      } finally {
        trimProbe.mockRestore();
        startsWithProbe.mockRestore();
        joinProbe.mockRestore();
      }

      await projector.handleNotification(
        forCurrentTurn("item/completed", {
          item: {
            type: "reasoning",
            id: "reason-summary",
            summary: [expected],
            content: [],
          },
        }),
      );
      await projector.handleNotification(
        forCurrentTurn("item/completed", {
          item: {
            type: "reasoning",
            id: "reason-content",
            summary: [],
            content: [expected],
          },
        }),
      );
      await projector.handleNotification(turnCompleted());

      expect(snapshots).toBe(2048);
      expect(snapshotText).toBe(`${expected}\n\n${expected}`);
      expect(Object.fromEntries(reasoningByItem)).toEqual({
        "reason-summary": { text: expected, deltas: expected, events: 1024 },
        "reason-content": { text: expected, deltas: expected, events: 1024 },
      });
      expect(
        fixture
          .result(projector)
          .messagesSnapshot.filter(
            (message) =>
              message.role === "assistant" &&
              message.content.some((part) => part.type === "thinking"),
          ),
      ).toMatchObject([
        { content: [{ type: "thinking", thinking: expected }] },
        { content: [{ type: "thinking", thinking: expected }] },
      ]);
      expect(longWork).toBeLessThan(expected.length * 2 * 4);
    } finally {
      route.release();
      harness.client.close();
      unsubscribe();
    }
  });

  type ReasoningStep =
    | ["c" | "s", string, number, string]
    | ["complete" | "start", Record<string, unknown>];

  const reasoningCases: Array<{
    label: string;
    steps: ReasoningStep[];
    thinking: Array<[string, string, string]>;
    snapshots: string[];
    ends: number;
  }> = [
    {
      label: "a hidden later section turns visible",
      steps: [
        ["c", "reason-1", 0, "A"],
        ["c", "reason-1", 1, "  "],
        ["c", "reason-1", 0, "b"],
        ["c", "reason-1", 1, "x"],
      ],
      thinking: [
        ["reason-1", "A", "A"],
        ["reason-1", "Ab", "b"],
        ["reason-1", "Ab\n\n  x", "\n\n  x"],
      ],
      snapshots: ["A", "Ab", "Ab\n\n  x"],
      ends: 1,
    },
    {
      label: "a summary append lands before visible content",
      steps: [
        ["s", "reason-1", 0, "S"],
        ["c", "reason-1", 0, "C"],
        ["s", "reason-1", 0, "s"],
        ["c", "reason-1", 0, "c"],
      ],
      thinking: [
        ["reason-1", "S", "S"],
        ["reason-1", "S\n\nC", "\n\nC"],
        ["reason-1", "Ss\n\nC", "Ss\n\nC"],
        ["reason-1", "Ss\n\nCc", "c"],
      ],
      snapshots: ["S", "S\n\nC", "Ss\n\nC", "Ss\n\nCc"],
      ends: 1,
    },
    {
      label: "an earlier item grows after a later one is visible",
      steps: [
        ["c", "reason-1", 0, "one"],
        ["c", "reason-2", 0, "two"],
        ["c", "reason-1", 0, "!"],
        ["c", "reason-2", 0, "?"],
      ],
      thinking: [
        ["reason-1", "one", "one"],
        ["reason-2", "two", "two"],
        ["reason-1", "one!", "!"],
        ["reason-2", "two?", "?"],
      ],
      snapshots: ["one", "one\n\ntwo", "one!\n\ntwo", "one!\n\ntwo?"],
      ends: 1,
    },
    {
      label: "a delta follows an authoritative replacement",
      steps: [
        ["c", "reason-1", 0, "original"],
        ["complete", { type: "reasoning", id: "reason-1", summary: [], content: ["redacted"] }],
        ["c", "reason-1", 0, "+more"],
      ],
      thinking: [
        ["reason-1", "original", "original"],
        ["reason-1", "redacted", "redacted"],
        ["reason-1", "redacted+more", "+more"],
      ],
      snapshots: ["original", "redacted", "redacted+more"],
      ends: 1,
    },
    {
      label: "started sections take later deltas",
      steps: [
        ["start", { type: "reasoning", id: "reason-1", summary: ["Next"], content: [] }],
        ["s", "reason-1", 0, " check"],
      ],
      thinking: [
        ["reason-1", "Next", "Next"],
        ["reason-1", "Next check", " check"],
      ],
      snapshots: ["Next", "Next check"],
      ends: 1,
    },
    {
      label: "whitespace-only reasoning never starts",
      steps: [
        ["s", "reason-1", 0, "  "],
        ["c", "reason-1", 0, "\n"],
      ],
      thinking: [],
      snapshots: [],
      ends: 0,
    },
  ];

  it.each(reasoningCases)(
    "preserves reasoning events and snapshots when $label",
    async (testCase) => {
      const onReasoningStream = vi.fn();
      const onReasoningEnd = vi.fn();
      const { projector, onAgentEvent } = await fixture.observe({
        onReasoningStream,
        onReasoningEnd,
      });
      for (const step of testCase.steps) {
        if (step[0] === "c" || step[0] === "s") {
          const [kind, itemId, index, delta] = step;
          await fixture.notify(
            projector,
            `item/reasoning/${kind === "c" ? "textDelta" : "summaryTextDelta"}`,
            {
              itemId,
              [kind === "c" ? "contentIndex" : "summaryIndex"]: index,
              delta,
            },
          );
        } else if (step[0] === "start") {
          await fixture.start(projector, step[1]);
        } else {
          await fixture.complete(projector, step[1]);
        }
      }
      await fixture.finish(projector);

      expect(
        fixture
          .events(onAgentEvent, "thinking")
          .map((event) => [event.data.itemId, event.data.text, event.data.delta]),
      ).toEqual(testCase.thinking);
      expect(onReasoningStream.mock.calls.map(([payload]) => payload.text)).toEqual(
        testCase.snapshots,
      );
      expect(onReasoningEnd).toHaveBeenCalledTimes(testCase.ends);
    },
  );

  it("streams native reasoning items without channel callbacks before the turn finishes", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeAgentEvents(listener);
    try {
      const projector = await createProjector();
      await fixture.notify(projector, "item/reasoning/summaryTextDelta", {
        itemId: "reason-1",
        summaryIndex: 0,
        delta: "Checking",
      });
      expect(fixture.events(listener, "thinking")).toMatchObject([
        { data: { itemId: "reason-1", text: "Checking", delta: "Checking" } },
      ]);
      const completed = { type: "reasoning", id: "reason-1", summary: ["Checked."], content: [] };
      await fixture.complete(projector, completed);
      await fixture.complete(projector, completed);
      await fixture.start(projector, {
        type: "reasoning",
        id: "reason-2",
        summary: ["Next check."],
        content: [],
      });
      await fixture.complete(projector, {
        type: "reasoning",
        id: "reason-2",
        summary: [],
        content: [],
      });
      expect(fixture.events(listener, "thinking")).toMatchObject([
        { data: { itemId: "reason-1", text: "Checking" } },
        { data: { itemId: "reason-1", text: "Checked." } },
        { data: { itemId: "reason-2", text: "Next check." } },
        { data: { itemId: "reason-2", text: "" } },
      ]);
    } finally {
      unsubscribe();
    }
  });

  it("orders streamed reasoning sections and replaces them with authoritative completion", async () => {
    const onReasoningStream = vi.fn();
    const onReasoningEnd = vi.fn();
    const { projector } = await fixture.observe({ onReasoningStream, onReasoningEnd });
    for (const [method, indexField, prefix] of [
      ["summaryTextDelta", "summaryIndex", ""],
      ["textDelta", "contentIndex", "First section\n\nSecond\n\n"],
    ] as const) {
      for (const [index, delta] of [
        [1, "Second"],
        [0, "First "],
        [0, "section"],
      ] as const) {
        await fixture.notify(projector, `item/reasoning/${method}`, {
          itemId: "reason-1",
          [indexField]: index,
          delta,
        });
      }
      expect(onReasoningStream.mock.calls.slice(-3)).toEqual([
        [{ text: `${prefix}Second`, isReasoningSnapshot: true }],
        [{ text: `${prefix}First \n\nSecond`, isReasoningSnapshot: true }],
        [{ text: `${prefix}First section\n\nSecond`, isReasoningSnapshot: true }],
      ]);
    }
    await fixture.complete(projector, {
      type: "reasoning",
      id: "reason-1",
      summary: ["First summary", "Second summary"],
      content: ["Completed reasoning"],
    });
    await fixture.complete(projector, {
      type: "reasoning",
      id: "reason-2",
      summary: ["Next item"],
      content: [],
    });
    await fixture.finish(projector);
    const text = "First summary\n\nSecond summary\n\nCompleted reasoning\n\nNext item";
    expect(onReasoningStream).toHaveBeenLastCalledWith({ text, isReasoningSnapshot: true });
    expect(onReasoningEnd).toHaveBeenCalledOnce();
    expect(
      fixture
        .result(projector)
        .messagesSnapshot?.filter(
          (message) =>
            message.role === "assistant" &&
            message.content.some((part) => part.type === "thinking"),
        ),
    ).toMatchObject([
      {
        content: [
          { type: "thinking", thinking: "First summary\n\nSecond summary\n\nCompleted reasoning" },
        ],
        __openclaw: { mirrorIdentity: "turn-1:reasoning:reason-1" },
      },
      {
        content: [{ type: "thinking", thinking: "Next item" }],
        __openclaw: { mirrorIdentity: "turn-1:reasoning:reason-2" },
      },
    ]);
  });
});

it("includes started-item text in the final_answer stream before subsequent deltas", async () => {
  const { projector, onAgentEvent, onPartialReply } = await fixture.observePartial();

  await fixture.start(projector, finalItem("msg-1", "Hello "));
  expect(onAgentEvent).toHaveBeenCalledWith({
    stream: "assistant",
    assistantAppendBase: "",
    data: expect.objectContaining({ text: "Hello ", delta: "Hello " }),
  });

  await fixture.delta(projector, "world");
  await fixture.start(projector, finalItem("msg-1", "Hello "));
  await fixture.delta(projector, "!");

  expect(onAgentEvent).toHaveBeenCalledWith({
    stream: "assistant",
    assistantAppendBase: "Hello world",
    data: expect.objectContaining({ text: "Hello world!", delta: "!" }),
  });
  expect(onPartialReply.mock.calls.map(([payload]) => payload)).toEqual([
    { text: "Hello ", delta: "Hello " },
    { text: "Hello world", delta: "world" },
    { text: "Hello world!", delta: "!" },
  ]);
});
