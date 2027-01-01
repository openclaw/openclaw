import { createComponent } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { ComposerQuestionDock } from "./chat-composer-question.tsx";
import { questionPanelIn } from "./chat-question-card.test-support.ts";
import type { QuestionPanelProps } from "./chat-question-card.ts";
import baseStyles from "../../../styles/base.css?inline";
import questionStyles from "../../../styles/chat/question-card.css?inline";
import componentStyles from "../../../styles/components.css?inline";

let container: HTMLDivElement;
let styles: HTMLStyleElement;

beforeEach(() => {
  styles = document.createElement("style");
  styles.textContent = baseStyles + componentStyles + questionStyles;
  document.head.append(styles);
  container = document.body.appendChild(document.createElement("div"));
});

afterEach(() => {
  container.remove();
  styles.remove();
});

it("keeps a fenced command and both answers inside the question card at phone width", async () => {
  await page.viewport(390, 844);
  const command = `preview --artifact=${"release-candidate-".repeat(8)}`;
  const panel: QuestionPanelProps = {
    model: {
      requestKey: "preview",
      title: "Preview",
      questions: [
        {
          questionId: "preview",
          header: "Preview",
          question: `Review the preview.\n\n\`\`\`text\n${command}\n\`\`\`\n\nPublish this build?`,
          options: [{ label: "Publish" }, { label: "Cancel" }],
        },
      ],
      collapsed: false,
      disabled: false,
      drafts: new Map(),
    },
  };
  mountSolid(() => createComponent(ComposerQuestionDock, { panel }), { container });
  const host = await questionPanelIn(container);
  const card = host.querySelector<HTMLElement>('[role="group"]')!;
  await expect.poll(() => card.querySelector("pre code")?.textContent).toContain(command);
  const prompt = card.querySelector<HTMLElement>(".chat-question-panel__prompt")!;
  const answers = card.querySelectorAll('[role="radio"]');
  expect(answers).toHaveLength(2);
  const bounds = card.getBoundingClientRect();
  for (const element of [prompt, ...answers]) {
    const rect = element.getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
    expect(rect.right).toBeLessThanOrEqual(bounds.right);
  }
  expect(prompt.scrollWidth).toBeLessThanOrEqual(prompt.clientWidth);
});

it("keeps keyboard choices and the next question in view in a scrolling dock", async () => {
  await page.viewport(400, 800);
  const options = Array.from({ length: 16 }, (_, index) => ({ label: `Project ${index + 1}` }));
  const firstPrompt = ["Which project goes first?", ...options.map(({ label }) => label)].join(
    "\n\n",
  );
  const panel: QuestionPanelProps = {
    model: {
      requestKey: "project-review",
      title: "Project review",
      message: options.map(({ label }) => label + " is ready for review.").join("\n\n"),
      questions: [
        { questionId: "first", header: "First", question: firstPrompt, options },
        { questionId: "second", header: "Second", question: "Which project goes next?", options },
      ],
      collapsed: false,
      disabled: false,
      drafts: new Map(),
    },
    onSubmit: vi.fn(),
  };
  mountSolid(() => createComponent(ComposerQuestionDock, { panel }), { container });
  const host = await questionPanelIn(container);
  const group = host.querySelector<HTMLElement>('[role="group"]')!;
  const expectInView = (element: Element) => {
    const bounds = group.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    expect.soft(rect.top).toBeGreaterThanOrEqual(bounds.top);
    expect.soft(rect.bottom).toBeLessThanOrEqual(bounds.bottom);
  };
  const radios = host.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  const last = radios[radios.length - 1]!;
  radios[0]!.focus();
  await userEvent.keyboard("{End}");
  expect(document.activeElement).toBe(last);
  expect(last.getAttribute("aria-checked")).toBe("true");
  expectInView(last);
  await page.getByRole("button", { name: "Next" }).click();
  const prompt = host.querySelector(".chat-question-panel__prompt")!;
  expect(prompt.textContent?.trim()).toBe("Which project goes next?");
  expectInView(prompt);
  await page.getByRole("button", { name: "Back" }).click();
  const opening = host.querySelector(".chat-question-panel__prompt p")!;
  expect(opening.textContent).toBe("Which project goes first?");
  expectInView(opening);
  expect(panel.onSubmit).not.toHaveBeenCalled();
});

it.each([320, 400, 440, 480])(
  "keeps rich-form thumbnails beside readable option copy at %d px",
  async (width) => {
    await page.viewport(width, 800);
    const thumbnail = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="8" y="8" width="48" height="48" rx="12" fill="steelblue"/><circle cx="32" cy="32" r="12" fill="white"/></svg>')}`;
    const props: QuestionPanelProps = {
      model: {
        requestKey: "rich-form-layout",
        title: "Configure a demo order",
        questions: [
          {
            questionId: "part",
            header: "Part",
            question: "Choose a part",
            presentation: "form",
            options: [
              {
                label: "Mounting bracket",
                description: "Anodized aluminum for a compact printer assembly.",
                thumbnail,
              },
              {
                label: "Precision spacer with a long descriptive label",
                description: "Stainless steel; available in several lengths.",
                thumbnail,
              },
              { label: "Washer", description: "No preview is available for this part." },
            ],
          },
        ],
        collapsed: false,
        autoFocus: false,
        disabled: false,
        drafts: new Map(),
      },
      onSubmit: vi.fn(),
    };
    mountSolid(() => createComponent(ComposerQuestionDock, { panel: props }), { container });
    await questionPanelIn(container);
    await document.fonts.ready;
    const options = container.querySelectorAll<HTMLElement>('[role="radio"]');
    expect(options).toHaveLength(3);
    for (const option of options) {
      const tile = option
        .querySelector<HTMLElement>(".chat-question-panel__thumbnail")!
        .getBoundingClientRect();
      const copy = option.querySelector<HTMLElement>(".chat-question-panel__option-copy")!;
      const copyBounds = copy.getBoundingClientRect();
      expect(tile.width).toBe(64);
      expect(copyBounds.left).toBeGreaterThanOrEqual(tile.right);
      expect(copyBounds.top).toBeLessThan(tile.bottom);
      expect(copyBounds.width).toBeGreaterThan(100);
      const shortcut = option.querySelector<HTMLElement>("kbd")!.getBoundingClientRect();
      expect(shortcut.left).toBeGreaterThanOrEqual(copyBounds.right);
      expect(shortcut.top).toBeLessThan(tile.bottom);
      expect(copy.scrollWidth).toBeLessThanOrEqual(copy.clientWidth);
      expect(option.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    }
  },
);
