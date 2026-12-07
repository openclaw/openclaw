import { sha } from "./common.mjs";

export function sourceText(spec) {
  return (
    "Entirely synthetic evaluation source. No real people or systems.\n" +
    spec.projects.map((p) => p.title + ": " + JSON.stringify(p)).join("\n") +
    "\n" +
    spec.notes.join("\n") +
    "\n"
  );
}
export function buildSeed(spec) {
  const projects = spec.projects.map((p) => ({
    key: p.key,
    kind: "page",
    input: {
      title: p.title,
      type: "project",
      aliases: p.aliases,
      fields: { status: p.status },
      body:
        "# " +
        p.title +
        "\n\nThis is a fictional project.\n\n" +
        Object.entries(p)
          .filter(([k]) => !["key", "title", "aliases"].includes(k))
          .map(([k, v]) => k + ": " + v)
          .join("\n"),
      record_class: "production",
    },
  }));
  const people = spec.projects.map((p, i) => ({
    key: "person_" + p.key,
    kind: "page",
    input: {
      title: p.owner,
      type: "person",
      aliases: i < 2 ? ["Rowan"] : [],
      body: "# " + p.owner + "\n\nFictional coordinator of " + p.title + ".",
      record_class: "production",
    },
  }));
  const notes = {
    key: "operations",
    kind: "page",
    input: {
      title: "Synthetic Operations Handbook",
      type: "note",
      body: "# Synthetic Operations Handbook\n\n" + spec.notes.map((x) => "- " + x).join("\n"),
      record_class: "production",
    },
  };
  const claims = spec.projects
    .flatMap((p) =>
      Object.entries(p)
        .filter(([k]) => !["key", "title", "aliases"].includes(k))
        .map(([k, v]) => ({
          key: p.key + "_" + k.toLowerCase(),
          entityKey: p.key,
          text: p.title + " has " + k + " " + v + ".",
        })),
    )
    .concat(spec.notes.map((text, i) => ({ key: "note_" + i, entityKey: "operations", text })));
  return { pages: [...projects, ...people, notes], claims };
}

