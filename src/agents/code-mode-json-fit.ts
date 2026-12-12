import { estimateToolResultTextChars } from "./embedded-agent-runner/tool-result-text-budget.js";

type JsonBudget = { chars: number; contextChars: number };
type JsonFit = { text: string; bytes: number; jsonBytes: number; budget: JsonBudget };

export function createJsonTextFitter(
  text: string,
  maxBytes: number,
  overhead = 0,
  edge: "head" | "tail" = "head",
) {
  const fromEnd = edge === "tail";
  const bytes = Buffer.byteLength(text, "utf8");
  let encoded: Buffer | undefined;
  let completeJson: string | undefined;
  let completeBytes: number | undefined;
  let completeBudget: JsonBudget | undefined;
  let measuredEnd = 0;
  let extraChars = 0;
  let extraContextChars = 0;
  const checkpoints: Array<{ end: number; jsonBytes: number }> = [];
  let nextCheckpoint = 256;
  const decode = (source: Buffer, start: number, end: number) =>
    fromEnd
      ? source.toString("utf8", source.length - end, source.length - start)
      : source.toString("utf8", start, end);
  return (limit: number): JsonFit => {
    if (limit <= 0) {
      return { text: "", bytes: 0, jsonBytes: 2, budget: { chars: 2, contextChars: 4 } };
    }
    if (
      bytes <= limit &&
      (completeBytes ??= Buffer.byteLength((completeJson ??= JSON.stringify(text)), "utf8")) +
        overhead <=
        limit
    ) {
      return {
        text,
        bytes,
        jsonBytes: completeBytes,
        get budget() {
          return (completeBudget ??= {
            chars: estimateToolResultTextChars(completeJson!),
            contextChars: estimateToolResultTextChars(completeJson!, { minimumRawWeight: 2 }),
          });
        },
      };
    }
    encoded ??= Buffer.from(fromEnd ? text : text.slice(0, Math.ceil(Math.min(bytes, maxBytes))));
    let end = 0;
    let jsonBytes = 2;
    let low = 0;
    let high = checkpoints.length - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const checkpoint = checkpoints[middle]!;
      if (checkpoint.jsonBytes + overhead <= limit) {
        end = checkpoint.end;
        jsonBytes = checkpoint.jsonBytes;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    while (end < encoded.byteLength) {
      let index = fromEnd ? encoded.length - end - 1 : end;
      if (fromEnd) {
        while ((encoded[index]! & 0xc0) === 0x80) {
          index -= 1;
        }
      }
      const byte = encoded[index]!;
      const width = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
      const next = end + width;
      if (next >= bytes || next > limit) {
        break;
      }
      const nextJsonBytes =
        jsonBytes +
        (byte === 34 ||
        byte === 92 ||
        byte === 8 ||
        byte === 9 ||
        byte === 10 ||
        byte === 12 ||
        byte === 13
          ? 2
          : byte < 32
            ? 6
            : width);
      if (nextJsonBytes + overhead > limit) {
        break;
      }
      end = next;
      jsonBytes = nextJsonBytes;
      if (end >= nextCheckpoint) {
        checkpoints.push({ end, jsonBytes });
        nextCheckpoint = end + 256;
      }
    }
    const source = encoded;
    let budget: JsonBudget | undefined;
    return {
      get text() {
        return decode(source, 0, end);
      },
      bytes: end,
      jsonBytes,
      get budget() {
        if (!budget) {
          const start = Math.min(measuredEnd, end);
          const finish = Math.max(measuredEnd, end);
          const delta = decode(source, start, finish);
          const direction = end >= measuredEnd ? 1 : -1;
          extraChars += direction * (estimateToolResultTextChars(delta) - (finish - start));
          extraContextChars +=
            direction *
            (estimateToolResultTextChars(delta, { minimumRawWeight: 2 }) - 2 * (finish - start));
          measuredEnd = end;
          budget = {
            chars: jsonBytes + extraChars,
            contextChars: 2 * jsonBytes + extraContextChars,
          };
        }
        return budget;
      },
    };
  };
}
