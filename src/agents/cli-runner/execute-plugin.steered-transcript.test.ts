import { expect, it, vi } from "vitest";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";

it.each([false, true])("handles corrections during CLI admission (hook=%s)", async (hook) => {
  let body = "Thursday";
  let submitted: string | undefined;
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent, options) => {
        body = "Friday";
        await withCurrent(() => {
          submitted = options?.promptContext?.prependContext;
        });
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
      beforeModelRequest: hook ? async (payload) => payload : undefined,
    },
  });
  const result = injection.queueMessage(
    "When?",
    {
      currentInboundContext: { text: body, consumeForSubmission: () => ({ text: body }) },
    },
    () => {},
    "run",
  );
  if (hook) {
    await expect(result).rejects.toMatchObject({ runtimeReason: "turn_not_steerable" });
    expect(submitted).toBeUndefined();
  } else {
    await result;
    expect(submitted).toContain("Friday");
  }
});

it("starts a new input's reply state once native owns the steered input", async () => {
  const order: string[] = [];
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent) => {
        await withCurrent(() => order.push("native-submit"));
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { cwd: process.cwd(), workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
    },
    onInputSubmitted: vi.fn(() => order.push("input-submitted")),
  });
  await injection.queueMessage("follow-up", undefined, () => {}, "run");
  expect(order).toEqual(["native-submit", "input-submitted"]);
});
