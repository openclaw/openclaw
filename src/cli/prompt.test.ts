import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isYes, setVerbose, setYes } from "../globals.js";
import { PromptInputClosedError, promptYesNo } from "./prompt.js";

const question = vi.fn(async () => "");
const close = vi.fn();
let input: EventEmitter;

vi.mock("node:readline/promises", () => ({
  default: { createInterface: () => Object.assign(input, { question, close }) },
}));

beforeEach(() => {
  setYes(false);
  setVerbose(false);
  input = new EventEmitter();
  question.mockReset();
  close.mockClear();
});

describe("promptYesNo", () => {
  it("returns true when global --yes is set", async () => {
    setYes(true);
    const result = await promptYesNo("Continue?");
    expect(result).toBe(true);
    expect(isYes()).toBe(true);
  });

  it("asks the question and respects default", async () => {
    const resultDefaultYes = await promptYesNo("Continue?", true);
    expect(resultDefaultYes).toBe(true);

    question.mockResolvedValueOnce("n");
    const resultNo = await promptYesNo("Continue?", true);
    expect(resultNo).toBe(false);

    question.mockResolvedValueOnce("y");
    const resultYes = await promptYesNo("Continue?", false);
    expect(resultYes).toBe(true);
  });

  it("passes the caller's abort signal to readline", async () => {
    const signal = new AbortController().signal;
    await promptYesNo("Continue?", true, signal);
    expect(question).toHaveBeenCalledWith("Continue? [Y/n] ", { signal });
  });

  it("rejects when input closes before an answer is received", async () => {
    const answer = Promise.withResolvers<string>();
    question.mockReturnValueOnce(answer.promise);

    const result = promptYesNo("Continue?", true);
    const rejected = expect(result).rejects.toThrow(PromptInputClosedError);
    input.emit("close");
    answer.resolve("y");

    await rejected;
    expect(close).toHaveBeenCalledTimes(1);
  });
});
