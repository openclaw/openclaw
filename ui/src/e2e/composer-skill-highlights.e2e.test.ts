import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { iconData } from "../components/icon-data.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, startControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Composer skill highlights",
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
});

const skill = {
  name: "s_agent_tra_0123456789abcdefabcd",
  description: "Review a conversation transcript",
  scope: "both",
  source: "skill",
  skillDisplayName: "Agent Transcript",
  skillReferenceable: true,
  skillModelVisible: true,
};

suite.define(() => {
  it("keeps skill highlights in the sent chat bubble without changing the message", async () => {
    await suite.withPage(
      { viewport: { width: 1200, height: 720 }, colorScheme: "light" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          methodResponses: {
            "chat.metadata": { commands: [skill], models: [] },
            "commands.list": { commands: [skill] },
          },
        });
        await page.goto(suite.server.baseUrl + "chat");
        const composer = page.locator(".agent-chat__composer-combobox");
        await composer.locator("textarea").fill("Use $transcript");
        await page.getByRole("option", { name: /Agent Transcript/u }).click();
        const rich = composer.locator("[data-composer-editor]");
        await rich.locator(".chat-composer-skill").waitFor();
        expect(await rich.textContent()).toContain("Agent Transcript");
        expect(await rich.textContent()).not.toContain(skill.name);
        await rich.press("ControlOrMeta+f");
        const search = page.getByRole("textbox", { name: "Search loaded messages" });
        await search.fill("transcript");
        await search.press("Escape");
        await expect.poll(() => rich.evaluate((el) => el === document.activeElement)).toBe(true);
        const rest = `to explain this PR. Leave \`$${skill.name}\`, \\$${skill.name} and $HOME literal.`;
        await page.keyboard.insertText(rest);
        const message = `Use $${skill.name} ${rest}`;
        await page.getByRole("button", { name: "Send message" }).click();
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({ message });

        const bubble = page.locator(".chat-group.user .chat-bubble", {
          hasText: "to explain this PR",
        });
        await bubble.waitFor();
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const frame = await takeControlUiScreenshotFrame(page, bubble, [bubble], {
            elements: [bubble],
            animations: "disabled",
          });
          await writeFile(path.join(suite.artifactDir, "skill-transcript.png"), frame.png);
          await writeFile(path.join(suite.artifactDir, "skill-bubble.png"), frame.elements[0]!.png);
        }
        const references = bubble.locator(".chat-skill-reference");
        await expect.poll(() => references.allTextContents()).toEqual(["Agent Transcript"]);
        const mask = await references.evaluate((chip) =>
          decodeURIComponent(getComputedStyle(chip, "::before").maskImage),
        );
        for (const [, { d }] of iconData.sparkles.children) {
          expect(mask).toContain(d);
        }
        expect(await bubble.locator("code").textContent()).toBe(`$${skill.name}`);
        expect(await bubble.locator(".chat-text").textContent()).toContain(
          `$${skill.name} and $HOME literal`,
        );

        await gateway.setMethodResponse("chat.startup", {
          sessionId: "session:agent:main:main",
          messages: [{ role: "user", content: message }],
          metadata: { commands: [skill] },
        });
        await page.reload();
        await expect.poll(() => references.allTextContents()).toEqual(["Agent Transcript"]);
      },
    );
  });

  it("cancels a cold slash skill pick before takeover and preserves standalone arguments", async () => {
    await suite.withPage({ viewport: { width: 1200, height: 720 } }, async ({ page }) => {
      const editor = await holdModuleResponse(page, /\/composer-editor-references\.ts(?:\?|$)/u);
      const other = {
        ...skill,
        name: "other_skill",
        description: "Review a draft",
        skillDisplayName: "Other Transcript",
      };
      const commands = [skill, other];
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "chat.metadata": { commands, models: [] },
          "commands.list": { commands },
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      const composer = page.locator(".agent-chat__composer-combobox");
      const native = composer.locator("textarea");
      const rich = composer.locator("[data-composer-editor]");
      const option = page.getByRole("option", { name: /Agent Transcript/u });
      const send = page.getByRole("button", { name: "Send message" });
      await native.fill("/transcript");
      await option.waitFor();
      const announcement = page.locator("[id$=slash-active-announcement]");
      await expect.poll(() => announcement.textContent()).toContain("Agent Transcript");
      expect(await announcement.textContent()).not.toContain(skill.name);
      await expect.poll(() => send.isEnabled()).toBe(true);
      await native.press("Enter");
      const editorUrl = await editor.request;
      expect(await native.inputValue()).toBe("/transcript");
      await expect.poll(() => send.isDisabled()).toBe(true);
      await page.getByRole("option", { name: /Other Transcript/u }).hover();
      await expect.poll(() => send.isDisabled()).toBe(true);

      await native.press("Escape");
      await option.waitFor({ state: "hidden" });
      await native.press("Backspace");
      await native.press("t");
      await option.waitFor();
      expect(await native.inputValue()).toBe("/transcript");
      await expect.poll(() => send.isEnabled()).toBe(true);
      editor.release();
      await page.evaluate(async (url) => {
        await import(url);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }, editorUrl);
      expect(await native.isVisible()).toBe(true);
      expect(await rich.count()).toBe(0);
      expect(await native.inputValue()).toBe("/transcript");

      await option.hover();
      await native.press("Enter");
      const chips = rich.locator(".chat-composer-skill");
      await expect.poll(() => chips.allTextContents()).toEqual(["Agent Transcript"]);
      expect(await rich.textContent()).not.toContain(skill.name);
      expect(await native.inputValue()).toBe(`/${skill.name} `);
      await page.keyboard.type("'");
      const args = `compare $${other.name} with \`$${other.name}\``;
      await page.keyboard.insertText(args + "'");
      expect(await rich.textContent()).toContain(args);
      expect(await chips.allTextContents()).toEqual(["Agent Transcript"]);
      await send.click();
      expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
        message: `/${skill.name} '${args}'`,
      });

      await rich.fill("Use /transcript");
      await option.waitFor();
      for (const draft of ["```\nUse /transcript", "/status and /transcript"]) {
        await rich.fill(draft);
        await option.waitFor({ state: "hidden" });
      }
    });
  });

  it("picks a skill and sends its canonical name from mobile New Session", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "commands.list": {
            commands: [
              {
                name: "agent_transcript",
                description: "Agent transcript",
                scope: "both",
                source: "skill",
                skillDisplayName: "Agent Transcript",
                skillReferenceable: true,
                skillModelVisible: true,
              },
            ],
          },
        },
      });
      await page.goto(suite.server.baseUrl + "new");
      const surface = page.locator(".new-session-page__composer");
      const native = surface.locator("textarea");
      await native.fill("Literal $HOME and $unknown");
      await page.waitForLoadState("networkidle");
      expect(await native.isVisible()).toBe(true);

      await native.fill("Check $agent");
      const picker = page.getByRole("listbox", { name: "Skill references" });
      await picker.getByRole("option", { name: /Agent Transcript/u }).click();
      const rich = surface.locator("[data-composer-editor]");
      await rich.locator(".chat-composer-skill").filter({ hasText: "Agent Transcript" }).waitFor();
      await page.locator(".new-session-page__start-submit").click();
      const request = await gateway.waitForRequest("sessions.create");
      expect(request.params).toMatchObject({ message: "Check $agent_transcript" });
    });
  });
});
