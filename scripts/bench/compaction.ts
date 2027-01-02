import { readFileSync } from "node:fs";
import {
  estimateStringChars,
  estimateStringTokenPressure,
  estimateTokensFromChars,
} from "../../packages/normalization-core/src/cjk-chars.ts";

function tokens(text: string) {
  return estimateTokensFromChars(estimateStringChars(text));
}

const prefix = "Session instructions.\n".repeat(360);
const fixed = tokens(prefix);
const reply = "Recorded. ".repeat(48);
const output = tokens(reply);
const instruction = 500;
const count = 120;

export function workload() {
  const corpus = ["11.5", "11.10", "12.1", "12.6"]
    .map((date) =>
      readFileSync(new URL(`../../CHANGELOG/2026.${date}.md`, import.meta.url), "utf8"),
    )
    .join("\n")
    .replaceAll("\r\n", "\n");
  const lines = corpus
    .split("\n")
    .filter((line) => line.startsWith("- ") && line.length >= 180 && line.length <= 420);
  const turns = Array.from({ length: count }, (_, index) => {
    const line = lines[index * 25];
    const evidence = corpus.slice(index * 32_000, (index + 1) * 32_000);
    if (!line || evidence.length !== 32_000) {
      throw new Error("Incomplete release-note corpus");
    }
    const decision = `D${index + 1}: accept ${line.trimEnd()}\n`;
    const input = decision + evidence;
    const inputTokens = tokens(input);
    return { decision, input, inputTokens, size: inputTokens + output };
  });
  return { turns, reply };
}

type Turn = ReturnType<typeof workload>["turns"][number];

export function pack(lines: readonly string[], limit: number) {
  let summary = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const next = lines[i]! + summary;
    if (tokens(next) > limit) {
      break;
    }
    summary = next;
  }
  return summary;
}

function sharedBytes(before: string, after: string) {
  const left = Buffer.from(prefix + before + "\0");
  const right = Buffer.from(prefix + after + "\0");
  let i = 0;
  while (i < Math.min(left.length, right.length) && left[i] === right[i]) {
    i++;
  }
  return i;
}

export function replay(turns: readonly Turn[], target: number, trigger: number, tail: number) {
  if (tail <= 0 || target < 0 || trigger <= tail + target + fixed) {
    throw new RangeError("Invalid checkpoint budget");
  }
  const events = [];
  let start = 0;
  let history = 0;
  let summary = "";
  let cold = fixed;
  let read = 0;
  let written = 0;
  let rewarm = 0;
  let checkpointInput = 0;
  let checkpointOutput = 0;
  let lastReply = 0;
  for (const [index, turn] of turns.entries()) {
    read += fixed + history + tokens(summary) - cold - lastReply;
    written += cold + lastReply + turn.inputTokens;
    cold = 0;
    lastReply = output;
    history += turn.size;
    const pressure = fixed + tokens(summary) + history;
    if (pressure < trigger || index === turns.length - 1) {
      continue;
    }
    let cut = index + 1;
    let kept = 0;
    while (kept < tail && cut > start) {
      cut--;
      kept += turns[cut]!.size;
    }
    if (cut === start) {
      throw new Error("No compactable history");
    }
    const previous = summary;
    const archived = turns.slice(start, cut).map((entry) => entry.decision);
    summary = pack([...previous.split(/(?<=\n)/).filter(Boolean), ...archived], target);
    const size = tokens(summary);
    checkpointInput += pressure + instruction;
    checkpointOutput += size;
    const prefixBytes = sharedBytes(previous, summary);
    const retained = new Set(summary.split("\n"));
    const survived = turns
      .slice(0, cut)
      .filter(({ decision }) => retained.has(decision.trimEnd())).length;
    events.push({ start, cut, end: index + 1, pressure, kept, size, prefixBytes, survived });
    start = cut;
    history = kept;
    cold = kept + size;
    lastReply = 0;
    rewarm += cold;
  }
  const survivors = (events.at(-1)?.survived ?? 0) + turns.length - start;
  const generated = output * turns.length + checkpointOutput;
  const cost = (readRate: number) =>
    (written + checkpointInput + readRate * read + 4 * generated) / 1_000_000;
  return {
    target,
    trigger,
    tail,
    events,
    survivors,
    read,
    written,
    checkpointInput,
    generated,
    rewarm,
    premium: (rewarm * 0.9) / 1_000_000,
    total: cost(0.1),
    noDiscount: cost(1),
    freeReads: cost(0),
  };
}

export function sweep() {
  const { turns } = workload();
  const messageOverhead = 2 * 12 + 6;
  const replyPressure = estimateStringTokenPressure(reply);
  let cumulative = 0;
  const pressure = turns.map(({ input }) => {
    cumulative += estimateStringTokenPressure(input) + replyPressure + messageOverhead;
    return cumulative;
  });
  return [250_000, 367_000, 850_000].flatMap((trigger) =>
    [8_000, 20_000, 48_000].flatMap((tail) =>
      [3_000, 6_000, 9_000].map((target) => {
        const row = replay(turns, target, trigger, tail);
        const first = row.events[0];
        return { ...row, firstColdPressure: first ? pressure[first.end - 1] : undefined };
      }),
    ),
  );
}
