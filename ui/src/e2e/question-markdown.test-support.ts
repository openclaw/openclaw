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

// Fictional setup data preserves the reported layout without copying operator configuration.
const verboseQuestion =
  "The demo OAuth app is registered for the example workstation. In this fictional scenario the demo vault helper is read-only, so I cannot save a new example credential for you. Open the Example Local Development app and generate a demo client secret. Save the demo client ID and secret in the example development vault. In the local example checkout, run this illustrative command: cd ~/projects/example-app && printf demo-placeholder | ./bin/configure-demo --secret-stdin Return after it reports success. Do not paste a real credential into chat. This demo does not change a hosted Test app or production. https://example.test/oauth/local";
const precedingMessage = [
  "The demo OAuth app is registered for the example workstation. This is fictional test data: the demo vault helper is read-only, so the example credential needs a manual setup step.",
  "Open [Example Local Development](https://example.test/oauth/local), generate a demo client secret, and save the demo client ID and secret in the example development vault.",
  "In the local demo checkout, run this illustrative command with the synthetic placeholder:",
  "```sh\ncd ~/projects/example-app &&\nprintf demo-placeholder | ./bin/configure-demo --secret-stdin\n```",
  "The example targets only the local demo backend; it does not change a hosted Test app or production. **Do not paste a real credential into chat.** Return for a fresh check after the demo step reports success.",
].join("\n\n");
const revisedToolArguments = {
  requiredAction: {
    reason: "The local demo credential is missing.",
    instructions: "Complete the **example setup above**, then return for a fresh check.",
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
            text: name === "verbose" ? "Verbose synthetic example" : "Only the action request",
            labelAt: { x: 980, y: name === "verbose" ? 100 : 450 },
            color: "#f5c56b",
          },
        ],
      }),
    );
  }

  it("renders Markdown in the actual request while keeping explanation and commands in the preceding message", async () => {
    const verbose = await openQuestionPage("");
    const verboseRecord = questionRecord("verbose-synthetic-example", {
      questionId: "required_action",
      header: "Manual step",
      question: verboseQuestion,
      url: "https://example.test/oauth/local",
      options: [{ label: "Ready to recheck" }, { label: "Stop this task" }],
      isOther: false,
    });
    await verbose.gateway.emitGatewayEvent("question.requested", verboseRecord);
    const verbosePanel = verbose.page.locator(
      ".chat-question-panel:not(.chat-question-panel--collapsed)",
    );
    await verbosePanel
      .locator(".chat-question-panel__prompt")
      .filter({ hasText: "The demo OAuth app is registered" })
      .waitFor();
    await capture(verbose.page, verbosePanel, "verbose");
    await verbose.page.context().close();

    const { gateway, page } = await openQuestionPage(precedingMessage);
    const normalized = normalizeAskUserParams(revisedToolArguments);
    expect(normalized.requiredAction).toBe(true);
    const request = questionRecord("revised-manual-step", normalized.questions);
    await gateway.emitGatewayEvent("question.requested", request);
    const panel = page.locator(".chat-question-panel:not(.chat-question-panel--collapsed)");
    const context = page
      .locator(".chat-group.assistant .chat-text")
      .filter({ hasText: "The demo OAuth app is registered" });
    await panel.waitFor();
    await context.locator("pre code").waitFor();
    await capture(page, panel, "revised", context);
    await writeFile(
      path.join(suite.artifactDir, "example-payloads.json"),
      JSON.stringify(
        {
          fixtureProvenance:
            "Entirely fictional OAuth and vault setup; no operator configuration is used.",
          verboseQuestionRecord: { question: verboseQuestion },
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
      "example setup above",
    );
    expect(await panel.textContent()).not.toContain("configure-demo");
    expect(await panel.textContent()).not.toContain("example development vault");
    expect(await context.locator("pre code").textContent()).toContain(
      "printf demo-placeholder | ./bin/configure-demo --secret-stdin",
    );
    expect(
      await context.getByRole("link", { name: "Example Local Development" }).getAttribute("href"),
    ).toBe("https://example.test/oauth/local");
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
