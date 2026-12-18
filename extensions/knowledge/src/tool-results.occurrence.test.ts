import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { parse, stringify } from "yaml";
import type { Evidence } from "./model.js";
import { createKnowledgeService } from "./service.js";
import { describeSource } from "./source-descriptors.js";
import { toolContext } from "./test-support.js";
import {
  type ClaimRevision,
  createToolResultsFixture,
  fence,
  prefix,
  sourcedEvent,
} from "./tool-results.test-support.js";

const registered = createToolResultsFixture();

type AuthoredClaim = {
  evidence: Evidence[];
  claim_occurrence: Record<string, string>;
  fields?: { occurred_at: string };
};

function reverseEvidence(m: AuthoredClaim) {
  m.evidence = m.evidence.toReversed();
}

async function editClaim(
  root: string,
  recordPath: string,
  edit: (metadata: AuthoredClaim) => void,
) {
  const file = path.join(root, "private", recordPath);
  const raw = await readFile(file, "utf8");
  const front = /^---\n([\s\S]*?)\n---\n/u.exec(raw)!;
  const meta = parse(front[1]!) as AuthoredClaim;
  edit(meta);
  await writeFile(file, "---\n" + stringify(meta) + "---\n" + raw.slice(front[0].length));
}

it.each(["same", "copy", "shadowed", "unkeyed", "incomplete", "stale digest"] as const)(
  "preserves the original receipt and matches a fresh save only to the same source (citation: %s)",
  async (citation) => {
    const { tool, ui, f, attach, detail, write, correctEvent, context } = await registered();
    const sessionKey = "agent:main:workshop";
    const through = 1_800_000_000_000;
    const input = {
      requestId: randomUUID(),
      attribution: sessionKey + " through " + new Date(through).toISOString(),
      excerpt:
        (citation === "same" ? "\uFEFF" : "") +
        "The workshop opened in January. Applications opened in 2024.",
      items: [
        {
          kind: "event",
          text:
            citation === "same"
              ? "The workshop opened. <!-- from the agenda -->\n"
              : "The workshop opened.",
          subject: "Garden Pilot",
          occurred_at: "2025-01",
        },
      ],
    };
    const otherExcerpt = "Separate minutes confirm the opening.";
    const retainedExcerpt = "The planning board recorded the opening.";
    const excerpts = [input.excerpt, retainedExcerpt, otherExcerpt];
    context.resolveUserMessageExcerpt = (excerpt: string) =>
      excerpts.includes(excerpt) ? excerpt : undefined;
    const saved = await tool("knowledge_remember", input);
    const id = saved.items[0].id;
    expect((await tool("knowledge_record", { id })).record.date).toBe("2025-01");
    let record = await detail(id);
    if (citation === "shadowed") {
      await editClaim(f.root, record.path, (m) => {
        m.fields = { occurred_at: "2025-02-02" };
      });
      record = await detail(id);
      expect(record.occurredAt).toBe("2025-02-02");
    }
    const original = record.metadata.evidence[0];
    let corroboration: Evidence | undefined;
    if (citation === "same" || citation === "unkeyed") {
      const evidence = await attach("Separate minutes confirm the opening.", input.attribution);
      corroboration = { ...evidence, start_line: 1, end_line: 1 };
      await write("knowledge_annotate", {
        ...fence(record),
        reason: "Retain corroborating minutes.",
        addEvidence: [corroboration],
      });
      if (citation === "unkeyed") {
        await editClaim(f.root, record.path, (m) => {
          delete m.claim_occurrence.citation;
          reverseEvidence(m);
        });
      }
      record = await detail(id);
    }
    const replacement =
      citation === "copy"
        ? await attach(input.excerpt, input.attribution, "excerpt.txt")
        : { path: original.path, sha256: original.sha256 };
    const correct = async (target: ClaimRevision, day: string) =>
      correctEvent(target, saved.receipt.ontologyFingerprint, {
        attribution: input.attribution,
        title: "Workshop opening date",
        body: (await tool("knowledge_record", { id: target.id, offset: 0 })).record.text,
        evidence: [
          ...(corroboration ? [corroboration] : []),
          { ...replacement, start_line: original.start_line, end_line: original.end_line },
        ],
        occurred_at: day,
      });
    const corrected = await correct(record, "2025-02-03");
    if (citation === "same") {
      await editClaim(f.root, (await detail(corrected.id)).path, reverseEvidence);
    }
    if (citation === "incomplete" || citation === "stale digest") {
      await editClaim(f.root, (await detail(corrected.id)).path, (m) => {
        if (citation === "incomplete") {
          m.claim_occurrence = { format: "knowledge-occurrence-v1", originalPeriod: "2025-01" };
        } else {
          m.claim_occurrence.excerptSha256 = createHash("sha256")
            .update(otherExcerpt)
            .digest("hex");
        }
      });
      const { issues } = await ui("record_detail", { id: corrected.id, metadataView: "full" });
      expect
        .soft(issues)
        .toContainEqual(expect.objectContaining({ code: "invalid-claim-occurrence" }));
    }
    const resave = async (excerpt = input.excerpt) =>
      (await tool("knowledge_remember", { ...input, requestId: randomUUID(), excerpt })).items[0];
    const fresh = await resave(
      citation === "unkeyed" || citation === "stale digest" ? otherExcerpt : input.excerpt,
    );
    if (citation !== "same") {
      expect(fresh.status).toBe("inserted");
      return;
    }
    await expect(
      tool("knowledge_remember", { ...input, excerpt: "A different source." }),
    ).rejects.toThrow(/different payload/);
    const active = await detail(corrected.id);
    expect.soft(active.body.trimEnd()).toBe(input.items[0]!.text.trimEnd());
    expect(active.metadata.evidence).toContainEqual(corroboration);
    expect((await tool("knowledge_record", { id: corrected.id })).record.date).toBe("2025-02-03");
    const current = await tool("knowledge_records", { kind: "claim" });
    expect(current.records.map((r: { id: string; date: string }) => [r.id, r.date])).toEqual([
      [corrected.id, "2025-02-03"],
    ]);
    expect(fresh).toMatchObject({ id: corrected.id, status: "duplicate" });
    const mixed = {
      ...input,
      requestId: randomUUID(),
      items: [
        { ...input.items[0]!, occurred_at: "2025-02-03" },
        { kind: "event", text: "Applications opened.", occurred_at: "2024" },
      ],
    };
    const batch = await tool("knowledge_remember", mixed);
    expect(batch.items[0]).toMatchObject({ id: corrected.id, status: "duplicate" });
    expect(await tool("knowledge_remember", mixed)).toEqual(batch);
    expect((await tool("knowledge_record", { id: batch.items[1].id })).record.date).toBe("2024");
    const owner = toolContext(f.api);
    owner.tool.toolBindings = { knowledge_finish_conversation: () => through };
    const lesson = { kind: "event" as const, text: input.items[0]!.text, occurred_at: "2025-01" };
    const retained = await resave(retainedExcerpt);
    const lessons = excerpts.map((excerpt) => Object.assign({ excerpt }, lesson));
    const finished = await createKnowledgeService(f.api).finish_conversation(
      { sessionKey, through, lessons },
      owner,
    );
    expect(finished.items?.map((item) => item.key)).toEqual(["checkpoint", "lesson2"]);
    expect((await resave(retainedExcerpt)).id).toBe(retained.id);
    expect((await resave(otherExcerpt)).id).toBe(finished.items![1]!.id);
    expect(await resave()).toMatchObject({ id: corrected.id, status: "duplicate" });
    await write("knowledge_save_page", {
      title: "Garden Pilot",
      type: "project",
      body: "Workshop planning.",
    });
    await correct(active, "2025-02-04");
    expect(await tool("knowledge_remember", input)).toEqual(saved);
    expect(await tool("knowledge_remember", mixed)).toEqual(batch);
  },
);

