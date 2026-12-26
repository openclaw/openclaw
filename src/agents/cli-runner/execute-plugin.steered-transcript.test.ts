import { expect, it, vi } from "vitest";
import { bindMessageInjectionAdmission } from "../../auto-reply/reply/message-injection-authority.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";

it.each([true, false])("keeps private steering context on admission (hook=%s)", async (hook) => {
  const order: string[] = [];
  let date = hook ? "Thursday" : "Friday";
  const consumeForSubmission = vi.fn(() => ({ text: date }));
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent, options) => {
        const context = options?.promptContext;
        await withCurrent(() => {
          expect(context?.prependContext).toContain("Friday");
          expect(context?.appendContext).toBe(hook ? "hook edit" : undefined);
          expect(options?.promptContext).toBe(context);
          order.push("native-submit");
        });
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { runId: "run", cwd: process.cwd(), workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
      beforeModelRequest: hook
        ? async (request) => {
            order.push("hook");
            return { ...request, appendContext: "hook edit" };
          }
        : undefined,
    },
    onInputSubmitted: vi.fn(() => order.push("input-submitted")),
  });
  const prepareCurrent = async () => {
    date = "Friday";
  };
  bindMessageInjectionAdmission(prepareCurrent, async (submit) => {
    order.push("admission");
    await prepareCurrent();
    return submit();
  });
  await injection.queueMessageAsync!(
    "follow-up",
    { currentInboundContext: { text: "Thursday", consumeForSubmission } },
    { assertCurrent() {}, compatAssertCurrent() {}, prepareCurrent },
    "source-bound",
  );
  expect(consumeForSubmission).toHaveBeenCalledOnce();
  expect(order).toEqual([
    ...(hook ? ["hook"] : []),
    "admission",
    "native-submit",
    "input-submitted",
  ]);
});

it("records messages read together in the order they were sent, even when one between them is dropped", async () => {
  const acknowledgements: ((externalId: string | Error) => void)[] = [];
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent, options) => {
        await withCurrent(() => {});
        options?.onInputWritten?.();
        return await new Promise((resolve, reject) => {
          acknowledgements.push((read) =>
            read instanceof Error
              ? reject(read)
              : resolve({ cliSessionId: "native", externalId: read }),
          );
        });
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { runId: "run", cwd: process.cwd(), workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
    },
  });
  const submitted: string[] = [];
  const records: string[] = [];
  const steer = (text: string) => {
    let persisted = false;
    return injection.queueMessage(
      text,
      {
        isInboundUserMessage: text === "second",
        onInputSubmitted: () => submitted.push(text),
        userTurnTranscriptRecorder: {
          resolveMessage: async () => ({ role: "user", content: text }),
          hasPersisted: () => persisted,
          isBlocked: () => false,
          persistApproved: async () => {
            persisted = true;
            records.push(text);
            return {};
          },
        } as unknown as UserTurnTranscriptRecorder,
        onNativeInputCommitted: ({ externalId }) => records.push(externalId),
      },
      () => {},
      "run",
    );
  };
  const first = steer("first");
  await expect.poll(() => acknowledgements.length).toBe(1);
  const second = steer("second");
  await expect.poll(() => acknowledgements.length).toBe(2);
  const third = steer("third");
  await expect.poll(() => acknowledgements.length).toBe(3);
  expect(submitted).toEqual(["first", "second", "third"]);

  acknowledgements[1]?.(new Error("discarded"));
  await expect(second).rejects.toThrow("discarded");
  acknowledgements[2]?.("third-id");
  await new Promise(setImmediate);
  acknowledgements[0]?.("first-id");
  await Promise.all([first, third]);

  expect(records).toEqual(["first", "first-id", "third", "third-id"]);
});

it("accepts an input while the transcript of an earlier one is still being written", async () => {
  const written = createDeferredCore();
  const injection = createSteeredCliMessageInjection({
    signal: new AbortController().signal,
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, admitInput) => {
        await admitInput(() => {});
      },
    }),
    context: {
      params: { runId: "run", workspaceDir: "/tmp" },
      backendResolved: { id: "claude-cli" },
    },
  });
  const accepted: string[] = [];
  const records: string[] = [];
  const steer = (text: string, persisted?: Promise<void>) =>
    injection.queueMessage(
      text,
      {
        onQueueAccepted: () => accepted.push(text),
        userTurnTranscriptRecorder: {
          resolveMessage: async () => ({ role: "user", content: text }),
          hasPersisted: () => false,
          isBlocked: () => false,
          persistApproved: async () => {
            await persisted;
            records.push(text);
            return {};
          },
        } as unknown as UserTurnTranscriptRecorder,
      },
      () => {},
      "run",
    );
  const first = steer("first", written.promise);
  await expect.poll(() => accepted).toEqual(["first"]);
  const second = steer("second");
  await expect.poll(() => accepted).toEqual(["first", "second"]);
  expect(records).toEqual([]);

  written.resolve();
  await Promise.all([first, second]);
  expect(records).toEqual(["first", "second"]);
});