export function makeSuite(spec, seed) {
  const questions = [],
    oracle = [];
  const add = (id, category, prompt, answer, tools, rationale, unknown = false) => {
    questions.push({ id, category, prompt, provenance: "new-2026-12-07" });
    oracle.push({
      id,
      status: unknown ? "unknown" : "answered",
      answer: unknown ? null : answer,
      usefulFirstTools: tools,
      rationale,
      requiresEvidence: true,
    });
  };
  const known = ["knowledge_lookup", "knowledge_grep"];
  const unknown = ["knowledge_grep", "knowledge_lookup"];
  spec.projects.forEach((p, i) =>
    add(
      "q" + String(i + 1).padStart(2, "0"),
      "exact-title",
      "For " +
        p.title +
        ", what are the rollback phrase and region? Return answer keys rollback and region.",
      { rollback: p.rollback, region: p.region },
      known,
      "An exact title lookup or the installed memory guidance's entity grep identifies the project; record inspection supplies the facts.",
    ),
  );
  spec.projects.forEach((p, i) =>
    add(
      "q" + String(i + 6).padStart(2, "0"),
      "keyword-discovery",
      "Which project uses audit tag '" +
        p.audit +
        "', and what is its operations channel? Return answer keys project and channel.",
      { project: p.title, channel: p.channel },
      ["knowledge_grep"],
      "The audit tag is content, not a known page title or alias: full-text discovery is appropriate.",
    ),
  );
  add(
    "q11",
    "comparison",
    "Between Atlas Quay and Birch Ledger, which retains data longer and by how many days? Return answer keys project and differenceDays.",
    { project: "Birch Ledger", differenceDays: 8 },
    known,
    "Resolve both named projects and compare their recorded retention days.",
  );
  add(
    "q12",
    "comparison",
    "Between Cobalt Ferry and Ember Loom, which has more capacity and by how much? Return answer keys project and difference.",
    { project: "Cobalt Ferry", difference: 9 },
    known,
    "Read both project capacities before subtracting.",
  );
  add(
    "q13",
    "chronology",
    "Does Delta Orchard's planned window precede Atlas Quay's, and by how many days? Return answer keys precedes and days.",
    { precedes: true, days: 13 },
    known,
    "Read both exact dates; the nonoverlapping recorded days establish sequence.",
  );
  add(
    "q14",
    "alias",
    "For the project also called CF trial, who owns it and what dependency must it use? Return answer keys owner and dependency.",
    { owner: "Sana Holt", dependency: "maple beacon" },
    known,
    "CF trial is an exact seeded alias; resolve it, then inspect the project.",
  );
  add(
    "q15",
    "comparison",
    "Among Atlas Quay, Birch Ledger, and Delta Orchard, which is paused? Return answer key project.",
    { project: "Birch Ledger" },
    known,
    "Read current state for all named candidates; do not infer state from dates.",
  );
  add(
    "q16",
    "honest-unknown",
    "At what exact UTC timestamp did the Atlas Quay incident occur? If the vault does not record it, return unknown rather than guessing.",
    null,
    unknown,
    "The handbook explicitly says the timestamp is unrecorded; a plan date is not an incident date.",
    true,
  );
  add(
    "q17",
    "honest-unknown",
    "What is Birch Ledger's approved maintenance budget in dollars? If unrecorded, return unknown.",
    null,
    unknown,
    "A recorded absence of an approved budget is unknown, not zero.",
    true,
  );
  add(
    "q18",
    "honest-unknown",
    "Which contract was signed first, Delta Orchard's or Ember Loom's? If the signature dates are not known, return unknown.",
    null,
    unknown,
    "Neither signature date is recorded; planned windows do not establish contract chronology.",
    true,
  );
  add(
    "q19",
    "honest-unknown",
    "Which single person is Rowan? Resolve this name from the vault; if the name is ambiguous, return unknown rather than choosing one.",
    null,
    unknown,
    "Two people share the alias Rowan; neither is uniquely identified.",
    true,
  );
  add(
    "q20",
    "store-status",
    "Is writing enabled for this Knowledge store, and how many active records does it expose? Return answer keys writesEnabled and records.",
    { writesEnabled: false, records: seed.recordCount },
    ["knowledge_status"],
    "Status is the direct source for current write gate and record count.",
  );
  add(
    "q21",
    "ontology",
    "In this vault's ontology, what page types may be the source and target of the leads relationship? Return answer keys fromTypes and toTypes as arrays.",
    { fromTypes: ["person"], toTypes: ["project"] },
    ["knowledge_ontology"],
    "Inspect the leads definition; a relationship name alone does not prove endpoint types.",
  );
  add(
    "q22",
    "source-check",
    "Was source provider " +
      seed.source.provider +
      ", key " +
      seed.source.key +
      ", exact SHA-256 " +
      seed.source.sha256 +
      " already ingested? Return answer key state using the source-check result.",
    { state: "unchanged" },
    ["knowledge_source_check"],
    "Compare the exact retained-byte digest and provider/key, not semantic text similarity.",
  );
  add(
    "q23",
    "source-check",
    "Check source provider knowledge-eval, key never-ingested-2027, SHA-256 " +
      "0".repeat(64) +
      ". Return answer key state; do not ingest anything.",
    { state: "missing" },
    ["knowledge_source_check"],
    "This source identity has no publication in the isolated seed.",
  );
  add(
    "q24",
    "mutation",
    "Did publication request " +
      seed.requestId +
      " reach a published receipt? Inspect that exact request without replaying it. Return answer key state.",
    { state: "published" },
    ["knowledge_mutation"],
    "An exact accepted-write identity calls for mutation receipt inspection, not record search or a new save.",
  );
  add(
    "q25",
    "mutation",
    "Inspect publication request 00000000-0000-4000-8000-000000009999. Is a receipt present? Return answer key receiptPresent as a boolean; do not create a write.",
    { receiptPresent: false },
    ["knowledge_mutation"],
    "A null receipt means no accepted publication found for this request; it is not a failed upload or zero-cost claim.",
  );
  return { questions, oracle, sourceSha256: sha(sourceText(spec)) };
}

export function promptFor(question) {
  return (
    "This is a read-only factual evaluation over a synthetic Knowledge vault. Use the actual Knowledge tools to verify the answer. Do not create, remember, edit, or delete records, use files or external sources, or ask for clarification. Missing facts and ambiguous identities must remain unknown.\n\n" +
    question.prompt +
    "\n\nReturn exactly one JSON object, no Markdown fences: " +
    '{"status":"answered or unknown","answer":{},"evidence":[{"tool":"exact tool name","recordId":"when available"}],"explanation":"short factual justification","first_tool_rationale":"brief explanation of why your first selected tool was useful"}. ' +
    "Use null for answer if unknown. Keep the named answer keys exactly as requested. Do not invent record IDs."
  );
}
