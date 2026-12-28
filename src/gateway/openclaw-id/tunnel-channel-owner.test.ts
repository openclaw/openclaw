import { expect, it, vi } from "vitest";
import { createTunnelChannelOwner } from "./tunnel-channel-owner.js";
import {
  isOpenClawIdTunnelPrincipalCurrent,
  recordOpenClawIdTunnelActivity,
  setOpenClawIdTunnelActivityRecorder,
} from "./tunnel-principal.js";
const clientKey = `iroh:${"ab".repeat(32)}` as const;
const hello = () => ({
  type: "channel-hello" as const,
  id: 1,
  clientKey,
  serverKey: `iroh:${"cd".repeat(32)}` as const,
  channelBinding: new Uint8Array(32).fill(2),
  hello: new Uint8Array(32),
});
const response = { type: "channel-response" as const, id: 1, response: new Uint8Array(4691) };
const grant = {
  v: 2,
  clawId: "studio",
  generation: "g1",
  bindingDigest: "digest",
  accountId: "alice",
  role: "owner",
  grantId: "o1",
  scopeDigest: "scope",
} as const;
it("publishes the verified grant only for its live channel and discards it on loss", async () => {
  let active = true;
  const send = vi.fn();
  const channels = createTunnelChannelOwner(
    async () => ({
      challenge: new Uint8Array(4659),
      finish: async () => ({ grant, receipt: new Uint8Array(4627), isCurrent: () => active }),
    }),
    send,
  );
  const start = hello();
  await channels.receive(start);
  expect(start.channelBinding.every((b) => !b)).toBe(true);
  expect(channels.resolve(1, clientKey)).toBeUndefined();
  await channels.receive(response);
  expect(channels.resolve(1, clientKey)).toEqual({
    kind: "owner",
    peerKey: clientKey,
    authority: { v: 2, clawId: "studio", generation: "g1", grantId: "o1" },
  });
  const admitted = channels.resolve(1, clientKey);
  expect(channels.resolve(1, clientKey)).toBe(admitted);
  expect(isOpenClawIdTunnelPrincipalCurrent(admitted!)).toBe(true);
  expect(isOpenClawIdTunnelPrincipalCurrent(structuredClone(admitted!))).toBe(false);
  expect(channels.resolve(2, clientKey)).toBeUndefined();
  expect(channels.resolve(1, start.serverKey)).toBeUndefined();
  const record = vi.fn();
  setOpenClawIdTunnelActivityRecorder(record);
  try {
    recordOpenClawIdTunnelActivity(admitted!, "iPhone");
    recordOpenClawIdTunnelActivity(structuredClone(admitted!));
    active = false;
    recordOpenClawIdTunnelActivity(admitted!);
    expect(record).toHaveBeenCalledExactlyOnceWith(clientKey, "iPhone");
  } finally {
    setOpenClawIdTunnelActivityRecorder(undefined);
  }
  expect(isOpenClawIdTunnelPrincipalCurrent(admitted!)).toBe(false);
  expect(channels.resolve(1, clientKey)).toBeUndefined();
  active = true;
  expect(channels.resolve(1, clientKey)).toBeUndefined();
  await channels.receive(hello());
  await channels.receive(response);
  expect(channels.resolve(1, clientKey)).toEqual(admitted);
  expect(channels.resolve(1, clientKey)).not.toBe(admitted);
  expect(isOpenClawIdTunnelPrincipalCurrent(admitted!)).toBe(false);
});
it.each(["cancel", "exit"])("drops a pending receipt on %s", async (mode) => {
  const send = vi.fn();
  const channels = createTunnelChannelOwner(
    async () => ({
      challenge: new Uint8Array(4659),
      finish: async () => ({ grant, receipt: new Uint8Array(4627), isCurrent: () => true }),
    }),
    send,
  );
  await channels.receive(hello());
  const finished = channels.receive(response);
  if (mode === "cancel") {
    await channels.receive({ type: "channel-cancel", id: 1 });
  } else {
    channels.clear();
  }
  await finished;
  expect(send).toHaveBeenCalledTimes(1);
  expect(channels.resolve(1, clientKey)).toBeUndefined();
});
