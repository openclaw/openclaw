import type {
  Bytes,
  IrohEndpointKey,
} from "../../../../packages/openclaw-id-protocol/src/index.js";
import {
  CHANNEL_BYTES,
  isChannelBytes,
  type AnswerBrowserChannel,
  type TunnelChannelReply,
  type TunnelChannelRequest,
} from "../tunnel-ipc.js";
import type { IrohConnection, IrohRecvStream } from "./addon.js";
import { writeFrame } from "./frames.js";

function refused(): never {
  throw new Error("Browser channel refused");
}

async function readExact(recv: IrohRecvStream, size: number) {
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size;) {
    const chunk = await recv.read(size - offset);
    if (!chunk?.length) {
      refused();
    }
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function payload(recv: IrohRecvStream, size: number) {
  const prefix = await readExact(recv, 4);
  if (new DataView(prefix.buffer).getUint32(0) !== size) {
    refused();
  }
  return readExact(recv, size);
}

export async function exchangeBrowserChannel(params: {
  conn: IrohConnection;
  clientKey: IrohEndpointKey;
  serverKey: IrohEndpointKey;
  answer: (
    input: Omit<Parameters<AnswerBrowserChannel>[0], "id">,
  ) => ReturnType<AnswerBrowserChannel>;
  signal: AbortSignal;
}) {
  const { conn, clientKey, serverKey, answer, signal } = params;
  const { send, recv } = await conn.acceptBi();
  const hello = await payload(recv, CHANNEL_BYTES.hello);
  signal.throwIfAborted();
  const channelBinding = conn.tlsExporterBinding();
  let plan: Awaited<ReturnType<AnswerBrowserChannel>>;
  try {
    if (!isChannelBytes(channelBinding, 32)) {
      refused();
    }
    plan = await answer({ clientKey, serverKey, channelBinding, hello, signal });
  } finally {
    channelBinding.fill(0);
  }
  signal.throwIfAborted();
  if (!isChannelBytes(plan.challenge, CHANNEL_BYTES.challenge)) {
    refused();
  }
  await writeFrame(send, plan.challenge);
  const response = await payload(recv, CHANNEL_BYTES.response);
  if ((await recv.read(1)) !== null) {
    refused();
  }
  signal.throwIfAborted();
  const receipt = await plan.finish(response);
  signal.throwIfAborted();
  if (!isChannelBytes(receipt, CHANNEL_BYTES.receipt)) {
    refused();
  }
  await writeFrame(send, receipt);
  await send.finish();
}

export function createBrowserChannelBridge(send: (request: TunnelChannelRequest) => void) {
  const pending = new Map<number, (reply: TunnelChannelReply) => void>();
  const answerBrowserChannel: AnswerBrowserChannel = async ({ id, signal, ...facts }) => {
    signal.throwIfAborted();
    const cancel = () => {
      pending.get(id)?.({ type: "channel-refused", id });
      send({ type: "channel-cancel", id });
    };
    signal.addEventListener("abort", cancel, { once: true });
    function request(message: TunnelChannelRequest): Promise<Bytes> {
      signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        pending.set(id, (reply) => {
          pending.delete(id);
          if (
            message.type === "channel-hello" &&
            reply.type === "channel-challenge" &&
            isChannelBytes(reply.challenge, CHANNEL_BYTES.challenge)
          ) {
            resolve(reply.challenge);
          } else if (
            message.type === "channel-response" &&
            reply.type === "channel-accepted" &&
            isChannelBytes(reply.receipt, CHANNEL_BYTES.receipt)
          ) {
            resolve(reply.receipt);
          } else {
            reject(new Error("Browser channel refused"));
          }
        });
        send(message);
      });
    }
    const challenge = await request({ type: "channel-hello", id, ...facts });
    return { challenge, finish: (response) => request({ type: "channel-response", id, response }) };
  };
  return {
    answerBrowserChannel,
    receive: (reply: TunnelChannelReply) => pending.get(reply.id)?.(reply),
  };
}
