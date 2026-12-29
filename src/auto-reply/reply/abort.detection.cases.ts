import { expect, it } from "vitest";
import { normalizeCommandBody } from "../commands-registry-normalize.js";
import { shouldSkipMessageByAbortCutoff } from "./abort-cutoff.js";
import { getAbortMemory, isAbortRequestText } from "./abort-primitives.js";

export function registerAbortDetectionCases(
  setTrackedAbortMemory: (key: string, value: boolean) => void,
) {
  it("isAbortRequestText aligns abort command semantics", () => {
    const started = performance.now();
    expect(isAbortRequestText("/stop")).toBe(true);
    expect(isAbortRequestText("/STOP")).toBe(true);
    expect(isAbortRequestText("/stop!!!")).toBe(true);
    expect(isAbortRequestText("stop")).toBe(false);
    expect(isAbortRequestText("STOP")).toBe(false);
    expect(isAbortRequestText("stop action")).toBe(false);
    expect(isAbortRequestText(`stop${"!".repeat(40_000)}`)).toBe(false);
    expect(isAbortRequestText("停下来")).toBe(false);
    expect(isAbortRequestText("暂停")).toBe(false);
    expect(isAbortRequestText("やめて")).toBe(false);
    expect(isAbortRequestText("остановись")).toBe(false);
    expect(isAbortRequestText("halt")).toBe(false);
    expect(isAbortRequestText("stopp")).toBe(false);
    expect(isAbortRequestText("pare")).toBe(false);
    expect(isAbortRequestText(" توقف ")).toBe(false);
    expect(isAbortRequestText("/stop@openclaw_bot", { botUsername: "openclaw_bot" })).toBe(true);
    expect(isAbortRequestText("/Stop@openclaw_bot", { botUsername: "openclaw_bot" })).toBe(true);
    expect(
      isAbortRequestText("/stop@unresolved_bot", {
        targetedCommandMode: "pre-identity",
      }),
    ).toBe(true);
    expect(
      isAbortRequestText("/stop@unresolved_bot!", {
        targetedCommandMode: "pre-identity",
      }),
    ).toBe(true);
    expect(
      isAbortRequestText("/queue@unresolved_bot", {
        targetedCommandMode: "pre-identity",
      }),
    ).toBe(false);
    expect(
      isAbortRequestText("/stop@some_other_bot", {
        botUsername: "openclaw_bot",
        targetedCommandMode: "pre-identity",
      }),
    ).toBe(false);

    expect(isAbortRequestText("/status")).toBe(false);
    expect(isAbortRequestText(`${"!".repeat(40_000)}a`)).toBe(false);
    expect(isAbortRequestText("please wait")).toBe(false);
    expect(isAbortRequestText("do not do that")).toBe(false);
    expect(isAbortRequestText("please do not do that")).toBe(false);
    expect(isAbortRequestText("/abort")).toBe(false);
    const multilineCases: Array<[string, Parameters<typeof isAbortRequestText>[1]]> = [
      ["/stop\nplease stop", undefined],
      ["/stop:\nplease stop", undefined],
      ["/stop !!!\nplease stop", undefined],
      ["/stop!!!\nplease stop", undefined],
      ["/stop please\nstop", undefined],
      ["/stop@openclaw_bot\nplease stop", { botUsername: "openclaw_bot" }],
      ["/stop@openclaw_bot:\nplease stop", { botUsername: "openclaw_bot" }],
      ["/stop\nplease stop", { preserveArguments: true }],
      ["/stop   \n!!!", { preserveArguments: true }],
    ];
    for (const [text, options] of multilineCases) {
      const canonical = /^\/stop\s*[.!?！？…,，。;；:：'"’”`)\]}]*$/u.test(
        normalizeCommandBody(text, options).toLowerCase(),
      );
      expect(isAbortRequestText(text, options), JSON.stringify({ text, options })).toBe(canonical);
    }
    expect(isAbortRequestText("/stop\nplease stop")).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("removes abort memory entry when flag is reset", () => {
    setTrackedAbortMemory("session-1", true);
    expect(getAbortMemory("session-1")).toBe(true);

    setTrackedAbortMemory("session-1", false);
    expect(getAbortMemory("session-1")).toBeUndefined();
  });

  it("caps abort memory tracking to a bounded max size", () => {
    for (let i = 0; i < 2105; i += 1) {
      setTrackedAbortMemory(`bounded-memory-session-${i}`, true);
    }
    expect(getAbortMemory("bounded-memory-session-0")).toBeUndefined();
    expect(getAbortMemory("bounded-memory-session-2104")).toBe(true);
  });

  it("treats numeric message IDs at or before cutoff as stale", () => {
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffMessageSid: "200",
        messageSid: "199",
      }),
    ).toBe(true);
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffMessageSid: "200",
        messageSid: "200",
      }),
    ).toBe(true);
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffMessageSid: "200",
        messageSid: "201",
      }),
    ).toBe(false);
  });

  it.each([
    { name: "newer than an oversized saved ID", sid: "201", at: 2001, stale: false },
    { name: "older than the stop", sid: "199", at: 1999, stale: true },
    { name: "higher ID in the same second", cutoff: "200", sid: "201", at: 2000, stale: false },
    { name: "lower ID in the same second", cutoff: "200", sid: "199", at: 2000, stale: true },
  ])("compares numeric message IDs and times: $name", ({ cutoff, sid, at, stale }) => {
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffMessageSid: cutoff ?? "9456712345678901234",
        cutoffTimestamp: 2000,
        messageSid: sid,
        timestamp: at,
      }),
    ).toBe(stale);
  });

  it("falls back to timestamp cutoff when message IDs are unavailable", () => {
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffTimestamp: 2000,
        timestamp: 1999,
      }),
    ).toBe(true);
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffTimestamp: 2000,
        timestamp: 2000,
      }),
    ).toBe(true);
    expect(
      shouldSkipMessageByAbortCutoff({
        cutoffTimestamp: 2000,
        timestamp: 2001,
      }),
    ).toBe(false);
  });
}
