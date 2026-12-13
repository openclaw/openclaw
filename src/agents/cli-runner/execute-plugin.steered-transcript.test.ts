import { expect, it, vi } from "vitest";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";

it.each(["live", "hook", "copy", "changed hook", "changed copy"])(
  "handles CLI admission: %s",
  async (mode) => {
    const hook = mode.endsWith("hook");
    const copy = mode.endsWith("copy");
    let reviewed: string | undefined;
    let body = "Thursday";
    let submitted: string | undefined;
    const injection = createSteeredCliMessageInjection({
      getInjection: () => ({
        isAvailable: () => true,
        queueMessage: async (_text, withCurrent, options) => {
          const input = copy ? { ...options } : options;
          if (mode === "live" || mode.startsWith("changed")) {
            body = "Friday";
          }
          await withCurrent(() => {
            submitted = input?.promptContext?.prependContext;
          });
        },
      }),
      signal: new AbortController().signal,
      context: {
        params: { workspaceDir: process.cwd() },
        backendResolved: { id: "claude-cli" },
        beforeModelRequest: hook
          ? async (payload) => {
              reviewed = payload.prependContext;
              return { ...payload, prependContext: "approved" };
            }
          : undefined,
      },
    });
    const result = injection.queueMessage(
      "When?",
      {
        currentInboundContext: { text: "Wednesday", consumeForSubmission: () => ({ text: body }) },
      },
      () => {},
      "run",
    );
    if (mode.startsWith("changed")) {
      await expect(result).rejects.toMatchObject({ runtimeReason: "turn_not_steerable" });
      expect(submitted).toBeUndefined();
    } else {
      await result;
      expect(submitted).toContain(hook ? "approved" : copy ? "Thursday" : "Friday");
    }
    if (hook) {
      expect(reviewed).toContain("Thursday");
    }
  },
);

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
