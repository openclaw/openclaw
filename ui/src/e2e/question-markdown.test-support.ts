import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Question, QuestionRecord, QuestionResolveResult } from "@openclaw/gateway-protocol";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import type { MockGatewayControls } from "../test-helpers/control-ui-e2e.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import type { ControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

export function defineQuestionMarkdownTests({
  suite,
  openQuestionPage,
  questionRecord,
  expectQuestionAttention,
}: {
  suite: Pick<ControlUiE2eSuite, "artifactDir" | "browser">;
  openQuestionPage: () => Promise<{ gateway: MockGatewayControls; page: Page }>;
  questionRecord: (id: string, question: Partial<Question>) => QuestionRecord;
  expectQuestionAttention: (page: Page, preview: string | null) => Promise<void>;
}) {
  it("renders concise Markdown questions and preserves their summary", async () => {
    const { gateway, page } = await openQuestionPage();
    const question =
      "Save the dev secret in 1Password. In the Mac Studio dev checkout:\n```sh\npbpaste | ./node_modules/.bin/convex env set AUTH_GITHUB_SECRET\n```";
    expect(Array.from(question)).toHaveLength(139);
    const request = questionRecord("concise-manual-step", {
      questionId: "required_action",
      header: "Manual step",
      question,
      url: "https://github.com/settings/applications/4069713",
      options: [{ label: "Ready to recheck" }, { label: "Stop this task" }],
      isOther: false,
    });
    await gateway.emitGatewayEvent("question.requested", request);
    const panel = page.locator(".chat-question-panel:not(.chat-question-panel--collapsed)");
    await panel.waitFor();
    const prompt = panel.locator(".chat-question-panel__prompt");
    const frame = await takeControlUiScreenshotFrame(page, panel, [prompt], {
      elements: [prompt],
      animations: "disabled",
    });
    await writeFile(path.join(suite.artifactDir, "concise-clean.png"), frame.png);
    await writeFile(
      path.join(suite.artifactDir, "concise-annotated.png"),
      await rasterizeProofAnnotations(suite.browser, {
        image: frame.png,
        viewport: page.viewportSize()!,
        scale: await page.evaluate(() => window.devicePixelRatio),
        annotations: [
          {
            kind: "outline",
            rect: frame.elements[0]!.bounds,
            text: "139 characters · code block",
            labelAt: { x: 550, y: 170 },
            color: "#f5c56b",
          },
        ],
      }),
    );
    expect(await prompt.locator("pre code").textContent()).toContain(
      "pbpaste | ./node_modules/.bin/convex env set AUTH_GITHUB_SECRET",
    );
    await expectQuestionAttention(page, question.replace(/\s+/gu, " "));
    expect(await panel.getByRole("link", { name: "Open link" }).getAttribute("href")).toBe(
      request.questions[0]!.url,
    );
    expect(await gateway.getRequests("question.resolve")).toHaveLength(0);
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
    await page.locator(".chat-question-summary pre code").waitFor();
    const linked = questionRecord("markdown-decision", {
      question: "Use **staging** from the [docs](https://example.test/docs)?",
    });
    await gateway.emitGatewayEvent("question.requested", linked);
    await panel.getByRole("link", { name: "docs", exact: true }).waitFor();
    expect(await panel.locator(".chat-question-panel__prompt strong").textContent()).toBe(
      "staging",
    );
    expect(await panel.getByRole("link", { name: "docs", exact: true }).getAttribute("href")).toBe(
      "https://example.test/docs",
    );
  });
}
