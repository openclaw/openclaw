import { afterEach, vi } from "vitest";
import type * as TranscriptLease from "../config/sessions/transcript-lease.js";
import type * as ChatAbortLifecycle from "./chat-abort-lifecycle-internal.js";
import type * as ChatInject from "./server-methods/chat-inject.js";
import { SessionMutationFactsUnavailableError } from "./session-sharing-incognito.js";
import type * as SessionSharingPreparation from "./session-sharing-preparation.js";

const failingReads = vi.hoisted(() => ({ left: 0 }));

const { noticeGate, gated, settles } = vi.hoisted(() => {
  const gate: {
    at: "wait" | "inject" | undefined;
    hold: Promise<void> | undefined;
    reached: boolean;
    settled: boolean;
  } = {
    at: undefined,
    hold: undefined,
    reached: false,
    settled: false,
  };
  return {
    noticeGate: gate,
    gated: async <T>(step: "wait" | "inject", run: () => Promise<T>) => {
      if (gate.at === step) {
        gate.at = undefined;
        gate.reached = true;
        await gate.hold;
      }
      return await run();
    },
    settles: async <T>(run: () => Promise<T>) => {
      try {
        return await run();
      } finally {
        gate.settled = gate.reached;
      }
    },
  };
});

vi.mock("./chat-abort-lifecycle-internal.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ChatAbortLifecycle>();
  return {
    ...actual,
    waitForChatAbortAcknowledgment: async <T>(settlement: Promise<T>) =>
      await gated("wait", () => actual.waitForChatAbortAcknowledgment(settlement)),
  };
});

vi.mock("./session-sharing-preparation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SessionSharingPreparation>();
  return {
    ...actual,
    prepareSessionMutationFacts: async (
      ...args: Parameters<typeof actual.prepareSessionMutationFacts>
    ) => {
      if (args[0].followLifecycle && failingReads.left > 0) {
        failingReads.left -= 1;
        throw new SessionMutationFactsUnavailableError();
      }
      return await actual.prepareSessionMutationFacts(...args);
    },
  };
});

vi.mock("./server-methods/chat-inject.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ChatInject>();
  return {
    ...actual,
    injectGatewayAssistantMessage: async (
      ...args: Parameters<typeof actual.injectGatewayAssistantMessage>
    ) =>
      args[1].literal
        ? await settles(() => gated("inject", () => actual.injectGatewayAssistantMessage(...args)))
        : await actual.injectGatewayAssistantMessage(...args),
  };
});

vi.mock("../config/sessions/transcript-lease.js", async (importOriginal) => {
  const actual = await importOriginal<typeof TranscriptLease>();
  return {
    ...actual,
    acquireTranscriptLease: async (...args: Parameters<typeof actual.acquireTranscriptLease>) => {
      try {
        return await actual.acquireTranscriptLease(...args);
      } catch (error) {
        if (args[2]?.exact === "lifecycle") {
          noticeGate.settled = noticeGate.reached;
        }
        throw error;
      }
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(noticeGate, { at: undefined, hold: undefined, reached: false, settled: false });
});

export { failingReads, noticeGate };
