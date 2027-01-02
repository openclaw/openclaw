import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI skill references" });
const command = (name: string, skillDisplayName?: string) => ({
  acceptsArgs: Boolean(skillDisplayName),
  description: name,
  name,
  scope: "both",
  source: skillDisplayName ? "skill" : "native",
  ...(skillDisplayName
    ? { skillDisplayName, skillReferenceable: true, skillModelVisible: true }
    : {}),
});

suite.define(() => {
  it("references multiple skills inside a normal prompt and sends their raw names", async () => {
    const artifactDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim()
      ? createControlUiE2eArtifactDir("chat-skill-references")
      : undefined;
    const viewport = { width: 1280, height: 900 };
    await suite.withPage(
      {
        viewport,
        ...(artifactDir ? { recordVideo: { dir: artifactDir, size: viewport } } : {}),
      },
      async ({ page }) => {
        const commands = [
          { ...command("autoreview", "Mu\u0308nchen"), skillModelVisible: false },
          command("technical_documentation", "Home Caf\u00e9"),
          command("status_report", "Status Report"),
          {
            ...command("bundle_review", "Bundle Review"),
            skillModelVisible: false,
            skillReferenceable: false,
          },
          command("status"),
        ];
        const gateway = await installMockGateway(page, {
          deferredMethods: ["chat.send"],
          methodResponses: {
            "chat.startup": {
              messages: [],
              metadata: { commands, models: [] },
              sessionId: "skill-reference-session",
              thinkingLevel: null,
            },
            "commands.list": { commands },
          },
        });

        await page.goto(`${suite.server.baseUrl}chat`);
        await gateway.waitForRequest("sessions.messages.subscribe");
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        const rich = page.locator(".agent-chat__composer-combobox [data-composer-editor]");
        const active = () =>
          page.locator(
            ".agent-chat__composer-combobox textarea:visible, .agent-chat__composer-combobox [data-composer-editor]",
          );
        const draft = (value: string) => expect.poll(() => composer.inputValue()).toBe(value);
        const screenshot = async (name: string, target: Locator) => {
          if (artifactDir) {
            await writeFile(
              path.join(artifactDir, name),
              await takeControlUiViewportScreenshot(page, page.locator(".shell"), [target]),
            );
          }
        };
        await active().fill("$");
        const picker = page.getByRole("listbox", { name: "Skill references" });
        await picker.waitFor({ state: "visible" });
        await screenshot("skill-reference-manual-only.png", picker);
        await expect
          .poll(() => picker.getByRole("option").allTextContents())
          .toContainEqual(expect.stringContaining("Mu\u0308nchen"));
        expect(await picker.getByRole("option").allTextContents()).not.toContainEqual(
          expect.stringContaining("Bundle Review"),
        );
        await active().fill("Review this with $m\u00fcnchen");
        await expect
          .poll(() => picker.getByRole("option").allTextContents())
          .toEqual([expect.stringContaining("Mu\u0308nchen")]);
        await screenshot("skill-reference-picker.png", picker);
        await active().press("Enter");
        const firstSkillDraft = "Review this with $autoreview ";
        await draft(firstSkillDraft);
        await rich.and(page.locator(":focus")).waitFor();
        await page.keyboard.insertText("and $cafe\u0301");
        await expect.poll(() => picker.getByRole("option").count()).toBe(1);
        await active().press("Tab");
        await draft("Review this with $autoreview and $technical_documentation ");
        await screenshot("skill-references-selected.png", active());

        await page.getByRole("button", { name: "Send message" }).click();
        const request = await gateway.waitForRequest("chat.send");
        expect(request.params).toMatchObject({
          message: "Review this with $autoreview and $technical_documentation",
        });

        await active().fill("Print $HOME");
        await expect.poll(() => picker.count()).toBe(0);
        await active().fill("Review this with /bundle_review");
        await expect
          .poll(() => page.getByRole("listbox", { name: "Slash commands" }).count())
          .toBe(0);
        await active().fill("/bundle_review");
        await expect
          .poll(() => page.getByRole("option", { name: /bundle_review/u }).count())
          .toBe(1);
        await active().fill("Review this with /auto");
        const slashPicker = page.getByRole("listbox", { name: "Slash commands" });
        await slashPicker.waitFor({ state: "visible" });
        await expect.poll(() => slashPicker.getByRole("option").count()).toBe(1);
        await active().press("Enter");
        await draft(firstSkillDraft);

        await rich.fill("/");
        await slashPicker.waitFor({ state: "visible" });
        await expect
          .poll(() => page.getByRole("option", { name: /^(?:\/status|Status Report)\b/u }).count())
          .toBe(2);

        const slashOptions = slashPicker.getByRole("option");
        await active().fill("/sta");
        await expect
          .poll(async () => {
            const names = await slashOptions.locator(".slash-menu-name").allTextContents();
            return { first: names[0], last: names.at(-1) };
          })
          .toEqual({ first: "/status", last: "Status Report" });
        await active().press("Tab");
        await draft("/status");
      },
    );
  });

  it.each([
    {
      invocation: "/review-pr",
      label: "Review PR",
      prompt:
        "check /usr/local/bin and/or https://example.com/review-pr $100 $HOME `/review-pr` $status_report",
    },
    {
      invocation: "/skill status-report",
      label: "Status Report",
      prompt: "summarize",
      expected: "/skill Status Report summarize",
    },
    {
      invocation: "/review-pr:",
      label: "Review PR",
      prompt: "check this",
      expected: "Review PR: check this",
    },
    {
      invocation: "/skill:status-report",
      label: "Status Report",
      prompt: "summarize",
      expected: "/skill:Status Report summarize",
    },
    {
      invocation: "/skill\n\nstatus-report",
      label: "Status Report",
      prompt: "summarize",
      expected: "/skill Status Report summarize",
    },
  ])(
    "decorates $invocation in the composer and sent bubble without rewriting the request",
    async ({ invocation, label, prompt, expected }) => {
      const artifactDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim()
        ? createControlUiE2eArtifactDir("chat-slash-skill-references")
        : undefined;
      const viewport = { width: 1280, height: 800 };
      await suite.withPage({ viewport }, async ({ page }) => {
        const commands = [
          command("review-pr", "Review PR"),
          { ...command("status_report_2", "Status Report"), skillName: "status_report" },
          command("new"),
        ];
        const gateway = await installMockGateway(page, {
          methodResponses: {
            "chat.startup": {
              messages: [],
              metadata: { commands, models: [] },
              sessionId: "slash-skill-reference-session",
              thinkingLevel: null,
            },
            "commands.list": { commands },
          },
        });

        await page.goto(`${suite.server.baseUrl}chat`);
        await gateway.waitForRequest("sessions.messages.subscribe");
        const combobox = page.locator(".agent-chat__composer-combobox");
        const composer = combobox.locator("textarea");
        const rich = combobox.locator("[data-composer-editor]");
        const active = () => combobox.locator("textarea:visible, [data-composer-editor]");
        const composerChips = combobox.locator(".chat-composer-skill");
        const draft = (value: string) => expect.poll(() => composer.inputValue()).toBe(value);
        const screenshot = async (name: string, target: Locator) => {
          if (artifactDir) {
            await writeFile(
              path.join(artifactDir, name),
              await takeControlUiViewportScreenshot(page, page.locator(".shell"), [target]),
            );
          }
        };

        const message = `${invocation} ${prompt}`;
        const baseBox = await combobox.boundingBox();
        if (invocation === "/review-pr") {
          await active().fill(invocation);
          await page.getByRole("listbox", { name: "Slash commands" }).waitFor();
          await active().press("Enter");
          await draft(`${invocation} `);
          await rich.and(page.locator(":focus")).waitFor();
          await expect.poll(() => composerChips.allTextContents()).toEqual([label]);
          const chipBox = await combobox.boundingBox();
          expect(Math.abs((chipBox?.height ?? 0) - (baseBox?.height ?? 0))).toBeLessThanOrEqual(2);
          await page.keyboard.insertText(prompt);
        } else {
          await active().fill(message);
        }
        await draft(message);
        await expect.poll(() => composerChips.allTextContents()).toEqual([label]);
        await screenshot("slash-skill-composer.png", combobox);
        await page.getByRole("button", { name: "Send message" }).click();
        const request = await gateway.waitForRequest("chat.send");
        expect(request.params).toMatchObject({ message });
        const bubble = page.locator(".chat-group.user .chat-bubble");
        await expect
          .poll(() => bubble.locator(".chat-skill-reference").allTextContents())
          .toEqual([label]);
        await screenshot("slash-skill-bubble.png", bubble);
        const text = await bubble.locator(".chat-text").textContent();
        if (expected) {
          expect(text?.replace(/\s+/gu, " ")).toContain(expected);
          return;
        }
        expect(text).toContain("/usr/local/bin");
        expect(text).toContain("$status_report");
        for (const negative of [
          "/usr/local/bin",
          "/tmp/x",
          "/unknown arg",
          "/new $review-pr",
          "$100 $HOME \\$review-pr `/review-pr`",
        ]) {
          await active().fill(negative);
          await expect.poll(() => composerChips.count()).toBe(0);
        }
        await screenshot("slash-skill-negative.png", combobox);
      });
    },
  );
});
