import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { IngressAdoptionLostError } from "../../channels/message/ingress-drain-state.js";
import {
  bindIngressLifecycleToReplyOptions,
  createChannelIngressDrain,
} from "../../channels/message/ingress-drain.js";
import {
  createTestIngressQueue,
  type IngressDrainTestPayload,
  withTempState,
} from "../../channels/message/ingress-drain.test-helpers.js";
import type { ModelsAuthLoginFlowOptions } from "../../commands/models/auth.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import {
  blockReplyOpts,
  buildLoginParams,
  loginResult,
  runModelsAuthLoginFlowMock,
  setupLoginCommandTests,
} from "./commands-login.harness-test-support.js";

const { handleLoginCommand } = await import("./commands-login.js");

setupLoginCommandTests();

afterEach(() => {
  closeOpenClawStateDatabaseForTest();
});

it("adopts durable ingress before device sign-in waits so /login cancel runs on the same lane", async () => {
  await withTempState(async (stateDir) => {
    const queue = createTestIngressQueue(stateDir);
    const laneKey = "direct:owner";
    const loginWaiting = createDeferredCore();
    const cancelSettled = createDeferredCore<string | undefined>();
    const loginSettled = createDeferredCore<string | undefined>();
    const onDeadLetter = vi.fn();

    runModelsAuthLoginFlowMock.mockImplementationOnce(async (opts: ModelsAuthLoginFlowOptions) => {
      const signal = expectDefined(opts.signal, "expected login abort signal");
      await opts.prompter.note("Code: FAKE-6318", "Authorize");
      loginWaiting.resolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      signal.throwIfAborted();
      return loginResult();
    });

    const drain = createChannelIngressDrain<IngressDrainTestPayload>({
      queue,
      onDeadLetter,
      dispatchClaimedEvent: async (event, lifecycle) => {
        const result = await handleLoginCommand(
          buildLoginParams(event.payload.text, {
            ctx: { Provider: "irc", Surface: "irc", OriginatingChannel: "irc" },
            command: { channel: "irc", channelId: "irc" },
            opts: { ...blockReplyOpts(), ...bindIngressLifecycleToReplyOptions(lifecycle) },
          }),
          true,
        );
        if (event.id === "evt-cancel") {
          await lifecycle.onAdopted();
          cancelSettled.resolve(result?.reply?.text);
        } else {
          loginSettled.resolve(result?.reply?.text);
        }
      },
    });

    try {
      await queue.enqueue("evt-login", { text: "/login codex" }, { laneKey, receivedAt: 1 });
      expect(await drain.drainOnce()).toEqual({ started: 1 });
      await loginWaiting.promise;

      await queue.enqueue("evt-cancel", { text: "/login cancel" }, { laneKey, receivedAt: 2 });
      expect(await drain.drainOnce()).toEqual({ started: 1 });

      expect(await cancelSettled.promise).toBe("Provider login cancelled for this chat.");
      expect(await loginSettled.promise).toContain("did not complete");
      await drain.waitForIdle();
      expect(await queue.listPending()).toEqual([]);
      expect(await queue.listClaims()).toEqual([]);
      expect(onDeadLetter).not.toHaveBeenCalled();
    } finally {
      await handleLoginCommand(
        buildLoginParams("/login cancel", {
          ctx: { Provider: "irc", Surface: "irc", OriginatingChannel: "irc" },
          command: { channel: "irc", channelId: "irc" },
          opts: blockReplyOpts(),
        }),
        true,
      );
      await drain.waitForIdle();
      drain.dispose();
    }
  });
});

it.each(["aborted", "lost"] as const)(
  "propagates pre-adoption %s without starting login or leaking its reservation",
  async (mode) => {
    const abortController = new AbortController();
    const abortReason = new Error("claim superseded");
    if (mode === "aborted") {
      abortController.abort(abortReason);
    }
    const lostError = new IngressAdoptionLostError("guillotined");
    const onAdopted = vi.fn(async () => {
      if (mode === "lost") {
        throw lostError;
      }
    });
    const options = {
      ...blockReplyOpts(),
      turnAdoptionLifecycle: {
        admission: "exclusive" as const,
        abortSignal: abortController.signal,
        onAdopted,
        onDeferred: vi.fn(),
        onAbandoned: vi.fn(),
      },
    };

    await expect(
      handleLoginCommand(buildLoginParams("/login codex", { opts: options }), true),
    ).rejects.toThrow(mode === "aborted" ? abortReason : lostError);
    expect(runModelsAuthLoginFlowMock).not.toHaveBeenCalled();

    runModelsAuthLoginFlowMock.mockResolvedValueOnce(loginResult());
    const recovered = await handleLoginCommand(
      buildLoginParams("/login codex", { opts: blockReplyOpts() }),
      true,
    );
    expect(recovered?.reply?.text).toContain("OpenAI login complete");
  },
);
