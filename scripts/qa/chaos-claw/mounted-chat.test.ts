import { describe, expect, it } from "vitest";
import {
  ackFields,
  inputView,
  queuePresentation,
  rawReply,
  renderedAnswer,
  terminalFields,
} from "./mounted-chat.ts";

describe("mounted-chat evidence projections", () => {
  const req = {
    turn: "F" as const,
    sessionKey: "route",
    key: "K",
    rpc: "rpc",
    sessionId: "s",
    input: "input-digest",
  };

  it("records a queue failure without claiming the tool did not run", () => {
    expect(queuePresentation({ state: "failed", copy: "Not sent", retry: true })).toBe(
      "queue-error",
    );
  });
  it("does not replace the visible Sending label with the expected failure label", () => {
    expect(queuePresentation({ state: "failed", copy: "Sending…", retry: false })).toBe(
      "copy-conflict",
    );
  });
  it("does not attribute a badge on another input or another mount route", () => {
    const row = {
      turn: "F" as const,
      role: "input",
      entry: "K:user",
      digest: "input-digest",
      streaming: false,
      badge: { state: "failed", copy: "Not sent", retry: true },
    };
    expect(inputView({ key: "route", rows: [row] }, req, "s")?.state).toBe("error");
    expect(inputView({ key: "route", rows: [{ ...row, entry: null }] }, req, "s")).toBeUndefined();
    expect(inputView({ key: "other", rows: [row] }, req, "s")).toBeUndefined();
  });
  it.each([{}, { status: "new-value" }, { status: "started" }])(
    "does not fill missing ACK fields",
    (p) => {
      const reply = rawReply(true, p);
      expect(ackFields(req, reply, "s")).toBeUndefined();
    },
  );
  it("does not apply the UI's fallback when a response has a run but no recognized status", () => {
    const reply = rawReply(true, { runId: "K", status: "something-else" });
    expect(reply.otherStatusHash).toBeDefined();
    expect(ackFields(req, reply, "s")).toBeUndefined();
    expect(ackFields(req, rawReply(true, { runId: "K", status: "started" }), "s")).toEqual({
      session: "s",
      run: "K",
      rpc: "rpc",
      requestKey: "K",
      rawStatus: "started",
    });
  });
  const final = {
    session: "s",
    sessionKey: "route",
    turn: "R" as const,
    run: "r",
    seq: 3,
    state: "final",
    entry: "e",
    answer: "expected",
    yielded: false,
  };
  const row = {
    role: "answer",
    turn: "R" as const,
    entry: "e",
    digest: "observed",
    streaming: false,
    badge: null,
  };
  it("retains the rendered answer independently of what the wire promised", () => {
    const snapshot = { key: "route", rows: [row] };
    expect(renderedAnswer(snapshot, final)?.answer).toBe("observed");
    expect(renderedAnswer({ ...snapshot, rows: [{ ...row, streaming: true }] }, final)?.state).toBe(
      "preview",
    );
    expect(renderedAnswer(snapshot, { ...final, entry: null })).toBeUndefined();
    expect(renderedAnswer({ ...snapshot, key: "other" }, final)).toBeUndefined();
  });
  it("does not certify a yielded final, missing answer, or durable cancellation", () => {
    expect(terminalFields({ ...final, yielded: true })).toBeUndefined();
    expect(terminalFields({ ...final, answer: null })).toBeUndefined();
    expect(terminalFields({ ...final, state: "aborted" })).toEqual({
      run: "r",
      session: "s",
      state: "aborted",
    });
  });
});
