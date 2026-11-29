import type { Page } from "playwright";
import { expect, it } from "vitest";
import type {
  SkillsLibraryListResult,
  SkillsLibraryReceipt,
} from "../../../packages/gateway-protocol/src/index.ts";
import { answerConfirmModal } from "../test-helpers/control-ui-e2e-readiness.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { buildSkillLibraryMock } from "../test-helpers/skill-library-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { expectNoRequests, expectRequestCount } from "./workspace-terminal.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Custom skill libraries" });
const [own, shared, team] = buildSkillLibraryMock();
const list: SkillsLibraryListResult = {
  entries: [own.entry, shared.entry, team.entry],
  profileId: "profile-alice",
  multipleProfiles: true,
  defaultTarget: "personal",
  canManageWorkspace: false,
  defaultSelectionLimit: 64,
};
const published: SkillsLibraryReceipt = {
  state: "published",
  target: "personal",
  entry: { ...own.entry, revision: "2".repeat(64) },
  sessionActivation: "new-sessions",
  nextAction: "Refresh explicitly in existing sessions.",
};
const status = {
  workspaceDir: "/tmp/synthetic-workspace",
  managedSkillsDir: "/tmp/synthetic-skills",
  skills: [],
};

function libraryGateway(page: Page, methodResponses: Record<string, unknown> = {}) {
  return installMockGateway(page, {
    operatorScopes: ["operator.read", "operator.write"],
    methodResponses: {
      "skills.library.list": list,
      "skills.status": status,
      "skills.library.save": published,
      ...methodResponses,
    },
  });
}

const newSkill = (files: Array<{ path: string; content: string; encoding: "utf8" }> = []) => ({
  slug: "release-notes",
  content: own.content,
  files,
  expectedRevision: null,
});

async function openSkillSettings(page: Page) {
  await page.goto(`${suite.server.baseUrl}skills`);
  await page.getByRole("button", { name: "Skill settings", exact: true }).click();
  await page.waitForURL(`${suite.server.baseUrl}settings/skills?agent=main`);
}

// Phone widths keep the library's page actions in a menu.
async function openLibraryAction(page: Page, name: "Create skill" | "Import skill") {
  if ((page.viewportSize()?.width ?? 0) <= 640) {
    await page.getByRole("button", { name: "More actions", exact: true }).click();
    await page.getByRole("menuitem", { name, exact: true }).click();
    return;
  }
  await page.getByRole("button", { name, exact: true }).click();
}

async function expectLibraryDialogOpen(page: Page) {
  const dialog = page.locator("openclaw-modal-dialog dialog");
  await dialog.evaluate(async (element) => {
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  });
  expect(await dialog.isVisible()).toBe(true);
}

async function expectSkillNameValidation(page: Page) {
  await expectLibraryDialogOpen(page);
  const input = page.getByLabel("Skill name", { exact: true });
  await input.hover();
  await page
    .locator("openclaw-tooltip[open] .tooltip-content")
    .getByText("Use 1–63 lowercase letters, digits, or hyphens; start with a letter or digit.", {
      exact: true,
    })
    .waitFor({ state: "visible" });
  for (const [name, valid] of [
    ["a", true],
    ["0", true],
    ["a--", true],
    ["a".repeat(63), true],
    ["", false],
    ["UPPER", false],
    ["has space", false],
    ["under_score", false],
    ["é", false],
    ["-leading", false],
  ] as const) {
    await input.fill(name);
    expect(await input.evaluate((element: HTMLInputElement) => element.checkValidity()), name).toBe(
      valid,
    );
  }
}

