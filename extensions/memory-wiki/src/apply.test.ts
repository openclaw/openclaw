import fs from "node:fs/promises";
import path from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";
import {
  applyMemoryWikiMutation as apply,
  normalizeMemoryWikiMutationInput as normalize,
} from "./apply.js";
import { parseWikiMarkdown } from "./markdown.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";

const { createVault } = createMemoryWikiTestHarness();
function mutate(config: Parameters<typeof apply>[0]["config"], mutation: unknown) {
  return apply({ config, mutation: normalize(mutation) });
}

const synthesis = { title: "Alpha *Synthesis* #", body: "Summary.", sourceIds: ["source.alpha"] };

describe("applyMemoryWikiMutation", () => {
  it.each([false, true])("persists page state (update: %s)", async (update) => {
    const { config, write, read } = await createVault();
    const kind = update ? "entity" : "synthesis";
    const title = update ? "Alpha" : synthesis.title;
    const id = update ? "entity.alpha" : "synthesis.alpha-synthesis";
    const target = update ? "entities/alpha.md" : "syntheses/alpha-synthesis.md";
    const metadata = {
      sourceIds: update ? ["source.new"] : ["source.alpha", "source.beta"],
      claims: [
        {
          id: "claim.alpha.status",
          text: "Alpha uses PostgreSQL.",
          status: update ? "contested" : "supported",
          ...(!update ? { confidence: 0.86 } : {}),
          evidence: [
            {
              sourceId: update ? "source.new" : "source.alpha",
              lines: "4-9",
              ...(!update ? { weight: 0.9 } : {}),
            },
          ],
        },
      ],
      contradictions: ["Conflicts with source.beta"],
      questions: ["Is Alpha still active?"],
    };
    if (update) {
      const original =
        "---\n# provenance: imported from the OKF export\npageType: entity\nid: entity.alpha\ntitle: Alpha\nsourceIds: [source.old]\nconfidence: 0.3\nbuild: 00123\nbig: 12345678901234567890\ntags:\n  - alpha # team tag\n---\n\n# Alpha\n\n## Notes\n<!-- openclaw:human:start -->\nkeep this note\n<!-- openclaw:human:end -->\n";
      await write(target, original);
    }
    const result = await mutate(config, {
      ...(update
        ? { op: "metadata", lookup: id, confidence: null, status: "review" }
        : { op: "synthesis", ...synthesis, confidence: "0.7" }),
      ...structuredClone(metadata),
    });
    expect(result).toMatchObject({
      changed: true,
      pagePath: target,
      pageId: id,
      compile: { pageCounts: { [kind]: 1 } },
    });
    const raw = await read(target);
    const parsed = parseWikiMarkdown(raw);
    const heading = fromMarkdown(parsed.body).children[0];
    expect(heading).toMatchObject({ type: "heading", depth: 1, children: [{ value: title }] });
    expect(parsed.frontmatter).toMatchObject({
      pageType: kind,
      id,
      title,
      ...metadata,
      claims: metadata.claims.map((claim) => expect.objectContaining(claim)),
      status: update ? "review" : "active",
      ...(!update ? { confidence: 0.7 } : {}),
    });
    expect(parsed.body).toContain("<!-- openclaw:human:start -->");
    await expect(read(update ? "entities/index.md" : "index.md")).resolves.toContain(
      update ? "[Alpha](alpha.md)" : "[Alpha \\*Synthesis\\* \\#](syntheses/alpha-synthesis.md)",
    );
    if (update) {
      expect(raw).toContain("# provenance: imported from the OKF export\n");
      expect(raw).toContain(
        "build: 00123\nbig: 12345678901234567890\ntags:\n  - alpha # team tag\n",
      );
      expect(parsed.frontmatter).not.toHaveProperty("confidence");
      expect(parsed.body).toContain("keep this note");
    } else {
      expect(parsed.body).toContain("## Summary");
      expect(parsed.body).toContain("<!-- openclaw:wiki:generated:start -->");
      expect(parsed.body).toContain(synthesis.body);
      expect(parsed.body).toContain("## Notes");
      await mutate(config, { op: "metadata", lookup: id, status: "review" });
      await mutate(config, { op: "synthesis", ...synthesis, body: "Refreshed summary." });
      const refreshed = parseWikiMarkdown(await read(target));
      expect(refreshed.frontmatter).toMatchObject({ status: "review", confidence: 0.7 });
      await mutate(config, { op: "synthesis", ...synthesis, status: "stale" });
      expect(parseWikiMarkdown(await read(target)).frontmatter.status).toBe("stale");
    }
  });

  it("normalizes entity mutation aliases and string lists", () => {
    expect(
      normalize({
        op: "entity",
        title: "Alpha Labs",
        entityType: "organization",
        canonicalId: "organization.alpha-labs",
        aliases: ["Alpha", " Alpha "],
        bestUsedFor: ["routing", " routing "],
      }),
    ).toMatchObject({
      op: "upsert_entity",
      title: "Alpha Labs",
      entityType: "organization",
      canonicalId: "organization.alpha-labs",
      aliases: ["Alpha"],
      bestUsedFor: ["routing"],
    });
  });

  it("upserts an entity by canonical id while preserving its path and human notes", async () => {
    const { rootDir, config } = await createVault({ prefix: "memory-wiki-entity-apply-" });

    const created = await mutate(config, {
      op: "upsert_entity",
      title: "Alpha Labs",
      entityType: "organization",
      canonicalId: "organization.alpha-labs",
      body: "Initial routing summary.",
      aliases: ["Alpha"],
      bestUsedFor: ["tenant routing"],
      notEnoughFor: ["legal approval"],
      privacyTier: "local-private",
      relationships: [
        {
          targetId: "entity.beta",
          targetTitle: "Beta",
          kind: "collaborates-with",
          confidence: 0.8,
        },
      ],
      sourceIds: ["source.alpha"],
      claims: [
        {
          id: "claim.alpha.routing",
          text: "Alpha Labs owns tenant routing.",
          status: "supported",
          confidence: 0.9,
          evidence: [{ sourceId: "source.alpha", lines: "4-8" }],
        },
      ],
    });

    expect(created.changed).toBe(true);
    expect(created.pagePath).toBe("entities/alpha-labs.md");
    expect(created.pageId).toBe("entity.alpha-labs");
    expect(created.compile.pageCounts.entity).toBe(1);

    const pagePath = path.join(rootDir, created.pagePath);
    const withNote = (await fs.readFile(pagePath, "utf8")).replace(
      "<!-- openclaw:human:start -->\n<!-- openclaw:human:end -->",
      "<!-- openclaw:human:start -->\nkeep this entity note\n<!-- openclaw:human:end -->",
    );
    await fs.writeFile(pagePath, withNote, "utf8");

    const updated = await mutate(config, {
      op: "upsert_entity",
      title: "Alpha Research Labs",
      entityType: "organization",
      canonicalId: "organization.alpha-labs",
      body: "Updated routing summary.",
      aliases: ["Alpha", "ARL"],
      bestUsedFor: ["research routing"],
    });

    expect(updated.pagePath).toBe(created.pagePath);
    expect(updated.pageId).toBe(created.pageId);
    const parsed = parseWikiMarkdown(await fs.readFile(pagePath, "utf8"));
    expect(parsed.frontmatter).toMatchObject({
      pageType: "entity",
      id: "entity.alpha-labs",
      title: "Alpha Research Labs",
      entityType: "organization",
      canonicalId: "organization.alpha-labs",
      aliases: ["Alpha", "ARL"],
      bestUsedFor: ["research routing"],
      notEnoughFor: ["legal approval"],
      privacyTier: "local-private",
    });
    expect(parsed.body).toContain("Updated routing summary.");
    expect(parsed.body).toContain("# Alpha Research Labs");
    expect(parsed.body).toContain("keep this entity note");
    expect(await fs.readdir(path.join(rootDir, "entities"))).toEqual(["alpha-labs.md", "index.md"]);
  });

  it("keeps title replacement out of handwritten Notes when the page heading is customized", async () => {
    const { config, page, read } = await createVault();
    const target = "entities/alpha.md";
    await page(
      target,
      {
        pageType: "entity",
        id: "entity.alpha",
        title: "Alpha",
        entityType: "organization",
        canonicalId: "organization.alpha",
      },
      "# Profile\n\n## Notes\n<!-- openclaw:human:start -->\n# Alpha\nKeep this note.\n<!-- openclaw:human:end -->\n",
    );

    const updated = await mutate(config, {
      op: "entity",
      title: "Beta",
      entityType: "organization",
      canonicalId: "organization.alpha",
    });

    expect(updated).toMatchObject({ pagePath: target, pageId: "entity.alpha" });
    const parsed = parseWikiMarkdown(await read(target));
    expect(parsed.frontmatter.title).toBe("Beta");
    expect(parsed.body).toContain("# Profile");
    expect(parsed.body).toContain("<!-- openclaw:human:start -->\n# Alpha\nKeep this note.");
    expect(parsed.body).not.toContain("# Beta");
  });

  it("rejects invalid entity relationship confidence before writing", async () => {
    const { rootDir } = await createVault({ prefix: "memory-wiki-entity-invalid-" });

    expect(() =>
      normalize({
        op: "upsert_entity",
        title: "Invalid Entity",
        entityType: "system",
        canonicalId: "system.invalid",
        relationships: [{ targetId: "entity.other", confidence: 2 }],
      }),
    ).toThrow("relationships[0].confidence must be a number between 0 and 1; received 2.");
    await expect(fs.stat(path.join(rootDir, "entities"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    {
      name: "non-string relationship field",
      input: { relationships: [{ targetId: 42, kind: "knows" }] },
      error: "relationships[0].targetId must be a non-empty string.",
    },
    {
      name: "non-number relationship confidence",
      input: { relationships: [{ targetId: "entity.other", confidence: "invalid" }] },
      error: "relationships[0].confidence must be a finite number.",
    },
    {
      name: "unsupported relationship field",
      input: { relationships: [{ targetId: "entity.other", unsupported: true }] },
      error: "relationships[0].unsupported is not supported.",
    },
    {
      name: "non-string person-card list entry",
      input: { personCard: { lane: "routing", emails: [42] } },
      error: "personCard.emails must be an array of non-empty strings.",
    },
    {
      name: "non-number person-card confidence",
      input: { personCard: { lane: "routing", confidence: "invalid" } },
      error: "personCard.confidence must be a finite number.",
    },
    {
      name: "unsupported person-card field",
      input: { personCard: { lane: "routing", unsupported: true } },
      error: "personCard.unsupported is not supported.",
    },
  ])("rejects malformed nested entity input: $name", ({ input, error }) => {
    expect(() =>
      normalize({
        op: "upsert_entity",
        title: "Invalid Entity",
        entityType: "system",
        canonicalId: "system.invalid",
        ...input,
      }),
    ).toThrow(error);
  });

  it("rejects a colliding entity identity without replacing the existing page", async () => {
    const { config, page, read } = await createVault();
    const target = "entities/alpha-labs.md";
    await page(target, {
      pageType: "entity",
      id: "entity.alpha-labs",
      title: "Existing Alpha",
      canonicalId: "organization.existing-alpha",
    });
    const original = await read(target);

    await expect(
      mutate(config, {
        op: "entity",
        title: "Alpha Labs",
        entityType: "organization",
        canonicalId: "organization.new-alpha",
      }),
    ).rejects.toThrow(
      "canonicalId organization.existing-alpha does not match organization.new-alpha",
    );
    await expect(read(target)).resolves.toBe(original);
  });

  it("preserves a malformed entity write target", async () => {
    const { config, write, read } = await createVault();
    const target = "entities/conflicted.md";
    const original =
      "---\n- pageType: entity\n  id: entity.conflicted\n---\n\n# Conflicted\n\nKeep this body.";
    await write(target, original);

    await expect(
      mutate(config, {
        op: "entity",
        title: "Conflicted",
        entityType: "system",
        canonicalId: "system.conflicted",
      }),
    ).rejects.toThrow("Wiki frontmatter must be a YAML mapping");
    await expect(read(target)).resolves.toBe(original);
  });

  it.each([
    [
      'pageType: synthesis\nid: synthesis.conflicted\nsourceIds:\n  - **MEMORY.md line 235**:"some quoted, value"',
      "Unexpected scalar",
    ],
    [
      "- pageType: synthesis\n  id: synthesis.conflicted",
      "Wiki frontmatter must be a YAML mapping",
    ],
  ])("preserves malformed write targets: %s (#96125)", async (frontmatter, error) => {
    const { config, write, read } = await createVault();
    const target = "syntheses/conflicted.md";
    const original = "---\n" + frontmatter + "\n---\n\n# Conflicted\n\nKeep this body.";
    await write(target, original);
    const mutation = { op: "create_synthesis", ...synthesis, title: "Conflicted" };
    await expect(mutate(config, mutation)).rejects.toThrow(error);
    await expect(read(target)).resolves.toBe(original);
  });

  it("preserves disjoint metadata updates from concurrent agent turns", async () => {
    const { config, page, read } = await createVault();
    const target = "entities/shared.md";
    await page(target, { pageType: "entity", id: "entity.shared", title: "Shared" });

    await Promise.all(
      [{ questions: ["Which agent owns the next action?"] }, { confidence: "0.9" }].map(
        (metadata) =>
          mutate(config, { op: "update_metadata", lookup: "entity.shared", ...metadata }),
      ),
    );

    const parsed = parseWikiMarkdown(await read(target));
    expect(parsed.frontmatter).toMatchObject({
      questions: ["Which agent owns the next action?"],
      confidence: 0.9,
    });
  });
});
