import fs from "node:fs/promises";
import readline from "node:readline";
import { Readable } from "node:stream";

const JSONL_STREAM_THRESHOLD_BYTES = 4 * 1024 * 1024;
const JSONL_READ_CHUNK_BYTES = 1024 * 1024;

export async function visitJsonlLines(
  file: string,
  visitor: (line: string) => void,
): Promise<{ ok: boolean; lineCount: number }> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let input: Readable | undefined;
  let rl: readline.Interface | undefined;
  let lineCount = 0;
  try {
    if ((await fs.stat(file)).size <= JSONL_STREAM_THRESHOLD_BYTES) {
      const content = await fs.readFile(file, "utf8");
      if (content.length === 0) {
        return { ok: true, lineCount: 0 };
      }
      let start = 0;
      let end = content.indexOf("\n");
      while (end !== -1) {
        const lineEnd = end > start && content.charCodeAt(end - 1) === 13 ? end - 1 : end;
        visitor(content.slice(start, lineEnd));
        lineCount += 1;
        start = end + 1;
        end = content.indexOf("\n", start);
      }
      visitor(content.slice(start));
      return { ok: true, lineCount: lineCount + 1 };
    }
    handle = await fs.open(file, "r");
    const opened = handle;
    input = Readable.from(
      (async function* () {
        const buffer = Buffer.allocUnsafe(JSONL_READ_CHUNK_BYTES);
        while (true) {
          const { bytesRead } = await opened.read(buffer, 0, buffer.length, null);
          if (bytesRead <= 0) {
            return;
          }
          yield Buffer.from(buffer.subarray(0, bytesRead));
        }
      })(),
      { objectMode: false, encoding: "utf8" },
    );
    rl = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of rl) {
      lineCount += 1;
      visitor(line);
    }
    return { ok: true, lineCount };
  } catch {
    return { ok: false, lineCount: 0 };
  } finally {
    rl?.close();
    input?.destroy();
    await handle?.close().catch(() => undefined);
  }
}
