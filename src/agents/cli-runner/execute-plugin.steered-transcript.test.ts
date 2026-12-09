import { expect, it, vi } from "vitest";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";

it.each([false, true])(
  "starts a new input's reply state once native owns the steered input (resolver: %s)",
  async (lateContext) => {
    const order: string[] = [];
    const contexts: Array<string | undefined> = [];
    const injection = createSteeredCliMessageInjection({
      getInjection: () => ({
        isAvailable: () => true,
        queueMessage: async (_text, withCurrent, options) => {
          contexts.push(options?.promptContext?.prependContext);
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
    await injection.queueMessage(
      "follow-up",
      {
        currentInboundContext: {
          text: lateContext ? "The delivery is Thursday." : "The delivery is Friday.",
          ...(lateContext ? { resolveForRead: () => ({ text: "The delivery is Friday." }) } : {}),
        },
      },
      () => {},
      "run",
    );
    expect(order).toEqual(["native-submit", "input-submitted"]);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toContain("The delivery is Friday.");
    expect(contexts[0]).not.toContain("Thursday");
  },
);
