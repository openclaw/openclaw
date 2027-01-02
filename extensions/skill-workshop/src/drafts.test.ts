import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it } from "vitest";
import * as draftsModule from "./drafts.js";
import * as libraryModule from "./library.js";
import * as skillsRootModule from "./skills-root.js";
import { useWorkshopPluginScope } from "./test-support.js";

const { scoped } = useWorkshopPluginScope();
const { applyWorkshopDraft, listWorkshopDrafts, saveWorkshopDraft } = scoped(draftsModule);
const {
  archiveWorkshopSkill,
  createWorkshopSkill,
  listWorkshopChanges,
  restoreWorkshopSkill,
  viewWorkshopSkill,
  writeWorkshopSkillFile,
} = scoped(libraryModule);
const { resolveWorkshopDraftsDir, resolveWorkshopSkillsDir } = scoped(skillsRootModule);

const ctx = { config: {}, agentId: "main", actor: "user" as const };
const skillFile = (name: string, step: string) =>
  `---\nname: ${name}\ndescription: Deploy staging\n---\n\n1. ${step}\n`;

let state: OpenClawTestState;
beforeEach(async () => {
  state = await createOpenClawTestState({ layout: "state-only" });
  await createWorkshopSkill(ctx, {
    name: "deploy",
    content: skillFile("deploy", "Run make deploy."),
  });
});
afterEach(async () => {
  await state.cleanup();
});

it("records one undoable change when two clients apply the same draft", async () => {
  const id = await saveWorkshopDraft({}, "main", {
    name: "deploy",
    content: skillFile("deploy", "Run make ship."),
    reason: "target was renamed",
  });

  const results = await Promise.allSettled([
    applyWorkshopDraft(ctx, id),
    applyWorkshopDraft(ctx, id),
  ]);
  const writes = (await listWorkshopChanges("main", {})).filter(
    (change) => change.action === "write_file",
  );
  expect(writes).toEqual([
    expect.objectContaining({ action: "write_file", actor: "user", summary: "target was renamed" }),
  ]);
  expect(results).toEqual(
    expect.arrayContaining([
      { status: "fulfilled", value: writes },
      {
        status: "rejected",
        reason: expect.objectContaining({ message: expect.stringContaining(`No draft "${id}".`) }),
      },
    ]),
  );
  expect((await viewWorkshopSkill({}, "main", "deploy")).content).toContain("make ship");
  expect(await listWorkshopDrafts({}, "main")).toEqual([]);
  const versionId = writes[0]?.versionId;
  assert.ok(versionId, "the recorded change must identify its archived version");
  await restoreWorkshopSkill(ctx, { name: "deploy", versionId });
  expect((await viewWorkshopSkill({}, "main", "deploy")).content).toBe(
    skillFile("deploy", "Run make deploy."),
  );
});

it("applies a multi-file draft as one change that a single undo reverts", async () => {
  const instructions = path.join(resolveWorkshopSkillsDir({}, "main"), "deploy", "SKILL.md");
  await fs.chmod(instructions, 0o444);
  await archiveWorkshopSkill(ctx, { name: "deploy" });
  await restoreWorkshopSkill(ctx, { name: "deploy" });
  const draftDir = path.join(resolveWorkshopDraftsDir({}, "main"), "deploy-proposal-1");
  await fs.mkdir(path.join(draftDir, "references"), { recursive: true });
  await fs.writeFile(path.join(draftDir, "SKILL.md"), skillFile("deploy", "Run make ship."));
  await fs.writeFile(
    path.join(draftDir, "references", "rollback.md"),
    "Roll back with make undo.\n",
  );

  expect((await applyWorkshopDraft(ctx, "deploy-proposal-1")).map((c) => c.action)).toEqual([
    "write_file",
  ]);
  const applied = await viewWorkshopSkill({}, "main", "deploy");
  expect(applied.content).toContain("make ship");
  expect((await fs.stat(instructions)).mode & 0o777).toBe(
    process.platform === "win32" ? 0o666 : 0o444,
  );
  expect(applied.files).toEqual(["SKILL.md", "references/rollback.md"]);

  await restoreWorkshopSkill(ctx, { name: "deploy" });
  const restored = await viewWorkshopSkill({}, "main", "deploy");
  expect(restored.content).toContain("make deploy");
  expect(restored.files).toEqual(["SKILL.md"]);
});

