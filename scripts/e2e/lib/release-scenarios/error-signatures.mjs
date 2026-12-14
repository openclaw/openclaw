import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

export function releaseErrorSignatures(output) {
  const signatures = new Set();
  for (const line of stripVTControlCharacters(output).split(/\r?\n/u)) {
    if (
      !/\b(?:error|failed|fatal|exception|ERR_[A-Z_]+|SECRET_SURFACE_UNAVAILABLE)\b/iu.test(line)
    ) {
      continue;
    }
    const stable = line
      .trim()
      .replace(/(?:[A-Za-z]:)?[/\\][^\s]+/gu, "<path>")
      .replace(/\b[\da-f-]{12,}\b/giu, "<id>")
      .replace(/\d+/gu, "#");
    // CLI diagnostics can contain account data. Keep only their comparable identity.
    signatures.add(createHash("sha256").update(stable).digest("hex").slice(0, 16));
  }
  return [...signatures].toSorted((left, right) => left.localeCompare(right, "en"));
}