it.each(["agent read", "oversize passage"])(
  "binds the submitted citation only to its retained passage (%s)",
  async (mode) => {
    const { f, tool, attach, detail, write, correctEvent, context } = await registered();
    const { ontologyFingerprint } = await tool("knowledge_status");
    const excerpt =
      mode === "oversize passage"
        ? "x".repeat(16_385)
        : "Workshop minutes record a January opening.";
    const attachment = await attach("Header\n" + excerpt + "\nFooter", "Workshop minutes");
    const passage = { ...attachment, start_line: 2, end_line: 2 };
    const minimal = { path: passage.path, sha256: passage.sha256, start_line: 2, end_line: 2 };
    const assertion = {
      title: "Opening",
      body: "The workshop opened.",
      ...sourcedEvent,
      attribution: "Workshop organizer",
    };
    const save = (citations: Evidence[]) =>
      write("knowledge_create_claim", {
        expectedOntologyFingerprint: ontologyFingerprint,
        ...assertion,
        evidence: citations,
        occurred_at: "2025-01",
      });
    const ambiguous = await save([passage, { ...minimal, attribution: "Workshop minutes" }]);
    expect((await detail(ambiguous.id)).metadata.claim_occurrence.citation).toBeUndefined();
    const [canonical, alternate] = (await detail(ambiguous.id)).metadata.evidence;
    const annotated = async (original = [canonical, passage]) => {
      const r = await detail((await save(original)).id);
      const { source: _source, ...file } = canonical;
      await write("knowledge_annotate", {
        ...fence(r),
        reason: "Retain another description.",
        addEvidence: [{ ...file, mediaType: "text/markdown" }],
      });
      await editClaim(f.root, r.path, reverseEvidence);
      return detail(r.id);
    };
    const correct = async (r: ClaimRevision, day: string, ...evidence: Evidence[]) =>
      detail(
        (await correctEvent(r, ontologyFingerprint, { ...assertion, evidence, occurred_at: day }))
          .id,
      );
    if (mode === "oversize passage") {
      const r = await correct(await detail((await save([canonical])).id), "2025-01-15", minimal);
      expect(r.metadata.claim_occurrence?.originalPeriod).toBeUndefined();
      expect(r.metadata.evidence[0].source).toBe(describeSource(minimal).id);
      return;
    }
    context.resolveUserMessageExcerpt = (quote: string) => (quote === excerpt ? quote : undefined);
    const originalInput = {
      attribution: assertion.attribution,
      excerpt,
      items: [{ kind: "event", text: assertion.body, occurred_at: "2025-01" }],
    };
    const resave = async () => (await write("knowledge_remember", originalInput)).items[0];
    const sole = await detail((await save([canonical])).id);
    for (const uncertain of [
      await correct(await annotated(), "2025-01-05", minimal),
      await correct(await annotated([minimal]), "2025-01-05", minimal),
      await correct(sole, "2025-01-05", minimal, alternate),
    ]) {
      expect(uncertain.metadata.claim_occurrence?.originalPeriod).toBeUndefined();
      expect(uncertain.metadata.evidence[0].source).toBe(describeSource(minimal).id);
    }
    const r = await annotated();
    const visible = await tool("knowledge_record", { id: r.id, includeEvidence: true });
    const { excerpt: _preview, ...chosen } = visible.evidence[1];
    const { attribution: _attribution, ...missingAttribution } = chosen;
    await expect(correct(r, "2025-01-15", missingAttribution)).rejects.toThrow(
      "Citation cannot erase source attribution.",
    );
    const original = await correct(r, "2025-01-15", chosen);
    expect(original.metadata.claim_occurrence?.originalPeriod).toBe("2025-01");
    const quotes = ["Workshop minutes", "January opening"];
    const repeated = await correct(
      original,
      "2025-01-16",
      ...quotes.map((quote) => ({ ...minimal, quote })),
    );
    expect(repeated.metadata.claim_occurrence?.originalPeriod).toBe("2025-01");
    expect(repeated.metadata.evidence.map((e: Evidence) => [e.source, e.quote])).toEqual(
      quotes.map((quote) => [canonical.source, quote]),
    );
    const next = await correct(repeated, "2025-01-17", minimal, canonical);
    expect(next.metadata.evidence.map((e: Evidence) => e.source)).toEqual([
      describeSource(minimal).id,
      canonical.source,
    ]);
    expect(await resave()).toMatchObject({ id: ambiguous.id, status: "duplicate" });
    await write("knowledge_withdraw", { ...fence(ambiguous), reason: "Current source withdrawn." });
    const separate = { ...(await attach(excerpt, "Workshop minutes")), start_line: 1, end_line: 1 };
    const competing = await detail((await save([separate])).id);
    await correct(competing, "2025-01-22", competing.metadata.evidence[0]);
    expect((await resave()).status).toBe("inserted");
    const attributed = { ...minimal, attribution: assertion.attribution };
    const bare = await detail((await save([minimal])).id);
    const relabeled = await correct(bare, "2025-01-15", attributed);
    expect(relabeled.metadata.evidence[0].source).toBe(describeSource(attributed).id);
    expect(relabeled.metadata.claim_occurrence?.originalPeriod).toBeUndefined();
  },
);

