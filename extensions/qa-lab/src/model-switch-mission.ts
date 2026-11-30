import { isScalar, parseDocument } from "yaml";

export const modelSwitchPackPath = "repo/qa/scenarios/index.yaml";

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
  const page = text.trimStart().split(/\r?\n/u).slice(0, limit).join("\n");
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
