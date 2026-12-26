import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { iconData } from "../components/icon-data.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, startControlUiE2eServer } from "../test-helpers/control-ui-e2e.ts";
import { chatSessionListResponse, controlUiSessionUrl } from "./chat-flow.test-support.ts";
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
  it("labels and finds a skill sent by another client after startup", async () => {
    await suite.withPage({ viewport: { width: 1200, height: 720 } }, async ({ page }) => {
      const sessionKey = "agent:main:active";
      const message = {
        role: "user",
        content: "Review $agent_transcript now",
        __openclaw: { id: "remote", seq: 2 },
      };
      const gateway = await installMockGateway(page, {
        sessionKey,
        featureCapabilities: ["chat-startup-commands-on-demand"],
        subscriptionInitialHistory: false,
        methodResponses: {
          "chat.startup": {
            messages: [
              { role: "assistant", content: "Ready", __openclaw: { id: "first", seq: 1 } },
            ],
            metadata: { swarmEnabled: false },
          },
          "chat.metadata": { commands: [{ ...skill, name: "agent_transcript" }] },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await page.locator(".chat-bubble", { hasText: "Ready" }).waitFor();
      expect(await gateway.getRequests("chat.metadata")).toHaveLength(0);
      await gateway.deferNext("chat.history");
      await gateway.emitGatewayEvent("session.message", {
        sessionKey,
        message,
        messageId: "remote",
        messageSeq: 2,
        activeRunIds: [],
        hasActiveRun: false,
      });
      const bubble = page.locator(".chat-group.user .chat-bubble");
      await bubble.waitFor();
      const label = bubble.locator(".chat-skill-reference");
      await expect.poll(() => label.allTextContents()).toEqual(["Agent Transcript"]);
      expect(await label.getAttribute("title")).toBe("$agent_transcript");
      await gateway.waitForRequest("chat.history");
      await gateway.resolveDeferred("chat.history", { messages: [message] });
      await page.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
      const search = page.getByRole("textbox", { name: "Search loaded messages" });
      await search.fill("unrelated phrase");
      await expect.poll(() => bubble.count()).toBe(0);
      await search.fill("Review Agent Transcript now");
      await expect.poll(() => label.allTextContents()).toEqual(["Agent Transcript"]);
      expect(await gateway.getRequests("chat.metadata")).toHaveLength(1);
      expect(await gateway.getRequests("commands.list")).toHaveLength(0);
    });
  });

  it("restores a saved skill label and finds it before the picker opens", async () => {
    await suite.withPage({ viewport: { width: 1200, height: 720 } }, async ({ page }) => {
      const message = "Review $agent_transcript now";
      const gateway = await installMockGateway(page, {
        featureCapabilities: ["chat-startup-commands-on-demand"],
        subscriptionInitialHistory: false,
        deferredMethods: ["chat.metadata"],
        methodResponses: {
          "chat.startup": {
            messages: [{ role: "user", content: message }],
            metadata: { swarmEnabled: false },
          },
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      const bubble = page.locator(".chat-group.user .chat-bubble .chat-text");
      const texts = async () => (await bubble.allTextContents()).map((text) => text.trim());
      await expect.poll(texts).toEqual([message]);
      await gateway.waitForRequest("chat.metadata");
      await gateway.resolveDeferred("chat.metadata", {
        commands: [{ ...skill, name: "agent_transcript" }],
      });
      await expect
        .poll(() => bubble.locator(".chat-skill-reference").allTextContents())
        .toEqual(["Agent Transcript"]);
      await page.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
      const search = page.getByRole("textbox", { name: "Search loaded messages" });
      await search.fill("unrelated phrase");
      await expect.poll(() => bubble.count()).toBe(0);
      await search.fill("Review Agent Transcript now");
      await expect.poll(texts).toEqual(["Review Agent Transcript now"]);
      expect(await gateway.getRequests("commands.list")).toHaveLength(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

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

  it.each(["cancel", "commit", "retry"])(
    "keeps a cold slash skill pick safe through %s and restores its canonical draft",
    async (settlement) => {
      await suite.withPage({ viewport: { width: 1200, height: 720 } }, async ({ page }) => {
        const module = /\/composer-editor-references\.ts(?:\?|$)/u;
        let rejectEditor = settlement === "retry";
        const editor = rejectEditor ? null : await holdModuleResponse(page, module);
        if (rejectEditor) {
          await page.route(module, (route) =>
            rejectEditor
              ? route.fulfill({ status: 503, contentType: "text/javascript", body: "" })
              : route.continue(),
          );
        }
        const other = {
          ...skill,
          name: "other_skill",
          description: "Review a draft",
          skillDisplayName: "Other Transcript",
        };
        const commands = [skill, other];
        const sessionKey = "agent:main:skill-draft";
        const otherSessionKey = "agent:main:other-draft";
        const gateway = await installMockGateway(page, {
          sessionKey,
          methodResponses: {
            "chat.metadata": { commands, models: [] },
            "commands.list": { commands },
            "sessions.list": chatSessionListResponse([
              { key: sessionKey, kind: "direct", label: "Skill draft", updatedAt: 2 },
              { key: otherSessionKey, kind: "direct", label: "Other draft", updatedAt: 1 },
            ]),
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const composer = page.locator(
          ".chat-pane-cache__pane--active .agent-chat__composer-combobox",
        );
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
        const otherRow = await page
          .getByRole("option", { name: /Other Transcript/u })
          .boundingBox();
        expect(otherRow).not.toBeNull();
        await option.click();
        const editorUrl = await editor?.request;
        if (!editor) {
          await option.waitFor();
        }
        expect(await native.inputValue()).toBe("/transcript");
        await expect.poll(() => send.isDisabled()).toBe(true);
        await page.mouse.move(
          otherRow!.x + otherRow!.width / 2,
          otherRow!.y + otherRow!.height / 2,
        );
        const sendBox = await send.boundingBox();
        expect(sendBox).not.toBeNull();
        await page.mouse.click(sendBox!.x + sendBox!.width / 2, sendBox!.y + sendBox!.height / 2);
        await page.evaluate(() => new Promise<number>(requestAnimationFrame));
        expect(await native.inputValue()).toBe("/transcript");
        expect(await send.isDisabled()).toBe(true);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await native.press("Enter");
        expect(await native.inputValue()).toBe("/transcript");

        if (settlement === "cancel") {
          await native.press("Escape");
          await native.press("Backspace");
          await native.press("t");
          await option.waitFor();
          expect(await native.inputValue()).toBe("/transcript");
          await expect.poll(() => send.isEnabled()).toBe(true);
        }
        if (editor) {
          editor.release();
          await page.evaluate(`import(${JSON.stringify(editorUrl)})`);
        } else {
          await option.waitFor();
          rejectEditor = false;
          await option.click();
        }
        await page.evaluate(() => new Promise<number>(requestAnimationFrame));
        if (settlement === "cancel") {
          expect(await native.isVisible()).toBe(true);
          expect(await rich.count()).toBe(0);
          expect(await native.inputValue()).toBe("/transcript");
          await option.click();
        }

        const chips = rich.locator(".chat-composer-skill");
        await expect.poll(() => chips.allTextContents()).toEqual(["Agent Transcript"]);
        expect(await rich.textContent()).not.toContain(skill.name);
        expect(await native.inputValue()).toBe(`/${skill.name} `);
        await page.keyboard.type("'");
        const args = `compare $${other.name} with \`$${other.name}\``;
        await page.keyboard.insertText(args + "'");
        expect(await rich.textContent()).toContain(args);
        expect(await chips.allTextContents()).toEqual(["Agent Transcript"]);
        const message = `/${skill.name} '${args}'`;
        expect(await native.inputValue()).toBe(message);
        for (const key of [otherSessionKey, sessionKey]) {
          await page
            .locator(
              `.sidebar-recent-session[data-session-key="${key}"] a.sidebar-recent-session__link`,
            )
            .click();
          await expect
            .poll(() => new URL(page.url()).pathname)
            .toBe(new URL(controlUiSessionUrl(suite.server.baseUrl, key)).pathname);
          await expect.poll(() => native.inputValue()).toBe(key === sessionKey ? message : "");
        }
        await expect.poll(() => chips.allTextContents()).toEqual(["Agent Transcript"]);
        expect(await rich.textContent()).not.toContain(skill.name);
        await send.click();
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({ message });
      });
    },
  );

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
