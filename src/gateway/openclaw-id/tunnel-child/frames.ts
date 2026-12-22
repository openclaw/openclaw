import {
  FRAME_HEADER_BYTES,
  MAX_FRAME_BYTES,
  MAX_HTTP_DATA_FRAME_BYTES,
  TunnelProtocolError,
} from "../../../../packages/openclaw-id-protocol/src/index.js";
import type { IrohRecvStream, IrohSendStream } from "./addon.js";

const READ_CHUNK = 1 << 20;

export class FrameReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private eof = false;

  constructor(private readonly recv: IrohRecvStream) {}

  private async fill(): Promise<boolean> {
    if (this.eof) {
      return false;
    }
    const chunk = await this.recv.read(READ_CHUNK);
    if (!chunk || chunk.length === 0) {
      this.eof = true;
      return false;
    }
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    return true;
  }

  private take(n: number): Buffer {
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
    this.chunks = n < all.length ? [all.subarray(n)] : [];
    this.buffered -= n;
    return all.subarray(0, n);
  }

  async next(maxBytes = MAX_FRAME_BYTES): Promise<Buffer | null> {
    while (this.buffered < FRAME_HEADER_BYTES) {
      if (!(await this.fill())) {
        if (this.buffered === 0) {
          return null;
        }
        throw new TunnelProtocolError("truncated frame header");
      }
    }
    const length = this.take(FRAME_HEADER_BYTES).readUInt32BE(0);
    if (length > maxBytes) {
      throw new TunnelProtocolError(`frame of ${length} bytes exceeds ${maxBytes}`);
    }
    while (this.buffered < length) {
      if (!(await this.fill())) {
        throw new TunnelProtocolError("truncated frame");
      }
    }
    return Buffer.from(this.take(length));
  }
}

export async function writeFrame(send: IrohSendStream, payload: Uint8Array): Promise<void> {
  if (payload.length > MAX_FRAME_BYTES) {
    throw new TunnelProtocolError("frame too large");
  }
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header.writeUInt32BE(payload.length, 0);
  if (payload.length < 64 * 1024) {
    await send.write(Buffer.concat([header, payload]));
  } else {
    await send.write(header);
    await send.write(payload);
  }
}

export async function writeDataFrames(send: IrohSendStream, payload: Buffer): Promise<void> {
  for (let offset = 0; offset < payload.length; offset += MAX_HTTP_DATA_FRAME_BYTES) {
    await writeFrame(send, payload.subarray(offset, offset + MAX_HTTP_DATA_FRAME_BYTES));
  }
}
