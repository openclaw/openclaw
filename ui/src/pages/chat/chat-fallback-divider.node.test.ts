// @vitest-environment node
import { describe, expect, it } from "vitest";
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
    const fallback = (timestamp: number) => ({
      ...notice,
      timestamp,
      __openclaw: { id: `fallback-${timestamp}`, runId: "run-2" },
      openclawDeliveryMirror: {
        kind: "model-fallback",
        runId: "run-2",
        fromModel: "fixture/b",
        toModel: "fixture/c",
      },
    });
    const transitions = (messages: unknown[]) =>
      buildItems({ messages }).flatMap((item) =>
        item.kind === "notice" || item.kind === "divider" ? [item] : [],
      );

    it("labels a turn's last model change only when its switch view was recorded", () => {
      const detail = (omitted: number) =>
        `Earlier messages omitted: ${omitted} · Full history still saved`;
      const items = transitions([
        reply("a", 1000),
        switchTo("b", "a", 2000),
        reply("b", 3000, { previousModel: "fixture/a", omitted: 12 }),
        // A warm return replays the whole history and records nothing.
        switchTo("a", "b", 4000),
        reply("a", 5000),
        switchTo("b", "a", 6000),
        // The failed model's error reply records its view too; the turn's last change is labeled.
        reply("b", 6500, { previousModel: "fixture/a", omitted: 8 }),
        reply("c", 7000, { previousModel: "fixture/b", omitted: 9 }),
        fallback(8000),
        // A changed default shows no model change, so the view draws its own divider, once.
        { role: "user", content: "Next", timestamp: 9000, __openclaw: { id: "input-9000" } },
        reply("d", 10_000, { previousModel: "fixture/c", omitted: 4 }),
        reply("d", 11_000, { previousModel: "fixture/c", omitted: 4 }),
        { role: "user", content: "Later", timestamp: 12_000, __openclaw: { id: "input-12000" } },
        reply("d", 13_000),
      ]);
      expect(items).toEqual([
        expect.objectContaining({
          kind: "notice",
          icon: "arrowLeftRight",
          label: "Context handoff fixture/a → fixture/b",
          modelChange: { from: "fixture/a", to: "fixture/b" },
          handoffDetail: detail(12),
        }),
        expect.objectContaining({ label: "Model changed from fixture/b to fixture/a." }),
        expect.objectContaining({ label: "Model changed from fixture/a to fixture/b." }),
        expect.objectContaining({
          key: expect.stringContaining("fallback-8000"),
          label: "Context handoff fixture/b → fixture/c",
          handoffDetail: detail(9),
        }),
        expect.objectContaining({
          label: "Context handoff fixture/c → fixture/d",
          modelChange: { from: "fixture/c", to: "fixture/d" },
          handoffDetail: detail(4),
        }),
      ]);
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
