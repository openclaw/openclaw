import fs from "node:fs/promises";

const JSONL_STREAM_THRESHOLD_BYTES = 4 * 1024 * 1024;
const JSONL_READ_CHUNK_BYTES = 1024 * 1024;

export async function visitJsonlLines(
  file: string,
  visitor: (line: string) => void,
): Promise<{ ok: boolean; lineCount: number }> {
  let size: number;
  try {
    size = (await fs.stat(file)).size;
  } catch {
    return { ok: false, lineCount: 0 };
  }
  if (size <= JSONL_STREAM_THRESHOLD_BYTES) {
    let content: string;
    try {
      content = await fs.readFile(file, "utf8");
    } catch {
      return { ok: false, lineCount: 0 };
    }
    if (content.length === 0) {
      return { ok: true, lineCount: 0 };
    }
    let lineCount = 0;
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

  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(file, "r");
  } catch {
    return { ok: false, lineCount: 0 };
  }
  const buffer = Buffer.allocUnsafe(JSONL_READ_CHUNK_BYTES);
  const decoder = new TextDecoder();
  let pendingFragments: string[] = [];
  let lineCount = 0;
  try {
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      const content = decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
      let lineStart = 0;
      while (true) {
        const newline = content.indexOf("\n", lineStart);
        if (newline === -1) {
          break;
        }
        let rawLine = content.slice(lineStart, newline);
        if (pendingFragments.length > 0) {
          pendingFragments.push(rawLine);
          rawLine = pendingFragments.join("");
          pendingFragments = [];
        }
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        lineCount += 1;
        visitor(line);
        lineStart = newline + 1;
      }
      if (lineStart < content.length) {
        pendingFragments.push(content.slice(lineStart));
      }
    }
    const decoderTail = decoder.decode();
    if (decoderTail.length > 0) {
      pendingFragments.push(decoderTail);
    }
    if (pendingFragments.length > 0) {
      const rawLine = pendingFragments.join("");
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      lineCount += 1;
      visitor(line);
    }
    return { ok: true, lineCount };
  } catch {
    return { ok: false, lineCount: 0 };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
