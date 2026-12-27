// @vitest-environment node
import { describe, expect, it } from "vitest";
import { projectChatDisplayMessages } from "../../../../src/gateway/chat-display-projection.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { buildItems } from "./chat-thread.test-support.ts";

const notice = {
  role: "assistant",
  content: [{ type: "text", text: "Trying a fallback model." }],
  api: "openclaw-transcript",
  provider: "openclaw",
  model: "delivery-mirror",
  stopReason: "stop",
  timestamp: 2000,
  __openclaw: { id: "switch-1", runId: "run-1", seq: 2 },
  openclawDeliveryMirror: {
    kind: "model-fallback",
    runId: "run-1",
    fromModel: "primary/model-a",
    toModel: "secondary/model-b",
    reason: "empty_response",
  },
};

describe("model fallback transcript dividers", () => {
  it.each([false, true])("keeps one status surface with a separate answer=%s", (separateAnswer) => {
    const answer = { type: "text", text: "The work continued." };
    const media = { type: "image", url: "https://example.com/synthetic.png" };
    const status = {
      role: "assistant",
      text: "A transport-specific status notice.",
      content: [
        {
          type: "text",
          text: "A transport-specific status notice.",
          openclawStatusNotice: true,
          openclawFallback: true,
        },
        ...(!separateAnswer ? [answer, media] : []),
      ],
      timestamp: 2500,
      __openclaw: { id: "status-1", replyToId: "input-1" },
    };
    const messages = [
      notice,
      status,
      ...(separateAnswer ? [{ role: "assistant", content: [answer, media], timestamp: 3000 }] : []),
    ];
    const before = structuredClone(messages);
    const items = buildItems({ messages });
    expect(items.filter((item) => item.kind === "divider")).toHaveLength(1);
    const rendered = items.flatMap((item) =>
      item.kind === "group" ? item.messages.map(({ message }) => message) : [],
    );
    expect(rendered).toHaveLength(1);
    expect(normalizeMessage(rendered[0]).content).toMatchObject([answer, { type: "image" }]);
    expect(rendered[0]).toBe(separateAnswer ? messages[2] : status);
    expect(messages).toEqual(before);
  });

  it("renders a durable switch as a divider", () => {
    const source = structuredClone(notice);
    const history = [
      { role: "user", content: "Continue the work", timestamp: 1000 },
      source,
      { role: "assistant", content: "The work continued", timestamp: 3000 },
    ];
    const items = buildItems({ messages: history });
    expect(items.filter((item) => item.kind === "divider")).toEqual([
      expect.objectContaining({
        label: "Model fallback: primary/model-a → secondary/model-b",
        description: "Reason: empty response",
        timestamp: 2000,
      }),
    ]);
    expect(
      items.some(
        (item) =>
          item.kind === "group" && item.messages.some(({ message }) => message === history[1]),
      ),
    ).toBe(false);
    expect(items.filter((item) => item.kind === "group")).toHaveLength(2);
    expect(source).toEqual(notice);
  });

  it("shows a different fallback, restoration and later reuse of the same fallback", () => {
    const requestedSpeedNotice = {
      ...notice,
      openclawDeliveryMirror: { ...notice.openclawDeliveryMirror, requestedFastMode: false },
    };
    const restored = {
      ...notice,
      timestamp: 4000,
      __openclaw: { id: "restore-1", runId: "run-2", seq: 4 },
      openclawDeliveryMirror: {
        kind: "model-fallback",
        phase: "restored",
        requestedFastMode: "ultrafast",
        runId: "run-2",
        fromModel: "secondary/model-c",
        toModel: "primary/model-a",
      },
    };
    const other = {
      ...notice,
      timestamp: 3000,
      __openclaw: { id: "switch-2", runId: "run-1", seq: 3 },
      openclawDeliveryMirror: {
        ...notice.openclawDeliveryMirror,
        toModel: "secondary/model-c",
        requestedFastMode: "ultrafast",
        reason: undefined,
      },
    };
    const again = {
      ...notice,
      timestamp: 5000,
      __openclaw: { id: "switch-3", runId: "run-3", seq: 5 },
    };
    const history = [requestedSpeedNotice, other, restored, again];
    const items = buildItems({ messages: structuredClone(history) });
    expect(items.filter((item) => item.kind === "divider")).toEqual([
      expect.objectContaining({
        label: "Model fallback: primary/model-a → secondary/model-b",
        description: "Reason: empty response",
      }),
      expect.objectContaining({
        label: "Model fallback: primary/model-a → secondary/model-c",
        description: undefined,
      }),
      expect.objectContaining({
        key: expect.stringContaining("restore-1"),
        label: "Returned to selected model: secondary/model-c → primary/model-a",
        description: "Speed: Ultrafast",
        timestamp: 4000,
      }),
      expect.objectContaining({
        key: expect.stringContaining("switch-3"),
        label: "Model fallback: primary/model-a → secondary/model-b",
      }),
    ]);
    expect(items.filter((item) => item.kind === "group")).toHaveLength(0);
  });

  it("does not repeat a fallback whose only change is the requested speed", () => {
    const standard = {
      ...notice,
      openclawDeliveryMirror: { ...notice.openclawDeliveryMirror, requestedFastMode: false },
    };
    const ultrafast = {
      ...notice,
      timestamp: 3000,
      __openclaw: { id: "switch-2", runId: "run-1", seq: 3 },
      openclawDeliveryMirror: { ...notice.openclawDeliveryMirror, requestedFastMode: "ultrafast" },
    };
    const items = buildItems({ messages: [standard, ultrafast] });
    expect(items.filter((item) => item.kind === "divider")).toEqual([
      expect.objectContaining({ key: expect.stringContaining("switch-1") }),
    ]);
  });

  it("does not interpret an unknown phase as a transition", () => {
    const items = buildItems({
      messages: [
        {
          ...notice,
          openclawDeliveryMirror: { ...notice.openclawDeliveryMirror, phase: "started" },
        },
      ],
    });
    expect(items.some((item) => item.kind === "divider")).toBe(false);
  });

  describe("context handoff", () => {
    const reply = (model: string, timestamp: number, contextHandoff?: object) => ({
      role: "assistant",
      provider: "fixture",
      model,
      content: [{ type: "text", text: `Answer from ${model}` }],
      stopReason: "stop",
      timestamp,
      __openclaw: { id: `reply-${timestamp}`, ...(contextHandoff ? { contextHandoff } : {}) },
    });
    const switchTo = (model: string, previous: string, timestamp: number) => ({
      role: "user",
      content: "Keep going",
      timestamp,
      __openclaw: {
        id: `input-${timestamp}`,
        modelSelection: {
          provider: "fixture",
          model,
          previous: { provider: "fixture", model: previous },
        },
      },
    });
    const fallback = (timestamp: number, fromModel: string, toModel: string) => ({
      ...notice,
      timestamp,
      __openclaw: { id: `fallback-${timestamp}`, runId: `run-${timestamp}` },
      openclawDeliveryMirror: { ...notice.openclawDeliveryMirror, fromModel, toModel },
    });
    const userTurn = (timestamp: number, steerTargetRunId?: string) => ({
      role: "user",
      content: "Next",
      timestamp,
      __openclaw: { id: `input-${timestamp}`, ...(steerTargetRunId ? { steerTargetRunId } : {}) },
    });
    const transitions = (messages: unknown[]) =>
      buildItems({ messages }).flatMap((item) =>
        item.kind === "notice" || item.kind === "divider" ? [item] : [],
      );

    const prompt = (message: object, tokens: number) => ({
      ...message,
      usage: { contextUsage: { state: "available", promptTokens: tokens } },
    });

    it("keeps a silent backup's handoff after the next turn and reload", () => {
      const silent = {
        ...reply("b", 1500),
        content: "NO_REPLY",
        __openclaw: {
          id: "hidden",
          runId: "run-1",
          contextHandoff: { previousModel: "fixture/a", omitted: 0 },
        },
      };
      const mirror = {
        ...notice,
        openclawDeliveryMirror: {
          ...notice.openclawDeliveryMirror,
          fromModel: "fixture/failed",
          toModel: "fixture/b",
          reason: "rate_limit",
        },
      };
      const history = [userTurn(1000), silent, mirror];
      const live = buildItems({
        messages: [history[0]],
        liveContextHandoff: {
          runId: "run-1",
          route: "fixture/b",
          previousModel: "fixture/a",
          omitted: 0,
          sentAt: 1400,
        },
      }).find((item) => item.kind === "notice");
      expect(live?.label).toBe("Context handoff fixture/a → fixture/b");
      for (const rows of [history, [...history, userTurn(3000)]]) {
        const projected = projectChatDisplayMessages(rows);
        expect(projected).toHaveLength(rows.length - 1);
        expect(transitions(projected)).toMatchObject([
          {
            kind: "notice",
            label: live?.label,
            description: "Reason: rate limit",
            handoffDetail: "Context handoff done",
          },
        ]);
      }
      for (const other of [
        notice,
        {
          ...mirror,
          openclawDeliveryMirror: { ...mirror.openclawDeliveryMirror, runId: " run-1 " },
        },
        {
          ...mirror,
          openclawDeliveryMirror: { ...mirror.openclawDeliveryMirror, runId: "other" },
          __openclaw: { ...mirror["__openclaw"], runId: "other" },
        },
      ]) {
        expect(transitions(projectChatDisplayMessages([silent, other]))).toMatchObject([
          { kind: "divider" },
        ]);
      }
      expect(mirror["__openclaw"]).not.toHaveProperty("contextHandoff");
    });

    it("keeps a handoff before its prompt when a later fallback supplies the reason", () => {
      const items = buildItems({
        messages: [
          userTurn(1000),
          reply("b", 2000, { previousModel: "fixture/a", omitted: 12 }),
          fallback(3000, "fixture/a", "fixture/b"),
        ],
      });
      expect(items).toMatchObject([
        {
          kind: "notice",
          label: "Context handoff fixture/a → fixture/b",
          description: "Reason: empty response",
        },
        { kind: "group", role: "user" },
        { kind: "group", role: "assistant" },
      ]);
    });

    const itemOrder = (items: ReturnType<typeof buildItems>) =>
      items.flatMap((item) =>
        item.kind === "notice" || item.kind === "divider"
          ? [item.label]
          : item.kind === "group"
            ? [item.role]
            : [],
      );
    const transitionsInOrder = (messages: unknown[], persistCommentary = true) =>
      itemOrder(buildItems({ messages, persistCommentary }));

    it("keeps a later handoff below the change that opened the turn", () => {
      const items = transitionsInOrder([
        reply("a", 1000),
        switchTo("b", "a", 2000),
        { ...reply("b", 3000), stopReason: "toolUse" },
        reply("c", 4000, { previousModel: "fixture/a", omitted: 9 }),
        fallback(5000, "fixture/b", "fixture/c"),
      ]);
      expect(items).toEqual([
        "assistant",
        "Model changed from fixture/a to fixture/b.",
        "user",
        "assistant",
        "Context handoff fixture/a → fixture/c",
        "assistant",
      ]);
    });

    const execWake = [
      { ...userTurn(3000), provenance: { kind: "internal_system", sourceTool: "exec" } },
      { ...reply("b", 4000, { previousModel: "fixture/a", omitted: 9 }), runId: "run-1" },
    ];
    it.each([false, true])(
      "keeps the handoff above the exec wake reply (fallback=%s)",
      (mirror) => {
        const items = transitionsInOrder(
          projectChatDisplayMessages([
            userTurn(1000),
            reply("a", 2000),
            ...execWake,
            ...(mirror ? [fallback(5000, "fixture/a", "fixture/b")] : []),
          ]),
        );
        expect(items.filter(Boolean)).toEqual([
          "user",
          "assistant",
          "Context handoff fixture/a → fixture/b",
          "assistant",
        ]);
      },
    );

    it("keeps the preceding turn's handoff when an exec wake has its own", () => {
      const items = transitionsInOrder(
        projectChatDisplayMessages([
          reply("x", 500),
          userTurn(1000),
          reply("a", 2000, { previousModel: "fixture/x", omitted: 5 }),
          ...execWake,
        ]),
      );
      expect(items.filter(Boolean)).toEqual([
        "assistant",
        "Context handoff fixture/x → fixture/a",
        "user",
        "assistant",
        "Context handoff fixture/a → fixture/b",
        "assistant",
      ]);
    });

    it.each([false, true])("keeps hidden exec wake notices (handoff=%s)", (handoff) => {
      const messages = projectChatDisplayMessages([
        reply("x", 500),
        userTurn(1000),
        reply("a", 2000, { previousModel: "fixture/x", omitted: 5 }),
        execWake[0],
        {
          role: "assistant",
          content: "Checking the result.",
          timestamp: 3500,
          runId: "run-1",
          openclawStreamFallback: { source: "segment", itemId: "progress" },
        },
        handoff ? execWake[1] : { ...reply("b", 4000), runId: "run-1" },
      ]);
      expect(transitionsInOrder(messages, false).filter(Boolean)).toEqual([
        "assistant",
        "Context handoff fixture/x → fixture/a",
        "user",
        "assistant",
        handoff
          ? "Context handoff fixture/a → fixture/b"
          : "Model changed from fixture/a to fixture/b.",
        "assistant",
      ]);
    });

    it("keeps the handoff label when the record has no previous model", () => {
      expect(
        transitions([reply("a", 1000), switchTo("b", "a", 2000), reply("b", 3000, { omitted: 9 })]),
      ).toMatchObject([{ label: "Context handoff fixture/a → fixture/b" }]);
    });

    it("keeps a handoff above its own prompt when a queued prompt follows", () => {
      const items = transitionsInOrder([
        { ...reply("a", 1000), __openclaw: { id: "r-a", runId: "run-a" } },
        { ...userTurn(2000), __openclaw: { id: "u-x", runId: "run-x" } },
        { ...userTurn(2500), __openclaw: { id: "u-q", runId: "run-q" } },
        {
          ...reply("b", 3000),
          __openclaw: {
            id: "r-b",
            runId: "run-x",
            contextHandoff: { previousModel: "fixture/a", omitted: 9 },
          },
        },
      ]);
      expect(items).toEqual([
        "assistant",
        "Context handoff fixture/a → fixture/b",
        "user",
        "user",
        "assistant",
      ]);
    });

    it("does not leave a model change from a failed attempt's handoff", () => {
      const items = transitionsInOrder([
        reply("a", 1000),
        switchTo("b", "a", 2000),
        { ...reply("b", 2500, { previousModel: "fixture/a", omitted: 8 }), stopReason: "error" },
        reply("c", 3000, { previousModel: "fixture/a", omitted: 9 }),
        fallback(3500, "fixture/b", "fixture/c"),
      ]);
      expect(items).toEqual([
        "assistant",
        "Context handoff fixture/a → fixture/c",
        "user",
        "assistant",
      ]);
    });

    describe("live handoff from A to B", () => {
      const runId = "run-1";
      const liveContextHandoff = {
        runId,
        route: "fixture/b",
        previousModel: "fixture/a",
        omitted: 8,
        sentAt: 2100,
      };
      const prior = [
        userTurn(500),
        reply("a", 1000),
        { ...userTurn(2000), __openclaw: { id: "ask", runId } },
      ];
      const answer = { ...reply("a", 2500), __openclaw: { id: "answer", runId } };

      it("shows the handoff while B is still in flight", () => {
        expect(itemOrder(buildItems({ messages: prior, liveContextHandoff, runId }))).toEqual([
          "user",
          "assistant",
          "Context handoff fixture/a → fixture/b",
          "user",
        ]);
      });

      it("drops the handoff as soon as A completes a tool step", () => {
        const messages = [...prior, { ...answer, stopReason: "toolUse" }];
        expect(itemOrder(buildItems({ messages, liveContextHandoff, runId }))).toEqual([
          "user",
          "assistant",
          "user",
          "assistant",
        ]);
      });

      it.each(["absent", "projected", "raw"])("keeps only the fallback (B row: %s)", (row) => {
        const failed = {
          ...reply("b", 2200),
          stopReason: "error",
          errorMessage: "rate limited",
          __openclaw: {
            id: "failed",
            runId,
            contextHandoff: { previousModel: "fixture/a", omitted: 8 },
          },
        };
        const mirror = {
          ...notice,
          timestamp: 2600,
          openclawDeliveryMirror: {
            ...notice.openclawDeliveryMirror,
            fromModel: "fixture/b",
            toModel: "fixture/a",
            reason: "rate_limit",
          },
        };
        const rows = [...prior, ...(row === "absent" ? [] : [failed]), answer, mirror];
        const messages = row === "projected" ? projectChatDisplayMessages(rows) : rows;
        const reloaded = transitionsInOrder(messages);
        expect(reloaded.at(-1)).toBe("Model fallback: fixture/b → fixture/a");
        expect(itemOrder(buildItems({ messages, liveContextHandoff }))).toEqual(reloaded);
      });
    });

    it("does not confirm a switch or handoff from a Gateway-projected failed partial", () => {
      const prior = { ...reply("a", 1000), __openclaw: { id: "r-a", runId: "run-a" } };
      const ask = { ...userTurn(2000), __openclaw: { id: "u-next", runId: "next" } };
      const failedPartial = {
        ...reply("b", 2500),
        content: [{ type: "text", text: "Partial attempt before failure." }],
        stopReason: "error",
        errorMessage: "transient failure",
        __openclaw: {
          id: "partial",
          runId: "next",
          contextHandoff: { previousModel: "fixture/a", omitted: 8 },
        },
      };
      const recoveredA = projectChatDisplayMessages([
        prior,
        ask,
        failedPartial,
        { ...reply("a", 3000), __openclaw: { id: "r-next-a", runId: "next" } },
      ]);
      expect(recoveredA).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            provider: "fixture",
            model: "b",
            content: failedPartial.content,
            __openclaw: { id: "partial", runId: "next", failedAttempt: true },
          }),
        ]),
      );
      expect(transitionsInOrder(recoveredA)).toEqual(["assistant", "user", "assistant"]);

      const recoveredC = projectChatDisplayMessages([
        prior,
        ask,
        failedPartial,
        { ...reply("c", 3000), __openclaw: { id: "r-next-c", runId: "next" } },
        {
          ...fallback(3500, "fixture/b", "fixture/c"),
          __openclaw: { id: "fb-next", runId: "next" },
          openclawDeliveryMirror: {
            ...notice.openclawDeliveryMirror,
            runId: "next",
            fromModel: "fixture/b",
            toModel: "fixture/c",
          },
        },
      ]);
      expect(transitionsInOrder(recoveredC)).toEqual([
        "assistant",
        "user",
        "assistant",
        "Model fallback: fixture/b → fixture/c",
      ]);

      const toolStepAndLegacy = projectChatDisplayMessages([
        prior,
        ask,
        { ...reply("b", 2500), stopReason: "toolUse", __openclaw: { id: "tool-b", runId: "next" } },
        {
          ...failedPartial,
          model: "d",
          timestamp: 3000,
          __openclaw: { id: "failed-d", runId: "next" },
        },
        { ...userTurn(4000), __openclaw: { id: "u-legacy", runId: "legacy" } },
        {
          role: "assistant",
          provider: "fixture",
          model: "c",
          content: [{ type: "text", text: "Legacy reply without stopReason" }],
          timestamp: 5000,
          __openclaw: { id: "r-legacy", runId: "legacy" },
        },
      ]);
      expect(
        transitionsInOrder(toolStepAndLegacy).filter((entry) => entry?.startsWith("Model ")),
      ).toEqual([
        "Model changed from fixture/a to fixture/b.",
        "Model changed from fixture/b to fixture/c.",
      ]);
    });

    it("keeps a handoff without previousModel before its prompt when a fallback follows", () => {
      const items = transitionsInOrder([
        reply("a", 1000),
        userTurn(2000),
        reply("b", 3000, { omitted: 9 }),
        fallback(4000, "fixture/a", "fixture/b"),
      ]);
      expect(items).toEqual([
        "assistant",
        "Context handoff fixture/a → fixture/b",
        "user",
        "assistant",
      ]);
    });

    it("keeps a source-keyed turn's reply run across queued prompts", () => {
      const x = {
        ...userTurn(2000),
        __openclaw: { id: "u-x", idempotencyKey: "channel-user:v1:x" },
      };
      const q = {
        ...userTurn(3000),
        __openclaw: { id: "u-q", idempotencyKey: "channel-user:v1:q" },
      };
      const q2 = {
        ...userTurn(3100),
        __openclaw: { id: "u-q2", idempotencyKey: "channel-user:v1:q2" },
      };
      const bRun = {
        ...reply("b", 2500),
        stopReason: "toolUse",
        __openclaw: { id: "r-b1", runId: "run-r" },
      };
      const handoff = { previousModel: "fixture/a", omitted: 9 };
      const bRunHandoff = {
        ...bRun,
        __openclaw: { ...bRun["__openclaw"], contextHandoff: handoff },
      };
      const bEndHandoff = {
        ...reply("b", 3500),
        __openclaw: { id: "r-b2", runId: "run-r", contextHandoff: handoff },
      };
      expect(transitionsInOrder([reply("a", 1000), x, bRunHandoff, q, bEndHandoff])).toEqual([
        "assistant",
        "Context handoff fixture/a → fixture/b",
        "user",
        "assistant",
        "user",
        "assistant",
      ]);
      expect(transitionsInOrder([bRunHandoff, q, bEndHandoff])).toEqual([
        "Context handoff fixture/a → fixture/b",
        "assistant",
        "user",
        "assistant",
      ]);
      const fallbackForRun = {
        ...notice,
        timestamp: 3500,
        __openclaw: { id: "fallback-r", runId: "run-r" },
        openclawDeliveryMirror: {
          ...notice.openclawDeliveryMirror,
          runId: "run-r",
          fromModel: "fixture/a",
          toModel: "fixture/b",
        },
      };
      expect(transitionsInOrder([reply("a", 1000), x, bRun, q, fallbackForRun])).toEqual([
        "assistant",
        "user",
        "assistant",
        "user",
        "Model fallback: fixture/a → fixture/b",
      ]);
      const liveContextHandoff = {
        runId: "run-r",
        route: "fixture/b",
        previousModel: "fixture/a",
        omitted: 9,
        sentAt: 3200,
      };
      expect(
        itemOrder(buildItems({ messages: [reply("a", 1000), x, bRun, q], liveContextHandoff })),
      ).toEqual([
        "assistant",
        "Context handoff fixture/a → fixture/b",
        "user",
        "assistant",
        "user",
      ]);
      expect(itemOrder(buildItems({ messages: [bRun, q], liveContextHandoff }))).toEqual([
        "Context handoff fixture/a → fixture/b",
        "assistant",
        "user",
      ]);
      expect(itemOrder(buildItems({ messages: [bRun, q, q2], liveContextHandoff }))).toEqual([
        "Context handoff fixture/a → fixture/b",
        "assistant",
        "user",
        "user",
      ]);
    });

    it("normalizes CLI and API aliases for live handoff reasons and repeated fallbacks", () => {
      const aliasReply = {
        ...reply("b", 2000),
        provider: "claude-cli",
        __openclaw: {
          id: "r-alias",
          runId: "run-alias",
          contextHandoff: { previousModel: "fixture/a", omitted: 9 },
        },
      };
      expect(
        buildItems({
          messages: [reply("a", 1000), userTurn(1500), aliasReply],
          liveContextHandoff: {
            runId: "run-alias",
            route: "anthropic/b",
            previousModel: "fixture/a",
            reason: "rate_limit",
            omitted: 9,
            sentAt: 1800,
          },
        }).filter((item) => item.kind === "notice" || item.kind === "divider"),
      ).toMatchObject([
        {
          label: "Context handoff fixture/a → claude-cli/b",
          description: "Reason: rate limit",
        },
      ]);
      const topLevelRunReply = {
        ...reply("b", 2000),
        provider: "claude-cli",
        runId: "run-alias",
        __openclaw: {
          id: "r-alias-top",
          contextHandoff: { previousModel: "fixture/a", omitted: 9 },
        },
      };
      expect(
        buildItems({
          messages: [reply("a", 1000), userTurn(1500), topLevelRunReply],
          liveContextHandoff: {
            runId: "run-alias",
            route: "anthropic/b",
            previousModel: "fixture/a",
            reason: "rate_limit",
            omitted: 9,
            sentAt: 1800,
          },
        }).filter((item) => item.kind === "notice" || item.kind === "divider"),
      ).toMatchObject([
        {
          label: "Context handoff fixture/a → claude-cli/b",
          description: "Reason: rate limit",
        },
      ]);
      expect(
        transitions([
          fallback(2000, "anthropic/a", "google/b"),
          fallback(2500, "claude-cli/a", "google-gemini-cli/b"),
        ]),
      ).toMatchObject([{ label: "Model fallback: anthropic/a → google/b" }]);
    });

    it("keeps fallback notices with different source models while collapsing repeats", () => {
      const fallbackWithReason = (
        timestamp: number,
        fromModel: string,
        toModel: string,
        reason: string,
      ) => ({
        ...fallback(timestamp, fromModel, toModel),
        openclawDeliveryMirror: {
          ...notice.openclawDeliveryMirror,
          runId: `run-${timestamp}`,
          fromModel,
          toModel,
          reason,
        },
      });
      const items = transitions([
        userTurn(1000),
        reply("c", 1500),
        fallbackWithReason(1600, "fixture/a", "fixture/c", "rate_limit"),
        switchTo("b", "a", 2000),
        reply("c", 2500),
        fallbackWithReason(2600, "fixture/b", "fixture/c", "timeout"),
        fallbackWithReason(2700, "fixture/b", "fixture/c", "timeout"),
      ]);
      expect(items).toMatchObject([
        {
          label: "Model fallback: fixture/a → fixture/c",
          description: "Reason: rate limit",
        },
        {
          label: "Model fallback: fixture/b → fixture/c",
          description: "Reason: timeout",
        },
      ]);
    });

    it("anchors a handoff without previousModel above its prompt for any mirror order", () => {
      const silent = {
        ...reply("b", 2500),
        content: "NO_REPLY",
        __openclaw: { id: "hidden-no-prev", runId: "run-1", contextHandoff: { omitted: 9 } },
      };
      const mirror = {
        ...notice,
        timestamp: 2600,
        openclawDeliveryMirror: {
          ...notice.openclawDeliveryMirror,
          fromModel: "fixture/a",
          toModel: "fixture/b",
          reason: "rate_limit",
        },
      };
      expect(
        transitionsInOrder(
          projectChatDisplayMessages([reply("a", 1000), userTurn(2000), silent, mirror]),
        ),
      ).toEqual(["assistant", "Context handoff fixture/a → fixture/b", "user"]);
      expect(
        transitionsInOrder([
          reply("a", 1000),
          userTurn(2000),
          fallback(2500, "fixture/a", "fixture/b"),
          reply("b", 3000, { omitted: 9 }),
        ]),
      ).toEqual(["assistant", "Context handoff fixture/a → fixture/b", "user", "assistant"]);
      expect(
        transitionsInOrder([
          reply("a", 1000),
          userTurn(2000),
          { ...reply("a", 2500), stopReason: "toolUse" },
          fallback(2750, "fixture/a", "fixture/b"),
          reply("b", 3000, { omitted: 9 }),
        ]),
      ).toEqual([
        "assistant",
        "user",
        "assistant",
        "Context handoff fixture/a → fixture/b",
        "assistant",
      ]);
    });

    it("marks a cold return of the same model once, without a model change", () => {
      const items = transitions([
        reply("a", 1000),
        userTurn(2000),
        // Each round of the returning request records the view.
        reply("a", 3000, { omitted: 20, idle: true }),
        reply("a", 3500, { omitted: 20, idle: true }),
        userTurn(4000),
        reply("a", 5000),
      ]);
      expect(items).toEqual([
        expect.objectContaining({
          kind: "notice",
          key: expect.stringContaining("notice:context-handoff:"),
          icon: "arrowLeftRight",
          label: "Idle compacted",
        }),
      ]);
      expect(items[0]).not.toHaveProperty("modelChange");
    });

    it("shows the recorded prompt size before a cold return with a notice in between", () => {
      const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
      const idle = { omitted: 221, idle: true, promptTokensBefore: 271_090 };
      const items = transitions([
        prompt(reply("a", 1000), 271_090),
        { ...notice, timestamp: 1500, openclawDeliveryMirror: undefined, usage: zero },
        userTurn(2000),
        prompt(reply("a", 3000, idle), 77_938),
      ]);
      expect(items).toEqual([
        expect.objectContaining({ label: "Idle compacted · 271.1k → 77.9k tokens" }),
      ]);
    });

    it("marks a prepared summary applied on return like any other idle compaction", () => {
      const compaction = (idle?: true) => ({
        role: "system",
        content: [{ type: "text", text: "Compaction" }],
        timestamp: 2500,
        __openclaw: {
          kind: "compaction",
          id: "summary",
          runId: "run-1",
          itemId: "summary",
          tokensBefore: 263_291,
          tokensAfter: 55_188,
          ...(idle ? { idle } : {}),
        },
      });
      const rows = (idle?: true) => [
        reply("a", 1000),
        userTurn(2000),
        compaction(idle),
        reply("a", 3000),
      ];
      expect(transitions(rows(true))).toEqual([
        expect.objectContaining({
          kind: "notice",
          icon: "arrowLeftRight",
          label: "Idle compacted · 263.3k → 55.2k tokens",
        }),
      ]);
      expect(transitions(rows())).toEqual([]);
    });

    it("shows no sizes for a cold return recorded without them", () => {
      const items = transitions([
        prompt(reply("a", 1000), 182_400),
        userTurn(2000),
        prompt(reply("a", 3000, { omitted: 135, idle: true }), 24_100),
      ]);
      expect(items).toEqual([expect.objectContaining({ label: "Idle compacted" })]);
    });

    it("shows the prompt shrinking across a handoff inline and on hover", () => {
      const items = transitions([
        prompt(reply("a", 1000), 182_400),
        switchTo("b", "a", 2000),
        prompt(
          reply("b", 3000, {
            previousModel: "fixture/a",
            omitted: 12,
            promptTokensBefore: 182_400,
          }),
          24_100,
        ),
        userTurn(4000),
      ]);
      expect(items).toEqual([
        expect.objectContaining({
          label: "Context handoff fixture/a → fixture/b",
          handoffMetric: "182.4k → 24.1k tokens",
        }),
      ]);
      expect(items[0]).not.toHaveProperty("handoffDetail");
    });

    it("keeps one reason while the reply, notice and next input arrive separately", () => {
      const live = {
        runId: "run-1",
        route: "fixture/b",
        previousModel: "fixture/a",
        omitted: 3,
        sentAt: 2500,
        reason: "rate_limit",
      };
      const messages: unknown[] = [userTurn(2000)];
      const notices = () =>
        buildItems({ messages: [...messages], liveContextHandoff: live }).filter(
          (item) => item.kind === "notice" || item.kind === "divider",
        );
      const handoff = {
        label: "Context handoff fixture/a → fixture/b",
        description: "Reason: rate limit",
      };
      expect(notices()).toEqual([expect.objectContaining(handoff)]);
      const saved = reply("b", 3000, {
        previousModel: "fixture/a",
        omitted: 3,
        promptTokensBefore: 21500,
      });
      messages.push(
        prompt({ ...saved, __openclaw: { ...saved["__openclaw"], runId: live.runId } }, 9500),
      );
      const recorded = { ...handoff, handoffMetric: "21.5k → 9.5k tokens" };
      expect(notices()).toEqual([expect.objectContaining(recorded)]);
      messages.push({
        ...notice,
        openclawDeliveryMirror: {
          ...notice.openclawDeliveryMirror,
          toModel: live.route,
          reason: "timeout",
        },
      });
      messages.push(userTurn(4000));
      expect(notices()).toEqual([
        expect.objectContaining({ ...recorded, description: "Reason: timeout" }),
      ]);
    });

    it("labels the running turn's switch from its live handoff until a reply records it", () => {
      const live = {
        runId: "run-live",
        route: "fixture/b",
        previousModel: "fixture/a",
        omitted: 12,
        sentAt: 2500,
      };
      const build = (messages: unknown[], runId: string | null) =>
        buildItems({ messages, runId, liveContextHandoff: live }).flatMap((item) =>
          item.kind === "notice" || item.kind === "divider" ? [item] : [],
        );
      const running = [prompt(reply("a", 1000), 182_400), switchTo("b", "a", 2000)];
      expect(build(running, "run-live")).toEqual([
        expect.objectContaining({
          label: "Context handoff fixture/a → fixture/b",
          handoffDetail: "Context handoff sent",
        }),
      ]);
      const answered = [...running, reply("b", 3000)];
      expect(build(answered, "run-live")).toEqual([
        expect.objectContaining({ label: "Context handoff fixture/a → fixture/b" }),
      ]);
      expect(build(answered, "run-other")).toEqual([
        expect.objectContaining({ label: "Model changed from fixture/a to fixture/b." }),
      ]);
      expect(build([prompt(reply("a", 1000), 182_400), userTurn(2000)], "run-live")).toEqual([
        expect.objectContaining({
          label: "Context handoff fixture/a → fixture/b",
          handoffDetail: "Context handoff sent",
        }),
      ]);
      const saved = [
        ...running,
        prompt(
          reply("b", 3000, {
            previousModel: "fixture/a",
            omitted: 12,
            promptTokensBefore: 182_400,
          }),
          24_100,
        ),
      ];
      expect(build(saved, null)).toEqual([
        expect.objectContaining({
          label: "Context handoff fixture/a → fixture/b",
          handoffMetric: "182.4k → 24.1k tokens",
        }),
      ]);
    });

    it("compares the prompt sizes without implying a share when the prompt grows", () => {
      // A bounded view after a short chat plus a long new request can be larger than before.
      const items = transitions([
        prompt(reply("a", 1000), 20_000),
        switchTo("b", "a", 2000),
        prompt(
          reply("b", 3000, { previousModel: "fixture/a", omitted: 2, promptTokensBefore: 20_000 }),
          30_000,
        ),
      ]);
      expect(items).toEqual([
        expect.objectContaining({
          handoffMetric: "20k → 30k tokens",
        }),
      ]);
    });

    it("labels the change into the model whose request was served a recorded view", () => {
      const detail = (_omitted: number) => "Context handoff done";
      const handoff = (from: string, to: string, omitted: number, extra = {}) =>
        expect.objectContaining({
          ...extra,
          kind: "notice",
          icon: "arrowLeftRight",
          label: `Context handoff fixture/${from} → fixture/${to}`,
          modelChange: { from: `fixture/${from}`, to: `fixture/${to}` },
          handoffDetail: detail(omitted),
        });
      const items = transitions([
        reply("a", 1000),
        switchTo("b", "a", 2000),
        reply("b", 3000, { previousModel: "fixture/a", omitted: 12 }),
        // A warm return replays the whole history and records nothing.
        switchTo("a", "b", 4000),
        reply("a", 5000),
        // When a second model answers mid-turn after the opening model, the later fallback
        // takes its own handoff divider with its reason still shown.
        switchTo("b", "a", 6000),
        reply("b", 6500, { previousModel: "fixture/a", omitted: 8 }),
        reply("c", 7000, { previousModel: "fixture/b", omitted: 9 }),
        fallback(8000, "fixture/b", "fixture/c"),
        // A fallback to a model that read the whole history keeps its plain divider, while the
        // bounded view before it keeps its label (no selection changed, so the record adds it).
        userTurn(9000),
        reply("b", 9500, { previousModel: "fixture/c", omitted: 12 }),
        fallback(10_000, "fixture/b", "fixture/a"),
        reply("a", 10_500),
        // A changed default shows no model change, so the view adds one, once across a steer.
        userTurn(11_000),
        reply("d", 12_000, { previousModel: "fixture/c", omitted: 4 }),
        userTurn(12_500, "run-12000"),
        reply("d", 13_000, { previousModel: "fixture/c", omitted: 4 }),
        userTurn(14_000),
        reply("d", 15_000),
        // The model that last answered, not the previous selection, handed the context off.
        switchTo("c", "b", 16_000),
        reply("c", 17_000, { previousModel: "fixture/d", omitted: 5 }),
      ]);
      expect(items).toEqual([
        handoff("a", "b", 12),
        expect.objectContaining({ label: "Model changed from fixture/b to fixture/a." }),
        expect.objectContaining({ label: "Model changed from fixture/a to fixture/b." }),
        handoff("b", "c", 9, { description: "Reason: empty response" }),
        handoff("c", "b", 12),
        expect.objectContaining({
          kind: "divider",
          label: "Model fallback: fixture/b → fixture/a",
          description: "Reason: empty response",
        }),
        handoff("c", "d", 4),
        handoff("d", "c", 5),
      ]);
      // Without prompt sizes on both sides there is no inline size.
      expect(items.some((item) => "handoffMetric" in item)).toBe(false);
    });
  });

  it("does not interpret a malformed marker as a switch", () => {
    const malformed = {
      ...notice,
      openclawDeliveryMirror: { ...notice.openclawDeliveryMirror, toModel: 42 },
    };
    const items = buildItems({ messages: [malformed] });
    expect(items.some((item) => item.kind === "divider")).toBe(false);
  });
});
