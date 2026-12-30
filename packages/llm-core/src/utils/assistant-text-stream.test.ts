import { assert, describe, expect, it, vi } from "vitest";
import { collect } from "../../../../test/helpers/async-iterable.js";
import type { AssistantMessageEvent } from "../types.js";
import {
  copyAssistantEventTimes,
  getAssistantEventTimes,
  getEventStreamCompletion,
  setStreamTimingInterest,
} from "./event-stream.js";
import { assistantStream } from "./stream.test-support.js";

function fixture() {
  const { message, stream } = assistantStream([{ type: "text", text: "Hello world" }]);
  const append = (delta: string) => {
    const event = { type: "text_delta", contentIndex: 0, delta } as const;
    stream.push(event);
    return event;
  };
  return { message, stream, append };
}

describe("queued assistant text appends", () => {
  it("retains completion and producer times across runtime module copies", async () => {
    const duplicate: typeof import("./event-stream.js") = await import(
      /* @vite-ignore */ new URL("./event-stream.ts?provider-instance", import.meta.url).href
    );
    const { message } = fixture();
    const provider = duplicate.createAssistantMessageEventStream();
    expect(duplicate.getEventStreamCompletion).not.toBe(getEventStreamCompletion);
    const event = { type: "text_delta" as const, contentIndex: 0, delta: "Hello world" };
    provider.push(event, 60);
    provider.push({ type: "done", reason: "stop", message }, 100);
    expect.soft(getEventStreamCompletion(provider)).toBe(provider.result());
    expect.soft(getAssistantEventTimes(event)?.first).toBe(60);
    const off = duplicate.createAssistantMessageEventStream();
    setStreamTimingInterest(off, false);
    const copy = { ...event };
    off.push(copy, 60);
    off.end(message);
    expect(duplicate.getAssistantEventTimes(copy)).toBeUndefined();
  });
  it.each([1, 1000])(
    "bounds passive ranges after leading whitespace across %i appends",
    async (count) => {
      const { stream, message } = fixture();
      const delta = (text: string) => ({
        type: "text_delta" as const,
        contentIndex: 0,
        delta: text,
      });
      stream.push(delta("\n"), 10);
      for (let i = 0; i < count; i++) {
        stream.push(delta(" "), 20);
      }
      stream.push(delta("Hello"), 60);
      for (let i = 0; i < count; i++) {
        stream.push(delta("!"), 90);
      }
      const text = "\n" + " ".repeat(count) + "Hello" + "!".repeat(count);
      message.content = [{ type: "text", text }];
      stream.end(message);
      expect(await stream.result()).toBe(message);
      const events = await collect(stream);
      expect(events).toEqual([delta(text)]);
      const [queued] = events;
      assert.isDefined(queued);
      const timing = getAssistantEventTimes(queued);
      expect(timing).toMatchObject({ first: 60, last: 90 });
      let ranges = 0;
      for (let part = timing?.textAppends; part; part = part.previous) {
        ranges++;
      }
      expect(ranges).toBeLessThanOrEqual(3);
    },
  );
  it.each([true, false])(
    "keeps mixed delivery after spaces without timing: buffered=%s",
    async (buffered) => {
      const { stream, message } = fixture();
      setStreamTimingInterest(stream, false);
      for (const [delta, held] of [
        ["  ", !buffered],
        ["\n", buffered],
        ["Hello", buffered],
        [" world", !buffered],
      ] as const) {
        stream.push({
          type: "text_delta",
          contentIndex: 0,
          delta,
          ...(held ? { buffered: true } : {}),
        });
      }
      stream.end(message);
      const events = await collect(stream);
      expect(events).toEqual([{ type: "text_delta", contentIndex: 0, delta: "  \nHello world" }]);
      const [queued] = events;
      assert.isDefined(queued);
      expect(Boolean(Object.getOwnPropertyDescriptor(queued, "buffered")?.value)).toBe(buffered);
    },
  );
  it.each(["live", "buffered", "empty last"])(
    "keeps the latest plugin payload and first private timing: %s",
    async (mode) => {
      const { message, stream } = fixture();
      const part = { type: "text_delta" as const, contentIndex: 0 };
      const first = {
        ...part,
        delta: "Hello",
        sequence: 1,
        old: true,
        ...(mode === "buffered" ? { buffered: true as const } : {}),
      };
      const last = { ...part, delta: mode === "empty last" ? "" : " world", sequence: 2 };
      stream.push(first, 20);
      stream.push(last, 90);
      stream.end(message);
      const events = await collect(stream);
      expect(events).toEqual([{ ...last, delta: mode === "empty last" ? "Hello" : "Hello world" }]);
      const [queued] = events;
      assert.isDefined(queued);
      expect(getAssistantEventTimes(queued)).toMatchObject({ first: 20, last: 90 });
      expect(Object.getOwnPropertyDescriptor(queued, "buffered")?.value).toBe(
        mode === "buffered" ? true : undefined,
      );
      expect(first.delta).toBe("Hello");
      expect(last.sequence).toBe(2);
    },
  );

  it.each([false, true])(
    "isolates tool identities copied from one terminal timestamp (first observed: %s)",
    async (observed) => {
      const { stream: source, message } = fixture();
      const done = { type: "done" as const, reason: "stop" as const, message };
      source.push(done, 100);
      const calls = ["read", "write"].map((name) => ({
        type: "toolCall" as const,
        name,
        id: "call-" + name,
        arguments: {},
      }));
      const copies = calls.map((toolCall, contentIndex) => {
        const event = { type: "toolcall_end" as const, toolCall, contentIndex, partial: message };
        copyAssistantEventTimes(done, event, true);
        return event;
      });
      for (const [i, event] of copies.entries()) {
        const { stream } = fixture();
        if (observed || i > 0) {
          setStreamTimingInterest(stream, true);
        }
        stream.push(event);
        stream.end(message);
        expect(await collect(stream)).toEqual([event]);
      }
      expect(copies.map((event) => getAssistantEventTimes(event)?.toolPreview?.id)).toEqual([
        observed ? "call-read" : undefined,
        "call-write",
      ]);
      if (!observed) {
        const first = copies[0];
        assert.isDefined(first);
        expect(getAssistantEventTimes(first)?.toolPreview).toBeNull();
      }
      expect(getAssistantEventTimes(done)?.toolPreview).toBeUndefined();
      expect(copies.map((event) => getAssistantEventTimes(event)?.first)).toEqual([100, 100]);
    },
  );

  it("delivers replay events to an exact-shape consumer without exposing timing keys", async () => {
    const { message, stream } = fixture();
    const strict = (event: AssistantMessageEvent, keys: string[]) => {
      expect(Object.keys(event).toSorted()).toEqual(keys);
      expect(Object.keys({ ...event }).toSorted()).toEqual(keys);
      expect(JSON.stringify(event)).not.toContain('"buffered"');
    };
    stream.push({ type: "text_delta", contentIndex: 0, delta: "Hello", buffered: true });
    stream.push({ type: "text_delta", contentIndex: 0, delta: " world" });
    stream.push({
      type: "thinking_delta",
      contentIndex: 0,
      delta: "plan",
      partial: message,
      buffered: true,
    });
    stream.push({ type: "toolcall_start", contentIndex: 0, partial: message, buffered: true });
    stream.push({
      type: "toolcall_delta",
      contentIndex: 0,
      delta: "{}",
      partial: message,
      buffered: true,
    });
    stream.end(message);
    const seen = [];
    for await (const event of stream) {
      const keys = [
        "contentIndex",
        ...("delta" in event ? ["delta"] : []),
        ...(event.type === "text_delta" ? [] : ["partial"]),
        "type",
      ];
      strict(event, keys);
      const copy = { ...event };
      copyAssistantEventTimes(event, copy);
      strict(copy, keys);
      expect(copy).toHaveProperty("buffered", true);
      const restored = Object.defineProperty({ ...event }, "buffered", { value: true });
      copyAssistantEventTimes(event, restored);
      strict(restored, keys);
      expect(getAssistantEventTimes(restored)).toEqual(getAssistantEventTimes(event));
      const frozen = Object.freeze({ ...event, buffered: true });
      copyAssistantEventTimes(event, frozen);
      expect(getAssistantEventTimes(frozen)).toEqual(getAssistantEventTimes(event));
      seen.push("delta" in copy ? copy.delta : copy.type);
    }
    expect(seen).toEqual(["Hello world", "plan", "toolcall_start", "{}"]);
    expect(await stream.result()).toBe(message);
  });

  it("bounds an unknown replayed slice at the last contributing append", async () => {
    const { stream, append, message } = fixture();
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(20);
      append("prefix");
      clock.mockReturnValue(90);
      append("answer");
      stream.end(message);
    } finally {
      clock.mockRestore();
    }
    const [queued] = await collect(stream);
    assert.isDefined(queued);
    expect(queued).toMatchObject({ delta: "prefixanswer" });
    const replay = { type: "text_delta", delta: "answer" };
    copyAssistantEventTimes(queued, replay, true);
    expect(replay).toMatchObject({ buffered: true });
    expect(getAssistantEventTimes(replay)?.first).toBe(90);
    expect(getAssistantEventTimes(queued)?.first).toBe(20);
  });

  it("coalesces unread text without mutation and freezes it at each terminal state", async () => {
    for (const terminal of ["done", "end", "error"] as const) {
      const { message, stream, append } = fixture();
      const result = terminal === "error" ? { ...message, stopReason: "error" as const } : message;
      const start = { type: "start", partial: message } as const;
      stream.push(start);
      const first = append("Hello");
      append(" ");
      append("world");
      const last: AssistantMessageEvent[] =
        terminal === "end"
          ? []
          : terminal === "done"
            ? [{ type: "done", reason: "stop", message }]
            : [{ type: "error", reason: "error", error: result }];
      last.forEach((event) => stream.push(event));
      if (terminal === "end") {
        stream.end(result);
      }
      append("discarded");
      if (terminal === "error") {
        stream.end();
      }
      expect(await collect(stream)).toEqual([
        start,
        { type: "text_delta", contentIndex: 0, delta: "Hello world" },
        ...last,
      ]);
      expect(first.delta).toBe("Hello");
      await expect(stream.result()).resolves.toBe(result);
    }
  });

  it("delivers a waiting first token immediately and never rewrites consumed events", async () => {
    const { message, stream, append } = fixture();
    const iterator = stream[Symbol.asyncIterator]();
    const waiting = iterator.next();
    append("Hello");
    const first = await waiting;
    append(" ");
    append("world");
    const second = await iterator.next();
    expect(first.value).toEqual({ type: "text_delta", contentIndex: 0, delta: "Hello" });
    expect(second.value).toEqual({ type: "text_delta", contentIndex: 0, delta: " world" });
    append("!");
    stream.end(message);
    expect(await iterator.next()).toEqual({
      value: { type: "text_delta", contentIndex: 0, delta: "!" },
      done: false,
    });
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
  });

  it("preserves snapshot replacements, content indices, and reasoning/tool boundaries", async () => {
    const { message, stream, append } = fixture();
    const boundaries: AssistantMessageEvent[] = [
      { type: "text_delta", contentIndex: 0, delta: "", partial: message },
      { type: "text_delta", contentIndex: 1, delta: "other block" },
      { type: "text_start", contentIndex: 0, partial: message },
      { type: "text_end", contentIndex: 0, content: "replacement", partial: message },
      { type: "thinking_delta", contentIndex: 1, delta: "reasoning", partial: message },
      { type: "toolcall_delta", contentIndex: 2, delta: "{}", partial: message },
      { type: "start", partial: message },
    ];
    const expected: AssistantMessageEvent[] = [];
    for (const boundary of boundaries) {
      append("a");
      append("b");
      stream.push(boundary);
      expected.push({ type: "text_delta", contentIndex: 0, delta: "ab" }, boundary);
    }
    append("c");
    append("d");
    stream.end(message);
    expect(await collect(stream)).toEqual([
      ...expected,
      { type: "text_delta", contentIndex: 0, delta: "cd" },
    ]);
  });
});
