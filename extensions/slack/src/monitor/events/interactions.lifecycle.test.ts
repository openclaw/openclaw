import type { PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { describe, expect, it } from "vitest";
import { resolveSlackGroupToolPolicy } from "../../group-policy.js";
import {
  getSlackInteractionMocks,
  setupInteractions,
  type DispatchPluginInteractiveHandlerResult,
} from "./interactions.test-runtime.js";
import { actionBody, button, plainText, singleButtonBlocks } from "./interactions.test-support.js";

const {
  ack,
  captureSessionEventTargetMock,
  dispatchPluginInteractiveHandlerMock,
  enqueueSessionEventMock,
  respond,
} = getSlackInteractionMocks();

type SessionEvent = ReturnType<PluginRuntime["system"]["enqueueSessionEvent"]>;
const interaction = () => ({
  ack,
  body: actionBody({ text: "Choose", blocks: singleButtonBlocks("choice", "pick") }),
  action: button("pick", "choice", "yes", "Yes"),
});

function pauseDispatch() {
  const started = createDeferred<void>();
  const dispatch = createDeferred<DispatchPluginInteractiveHandlerResult>();
  dispatchPluginInteractiveHandlerMock.mockImplementationOnce(() => {
    started.resolve();
    return dispatch.promise;
  });
  return { started, dispatch };
}

describe("Slack interaction lifecycle", () => {
  it.each(["accepted", "refused", "duplicate"] as const)(
    "keeps the captured destination through plugin dispatch and confirms only when %s",
    async (admission) => {
      const { started, dispatch } = pauseDispatch();
      const accepted = createDeferred<Awaited<SessionEvent["accepted"]>>();
      const settled = createDeferred<Awaited<SessionEvent["settled"]>>();
      const enqueued = createDeferred<void>();
      enqueueSessionEventMock.mockImplementationOnce(() => {
        enqueued.resolve();
        if (admission === "duplicate") {
          throw new Error(
            "Session event was not enqueued: an identical occurrence is already pending",
          );
        }
        return {
          id: "interaction",
          cancel: () => false,
          accepted: accepted.promise,
          settled: settled.promise,
        };
      });
      const { app, getHandler, resolveSessionKey, runtimeLog } = setupInteractions();
      const handling = getHandler()({ ...interaction(), respond });
      await started.promise;
      const expectedTarget = await captureSessionEventTargetMock.mock.results[0]?.value;
      expect(captureSessionEventTargetMock).toHaveBeenCalledOnce();
      resolveSessionKey.mockResolvedValue({ agentId: "other", sessionKey: "session:replacement" });
      dispatch.resolve({ matched: false, handled: false, duplicate: false });
      await enqueued.promise;
      const options = enqueueSessionEventMock.mock.calls[0]?.[1];
      expect(options).toMatchObject({
        agentId: "ops",
        sessionKey: "agent:ops:slack:channel:C1",
      });
      expect(options?.expectedTarget).toBe(expectedTarget);
      expect(app.client.chat.update).not.toHaveBeenCalled();
      accepted.resolve(
        admission === "accepted" ? { ok: true } : { ok: false, error: "session replaced" },
      );
      await handling;
      expect(app.client.chat.update).toHaveBeenCalledTimes(admission === "accepted" ? 1 : 0);
      settled.resolve({
        status: "failed",
        executionStarted: false,
        delivered: false,
        error: "session replaced",
      });
      await settled.promise;
      await Promise.resolve();
      expect(runtimeLog).toHaveBeenCalledWith(
        expect.stringContaining(
          admission === "accepted" ? "follow-up failed" : "follow-up refused",
        ),
      );
    },
  );

  it("rechecks channel access for the original actor when a queued interaction starts", async () => {
    let allowed = true;
    const { getHandler } = setupInteractions({ isChannelAllowed: () => allowed });
    await getHandler()(interaction());
    const source = captureSessionEventTargetMock.mock.calls[0]?.[2];
    expect(source?.context).toMatchObject({ SenderId: "U123", From: "slack:channel:C1" });
    expect(
      resolveSlackGroupToolPolicy({
        cfg: {
          channels: {
            slack: {
              channels: {
                C1: { toolsBySender: { "id:U123": { deny: ["edit"] } } },
              },
            },
          },
        },
        accountId: source?.context.AccountId,
        groupId: source?.context.To.replace(/^channel:/, ""),
        senderId: source?.context.SenderId,
      }),
    ).toEqual({ deny: ["edit"] });
    await expect(source?.reauthorize()).resolves.toBe(true);
    allowed = false;
    await expect(source?.reauthorize()).resolves.toBe(false);
  });

  it("drops an interaction when its policy retires during plugin dispatch", async () => {
    const { started, dispatch } = pauseDispatch();
    const { ctx, app, getHandler } = setupInteractions();
    const handling = getHandler()(interaction());
    await started.promise;
    Object.assign(ctx, { isRuntimePolicyCurrent: () => false });
    dispatch.resolve({ matched: false, handled: false, duplicate: false });
    await handling;
    expect(enqueueSessionEventMock).not.toHaveBeenCalled();
    expect(app.client.chat.update).not.toHaveBeenCalled();
  });

  it("hands an agent button to the message owner as the tapper's message", async () => {
    const { getHandler, handleSlackMessage } = setupInteractions();
    await getHandler()({
      ack,
      body: actionBody({ text: "Choose", blocks: [] }),
      action: {
        type: "button",
        action_id: "openclaw:callback_button:1:1",
        action_ts: "1700000000.000100",
        value: "::/pick a",
        text: plainText("Choose"),
      },
    });
    expect(handleSlackMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        channel: "C1",
        user: "U123",
        text: "callback_data: /pick a",
        ts: "1700000000.000100",
      }),
      expect.objectContaining({ source: "block_action", wasMentioned: true, awaitDispatch: true }),
    );
    expect(dispatchPluginInteractiveHandlerMock.mock.calls[0]?.[0].data).toBe("::/pick a");
    expect(enqueueSessionEventMock).not.toHaveBeenCalled();
  });

  it("lets a plugin that owns the namespace handle a marked button first", async () => {
    dispatchPluginInteractiveHandlerMock.mockResolvedValueOnce({
      matched: true,
      handled: true,
      duplicate: false,
    });
    const { getHandler, handleSlackMessage } = setupInteractions();
    await getHandler()({
      ack,
      body: actionBody({ text: "Deploy", blocks: [] }),
      action: {
        type: "button",
        action_id: "openclaw:callback_button:1:1",
        value: "::deploy:prod",
        text: plainText("Deploy"),
      },
    });
    expect(handleSlackMessage).not.toHaveBeenCalled();
  });
});
