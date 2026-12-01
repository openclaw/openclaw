import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Question, QuestionRecord, QuestionResolveResult } from "@openclaw/gateway-protocol";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { normalizeAskUserParams } from "../../../src/agents/tools/ask-user-tool-normalization.js";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import type { ControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

// Transcribed from Patrick’s original screenshot; visual line wraps are joined.
// The screenshot does not reveal the original model-facing reason/instructions split.
const originalQuestion =
  "The dedicated dev OAuth app is registered and its client ID is configured on the Mac Studio. The Studio’s 1Password helper has no installed token and its usual access is read-only, so I can’t save a newly generated secret into your vault for you. In the linked “ClawHub Local Development (Mac Studio)” app, generate one client secret. Save the client ID and secret in your usual ClawHub development 1Password vault under that app name. Then copy ONLY the client secret on the Mac Studio and run this in a Studio terminal to load it directly into the already verified local backend: cd ~/Git/openclaw/clawhub-org-refresh-live-qa && pbpaste | ./node_modules/.bin/convex env set AUTH_GITHUB_SECRET Mark done after it reports success. Please do not paste the secret into chat. This does not modify the hosted Test app or production. https://github.com/settings/applications/4069713";
const precedingMessage = [
  "The dedicated dev OAuth app is registered, and its client ID is configured on the Mac Studio. The Studio’s 1Password helper has no token and is read-only, so I can’t save the new secret into your vault.",
  "In [ClawHub Local Development (Mac Studio)](https://github.com/settings/applications/4069713), generate one client secret. Save the client ID and secret in your usual ClawHub development 1Password vault under that app name.",
  "Copy **only the client secret** on the Mac Studio. In a Studio terminal, run:",
  "```sh\ncd ~/Git/openclaw/clawhub-org-refresh-live-qa &&\npbpaste | ./node_modules/.bin/convex env set AUTH_GITHUB_SECRET\n```",
  "This loads it into the verified local backend; it does not modify the hosted Test app or production. **Do not paste the secret into chat.** Return for a fresh check only after the command reports success.",
].join("\n\n");
const revisedToolArguments = {
  requiredAction: {
    reason: "The local dev OAuth secret is missing.",
    instructions: "Complete the **Mac Studio setup above**, then return for a fresh check.",
  },
};

export function defineQuestionMarkdownTests({
  suite,
  openQuestionPage,
  questionRecord,
  expectQuestionAttention,
}: {
  suite: Pick<ControlUiE2eSuite, "artifactDir" | "browser">;
  openQuestionPage: (
    assistantMessage?: string,
  ) => Promise<{ gateway: MockGatewayControls; page: Page }>;
  questionRecord: (id: string, question: Partial<Question> | Question[]) => QuestionRecord;
  expectQuestionAttention: (page: Page, preview: string | null) => Promise<void>;
}) {
  async function capture(page: Page, panel: Locator, name: string, context?: Locator) {
    const prompt = panel.locator(".chat-question-panel__prompt");
    const frame = await takeControlUiScreenshotFrame(
      page,
      panel,
      context ? [prompt, context] : [prompt],
      { elements: context ? [prompt, context] : [prompt], animations: "disabled" },
    );
    await writeFile(path.join(suite.artifactDir, `${name}-clean.png`), frame.png);
    await writeFile(
      path.join(suite.artifactDir, `${name}-annotated.png`),
      await rasterizeProofAnnotations(suite.browser, {
        image: frame.png,
        viewport: page.viewportSize()!,
        scale: await page.evaluate(() => window.devicePixelRatio),
        annotations: [
          {
            kind: "outline",
            rect: frame.elements[0]!.bounds,
            text: name === "original" ? "Original screenshot wording" : "Only the action request",
            labelAt: { x: 980, y: name === "original" ? 100 : 450 },
            color: "#f5c56b",
          },
        ],
      }),
    );
  }

  it("renders Markdown in the actual request while keeping explanation and commands in the preceding message", async () => {
    const original = await openQuestionPage("");
    const originalRecord = questionRecord("original-screenshot-wording", {
      questionId: "required_action",
      header: "Manual step",
      question: originalQuestion,
      url: "https://github.com/settings/applications/4069713",
      options: [{ label: "Ready to recheck" }, { label: "Stop this task" }],
      isOther: false,
    });
    await original.gateway.emitGatewayEvent("question.requested", originalRecord);
    const originalPanel = original.page.locator(
      ".chat-question-panel:not(.chat-question-panel--collapsed)",
    );
    await originalPanel
      .locator(".chat-question-panel__prompt")
      .filter({ hasText: "The dedicated dev OAuth app is registered" })
      .waitFor();
    await capture(original.page, originalPanel, "original");
    await original.page.context().close();

    const { gateway, page } = await openQuestionPage(precedingMessage);
    const normalized = normalizeAskUserParams(revisedToolArguments);
    expect(normalized.requiredAction).toBe(true);
    const request = questionRecord("revised-manual-step", normalized.questions);
    await gateway.emitGatewayEvent("question.requested", request);
    const panel = page.locator(".chat-question-panel:not(.chat-question-panel--collapsed)");
    const context = page
      .locator(".chat-group.assistant .chat-text")
      .filter({ hasText: "The dedicated dev OAuth app is registered" });
    await panel.waitFor();
    await context.locator("pre code").waitFor();
    await capture(page, panel, "revised", context);
    await writeFile(
      path.join(suite.artifactDir, "example-payloads.json"),
      JSON.stringify(
        {
          originalProvenance:
            "Screenshot transcription of the rendered question field; original model-facing JSON was not available.",
          originalRenderedQuestion: { question: originalQuestion },
          precedingAssistantMessage: precedingMessage,
          afterToolArguments: revisedToolArguments,
          afterGatewayQuestion: normalized.questions[0],
        },
        null,
        2,
      ),
    );
    expect(await panel.locator(".chat-question-panel__prompt strong").count()).toBe(1);
    expect(await panel.locator(".chat-question-panel__prompt strong").textContent()).toBe(
      "Mac Studio setup above",
    );
    expect(await panel.textContent()).not.toContain("pbpaste");
    expect(await panel.textContent()).not.toContain("1Password");
    expect(await context.locator("pre code").textContent()).toContain(
      "pbpaste | ./node_modules/.bin/convex env set AUTH_GITHUB_SECRET",
    );
    expect(
      await context
        .getByRole("link", { name: "ClawHub Local Development (Mac Studio)" })
        .getAttribute("href"),
    ).toBe("https://github.com/settings/applications/4069713");
    await expectQuestionAttention(page, request.questions[0]!.question.replace(/\s+/gu, " "));
    const answers = { answers: { required_action: ["Ready to recheck"] } };
    await gateway.setMethodResponse("question.resolve", {
      status: "answered",
      answers,
    } satisfies QuestionResolveResult);
    await panel.getByRole("radio", { name: /Ready to recheck/ }).click();
    await panel.getByRole("button", { name: "Submit", exact: true }).click();
    expect((await gateway.waitForRequest("question.resolve")).params).toEqual({
      id: request.id,
      answers,
    });

    const linked = questionRecord("markdown-question", {
      question:
        'Does this match [the schema](https://example.test/docs)?\n```json\n{"ready": true}\n```',
    });
    await gateway.emitGatewayEvent("question.requested", linked);
    await panel.getByRole("link", { name: "the schema", exact: true }).waitFor();
    expect(await panel.locator("pre code").textContent()).toContain('{"ready": true}');
    expect(
      await panel.getByRole("link", { name: "the schema", exact: true }).getAttribute("href"),
    ).toBe("https://example.test/docs");
  });
}
