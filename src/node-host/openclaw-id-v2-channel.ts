import type { Connection } from "../../crates/openclaw-iroh-node/index.js";
import {
  beginBrowserChannel,
  nativeMlDsa87,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { FrameReader, writeFrame } from "../gateway/openclaw-id/tunnel-child/frames.js";
import { CHANNEL_BYTES, isChannelBytes } from "../gateway/openclaw-id/tunnel-ipc.js";
import type { NodeV2Identity } from "./openclaw-id-v2-identity.js";
import type { verifyNodeV2Route } from "./openclaw-id-v2-route.js";
import type { NodeV2Target } from "./openclaw-id-v2-target.js";

export async function admitNodeV2(
  conn: Connection,
  signal: AbortSignal,
  identity: NodeV2Identity,
  target: NodeV2Target,
  verified: Awaited<ReturnType<typeof verifyNodeV2Route>>,
) {
  const { binding, route, grantId } = verified;
  const invalid = new Error("OpenClaw ID node channel proof refused");
  if (
    `iroh:${conn.remoteId()}` !== route.serverKey ||
    target.peerKey !== identity.peerKey ||
    target.nodeKeyId !== identity.nodeKeyId ||
    grantId !== target.grantId
  ) {
    throw invalid;
  }
  const channelBinding = conn.tlsExporterBinding();
  const client = await (async () => {
    try {
      if (!isChannelBytes(channelBinding, 32)) {
        throw invalid;
      }
      return await beginBrowserChannel(
        {
          binding,
          bindingDigest: target.bindingDigest,
          route,
          clientKey: identity.peerKey,
          serverKey: route.serverKey,
          channelBinding,
          keys: identity.keys,
          role: "node",
          grantId,
          scopeDigest: target.scopeDigest,
        },
        nativeMlDsa87,
        identity.sign,
      );
    } finally {
      channelBinding.fill(0);
    }
  })();
  signal.throwIfAborted();
  const { send, recv } = await conn.openBi();
  const reader = new FrameReader(recv);
  await writeFrame(send, client.hello);
  const challenge = await reader.next(CHANNEL_BYTES.challenge);
  signal.throwIfAborted();
  if (!isChannelBytes(challenge, CHANNEL_BYTES.challenge)) {
    throw invalid;
  }
  const response = await client.respond(challenge);
  signal.throwIfAborted();
  await writeFrame(send, response);
  await send.finish();
  const receipt = await reader.next(CHANNEL_BYTES.receipt);
  if (
    !isChannelBytes(receipt, CHANNEL_BYTES.receipt) ||
    (await reader.next(0)) !== null ||
    !(await client.accept(receipt))
  ) {
    throw invalid;
  }
  signal.throwIfAborted();
}