suite.define(() => {
  it.each([
    ["success", 1280],
    ["failure", 390],
  ] as const)(
    "keeps a new draft editable during a library refresh (%s)",
    async (outcome, width) => {
      await suite.withPage(
        { viewport: { width, height: 900 }, locale: "en-US" },
        async ({ page }) => {
          const gateway = await libraryGateway(page);
          await openSkillSettings(page);
          await page.getByRole("button", { name: /release-notes Draft concise/u }).waitFor();
          const method = "skills.library.list";
          const before = (await gateway.getRequests(method)).length;
          await gateway.deferNext(method);
          const refresh = page.getByRole("button", { name: "Refresh", exact: true });
          await refresh.click();
          await expectRequestCount(gateway, method, before + 1);
          expect(await refresh.isDisabled()).toBe(true);
          await refresh.click({ force: true });

          const field = page.getByLabel("Skill name", { exact: true });
          const editor = page.getByLabel("SKILL.md", { exact: true });
          const save = page.getByRole("button", { name: "Save skill", exact: true });
          await openLibraryAction(page, "Create skill");
          const name = "handoff-checklist";
          const content = "# Shift handoff\n\nList open incidents, owners, and next steps.";
          await field.fill(name);
          await editor.fill(content);
          expect(await save.isDisabled()).toBe(true);
          await editor.press("Control+Enter");
          expect(await gateway.getRequests("skills.library.save")).toHaveLength(0);
          expect(await gateway.getRequests(method)).toHaveLength(before + 1);
          if (outcome === "success") {
            await gateway.resolveDeferred(method, list);
          } else {
            await gateway.rejectDeferred(method, {
              code: "UNAVAILABLE",
              message: "Library refresh unavailable",
            });
            await page
              .getByRole("alert")
              .filter({ hasText: "Library refresh unavailable" })
              .waitFor();
          }
          await expect.poll(() => save.isEnabled()).toBe(true);
          expect(await field.inputValue()).toBe(name);
          expect(await editor.inputValue()).toBe(content);
          expect(await gateway.getRequests("skills.library.save")).toHaveLength(0);
        },
      );
    },
  );

  it("keeps a long supporting-file path and its editor inside the phone dialog", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      const path =
        "references/release_engineering/regional_rollout/service_compatibility_verification_checklist.md";
      await libraryGateway(page, {
        "skills.library.read": {
          ...own,
          files: [{ path, encoding: "utf8", content: "Compare versions.", executable: false }],
        },
      });
      await openSkillSettings(page);
      await page.getByRole("button", { name: /release-notes Draft concise/u }).click();
      await page.getByLabel("File", { exact: true }).selectOption(path);
      const editor = page.getByLabel(path, { exact: true });
      expect(await editor.inputValue()).toBe("Compare versions.");
      const fits = await editor.evaluate((el) => {
        const body = el.closest(".oc-dialog__body")!;
        const field = el.closest("label")!;
        const range = document.createRange();
        range.selectNodeContents(field.querySelector("span")!);
        return (
          body.scrollWidth <= body.clientWidth + 1 &&
          Array.from(range.getClientRects()).every(
            (rect) => rect.right <= el.getBoundingClientRect().right + 1,
          )
        );
      });
      expect(fits).toBe(true);
    });
  });

  it("closes an existing skill without a discard warning after its edit is reverted", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        await libraryGateway(page, { "skills.library.read": own });
        await openSkillSettings(page);
        await page.getByRole("button", { name: /release-notes Draft concise/u }).click();
        const editor = page.getByLabel("SKILL.md", { exact: true });
        await expect.poll(() => editor.inputValue()).toBe(own.content);
        await editor.fill(own.content + "\nTemporary edit");
        await editor.fill(own.content);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        const confirmation = page.getByText("Discard your unsaved skill changes?", { exact: true });
        await expect
          .poll(async () => !(await editor.isVisible()) || (await confirmation.isVisible()))
          .toBe(true);
        expect(await confirmation.count()).toBe(0);
        expect(await editor.isVisible()).toBe(false);
      },
    );
  });

  it("saves and edits an operator's complete bundle, preserving a stale draft on a narrow viewport", async () => {
    await suite.withPage({ viewport: { width: 375, height: 844 } }, async ({ page }) => {
      const gateway = await libraryGateway(page, { "skills.library.read": own });
      await openSkillSettings(page);
      await openLibraryAction(page, "Create skill");
      await expectSkillNameValidation(page);
      await page.getByLabel("Skill name", { exact: true }).fill("a".repeat(64));
      expect(await page.getByLabel("Skill name", { exact: true }).inputValue()).toBe(
        "a".repeat(63),
      );
      await page.getByLabel("Skill name", { exact: true }).fill("release-notes");
      await page.getByLabel("SKILL.md", { exact: true }).fill(own.content);
      await page.getByLabel("SKILL.md", { exact: true }).press("Control+Enter");
      expect((await gateway.waitForRequest("skills.library.save")).params).toEqual(newSkill());
      await page.getByText(/Saved release-notes to personal library/u).waitFor();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByRole("button", { name: /release-notes Draft concise/u }).click();
      expect((await gateway.waitForRequest("skills.library.read")).params).toEqual({
        skillId: own.entry.skillId,
      });
      await expect
        .poll(() => page.getByLabel("SKILL.md", { exact: true }).inputValue())
        .toBe(own.content);
      const currentRevision = "b".repeat(64);
      const externalContent = `${own.content}\nSaved by another editor.\n`;
      await gateway.setMethodResponse("skills.library.read", {
        ...own,
        entry: { ...own.entry, revision: currentRevision },
        content: externalContent,
      });
      await page.getByLabel("File", { exact: true }).selectOption("references/checklist.md");
      expect(
        await page.getByLabel("references/checklist.md", { exact: true }).inputValue(),
      ).toContain("Confirm the behavior");
      await page.getByLabel("File", { exact: true }).selectOption("assets/sample.bin");
      await page.getByText(/original bytes are preserved/u).waitFor();
      await page.getByLabel("Executable supporting file").check();
      await page.getByLabel("File", { exact: true }).selectOption("SKILL.md");
      const draft = `${own.content}\nKeep this draft.\n`;
      await page.getByLabel("SKILL.md", { exact: true }).fill(draft);
      await page.keyboard.press("Escape");
      await answerConfirmModal(page, "Discard your unsaved skill changes?", "Cancel");
      await expectLibraryDialogOpen(page);
      expect(await page.getByLabel("SKILL.md", { exact: true }).inputValue()).toBe(draft);
      await gateway.deferNext("skills.library.save");
      await page.getByRole("button", { name: "Save skill", exact: true }).click();
      await expectRequestCount(gateway, "skills.library.save", 2);
      const saves = await gateway.getRequests("skills.library.save");
      expect(await page.getByRole("button", { name: "Close", exact: true }).isDisabled()).toBe(
        true,
      );
      await page.keyboard.press("Escape");
      await expectLibraryDialogOpen(page);
      expect(saves[1]?.params).toEqual({
        skillId: own.entry.skillId,
        slug: own.entry.slug,
        expectedRevision: own.entry.revision,
        content: draft,
        files: own.files
          .filter((file) => file.path === "assets/sample.bin")
          .map(({ path, content, encoding }) => ({ path, content, encoding, executable: true })),
        retainFiles: ["references/checklist.md"],
      });
      await gateway.rejectDeferred("skills.library.save", {
        code: "INVALID_REQUEST",
        message: "Concurrent update",
        details: { code: "SKILL_LIBRARY_CONFLICT", currentRevision },
      });
      await page.getByRole("alert").filter({ hasText: "Your draft is preserved" }).waitFor();
      expect(await page.getByLabel("SKILL.md", { exact: true }).inputValue()).toBe(draft);
      const form = page.locator("form.skill-library-dialog");
      expect(
        await form.evaluate(
          (element) => element.clientWidth > 0 && element.scrollWidth <= element.clientWidth + 1,
        ),
      ).toBe(true);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await answerConfirmModal(page, "Discard your unsaved skill changes?", "Discard");
      await openLibraryAction(page, "Import skill");
      const importer = page.locator("openclaw-modal-dialog");
      await importer.getByLabel("Skill name", { exact: true }).waitFor();
      expect(await importer.getByLabel("Skill name", { exact: true }).inputValue()).toBe("");
      expect(await importer.getByRole("alert").allTextContents()).toEqual([]);
      expect(await importer.getByRole("status").allTextContents()).toEqual([]);
      expect(
        await importer
          .locator(".oc-dialog__body")
          .evaluate(
            (element) => element.clientWidth > 0 && element.scrollWidth <= element.clientWidth + 1,
          ),
      ).toBe(true);
      await importer.getByLabel("Skill name", { exact: true }).fill("abandoned-import");
      await importer.locator('input[name="library-import-files"]').setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Missing SKILL.md"),
      });
      await importer.getByRole("button", { name: "Import skill", exact: true }).click();
      await importer.getByRole("alert").waitFor();
      await importer.getByRole("button", { name: "Close", exact: true }).click();
      await openLibraryAction(page, "Import skill");
      await importer.getByLabel("Skill name", { exact: true }).waitFor();
      expect(await importer.getByLabel("Skill name", { exact: true }).inputValue()).toBe("");
      expect(await importer.getByRole("alert").count()).toBe(0);
      expect(
        await importer.getByRole("button", { name: "Import skill", exact: true }).isDisabled(),
      ).toBe(true);
      await importer.getByRole("button", { name: "Close", exact: true }).click();
      await openLibraryAction(page, "Create skill");
      expect(await page.getByLabel("SKILL.md", { exact: true }).inputValue()).toBe("");
      expect(await page.locator("openclaw-modal-dialog").getByRole("alert").count()).toBe(0);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByRole("button", { name: /release-notes Draft concise/u }).click();
      await expect
        .poll(() => page.getByLabel("SKILL.md", { exact: true }).inputValue())
        .toBe(externalContent);
      await expectNoRequests(gateway, [
        "skills.install",
        "skills.update",
        "config.patch",
        "skills.library.activate",
      ]);
    });
  });

  it.each([1280, 375])(
    "keeps the file picker aligned through add, select, delete and keyboard save at %ipx",
    async (width) => {
      await suite.withPage({ viewport: { width, height: 900 } }, async ({ page }) => {
        const gateway = await libraryGateway(page);
        await openSkillSettings(page);
        await openLibraryAction(page, "Create skill");
        await page.getByLabel("Skill name", { exact: true }).fill("release-notes");
        const skill = page.getByLabel("SKILL.md", { exact: true });
        await skill.fill(own.content);
        await page.getByLabel("New text file path", { exact: true }).fill("references/lilac.txt");
        await page.getByRole("button", { name: "Add file", exact: true }).press("Enter");
        const support = page.getByLabel("references/lilac.txt", { exact: true });
        await support.fill("Supporting instructions.\n");
        const picker = page.getByLabel("File", { exact: true });
        expect(await picker.inputValue()).toBe("references/lilac.txt");
        expect(await support.inputValue()).toBe("Supporting instructions.\n");
        await support.press("Control+Enter");
        expect((await gateway.waitForRequest("skills.library.save")).params).toEqual(
          newSkill([
            {
              path: "references/lilac.txt",
              content: "Supporting instructions.\n",
              encoding: "utf8",
            },
          ]),
        );
        await page.getByText(/Saved release-notes to personal library/u).waitFor();
        expect(await picker.inputValue()).toBe("references/lilac.txt");
        expect(await support.inputValue()).toBe("Supporting instructions.\n");
        await picker.selectOption("SKILL.md");
        expect(await skill.inputValue()).toBe(own.content);
        await picker.selectOption("references/lilac.txt");
        expect(await support.inputValue()).toBe("Supporting instructions.\n");
        const deleteFile = page.getByRole("button", { name: "Delete file", exact: true });
        // The saved receipt precedes refresh completion; press() does not wait for enabled controls.
        await expect.poll(() => deleteFile.isEnabled()).toBe(true);
        await deleteFile.press("Enter");
        await answerConfirmModal(page, /^Remove references\/lilac\.txt from/u, "Remove");
        await picker.locator('option[value="references/lilac.txt"]').waitFor({ state: "detached" });
        expect(await picker.inputValue()).toBe("SKILL.md");
        expect(await skill.inputValue()).toBe(own.content);
        expect(await picker.locator('option[value="references/lilac.txt"]').count()).toBe(0);
        await skill.press("Control+Enter");
        await expectRequestCount(gateway, "skills.library.save", 2);
        expect((await gateway.getRequests("skills.library.save"))[1]?.params).toEqual({
          skillId: published.entry.skillId,
          expectedRevision: published.entry.revision,
          slug: "release-notes",
          content: own.content,
          files: [],
        });
      });
    },
  );

  it("imports local support files privately and keeps shared entries read-only", async () => {
    await suite.withPage({}, async ({ page }) => {
      const gateway = await libraryGateway(page, {
        "skills.library.save": { ...published, entry: { ...published.entry, slug: "checklist" } },
        "skills.library.read": {
          cases: [
            { match: { skillId: shared.entry.skillId }, response: shared },
            { match: { skillId: team.entry.skillId }, response: team },
          ],
        },
      });
      await openSkillSettings(page);
      await openLibraryAction(page, "Import skill");
      await expectSkillNameValidation(page);
      await page.getByLabel("Skill name", { exact: true }).fill("a".repeat(64));
      expect(
        await page
          .getByLabel("Skill name", { exact: true })
          .evaluate((element: HTMLInputElement) => element.checkValidity()),
      ).toBe(false);
      await page.getByLabel("Skill name", { exact: true }).fill("checklist");
      const chooseFiles = page.getByRole("button", { name: "Choose files", exact: true });
      const [fileChooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        chooseFiles.press("Enter"),
      ]);
      const selectedFiles = [
        { name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from(own.content) },
        { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("untouched\r\n") },
      ];
      await fileChooser.setFiles(selectedFiles);
      await page.getByText("2 files · SKILL.md, notes.txt", { exact: true }).waitFor();
      const importSkill = page
        .locator("openclaw-modal-dialog")
        .getByRole("button", { name: "Import skill", exact: true });
      await page.getByRole("button", { name: "Clear", exact: true }).click();
      expect(await importSkill.isDisabled()).toBe(true);
      expect(await page.getByText(/SKILL.md, notes.txt/u).count()).toBe(0);
      expect(await gateway.getRequests("skills.library.save")).toHaveLength(0);
      const [reselection] = await Promise.all([
        page.waitForEvent("filechooser"),
        chooseFiles.press("Enter"),
      ]);
      await reselection.setFiles(selectedFiles);
      await importSkill.click();
      await page.getByRole("button", { name: "Save skill", exact: true }).click();
      expect((await gateway.waitForRequest("skills.library.save")).params).toMatchObject({
        expectedRevision: null,
        slug: "checklist",
        files: [
          {
            path: "notes.txt",
            content: Buffer.from("untouched\r\n").toString("base64"),
            encoding: "base64",
          },
        ],
      });
      await page.getByText(/Saved checklist to personal library/u).waitFor();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.getByRole("radio", { name: "Team", exact: true }).click();
      await page.getByRole("button", { name: /release-notes Prepare the team's/u }).click();
      await page.getByText(/only its owner or an authorized admin/u).waitFor();
      // The read-only checks can finish while the reader is still animating in.
      await expectLibraryDialogOpen(page);
      expect(await page.getByRole("button", { name: "Transfer to team" }).count()).toBe(0);
      expect(await page.getByRole("button", { name: "Share with team" }).count()).toBe(0);
      expect(await page.getByRole("button", { name: "Save skill", exact: true }).count()).toBe(0);
      expect(await page.getByLabel("Executable supporting file").count()).toBe(0);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.locator("openclaw-modal-dialog").waitFor({ state: "detached" });
      await page.getByRole("button", { name: /support-triage Turn a support report/u }).click();
      await page
        .getByText(`Team · revision ${team.entry.revision.slice(0, 8)}`, { exact: true })
        .waitFor();
      expect(await page.getByText(team.entry.skillId, { exact: true }).isVisible()).toBe(false);
      await page.getByText("Skill details", { exact: true }).click();
      await page.getByText(team.entry.skillId, { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Save skill", exact: true }).count()).toBe(0);
      await expectNoRequests(gateway, ["skills.install", "skills.update"]);
    });
  });

  it("uploads chosen ZIP bytes privately and reports the committed library", async () => {
    await suite.withPage({}, async ({ page }) => {
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      const bytes = Buffer.from([80, 75, 3, 4, 0, 255, 13, 10]);
      const uploadId = "44444444-4444-4444-8444-444444444444";
      const gateway = await installMockGateway(page, {
        operatorScopes: ["operator.read", "operator.write"],
        methodResponses: {
          "skills.library.list": list,
          "skills.library.upload": {
            cases: [
              {
                match: { action: "begin" },
                response: { uploadId, offset: 0, maxChunkBytes: 256000 },
              },
              {
                match: { action: "chunk" },
                response: { uploadId, offset: bytes.length, maxChunkBytes: 256000 },
              },
              { match: { action: "commit" }, response: published },
            ],
          },
        },
      });
      await openSkillSettings(page);
      await openLibraryAction(page, "Import skill");
      await page.getByLabel("Skill name", { exact: true }).fill("release-notes");
      await page
        .locator('input[name="library-import-files"]')
        .setInputFiles({ name: "release-notes.zip", mimeType: "application/zip", buffer: bytes });
      expect(await gateway.getRequests("skills.library.upload")).toHaveLength(0);
      await gateway.deferNext("skills.library.upload");
      await page
        .locator("openclaw-modal-dialog")
        .getByRole("button", { name: "Import skill", exact: true })
        .click();
      await gateway.waitForRequest("skills.library.upload");
      await page.keyboard.press("Escape");
      await expectLibraryDialogOpen(page);
      await gateway.resolveDeferred("skills.library.upload", {
        uploadId,
        offset: 0,
        maxChunkBytes: 256000,
      });
      await page.getByText(/Saved release-notes to personal library/u).waitFor();
      const requests = await gateway.getRequests("skills.library.upload");
      expect(requests.map((request) => request.params)).toEqual([
        {
          action: "begin",
          slug: "release-notes",
          sizeBytes: bytes.length,
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
        { action: "chunk", uploadId, offset: 0, data: bytes.toString("base64") },
        { action: "commit", uploadId },
      ]);
      await expectNoRequests(gateway, ["skills.install", "skills.library.save"]);
      expect(pageErrors).toEqual([]);
    });
  });

  it("uses stable identity for share, transfer, rollback, and removal receipts", async () => {
    await suite.withPage({}, async ({ page }) => {
      const oldRevision = "0".repeat(64);
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "skills.library.list": { ...list, canManageWorkspace: true },
          "skills.status": status,
          "skills.library.read": {
            ...own,
            revisions: [...own.revisions, { revision: oldRevision, createdAt: 1 }],
          },
          "skills.library.mutate": published,
        },
      });
      await openSkillSettings(page);
      await page.getByRole("button", { name: /release-notes Draft concise/u }).click();
      await page.getByRole("button", { name: "Share with team", exact: true }).click();
      expect((await gateway.waitForRequest("skills.library.mutate")).params).toMatchObject({
        skillId: own.entry.skillId,
        expectedRevision: own.entry.revision,
        action: "share",
      });
      await page.getByText(/Saved release-notes to personal library/u).waitFor();
      const restored = { ...published.entry, revision: oldRevision };
      await gateway.setMethodResponse("skills.library.mutate", { ...published, entry: restored });
      await gateway.setMethodResponse("skills.library.read", {
        ...own,
        entry: restored,
        content: `${own.content}Restored instructions.\n`,
      });
      await page.getByLabel("Retained revision").selectOption(oldRevision);
      await page.getByRole("button", { name: "Restore revision" }).click();
      await expectRequestCount(gateway, "skills.library.mutate", 2);
      expect((await gateway.getRequests("skills.library.mutate"))[1]?.params).toMatchObject({
        skillId: own.entry.skillId,
        action: "rollback",
        revision: oldRevision,
      });
      await expect
        .poll(() => page.getByLabel("SKILL.md", { exact: true }).inputValue())
        .toContain("Restored instructions.");
      expect((await gateway.getRequests("skills.library.read"))[1]?.params).toEqual({
        skillId: own.entry.skillId,
        revision: oldRevision,
      });
      await gateway.setMethodResponse("skills.library.mutate", {
        ...published,
        target: "team",
        entry: { ...published.entry, ownerProfileId: null, ownerLabel: "Team", shared: true },
      });
      await page.getByRole("button", { name: "Transfer to team", exact: true }).click();
      await answerConfirmModal(
        page,
        "Transfer release-notes to team ownership?",
        "Transfer to team",
      );
      await page.getByText(/Saved release-notes to team library/u).waitFor();
      await page
        .getByText(`Team · revision ${published.entry.revision.slice(0, 8)}`, { exact: true })
        .waitFor();
      const disabledNotice =
        "Disabled for new-session defaults. Existing sessions retain their selected revision; explicit attachment remains available.";
      await gateway.setMethodResponse("skills.library.mutate", {
        ...published,
        target: "team",
        entry: {
          ...published.entry,
          ownerProfileId: null,
          ownerLabel: "Team",
          shared: true,
          enabled: false,
        },
        nextAction: disabledNotice,
      });
      await page.getByRole("button", { name: "Disable", exact: true }).click();
      await page.getByText(disabledNotice, { exact: false }).waitFor();
      expect(await page.getByText(/Available in new sessions/u).count()).toBe(0);
      await page.getByRole("button", { name: "Enable", exact: true }).waitFor();
      await gateway.setMethodResponse("skills.library.mutate", {
        ...published,
        state: "removed",
        target: "team",
        entry: { ...published.entry, removed: true, ownerProfileId: null, ownerLabel: "Team" },
        nextAction:
          "Existing sessions retain their pinned revision. Create a new skill to add it to future sessions.",
      });
      await page.getByRole("button", { name: "Remove skill", exact: true }).click();
      await answerConfirmModal(page, "Remove release-notes from the library?", "Remove skill");
      await page.getByText(/Removed release-notes from team library/u).waitFor();
      expect(
        (await gateway.getRequests("skills.library.mutate")).map(
          (request) => (request.params as { action: string }).action,
        ),
      ).toEqual(["share", "rollback", "transfer", "disable", "remove"]);
    });
  });
});
