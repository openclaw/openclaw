import { parseSlackTarget } from "./src/target-parsing.js";

export function matchesTranscriptTarget(to: string, reported: string): boolean {
  if (!/^[CDGUW][A-Z0-9]{8,}$/i.test(reported)) {
    return false;
  }
  const target = parseSlackTarget(to);
  if (target?.kind === "user" && /^D/i.test(reported)) {
    return /^[UW][A-Z0-9]{8,}$/i.test(target.id);
  }
  return target?.teamId !== undefined && target.id.toLowerCase() === reported.toLowerCase();
}