it("refuses to apply a draft under another skill's name", async () => {
  const id = await saveWorkshopDraft({}, "main", {
    name: "deploy",
    content: skillFile("deploy", "Run make ship."),
  });
  await expect(applyWorkshopDraft(ctx, id, "release-notes")).rejects.toThrow(
    /is for skill "deploy", not "release-notes"/,
  );
  expect((await listWorkshopDrafts({}, "main")).map((draft) => draft.id)).toEqual([id]);
});

it("publishes a binary support asset byte for byte", async () => {
  const draftDir = path.join(resolveWorkshopDraftsDir({}, "main"), "deploy-proposal-png");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
  await fs.mkdir(path.join(draftDir, "assets"), { recursive: true });
  await fs.writeFile(path.join(draftDir, "SKILL.md"), skillFile("deploy", "Run make ship."));
  await fs.writeFile(path.join(draftDir, "assets", "logo.png"), png);

  await applyWorkshopDraft(ctx, "deploy-proposal-png");

  const live = path.join(resolveWorkshopSkillsDir({}, "main"), "deploy", "assets", "logo.png");
  expect((await fs.readFile(live)).equals(png)).toBe(true);
});

it("refuses a draft with a rejected support file before changing the skill", async () => {
  const draftDir = path.join(resolveWorkshopDraftsDir({}, "main"), "deploy-proposal-2");
  await fs.mkdir(path.join(draftDir, "scripts"), { recursive: true });
  await fs.writeFile(path.join(draftDir, "SKILL.md"), skillFile("deploy", "Run make ship."));
  await fs.writeFile(
    path.join(draftDir, "scripts", "deploy.sh"),
    `export TOKEN=ghp_${"A".repeat(30)}\n`,
  );

  await expect(applyWorkshopDraft(ctx, "deploy-proposal-2")).rejects.toThrow(/literal-secret/);
  expect((await viewWorkshopSkill({}, "main", "deploy")).content).toContain("make deploy");
  expect(await listWorkshopChanges("main", {})).toHaveLength(1);
  expect((await listWorkshopDrafts({}, "main")).map((draft) => draft.id)).toEqual([
    "deploy-proposal-2",
  ]);
});

it("keeps the live skill whole when a later draft file cannot be written", async () => {
  await writeWorkshopSkillFile(ctx, {
    name: "deploy",
    filePath: "references/notes.md",
    content: "notes\n",
  });
  const draftDir = path.join(resolveWorkshopDraftsDir({}, "main"), "deploy-proposal-3");
  await fs.mkdir(path.join(draftDir, "references", "notes.md"), { recursive: true });
  await fs.writeFile(path.join(draftDir, "SKILL.md"), skillFile("deploy", "Run make ship."));
  await fs.writeFile(path.join(draftDir, "references", "notes.md", "x.md"), "x\n");

  await expect(applyWorkshopDraft(ctx, "deploy-proposal-3")).rejects.toThrow();
  const live = await viewWorkshopSkill({}, "main", "deploy");
  expect(live.content).toContain("make deploy");
  expect(live.files).toEqual(["SKILL.md", "references/notes.md"]);
  expect(await listWorkshopChanges("main", {})).toHaveLength(2);

  await fs.unlink(path.join(draftDir, "references", "notes.md", "x.md"));
  const [change] = await applyWorkshopDraft(ctx, "deploy-proposal-3");
  expect(change?.action).toBe("write_file");
  expect((await viewWorkshopSkill({}, "main", "deploy")).content).toContain("make ship");
});

