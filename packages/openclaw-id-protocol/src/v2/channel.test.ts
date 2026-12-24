import { expect, it, vi } from "vitest";
import vector from "../../fixtures/v2/grant-publication.json" with { type: "json" };
import {
  beginBrowserChannel,
  answerBrowserChannel,
  createBrowserDevice,
  nativeMlDsa87,
  nativeRecoveryMlDsa87,
  prepareClawBinding,
  signDiscoveryRoute,
  verifyDiscoveryRoute,
  randomBytes,
  formatIrohEndpointKey,
  TUNNEL_ALPN,
  BROWSER_CHANNEL_ALPN,
  bytesToBase64url,
} from "../index.js";

async function fixture() {
  const r = vector.request;
  const plan = await prepareClawBinding({
    ...r,
    kind: "setup",
    initial: { ...r.initial, role: "owner" },
  });
  expect(await plan.verify(vector.receipt, nativeMlDsa87)).toBe(true);
  const recovery = await nativeRecoveryMlDsa87.derive(new Uint8Array(32).fill(1));
  const sign = recovery.sign.bind(recovery);
  const state = { binding: plan.binding, bindingDigest: plan.bindingDigest, previous: null };
  const serverKey = formatIrohEndpointKey(randomBytes(32));
  const route = await verifyDiscoveryRoute(
    state,
    await signDiscoveryRoute(state, serverKey, sign),
    nativeMlDsa87,
  );
  if (!route) {
    throw new Error("route");
  }
  const { signer } = await createBrowserDevice(nativeMlDsa87);
  const context = {
    ...state,
    route,
    role: "owner" as const,
    grantId: "owner-1",
    scopeDigest: bytesToBase64url(randomBytes(32)),
    keys: signer.keys,
    clientKey: formatIrohEndpointKey(randomBytes(32)),
    serverKey,
    channelBinding: randomBytes(32),
  };
  return { context, sign, signer };
}

it("requires a distinct positive receipt for this connection after live device admission", async () => {
  expect(BROWSER_CHANNEL_ALPN).toBe("openclaw/tunnel/2");
  expect(TUNNEL_ALPN).toBe("openclaw/tunnel/1");
  const { context, sign, signer } = await fixture();
  const browser = await beginBrowserChannel(context, nativeMlDsa87, signer.sign.bind(signer));
  const server = await answerBrowserChannel(context, browser.hello, sign, nativeMlDsa87);
  const device = await browser.respond(server.challenge);
  const accept = vi.fn(() => true);
  const receipt = await server.finish(device, accept);
  expect(accept).toHaveBeenCalled();
  expect(await browser.accept(receipt)).toBe(true);
  expect(await browser.accept(receipt)).toBe(false);
  await expect(server.finish(device, accept)).rejects.toThrow();
  await expect(browser.respond(server.challenge)).rejects.toThrow();
});

it("does not sign for another connection, endpoint, route, grant or enrollment", async () => {
  const { context, sign, signer } = await fixture();
  const device = vi.fn(signer.sign.bind(signer));
  const other = await createBrowserDevice(nativeMlDsa87);
  for (const change of [
    { channelBinding: randomBytes(32) },
    { clientKey: formatIrohEndpointKey(randomBytes(32)) },
    {
      route: {
        ...context.route,
        checkpoint: { ...context.route.checkpoint, routeDigest: bytesToBase64url(randomBytes(32)) },
      },
    },
    { grantId: "rejoined" },
    { role: "member" as const },
    { role: "node" as const },
    { keys: other.signer.keys },
  ]) {
    const browser = await beginBrowserChannel(context, nativeMlDsa87, device);
    const server = await answerBrowserChannel(
      { ...context, ...change },
      browser.hello,
      sign,
      nativeMlDsa87,
    );
    await expect(browser.respond(server.challenge)).rejects.toThrow();
  }
  expect(device).not.toHaveBeenCalled();
  await expect(
    beginBrowserChannel({ ...context, serverKey: context.clientKey }, nativeMlDsa87, device),
  ).rejects.toThrow();
  await expect(
    answerBrowserChannel(context, new Uint8Array(33), sign, nativeMlDsa87),
  ).rejects.toThrow();
});

it("refuses a partial proof, revoked grant, and a challenge substituted for acceptance", async () => {
  const { context, sign, signer } = await fixture();
  for (const valid of [false, true]) {
    const browser = await beginBrowserChannel(context, nativeMlDsa87, signer.sign.bind(signer));
    const server = await answerBrowserChannel(context, browser.hello, sign, nativeMlDsa87);
    const response = await browser.respond(server.challenge);
    const admit = vi.fn(() => false);
    await expect(server.finish(valid ? response : response.slice(64), admit)).rejects.toThrow();
    expect(admit).toHaveBeenCalledTimes(valid ? 1 : 0);
    expect(await browser.accept(server.challenge.slice(32))).toBe(false);
  }
});

it("withholds the receipt if access ends while the Gateway signs it", async () => {
  const { context, sign, signer } = await fixture();
  const browser = await beginBrowserChannel(context, nativeMlDsa87, signer.sign.bind(signer));
  let admitted = true;
  let sendingReceipt = false;
  const server = await answerBrowserChannel(
    context,
    browser.hello,
    async (bytes) => {
      const signature = await sign(bytes);
      if (sendingReceipt) {
        admitted = false;
      }
      return signature;
    },
    nativeMlDsa87,
  );
  const response = await browser.respond(server.challenge);
  sendingReceipt = true;
  await expect(server.finish(response, () => admitted)).rejects.toThrow();
  expect(admitted).toBe(false);
});

it("requires mutual proof under the dedicated node role", async () => {
  const { context, sign, signer } = await fixture();
  const node = { ...context, role: "node" as const };
  const client = await beginBrowserChannel(node, nativeMlDsa87, signer.sign.bind(signer));
  const server = await answerBrowserChannel(node, client.hello, sign, nativeMlDsa87);
  const proof = await client.respond(server.challenge);
  expect(await client.accept(await server.finish(proof, () => true))).toBe(true);
});
