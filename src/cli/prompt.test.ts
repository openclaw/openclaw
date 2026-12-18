import readline from "node:readline/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isYes, setVerbose, setYes } from "../globals.js";
import { PromptInputClosedError, promptYesNo } from "./prompt.js";

const readlineState = vi.hoisted(() => {
  const question = vi.fn(async () => "");
  const close = vi.fn();
  const listeners = new Map<string, Set<() => void>>();
  const once = (event: string, listener: () => void) => {
    const current = listeners.get(event) ?? new Set<() => void>();
    current.add(listener);
    listeners.set(event, current);
  };
  const off = (event: string, listener: () => void) => {
    listeners.get(event)?.delete(listener);
  };
  const emit = (event: string) => {
    const current = [...(listeners.get(event) ?? [])];
    listeners.delete(event);
    for (const listener of current) {
      listener();
    }
  };
  const resetListeners = () => {
    listeners.clear();
  };
  const createInterface = vi.fn(() => ({ question, close, once, off }));
  return { question, close, createInterface, emit, resetListeners };
});

vi.mock("node:readline/promises", () => ({
  default: { createInterface: readlineState.createInterface },
}));

beforeEach(() => {
  setYes(false);
  setVerbose(false);
  readlineState.question.mockReset();
  readlineState.question.mockResolvedValue("");
  readlineState.close.mockClear();
  readlineState.createInterface.mockClear();
  readlineState.resetListeners();
});

describe("promptYesNo", () => {
  it("returns true when global --yes is set", async () => {
    setYes(true);
    setVerbose(false);
    const result = await promptYesNo("Continue?");
    expect(result).toBe(true);
    expect(isYes()).toBe(true);
  });

  it("asks the question and respects default", async () => {
    setYes(false);
    setVerbose(false);
    expect(readline.createInterface).toBe(readlineState.createInterface);
    readlineState.question.mockResolvedValueOnce("");
    const resultDefaultYes = await promptYesNo("Continue?", true);
    expect(resultDefaultYes).toBe(true);

    readlineState.question.mockResolvedValueOnce("n");
    const resultNo = await promptYesNo("Continue?", true);
    expect(resultNo).toBe(false);

    readlineState.question.mockResolvedValueOnce("y");
    const resultYes = await promptYesNo("Continue?", false);
    expect(resultYes).toBe(true);
  });

  it("passes the caller's abort signal to readline", async () => {
    const signal = new AbortController().signal;
    await promptYesNo("Continue?", true, signal);
    expect(readlineState.question).toHaveBeenCalledWith("Continue? [Y/n] ", { signal });
  });

  it("rejects when input closes before an answer is received", async () => {
    const answer = Promise.withResolvers<string>();
    readlineState.question.mockReturnValueOnce(answer.promise);

    const result = promptYesNo("Continue?", true);
    const rejected = expect(result).rejects.toThrow(PromptInputClosedError);
    readlineState.emit("close");
    answer.resolve("y");

    await rejected;
    expect(readlineState.close).toHaveBeenCalledTimes(1);
  });
});