it("creates a new skill from a draft and leaves the inbox when a draft changes nothing", async () => {
  const created = await saveWorkshopDraft({}, "main", {
    name: "release-notes",
    content: skillFile("release-notes", "Group by impact."),
  });
  expect((await applyWorkshopDraft(ctx, created)).map((c) => c.action)).toEqual(["create"]);
  expect((await viewWorkshopSkill({}, "main", "release-notes")).content).toContain("Group by");

  const same = await saveWorkshopDraft({}, "main", {
    name: "deploy",
    content: skillFile("deploy", "Run make deploy."),
  });
  expect(await applyWorkshopDraft(ctx, same)).toEqual([]);
  expect(await listWorkshopDrafts({}, "main")).toEqual([]);
});

it("keeps a newer edit and the pending draft when Apply is refused", async () => {
  const content = skillFile("deploy", "Draft");
  const id = await saveWorkshopDraft({}, "main", { name: "deploy", content });
  const newer = skillFile("deploy", "Newer");
  await writeWorkshopSkillFile(ctx, { name: "deploy", filePath: "SKILL.md", content: newer });
  await expect(applyWorkshopDraft(ctx, id)).rejects.toThrow("Ask your agent to compare");
  expect((await viewWorkshopSkill({}, "main", "deploy")).content).toBe(newer);
  expect(await listWorkshopDrafts({}, "main")).toMatchObject([{ id }]);
  expect(await listWorkshopChanges("main", {})).toHaveLength(2);
});

it("serializes two different proposals for the same revision", async () => {
  const ids = await Promise.all(
    ["First", "Second"].map((step) =>
      saveWorkshopDraft({}, "main", { name: "deploy", content: skillFile("deploy", step) }),
    ),
  );
  const results = await Promise.allSettled(ids.map((id) => applyWorkshopDraft(ctx, id)));
  expect(results.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
  expect(await listWorkshopDrafts({}, "main")).toHaveLength(1);
});

it("allows a shorter proposal over instructions larger than the current read and write limits", async () => {
  const file = path.join(resolveWorkshopSkillsDir({}, "main"), "deploy", "SKILL.md");
  await fs.writeFile(file, skillFile("deploy", "a".repeat(1024 * 1024)));
  const config = {
    plugins: { entries: { "skill-workshop": { config: { maxSkillBytes: 1024 } } } },
  };
  const content = skillFile("deploy", "Short");
  const id = await saveWorkshopDraft(config, "main", { name: "deploy", content });
  await applyWorkshopDraft({ ...ctx, config }, id);
  expect(await fs.readFile(file, "utf8")).toBe(content);
});

it("keeps a replacement after a skill disappears and is recreated", async () => {
  const id = await saveWorkshopDraft({}, "main", {
    name: "deploy",
    content: skillFile("deploy", "Draft"),
  });
  await archiveWorkshopSkill(ctx, { name: "deploy" });
  await expect(applyWorkshopDraft(ctx, id)).rejects.toThrow("changed");
  await createWorkshopSkill(ctx, { name: "deploy", content: skillFile("deploy", "Replacement") });
  await expect(applyWorkshopDraft(ctx, id)).rejects.toThrow("changed");
});

it("still applies drafts with the previous id format", async () => {
  const dir = path.join(resolveWorkshopDraftsDir({}, "main"), "deploy-0123abcd");
  await fs.mkdir(dir, { recursive: true });
  const content = skillFile("deploy", "Old draft");
  await fs.writeFile(path.join(dir, "SKILL.md"), content);
  await applyWorkshopDraft(ctx, path.basename(dir));
  expect((await viewWorkshopSkill({}, "main", "deploy")).content).toBe(content);
});

it("consumes a draft without a write when another editor already made that change", async () => {
  const content = skillFile("deploy", "Same result");
  const id = await saveWorkshopDraft({}, "main", { name: "deploy", content });
  await writeWorkshopSkillFile(ctx, { name: "deploy", filePath: "SKILL.md", content });
  expect(await applyWorkshopDraft(ctx, id)).toEqual([]);
  expect(await listWorkshopDrafts({}, "main")).toEqual([]);
  expect(await listWorkshopChanges("main", {})).toHaveLength(2);
});
