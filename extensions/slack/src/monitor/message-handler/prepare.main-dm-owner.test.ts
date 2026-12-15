import { assert, expect, it, vi } from "vitest";
import { prepareSlackMessage } from "./prepare.js";
import { createInboundSlackTestContext, createSlackTestAccount } from "./prepare.test-helpers.js";
const readStoreAllowFromMock = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/channel-ingress-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/channel-ingress-runtime")>();
  readStoreAllowFromMock.mockImplementation(actual.readChannelIngressStoreAllowFromForDmPolicy);
  return {
    ...actual,
    readChannelIngressStoreAllowFromForDmPolicy: (
      ...args: Parameters<typeof actual.readChannelIngressStoreAllowFromForDmPolicy>
    ) => readStoreAllowFromMock(...args),
  };
});

it("keeps the main DM route pinned to the configured owner when a paired user writes", async () => {
  const ctx = createInboundSlackTestContext({ cfg: { channels: { slack: { enabled: true } } } });
  ctx.resolveUserName = async () => ({ name: "Alice" });
  ctx.allowFrom = ["U1OWNER"];
  ctx.dmPolicy = "pairing";
  readStoreAllowFromMock.mockResolvedValueOnce(["U2PAIRED"]);

  const prepared = await prepareSlackMessage({
    ctx,
    account: createSlackTestAccount(),
    message: {
      type: "message",
      channel_type: "im",
      ts: "1.000",
      channel: "D2",
      user: "U2PAIRED",
      text: "hi",
    },
    opts: { source: "message" },
  });

  assert(prepared, "pairing-approved sender is admitted");
  expect(prepared.turn.record.updateLastRoute).toMatchObject({
    sessionKey: prepared.route.mainSessionKey,
    mainDmOwnerPin: { ownerRecipient: "u1owner", senderRecipient: "u2paired" },
  });
});