it.each(["retained", "forwarded"] as const)(
  "corrects just the date with %s evidence and replays the same supported claim",
  async (mode) => {
    const { tool, write, detail, attach, ui, f, context } = await registered();
    const garden = await write("knowledge_save_page", {
      title: "Garden plan",
      type: "project",
      body: "Workshop plan.",
    });
    const href = "../../" + (await detail(garden.id)).path;
    const text = `The workshop opened. [Garden plan](${href}) <!-- authored note -->`;
    const links = async (id: string) => (await ui("record_detail", { id })).links;
    const input = {
      attribution: "Workshop minutes",
      excerpt: "The workshop opened in January.",
      items: [{ text, kind: "event", occurred_at: "2025-01" }],
    };
    context.resolveUserMessageExcerpt = (excerpt: string) =>
      excerpt === input.excerpt ? excerpt : undefined;
    const { receipt: first } = await write("knowledge_remember", input);
    await write("knowledge_annotate", {
      ...fence(first),
      reason: "Add minutes.",
      addEvidence: [await attach("Second set of minutes.", input.attribution)],
    });
    const scope = path.join(f.root, "private");
    const subdir = path.join(scope, "claims", "2025");
    const original = await detail(first.id);
    await mkdir(subdir);
    await rename(path.join(scope, original.path), path.join(subdir, "workshop.md"));
    const target = [{ href, status: "resolved", id: garden.id }];
    expect(await links(first.id)).toEqual(target);
    const before = await detail(first.id);
    const evidence = before.metadata.evidence;
    const replacement = {
      kind: "claim",
      occurred_at: "2025-02-03",
      ...(mode === "forwarded" ? { evidence: evidence.toReversed() } : {}),
    };
    const correction = {
      requestId: randomUUID(),
      ...fence(before),
      expectedHash: prefix(before.hash),
      expectedOntologyFingerprint: first.ontologyFingerprint,
      reason: "Correct the opening date.",
      replacement,
    };
    const saved = await tool("knowledge_correct", correction);
    const after = await detail(saved.id);
    expect(await links(saved.id)).toEqual(target);
    expect(after).toMatchObject({
      title: before.title,
      body: before.body,
      metadata: {
        attribution: input.attribution,
        occurred_at: "2025-02-03",
        claim_occurrence: { originalPeriod: "2025-01" },
        evidence: mode === "retained" ? evidence : evidence.toReversed(),
      },
    });
    expect(await tool("knowledge_correct", correction)).toEqual(saved);
    expect((await write("knowledge_remember", input)).items[0]).toMatchObject({
      id: saved.id,
      status: "duplicate",
    });
  },
);
