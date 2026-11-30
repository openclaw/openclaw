import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isScalar, parseDocument } from "yaml";

export const modelSwitchPackPath = "repo/qa/scenarios/index.yaml";

export function isModelSwitchReadId(id: unknown) {
  return id === "read" || id === "openclaw:core:read";
}

/** Preserve the indentation of read results before YAML folding is applied. */
export function packReadText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) => {
      if (typeof block === "string") {
        return [block];
      }
      if (!isRecord(block)) {
        return [];
      }
      if (typeof block.text === "string") {
        return [block.text];
      }
      return typeof block.content === "string" &&
        typeof block.type === "string" &&
        /^(?:output_?text|text|message|tool_?result)$/iu.test(block.type.trim())
        ? [block.content]
        : [];
    })
    .join("\n");
}

/** The heading and instruction can have intervening blank lines in a candidate pack. */
export function findQaMissionInstruction(text: string) {
  const lines = text.split(/\r?\n/u);
  const heading = lines.findIndex((line) => line.trim() === "QA mission:");
  if (heading < 0) {
    return undefined;
  }
  const offset = lines.slice(heading + 1).findIndex((line) => line.trim());
  return offset < 0
    ? undefined
    : { text: lines[heading + 1 + offset]!.trim(), heading, count: offset + 2 };
}

/** Decode the same instruction from either a narrow literal read or a serialized YAML scalar. */
export function missionFromPackRead(text: string, limit?: number) {
  const page = text.split(/\r?\n/u).slice(0, limit).join("\n");
  if (page.split("\n", 1)[0]?.trim() === "QA mission:") {
    return findQaMissionInstruction(page)?.text;
  }
  const document = parseDocument(page);
  const kickoff =
    document.getIn(["pack", "kickoffTask"]) ??
    document.get("kickoffTask") ??
    (isScalar(document.contents) ? document.contents.value : undefined);
  return typeof kickoff === "string" ? findQaMissionInstruction(kickoff)?.text : undefined;
}
