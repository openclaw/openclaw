import { expect, it } from "vitest";
import type { PluginHookBeforeDispatchContext } from "../../plugins/types.js";
import type { MsgContext } from "../templating.js";
import {
  createHookHarness,
  registerCurrentAdapter,
} from "./dispatch-from-config.route-change.test-support.js";
import { buildChannelSourceTurnId, setChannelSourceTurnId } from "./source-turn-id.js";

const turnIdFor = (messageId: string) =>
  buildChannelSourceTurnId({
    provider: "examplechat",
    accountId: "default",
    conversationId: "examplechat:7001",
    messageId,
  });

async function createRunSourceHarness(label: string) {
  const seen: PluginHookBeforeDispatchContext[] = [];
  const harness = await createHookHarness({
    label,
    messageId: "814",
    beforeDispatch: async (_event, context) => {
      seen.push(context);
      return { handled: true };
    },
  });
  registerCurrentAdapter(() => null);
  const dispatch = async (
    messageId: string,
    preset?: string,
    provider = "examplechat",
    batch: Pick<MsgContext, "MessageSids" | "MessageIsBatch"> = {},
  ) => {
    const ctx = await harness.buildContext();
    Object.assign(ctx, {
      MessageSid: messageId,
      MessageSidFull: messageId,
      ...batch,
    });
    Object.assign(ctx, { Provider: provider, Surface: provider });
    if (preset) {
      setChannelSourceTurnId(ctx, preset);
    }
    const before = seen.length;
    await harness.invoke(ctx);
    expect(seen).toHaveLength(before + 1);
    return seen.at(-1)!;
  };
  return { dispatch };
}

const CHANNEL_TURN = /^channel-user:v1:[a-f0-9]{64}$/;

it("shows before_dispatch the source turn id minted at channel ingress", async () => {
  const { dispatch } = await createRunSourceHarness("hook-run-source-dispatch");
  const minted = await dispatch("814");
  expect(minted.messageId).toBe("814");
  expect(minted.sourceTurnId).toMatch(CHANNEL_TURN);

  const preset = await dispatch("824", turnIdFor("824"));
  expect(preset.messageId).toBe("824");
  expect(preset.sourceTurnId).toBeUndefined();
});

it("gives each inbound message its own source turn id", async () => {
  const { dispatch } = await createRunSourceHarness("hook-run-source-distinct");
  const first = await dispatch("816");
  const second = await dispatch("817");

  expect(first.messageId).toBe("816");
  expect(first.sourceTurnId).toMatch(CHANNEL_TURN);
  expect(second.sourceTurnId).toMatch(CHANNEL_TURN);
  expect(first.sourceTurnId).not.toBe(second.sourceTurnId);
});

it("never shows before_dispatch a source turn id for the internal (Gateway) channel", async () => {
  const { dispatch } = await createRunSourceHarness("hook-run-source-internal");
  const internal = await dispatch("834", undefined, "webchat");
  expect(internal.messageId).toBe("834");
  expect(internal.sourceTurnId).toBeUndefined();
  const channel = await dispatch("835");
  expect(channel.sourceTurnId).toMatch(CHANNEL_TURN);
});

it("omits the envelope source id when the adapter combines messages before dispatch", async () => {
  const { dispatch } = await createRunSourceHarness("hook-run-source-batch");
  const single = await dispatch("841", undefined, "slack", { MessageSids: ["841"] });
  expect(single.sourceTurnId).toMatch(CHANNEL_TURN);
  const batch = await dispatch("843", undefined, "slack", { MessageSids: ["842", "843"] });
  expect(batch.messageId).toBe("843");
  expect(batch.sourceTurnId).toBeUndefined();
  const combined = await dispatch("845", undefined, "telegram", { MessageIsBatch: true });
  expect(combined.messageId).toBe("845");
  expect(combined.sourceTurnId).toBeUndefined();
});
