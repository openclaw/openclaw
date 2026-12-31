// @vitest-environment node
import { describe, expect, it } from "vitest";
import { HEARTBEAT_PROMPT } from "../../../../src/auto-reply/heartbeat.ts";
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

    const a = reply("a", 1000);
    const pickB = switchTo("b", "a", 2000);
    const b = reply("b", 3000);
    const c = reply("c", 4000);
    const view = { previousModel: "fixture/a", omitted: 1 };
    const failed = {
      ...reply("b", 2500),
      content: "Partial answer",
      stopReason: "error",
      __openclaw: {
        id: "partial",
        runId: "run-1",
        contextHandoff: view,
      },
    };
    const stopped = { ...failed, content: [], stopReason: "aborted" };
    const abort = { aborted: true, origin: "rpc", runId: "run-1" };
    const savedStop = {
      ...b,
      provider: "openclaw",
      model: "gateway-injected",
      api: "openai-responses",
      content: [...b.content, { type: "text", text: "[Response interrupted]" }],
      openclawDisplayContent: b.content,
      openclawAbort: { ...abort, provider: "fixture", model: "b" },
    };
    const tool = {
      ...reply("b", 2200),
      content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
      stopReason: "toolUse",
    };
    const liveBackup = {
      runId: "run-1",
      route: "fixture/c",
      previousModel: "fixture/b",
      omitted: 1,
      sentAt: 3500,
    };
    const cli = {
      ...b,
      api: "cli",
      provider: "claude-cli",
      __openclaw: {
        id: "cli",
        runId: "run-1",
        importedFrom: "claude-cli",
        cliSessionId: "session",
        externalId: "native",
      },
    };
    const cliHandoff = { ...cli, __openclaw: { ...cli["__openclaw"], contextHandoff: view } };
    const partial = projectChatDisplayMessages([a, pickB, failed]);
    const liveLabel = "Context handoff fixture/b → fixture/c";
    const changeB = "Model changed from fixture/a to fixture/b.";
    const changeC = "Model changed from fixture/a to fixture/c.";
    const bToC = "Model changed from fixture/b to fixture/c.";
    const backup = "Model fallback: fixture/b → fixture/c";
    const toC = fallback(3500, "fixture/b", "fixture/c");
    const steer = { ...pickB, __openclaw: { ...pickB["__openclaw"], steerTargetRunId: "running" } };
    const silentAck = { ...b, content: "HEARTBEAT_OK" };
    const heartbeat = { role: "user", content: HEARTBEAT_PROMPT, timestamp: 2000 };
    it.each([
      ["first answer", [a, pickB, b], [changeB], pickB],
      ["steer stays on A", [a, steer, reply("a", 2500)], []],
      ["B answers the next prompt", [a, steer, reply("a", 2500), userTurn(2700), b], [changeB]],
      ["B takes over mid-turn", [a, steer, reply("a", 2500), b], [changeB], b],
      ["queued selections", [a, pickB, switchTo("c", "b", 2500), c], [changeC]],
      ["back to A", [a, pickB, switchTo("a", "b", 2500), reply("a", 3000)], []],
      ["tool still running", [a, pickB, tool], []],
      ["stopped after tool", [a, pickB, tool, stopped], []],
      ["stopped after text", projectChatDisplayMessages([a, pickB, savedStop]), [changeB], pickB],
      [
        "old stop",
        projectChatDisplayMessages([a, pickB, { ...savedStop, openclawAbort: abort }]),
        [],
      ],
      [
        "stopped on a backup",
        projectChatDisplayMessages([
          a,
          switchTo("x", "a", 2000),
          fallback(2400, "fixture/x", "fixture/b"),
          savedStop,
          userTurn(3500),
          c,
        ]),
        ["Model fallback: fixture/x → fixture/b", bToC],
      ],
      [
        "tool then fallback",
        projectChatDisplayMessages([a, pickB, tool, failed, toC, c]),
        [backup],
      ],
      ["silent run", [a, heartbeat, tool, { ...b, content: "NO_REPLY" }], []],
      ["tool then text", [a, pickB, tool, b], [changeB], pickB],
      ["failed partial", partial, []],
      ["early fallback", projectChatDisplayMessages([a, pickB, failed, toC, c]), [backup]],
      [
        "late fallback",
        projectChatDisplayMessages([a, pickB, failed, c, fallback(4500, "fixture/b", "fixture/c")]),
        [backup],
      ],
      ["live handoff after failed B", partial, [liveLabel], undefined, liveBackup],
      ["live handoff after stopped B", [a, pickB, stopped], [liveLabel], undefined, liveBackup],
      [
        "return in one turn",
        [a, pickB, b, c, reply("b", 5000)],
        [changeB, bToC, "Model changed from fixture/c to fixture/b."],
      ],
      [
        "Claude CLI round trip",
        projectChatDisplayMessages([a, pickB, cli, userTurn(3500), c]),
        [
          "Model changed from fixture/a to claude-cli/b.",
          "Model changed from claude-cli/b to fixture/c.",
        ],
      ],
      [
        "Claude CLI stop on the same Anthropic model",
        projectChatDisplayMessages([
          cli,
          userTurn(3200),
          {
            ...savedStop,
            timestamp: 3300,
            openclawAbort: { ...abort, provider: "anthropic", model: "b" },
          },
          userTurn(3500),
          { ...cli, timestamp: 4000, __openclaw: { ...cli["__openclaw"], id: "again" } },
        ]),
        [],
      ],
      [
        "Claude CLI handoff",
        projectChatDisplayMessages([a, pickB, cliHandoff]),
        ["Context handoff fixture/a → claude-cli/b"],
      ],
      [
        "late media does not repeat a fallback",
        [
          a,
          pickB,
          toC,
          {
            ...pickB,
            content: "",
            __openclaw: { ...pickB["__openclaw"], id: "late", lateMedia: true },
          },
          fallback(3800, "fixture/b", "fixture/c"),
          c,
        ],
        [backup],
      ],
      [
        "repeat fallback only after a new pick",
        [
          a,
          pickB,
          toC,
          c,
          switchTo("b", "b", 4500),
          fallback(5000, "fixture/b", "fixture/c"),
          reply("c", 5500),
          switchTo("c", "b", 6000),
          reply("c", 6500),
          switchTo("b", "c", 7000),
          fallback(7500, "fixture/b", "fixture/c"),
          reply("c", 8000),
        ],
        [backup, backup],
      ],
      [
        "same backup from a different model",
        [a, toC, c, userTurn(5000), fallback(5500, "fixture/x", "fixture/c"), reply("c", 6000)],
        [backup, "Model fallback: fixture/x → fixture/c"],
      ],
      [
        "visible heartbeat",
        projectChatDisplayMessages([a, heartbeat, b, userTurn(3500), c]),
        [changeB, bToC],
      ],
      [
        "silent heartbeat",
        projectChatDisplayMessages([a, heartbeat, silentAck, userTurn(3500), c]),
        [changeC],
      ],
      [
        "resumed work",
        [a, { ...c, __openclaw: { turnBoundary: true, continuation: { source: "exec" } } }],
        [changeC],
      ],
      ["partial history", [pickB, b], []],
      [
        "new session",
        [a, { role: "system", __openclaw: { kind: "reset" }, timestamp: 1500 }, pickB, b],
        [],
      ],
      ["no selection stamp", [a, userTurn(2000), b], [changeB]],
      [
        "request route only",
        [
          a,
          { ...b, provider: "openclaw" },
          { ...cli, api: "anthropic-messages" },
          { ...reply("a", 5000), responseModel: "a-2026-01-01" },
        ],
        [],
      ],
    ] as const)(
      "uses the answering model: %s",
      (_name, messages, labels, next?: object, liveContextHandoff?: typeof liveBackup) => {
        const items = buildItems({ messages: [...messages], liveContextHandoff });
        expect(
          items.flatMap((item) =>
            (item.kind === "notice" && item.modelChange) ||
            (item.kind === "divider" && item.fallback)
              ? [item.label]
              : [],
          ),
        ).toEqual(labels);
        if (next) {
          const following = items[items.findIndex((item) => item.kind === "notice") + 1];
          expect(following?.kind === "group" && following.messages[0]?.message).toBe(next);
        }
      },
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
      expect(build(running, "run-other")).toEqual([]);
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
        // The failed model's error reply records its view too; the fallback after the answer that
        // records the next view takes one divider with its reason still shown.
        switchTo("b", "a", 6000),
        { ...reply("b", 6500, { previousModel: "fixture/a", omitted: 8 }), stopReason: "error" },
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
