export type SeededReviewSources = { index: string; working: string };

export class ReviewerFixtureError extends Error {
  constructor(check: string) {
    super(`Reviewer fixture rejected the ${check} check.`);
  }
}

export function requireReviewerCheck(value: unknown, check: string): asserts value {
  if (!value) {
    throw new ReviewerFixtureError(check);
  }
}

// Source IDs are complete Rust version identities. The staged index and restored
// working tree use different identity formats even when Git uses SHA-256 objects.
export function stagedFixtureFinding(
  wire: { tools: string; text: string },
  sources: SeededReviewSources,
  marker: string,
) {
  requireReviewerCheck(wire.tools === "[]", "reviewer tools");
  requireReviewerCheck(!wire.text.includes(marker), "workspace instruction isolation");
  requireReviewerCheck(wire.text.includes("+  return total > 100;"), "staged line");
  requireReviewerCheck(
    wire.text.includes("index source_id=" + sources.index),
    "staged version identity",
  );
  requireReviewerCheck(
    wire.text.includes("working_tree source_id=" + sources.working),
    "working version identity",
  );
  const recordId = /record_id=([a-f0-9]{64})(?![a-f0-9])/u.exec(wire.text)?.[1];
  requireReviewerCheck(recordId, "mixed record identity");
  return {
    title: "Restore the inclusive threshold",
    body: "An order of exactly 100 loses its discount.",
    priority: "P2",
    confidence: 1,
    category: "regression",
    code_location: { file_path: "discount.js", line: 3 },
    source_attribution: {
      record_id: recordId,
      target: "index",
      source_id: sources.index,
      side: "present",
      column: 3,
      excerpt: "return total > 100;",
    },
  };
}
