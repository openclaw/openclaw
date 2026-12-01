import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { createReport, createSkill } from "../pages/skills/view.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import { openFromForeground, scenario } from "./command-palette.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "command palette installed skill" });
const skill = createSkill({
  skillKey: "daily-brief",
  name: "Daily Brief",
  description: "Prepare a morning briefing from recent updates.",
  emoji: "🗓️",
  source: "openclaw-workspace",
  skillCard: { present: true, path: "/workspace/palette-fixture/skill-card.md", sizeBytes: 48 },
});
const refreshed = { ...skill, description: "Prepare a morning briefing from today's updates." };
const second = createSkill({ skillKey: "weekly-notes", name: "Weekly Notes" });
const report = createReport([skill, second]);
const heading = (page: Page, name: string) =>
  page.locator(".skills-detail-surface").getByRole("heading", { name, exact: true });

function installSkillsGateway(page: Page, cold = false) {
  const mock = scenario({
    "skills.status": report,
    "skills.skillCard": { skillKey: skill.skillKey, content: "Collect the day's briefing notes." },
  });
  return installMockGateway(page, {
    ...mock,
    deferredMethods: cold ? ["skills.status"] : undefined,
    operatorScopes: ["operator.admin"],
    featureMethods: [
      ...(mock.featureMethods ?? []),
      "skills.status",
      "skills.skillCard",
      "skills.update",
    ],
  });
}

async function capture(page: Page, target: Locator, stage: string, label: string) {
  if (process.env.OPENCLAW_CAPTURE_UI_PROOF !== "1") {
    return;
  }
  const frame = await takeControlUiScreenshotFrame(page, target, [target], {
    elements: [target],
    animations: "disabled",
  });
  await writeFile(path.join(suite.artifactDir, stage + "-clean.png"), frame.png);
  const annotated = await rasterizeProofAnnotations(suite.browser, {
    image: frame.png,
    viewport: page.viewportSize()!,
    scale: await page.evaluate(() => window.devicePixelRatio),
    annotations: [
      {
        kind: "outline",
        rect: frame.elements[0]!.bounds,
        text: label,
        labelAt: { x: 350, y: 690 },
        color: "#23a9ff",
      },
    ],
  });
  await writeFile(path.join(suite.artifactDir, stage + "-annotated.png"), annotated);
  console.info("Installed skill proof:", suite.artifactDir);
}

suite.define(() => {
  it("keeps the selected installed skill visible while the inventory read is pending", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const gateway = await installSkillsGateway(page);
        const { palette, input } = await openFromForeground(page, suite.server.baseUrl);
        await input.fill(skill.name);
        const result = palette.getByRole("option").filter({ hasText: skill.name });
        await result.getByText(skill.description, { exact: true }).waitFor();
        const initial = await gateway.waitForRequest("skills.status", {
          match: { agentId: "main" },
        });
        await gateway.deferNext("skills.status", { agentId: "main" });
        await gateway.deferNext("skills.skillCard", { agentId: "main", skillKey: skill.skillKey });
        await result.click();
        await page.waitForURL((url) => url.pathname === "/skills/installed/daily-brief");
        await gateway.waitForRequest("skills.status", {
          after: initial.index,
          match: { agentId: "main" },
        });
        const surface = page.locator(".skills-detail-surface");
        await heading(page, skill.name).waitFor({ timeout: 5_000 });
        await surface.getByText(skill.description, { exact: true }).waitFor();
        expect(await surface.locator(".skill-page__tile").textContent()).toBe(skill.emoji);
        expect(await surface.locator(".skill-page__byline").textContent()).toBe(skill.source);
        expect(await surface.getByRole("switch", { name: skill.name }).isDisabled()).toBe(true);
        const card = surface.locator(".skill-page__card-pending");
        await card.waitFor();
        expect(await surface.locator(".plugin-catalog-detail--loading").count()).toBe(0);
        await capture(
          page,
          surface.locator(".plugin-catalog-detail__hero"),
          "after",
          "The skill details stay visible while the card waits",
        );
        const before = await heading(page, skill.name).boundingBox();
        await gateway.resolveDeferred("skills.status", createReport([refreshed, second]));
        await surface.getByText(refreshed.description, { exact: true }).waitFor();
        await gateway.waitForRequest("skills.skillCard");
        expect(await heading(page, skill.name).boundingBox()).toEqual(before);
        await gateway.resolveDeferred("skills.skillCard", {
          skillKey: skill.skillKey,
          content: "Collect the day's briefing notes.",
        });
        await surface.getByText("Collect the day's briefing notes.", { exact: true }).waitFor();
        expect(await heading(page, skill.name).boundingBox()).toEqual(before);
      },
    ));

  it("uses the loading shell when opened directly without a palette selection", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const gateway = await installSkillsGateway(page, true);
        await page.goto(suite.server.baseUrl + "skills/installed/daily-brief?agent=main");
        await gateway.waitForRequest("skills.status");
        const surface = page.locator(".skills-detail-surface");
        await surface.locator(".plugin-catalog-detail--loading").waitFor();
        expect(await heading(page, skill.name).count()).toBe(0);
        await gateway.resolveDeferred("skills.status", report);
        await heading(page, skill.name).waitFor();
      },
    ));

  it("drops a selected preview on item changes or read errors", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const gateway = await installSkillsGateway(page);
        const surface = page.locator(".skills-detail-surface");
        const { palette, input } = await openFromForeground(page, suite.server.baseUrl);
        await input.fill(skill.name);
        const result = palette.getByRole("option").filter({ hasText: skill.name });
        await result.waitFor();
        await gateway.deferNext("skills.status", { agentId: "main" });
        await result.click();
        await heading(page, skill.name).waitFor();
        await page.keyboard.press("ControlOrMeta+K");
        await input.fill(second.name);
        await palette.getByRole("option").filter({ hasText: second.name }).click();
        await page.waitForURL((url) => url.pathname.endsWith("/weekly-notes"));
        await heading(page, skill.name).waitFor({ state: "hidden" });
        expect(await surface.getByRole("switch").count()).toBe(0);
        const failure = { code: "UNAVAILABLE", message: "Synthetic skill inventory unavailable" };
        await gateway.rejectDeferred("skills.status", failure);
        const error = surface.getByRole("alert").filter({ hasText: failure.message });
        await error.waitFor();
        expect(await surface.getByRole("switch").count()).toBe(0);
        await capture(
          page,
          error,
          "error",
          "The failed read replaces the preview; no controls remain",
        );
      },
    ));
});
