import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

const MAX_REQUEST_BYTES = 12 * 1024 * 1024;

export function decodeSkillWorkerRequest(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) {
    throw new Error("Skill worker request must be an object");
  }
  return value;
}

export function skillWorkerLines(input: Readable) {
  let bytes = 0;
  let parsedBytes = 0;
  let overflow: Error | undefined;
  const count = (chunk: Buffer | string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_REQUEST_BYTES) {
      overflow = new Error("Skill publication exceeds its byte limit");
      input.destroy();
      lines.close();
    }
  };
  input.on("data", count);
  const lines = createInterface({ input, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  return {
    async read(): Promise<Record<string, unknown>> {
      const line = await iterator.next();
      if (overflow) {
        throw overflow;
      }
      if (line.done) {
        throw new Error("Skill publication transport closed");
      }
      parsedBytes += Buffer.byteLength(line.value) + 1;
      if (parsedBytes > MAX_REQUEST_BYTES) {
        throw new Error("Skill publication exceeds its byte limit");
      }
      return decodeSkillWorkerRequest(line.value);
    },
    close() {
      input.off("data", count);
      lines.close();
    },
  };
}

export async function writeSkillWorkerResult(output: Writable, value: unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    output.write(`${JSON.stringify(value)}\n`, (error) => (error ? reject(error) : resolve()));
  });
}
