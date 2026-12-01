import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { BatchInput, batchInputErrors } from "./ingestion-contract.js";

const evidence = { path: "sources/meeting.txt", sha256: "a".repeat(64) };
const batch = (items: any) => ({
  requestId: "00000000-0000-0000-0000-000000000001",
  expectedVaultId: "00000000-0000-0000-0000-000000000002",
  expectedOntologyFingerprint: "a".repeat(64),
  items,
});
const page = {
  key: "meeting",
  kind: "page",
  input: { title: "Meeting", body: "Notes", attachments: [evidence] },
};
const claim = {
  key: "action",
  kind: "claim",
  input: {
    title: "Action",
    body: "Send report",
    claim_kind: "commitment",
    assertion_origin: "source",
    attribution: "Meeting",
    evidence: [evidence],
    owner: "@person",
    entities: ["@person"],
  },
};
const relationship = {
  key: "link",
  kind: "relationship",
  input: {
    title: "Attended",
    body: "Attended meeting",
    from: "@person",
    to: "@meeting",
    label: "attended",
    attribution: "Meeting",
    evidence: [evidence],
  },
};

it("batch validation keeps closed, kind-specific inputs and names the failing item path", () => {
  const annotated = structuredClone({
    ...page,
    input: {
      ...page.input,
      identity: { status: "partial", context: "Two possible speakers" },
      attribution_confidence: {
        level: "medium",
        basis: "Transcript",
        evidence: [evidence],
      },
      continuity: [{ id: "@prior", relation: "updates", basis: "New notes", evidence: [evidence] }],
      record_class: "fixture",
    },
  });
  const valid = batch([annotated, claim, relationship]);
  expect(Check(BatchInput, valid)).toBe(true);
  expect(batchInputErrors(valid)).toStrictEqual([]);
  const emptyAttachments = structuredClone(page);
  emptyAttachments.input.attachments = [];
  expect(Check(BatchInput, batch([emptyAttachments]))).toBe(true);
  // Each rejected shape is [item index, input path, replacement]; undefined deletes the field.
  for (const [index, field, value] of [
    [1, "claim_kind", undefined],
    [0, "owner", "@person"],
    [1, "evidence", []],
    [1, "owner", "@bad key"],
    [2, "from", 12],
    [0, "identity.candidates", [{ id: "@person", basis: "Name", evidence: [evidence] }]],
    [0, "attribution_confidence.evidence", []],
    [0, "attribution_confidence.evidence", Array.from({ length: 21 }, () => evidence)],
    [0, "continuity.0.evidence", []],
    [0, "continuity.0.relation", "replaces"],
    [0, "requestId", "00000000-0000-0000-0000-000000000001"],
    [0, "source", { text: "inline", attribution: "source" }],
  ] as const) {
    const input = structuredClone(valid);
    const keys = field.split(".");
    const parent = keys.slice(0, -1).reduce((node, key) => node[key], input.items[index].input);
    if (value === undefined) {
      delete parent[keys.at(-1)!];
    } else {
      parent[keys.at(-1)!] = value;
    }
    expect(Check(BatchInput, input), field).toBe(false);
    expect(
      batchInputErrors(input).some((error) => error.startsWith(`/items/${index}/input`)),
      field,
    ).toBe(true);
  }
  const wrongKind = structuredClone(valid);
  wrongKind.items[0].kind = "claim";
  expect(Check(BatchInput, wrongKind)).toBe(false);
  expect(batchInputErrors(wrongKind).some((error) => error.startsWith("/items/0/input"))).toBe(
    true,
  );
});
