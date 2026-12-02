import { expect, it, vi } from "vitest";
import { runAgyTurn } from "./turn.js";

it("reports the service's account verification refusal without binding or sending a prompt", async () => {
  const writePrompt = vi.fn();
  const bindConversation = vi.fn();
  const close = vi.fn();
  await expect(
    runAgyTurn({
      requestedModel: "fixture",
      prompt: "Fixture prompt",
      signal: new AbortController().signal,
      assertCurrent() {},
      bindConversation,
      open: async () => ({
        async consumeStdout(consume) {
          await consume(
            Buffer.from(
              '{"event":"openclaw_service_exit","ok":false,"reason":"account-verification-required"}\n',
            ),
          );
        },
        writePrompt,
        requiresServiceExit: true,
        waitForSuccess: async () => true,
        cancel: vi.fn(),
        close,
      }),
    }),
  ).rejects.toThrow("signed in but not ready to run");
  expect(bindConversation).not.toHaveBeenCalled();
  expect(writePrompt).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledWith(true);
});

it.each([true, false])(
  "requires service-owner settlement after native success (%s)",
  async (settled) => {
    const id = "476a7938-d38e-4e0a-ab94-e1f858ecd93f";
    const send = vi.fn();
    const close = vi.fn();
    const binding = vi.fn();
    const model = "fixture";
    const result = runAgyTurn({
      requestedModel: model,
      expectedConversationId: id,
      prompt: "Fixture prompt",
      signal: new AbortController().signal,
      assertCurrent() {},
      bindConversation: binding,
      open: async () => ({
        async consumeStdout(consume) {
          const init = JSON.stringify({ event: "init", conversation_id: id, init: { model } });
          await consume(Buffer.from(init + "\n"));
          expect(binding).toHaveBeenCalledBefore(send);
          expect(send).toHaveBeenCalledOnce();
          const finalFrame = JSON.stringify({
            event: "result",
            result: { status: "SUCCESS", conversation_id: id, response: "Done" },
          });
          await consume(Buffer.from(finalFrame + "\n"));
          if (settled) {
            await consume(Buffer.from('{"event":"openclaw_service_exit","ok":true}\n'));
          }
        },
        writePrompt: async (message) => {
          send(message);
        },
        requiresServiceExit: true,
        waitForSuccess: async () => true,
        cancel: vi.fn(),
        close: async (force) => {
          close(force);
        },
      }),
    });
    if (settled) {
      await expect(result).resolves.toMatchObject({ text: "Done" });
    } else {
      await expect(result).rejects.toThrow("did not complete the native turn successfully");
    }
    expect(close).toHaveBeenCalledWith(!settled);
  },
);
