import { expect, it, vi } from "vitest";
import { bindMessageInjectionAdmission } from "../../auto-reply/reply/message-injection-authority.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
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
  const acknowledgements: ((read: string | Error) => void)[] = [];
  const availableReplies = ["note-1"];
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent, options) => {
        await withCurrent(() => {});
        options?.onInputWritten?.();
        return await new Promise((resolve, reject) => {
          acknowledgements.push((read) => {
            if (read instanceof Error) {
              reject(read);
              return;
            }
            if (read !== "fourth-id") {
              options?.onInputBoundary?.();
              options?.onInputStarted?.(undefined);
            }
            resolve({ cliSessionId: "native", externalId: read });
          });
        });
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { runId: "run", cwd: process.cwd(), workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
    },
    capturePreSteerReplies: () => [...availableReplies],
    beforePersistSteeredInput: async (replyIds) => {
      records.push(`flush:${(replyIds ?? []).join(",")}`);
      if (records.length === 1) {
        throw new Error("flush-boom");
      }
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
  availableReplies.push("note-2");
  acknowledgements[2]?.("third-id");
  availableReplies.push("note-3");
  await new Promise(setImmediate);
  acknowledgements[0]?.("first-id");
  await Promise.all([first, third]);

  const fourth = steer("fourth");
  await expect.poll(() => acknowledgements.length).toBe(4);
  acknowledgements[3]?.("fourth-id");
  await fourth;

  expect(records).toEqual([
    "flush:note-1,note-2,note-3",
    "first",
    "first-id",
    "flush:note-1,note-2",
    "third",
    "third-id",
    "fourth",
    "fourth-id",
  ]);
});
