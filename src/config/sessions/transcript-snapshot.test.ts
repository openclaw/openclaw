import { expect, it, vi } from "vitest";
import { freezeTrustedJsonSnapshot } from "../../shared/immutable-data.js";
import { cloneTranscriptView, freezeTranscriptSnapshot } from "./transcript-snapshot.js";

it("shares sealed rows in new transcript snapshots after the freezer memo rotates", () => {
  const message = { role: "user", content: [{ type: "text", text: "retained" }] };
  const entry = { type: "message", message };
  const version = { generation: "synthetic", rawSeq: 1, updatedAt: 1 };
  const previous = freezeTranscriptSnapshot({ events: [entry], version });
  freezeTrustedJsonSnapshot(Array.from({ length: 262_145 }, () => ({})));
  const appended = { type: "message", message: { role: "user", content: "new" } };
  const freeze = vi.spyOn(Object, "freeze");
  try {
    const next = freezeTranscriptSnapshot({ events: [...previous.events, appended], version });
    expect(cloneTranscriptView([...next.events])[0]).toBe(entry);
    expect(() => {
      message.content[0]!.text = "edited";
    }).toThrow(TypeError);
    expect(Object.isFrozen(appended.message)).toBe(true);
    expect(freeze.mock.calls.some(([value]) => value === entry || value === message)).toBe(false);
  } finally {
    freeze.mockRestore();
  }
});

it("detaches sparse history with ordinary and inherited field names", () => {
  const content = { text: "retained" };
  const message = { role: "user", content };
  Object.defineProperty(message, "__proto__", { value: content, enumerable: true });
  const messages: Array<typeof message> = [];
  messages.length = 4;
  messages[1] = Object.freeze(message);

  const cloned = cloneTranscriptView(messages, { shareImmutablePayloads: false });
  expect(cloned).toHaveLength(4);
  expect(Object.keys(cloned)).toEqual(["1"]);
  const copy = cloned[1]!;
  expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
  expect(Object.getOwnPropertyDescriptor(copy, "__proto__")).toEqual({
    configurable: true,
    enumerable: true,
    writable: true,
    value: copy.content,
  });
  expect(Reflect.get(copy, "__proto__")).toBe(copy.content);
  copy.content.text = "edited";
  copy.role = "assistant";
  expect(message).toMatchObject({ role: "user", content: { text: "retained" } });
});

it.each([true, false])(
  "preserves own symbol data and descriptors (sharing=%s)",
  (shareImmutablePayloads) => {
    const prelude = Symbol.for("openclaw.sessionHistoryPrelude");
    const identity = Symbol.for("openclaw.steeringMessageIdentity");
    const cutoff = Symbol.for("openclaw.memory.sessionResetRecallCutoff");
    const context = Symbol.for("openclaw.steeringRuntimeContext");
    const message = { role: "user", content: "retained" };
    const messages: [typeof message] = [message];
    Object.defineProperty(message, prelude, { value: true, configurable: true });
    Object.defineProperty(message, identity, { value: "steering-id", configurable: true });
    Object.defineProperty(message, context, {
      value: messages,
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(messages, context, { value: message, writable: true });
    Object.defineProperty(message, cutoff, { value: { state: "valid", cutoffLine: 3 } });
    Object.defineProperty(message, "hidden", { value: "not copied" });

    const cloned = cloneTranscriptView(messages, { shareImmutablePayloads });
    expect(cloned).not.toBe(messages);
    expect(cloned[0]).not.toBe(message);
    for (const marker of [prelude, identity]) {
      expect(Object.getOwnPropertyDescriptor(cloned[0], marker)).toEqual(
        Object.getOwnPropertyDescriptor(message, marker),
      );
    }
    expect(Object.getOwnPropertyDescriptor(cloned[0], context)).toEqual({
      value: cloned,
      enumerable: true,
      configurable: true,
      writable: false,
    });
    expect(Object.getOwnPropertyDescriptor(cloned, context)).toEqual({
      value: cloned[0],
      enumerable: false,
      configurable: false,
      writable: true,
    });
    expect(Object.getOwnPropertyDescriptor(cloned[0], cutoff)).toEqual({
      value: { state: "valid", cutoffLine: 3 },
      enumerable: false,
      configurable: false,
      writable: false,
    });
    expect(Reflect.get(cloned[0], cutoff)).not.toBe(Reflect.get(message, cutoff));
    expect(Object.hasOwn(cloned[0], "hidden")).toBe(false);
    expect(JSON.stringify(cloned)).toBe(JSON.stringify(messages));
  },
);
