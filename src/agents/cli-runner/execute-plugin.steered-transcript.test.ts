import { expect, it, vi } from "vitest";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";

it("runs the hook with admitted steering context before starting reply state", async () => {
  const order: string[] = [];
  let date = "Thursday";
  const consumeForSubmission = vi.fn(() => ({ text: date }));
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent, options) => {
        await withCurrent(() => {
          expect(options?.promptContext?.prependContext).toContain("Friday");
          expect(options?.promptContext?.appendContext).toBe("hook edit");
          order.push("native-submit");
        });
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { cwd: process.cwd(), workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
      beforeModelRequest: async (request) => {
        order.push("hook");
        return { ...request, appendContext: "hook edit" };
      },
    },
    onInputSubmitted: vi.fn(() => order.push("input-submitted")),
  });
  await injection.queueMessageAsync!(
    "follow-up",
    { currentInboundContext: { text: date, consumeForSubmission } },
    {
      assertCurrent() {},
      compatAssertCurrent() {},
      async prepareCurrent() {
        date = "Friday";
      },
    },
    "source-bound",
  );
  expect(consumeForSubmission).toHaveBeenCalledOnce();
  expect(order).toEqual(["hook", "native-submit", "input-submitted"]);
});
