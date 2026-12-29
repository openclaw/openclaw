import { describe, expect, it } from "vitest";
import { projectProviderError } from "../../packages/ai/src/utils/provider-error.js";
import { captureApiRejection } from "../shared/assistant-error-format.js";
import { snapshotAssistantMessage } from "./embedded-agent-subscribe.assistant-snapshot.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";

describe("assistant snapshot ownership", () => {
  it("preserves the selected failure across a spread and clone, outside transcript JSON", () => {
    const message = "Proxy failed";
    const error = {
      message,
      attempts: [
        { status: 400, details: { message: "x".repeat(700) } },
        { status: 503, details: { message: "Retry later" } },
      ],
    };
    const projection = projectProviderError({ status: 400, message, error });
    const source = { ...makeAssistantMessageFixture(), ...projection };
    const { snapshot } = snapshotAssistantMessage(source);
    expect(captureApiRejection(snapshot.errorMessage, snapshot).rejection).toEqual({
      message: "Retry later",
      upstreamStatus: 503,
    });
    expect(JSON.stringify(snapshot)).toBe(JSON.stringify(source));
    expect(JSON.stringify(snapshot)).not.toContain("Retry later");
  });
  it("preserves native getter, subtype, alias and clone-failure behavior", () => {
    const source = makeAssistantMessageFixture({ content: [{ type: "text", text: "original" }] });
    let reads = 0;
    Object.defineProperty(source.content[0], "text", {
      enumerable: true,
      get: () => `read-${++reads}`,
    });
    const shared = { date: new Date(0), bytes: new Uint8Array([1, 2]) };
    Object.assign(source, { native: { first: shared, second: shared } });
    const expected = structuredClone(source);
    expect(reads).toBe(1);
    reads = 0;
    const { snapshot } = snapshotAssistantMessage(source);
    expect(reads).toBe(1);
    expect(snapshot).toEqual(expected);
    const unsupported = Object.assign(source, { callback: () => {} });
    expect(() => snapshotAssistantMessage(unsupported)).toThrow();
  });

  it("shares only exact-event captured values despite source or caller mutations", () => {
    const source = makeAssistantMessageFixture({
      content: [{ type: "thinking", thinking: "captured" }],
    });
    const first = snapshotAssistantMessage(source);
    first.snapshot.content[0] = { type: "thinking", thinking: "caller changed" };
    expect(snapshotAssistantMessage(source, first.reasoning).snapshot.content).toEqual([
      { type: "thinking", thinking: "captured" },
    ]);
    source.content[0] = { type: "thinking", thinking: "source changed" };
    expect(snapshotAssistantMessage(source, first.reasoning).snapshot.content).toEqual([
      { type: "thinking", thinking: "source changed" },
    ]);
    const other = makeAssistantMessageFixture({
      content: [{ type: "text", text: "other event" }],
    });
    expect(snapshotAssistantMessage(other, first.reasoning).snapshot.content).toEqual(
      other.content,
    );
  });
});
