import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { getRenderedModalDialog } from "../../test-helpers/modal-dialog.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import "../../styles.css";
import "../../styles/settings.css";
import "../../styles/agents.css";
import "../../styles/sidebar-markdown.css";
import { createAgentFileEditors } from "./agent-file-state.test-helpers.ts";
import { createAgentViewTestProps } from "./agents-view.test-helpers.ts";
import { AgentFiles } from "./panels-files.tsx";

const browserMode = "__vitest_browser__" in globalThis;
let container: HTMLDivElement;
type Params = Parameters<typeof AgentFiles>[0] &
  Pick<
    ReturnType<Parameters<typeof AgentFiles>[0]["readData"]>,
    | "agentFilesList"
    | "agentFileActive"
    | "agentFileEditors"
    | "agentFilesLoading"
    | "agentFileRead"
    | "agentFileOutcome"
    | "agentFileSaving"
    | "agentFileConflict"
  >;

let mounted: ReturnType<typeof mountSolid<Parameters<typeof AgentFiles>[0]>> | undefined;
let tooltipProvider: HTMLElement;
let viewport: { width: number; height: number };

beforeEach(() => {
  mounted = undefined;
  viewport = { width: window.innerWidth, height: window.innerHeight };
  container = document.createElement("div");
  container.className = "settings-page";
  tooltipProvider = document.createElement("openclaw-tooltip-provider");
  tooltipProvider.append(container);
  document.body.append(tooltipProvider);
});

afterEach(async () => {
  mounted?.dispose();
  tooltipProvider.remove();
  await i18n.setLocale("en");
  if (browserMode) {
    const { page } = await import("vitest/browser");
    await page.viewport(viewport.width, viewport.height);
  }
});

function afterOwnTransition(
  dialog: HTMLElement,
  eventName: "overlay-after-show" | "overlay-after-hide",
): Promise<void> {
  return new Promise((resolve) => {
    const completed = (event: Event) => {
      if (event.target !== dialog) {
        return;
      }
      dialog.removeEventListener(eventName, completed);
      setTimeout(resolve, 0);
    };
    dialog.addEventListener(eventName, completed);
  });
}

function requireButton(selector: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(selector);
  if (!button) {
    throw new Error(`Missing file-preview button: ${selector}`);
  }
  return button;
}

function renderPreview(
  draft: string,
  onChange = (_name: string, _content: string) => {},
  overrides: Partial<Params> = {},
) {
  const props: Params = {
    readData() {
      return { ...createAgentViewTestProps().readData(), ...this };
    },
    presentationRetired: createAgentViewTestProps().presentationRetired,
    agentId: "main",
    listRead: null,
    listLoading: false,
    agentFilesList: {
      agentId: "main",
      workspace: "/synthetic/workspace",
      files: [{ name: "AGENTS.md", path: "/synthetic/workspace/AGENTS.md", missing: false }],
    },
    agentFilesLoading: false,
    agentFileRead: null,
    agentFileOutcome: null,
    agentFileActive: "AGENTS.md",

    agentFileSaving: false,
    agentFileConflict: null,
    canWrite: true,
    onLoadFiles: () => undefined,
    onSelectFile: () => undefined,
    onFileDraftChange: (name, content) => {
      onChange(name, content);
      renderPreview(content, onChange, overrides);
    },
    onFileReset: () => undefined,
    onFileSave: () => undefined,
    onFileReload: () => undefined,
    onFileOverwrite: () => undefined,
    ...overrides,
    agentFileEditors: {
      "AGENTS.md": {
        content: "Saved instructions",
        draft,
        ...overrides.agentFileEditors?.["AGENTS.md"],
      },
    },
  };
  if (mounted) {
    mounted.update(props);
  } else {
    mounted = mountSolid(AgentFiles, props, container);
  }
}

describe.runIf(browserMode)("agent file preview", () => {
  it("shows three lines in Preview for an edited CR-only draft", async () => {
    const { page } = await import("vitest/browser");
    await page.viewport(1024, 768);
    renderPreview("xalpha\rbeta\rgamma");
    const { dialog } = await getRenderedModalDialog(container);
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await expect
      .element(page.elementLocator(dialog).getByText("3 lines", { exact: true }))
      .toBeVisible();
  });

  it.each([
    [false, null, "Saved", "Update time unknown"],
    [true, null, "Will create on save", "Not created yet"],
    [true, "AGENTS.md", "Live draft", "Update time unknown"],
    [true, "SOUL.md", "Will create on save", "Not created yet"],
  ] as const)(
    "opens a sanitized document with current metadata (missing %s, conflict %s)",
    async (missing, conflict, status, updated) => {
      const { userEvent } = await import("vitest/browser");
      const draft =
        "# User Profile\n\nHello world\n\n```ts\nconst answer = 42;\n```\n\n<script>alert(1)</script>\n\n![Remote](https://example.invalid/image.png)";
      renderPreview(draft, undefined, {
        agentFilesList: {
          agentId: "main",
          workspace: "/synthetic/workspace",
          files: [{ name: "AGENTS.md", path: "/synthetic/workspace/AGENTS.md", missing }],
        },
        agentFileEditors: createAgentFileEditors({
          content: { "AGENTS.md": draft },
        }),
        agentFileConflict: conflict,
      });
      const { modal } = await getRenderedModalDialog(container);
      const shown = afterOwnTransition(modal, "overlay-after-show");
      await userEvent.click(requireButton(".agent-file-header .agent-file-actions button"));
      await shown;
      expect(container.querySelector(".md-preview-dialog__path")).toBeNull();
      expect(container.querySelector(".md-preview-dialog__chip")?.textContent?.trim()).toBe(status);
      expect(container.querySelector(".md-preview-dialog__meta")?.textContent).toContain(updated);
      const reader = container.querySelector(".md-preview-dialog__reader")!;
      expect(reader.querySelector("img")?.getAttribute("src")).toBe(
        "https://example.invalid/image.png",
      );
      expect(reader.querySelector("pre code")?.textContent).toBe("const answer = 42;\n");
      expect(reader.querySelector(".code-block-copy, script")).toBeNull();
      const actions = Array.from(
        container.querySelectorAll<HTMLButtonElement>(".md-preview-dialog__actions button"),
      );
      expect(actions.map((button) => button.getAttribute("aria-label"))).toEqual([
        "Expand preview",
        "Close preview",
      ]);
      expect(actions.map((button) => button.textContent?.trim())).toEqual(["", ""]);
      const footer = container.querySelector("openclaw-modal-actions.md-preview-dialog__footer");
      expect(footer?.parentElement?.lastElementChild).toBe(footer);
      expect(footer?.querySelector("button")?.textContent?.trim()).toBe("Edit file");
      const closed = afterOwnTransition(modal, "overlay-after-hide");
      await userEvent.keyboard("{Escape}");
      await closed;
    },
  );
  it.each(["edit", "close"] as const)(
    "returns focus to the intended owner after %s and retained reopen",
    async (action) => {
      const { userEvent } = await import("vitest/browser");
      const changes: string[] = [];
      let expectedDraft = "Unsaved file preview draft\n\n".repeat(80);
      renderPreview(expectedDraft, (_name, content) => changes.push(content));
      const textarea = container.querySelector<HTMLTextAreaElement>(".agent-file-textarea");
      if (!textarea) {
        throw new Error("Missing agent file editor");
      }
      const preview = requireButton(".agent-file-header .agent-file-actions button");
      const { modal, dialog } = await getRenderedModalDialog(container);
      expect(dialog.open).toBe(false);
      expect(textarea.value).toBe(expectedDraft);
      let hiddenMutations = 0;
      const observer = new MutationObserver((records) => {
        if (!modal.open) {
          hiddenMutations += records.length;
        }
      });
      observer.observe(modal, { childList: true, subtree: true, characterData: true });

      for (let opening = 0; opening < 2; opening += 1) {
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        preview.focus();
        const shown = afterOwnTransition(modal, "overlay-after-show");
        await userEvent.keyboard("{Enter}");
        await shown;
        expect(dialog.open).toBe(true);
        expect(
          container
            .querySelector(".md-preview-dialog__reader")
            ?.textContent?.replace(/\s+/g, " ")
            .trim(),
        ).toBe(expectedDraft.replace(/\s+/g, " ").trim());
        const panel = container.querySelector<HTMLElement>(".md-preview-dialog__panel")!;
        const body = container.querySelector<HTMLElement>(".md-preview-dialog__body")!;
        const bounds = dialog.getBoundingClientRect();
        expect(panel.getBoundingClientRect().top).toBeGreaterThanOrEqual(bounds.top - 1);
        expect(panel.getBoundingClientRect().bottom).toBeLessThanOrEqual(bounds.bottom + 1);
        expect(body.clientHeight).toBeGreaterThan(0);
        expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
        const expand = requireButton(".md-preview-expand-btn");
        expect(expand.getAttribute("aria-pressed")).toBe("false");
        expect(panel.classList.contains("fullscreen")).toBe(false);
        await userEvent.click(expand);
        expect(expand.getAttribute("aria-pressed")).toBe("true");
        expect(expand.getAttribute("aria-label")).toBe("Collapse preview");
        expect(panel.classList.contains("fullscreen")).toBe(true);
        expect(modal.classList.contains("fullscreen")).toBe(true);
        const closed = afterOwnTransition(modal, "overlay-after-hide");
        await userEvent.click(
          requireButton(
            action === "edit" ? '[aria-label="Edit file"]' : '[aria-label="Close preview"]',
          ),
        );
        await closed;
        expect(dialog.open).toBe(false);
        expect(modal.isConnected).toBe(true);

        if (action === "edit") {
          await userEvent.keyboard("-continued");
          expectedDraft += "-continued";
          expect(textarea.value).toBe(expectedDraft);
          expect(changes.at(-1)).toBe(expectedDraft);
          expect(document.activeElement).toBe(textarea);
          expect(hiddenMutations).toBe(0);
        } else {
          expect(document.activeElement).toBe(preview);
          expect(textarea.value).toBe(expectedDraft);
          expect(changes).toEqual([]);
        }
      }
      observer.disconnect();
    },
  );
  it.each([
    [320, "ru"],
    [390, "en"],
    [1440, "en"],
  ] as const)(
    "keeps actions aligned and shows metadata by priority in each preview mode at %ipx (%s)",
    async (width, locale) => {
      const { page, userEvent } = await import("vitest/browser");
      await page.viewport(width, 900);
      await i18n.setLocale(locale);
      container.classList.add("shell--settings");
      renderPreview(
        "# Workspace operating instructions\n\n" + "Readable document content.\n\n".repeat(80),
      );
      const preview = requireButton(".agent-file-header .agent-file-actions button");
      const { modal, dialog } = await getRenderedModalDialog(container);
      const shown = afterOwnTransition(modal, "overlay-after-show");
      await userEvent.click(preview);
      await shown;
      expect(dialog.open).toBe(true);
      const identity = container.querySelector<HTMLElement>(".md-preview-dialog__title")!;
      const actions = container.querySelector<HTMLElement>(".md-preview-dialog__actions")!;
      const meta = container.querySelector<HTMLElement>(".md-preview-dialog__meta")!;
      const essentialChips = meta.querySelectorAll<HTMLDivElement>('[data-priority="essential"]');
      const secondaryMetadata = meta.querySelectorAll<HTMLElement>('[data-priority="secondary"]');
      expect(essentialChips).toHaveLength(3);
      expect(secondaryMetadata).toHaveLength(3);
      const body = container.querySelector<HTMLElement>(".md-preview-dialog__body")!;
      const normalInset = getComputedStyle(body).paddingInlineStart;
      const footer = container.querySelector<HTMLElement>(".md-preview-dialog__footer")!;
      const edit = footer.querySelector<HTMLButtonElement>("button")!;
      for (const mode of ["normal", "fullscreen", "return"]) {
        if (mode !== "normal") {
          await userEvent.click(requireButton(".md-preview-expand-btn"));
        }
        await expect.poll(() => identity.getBoundingClientRect().width).toBeGreaterThan(1);
        const name = identity.getBoundingClientRect();
        const buttons = actions.getBoundingClientRect();
        expect(name.right).toBeLessThanOrEqual(buttons.left);
        expect(buttons.top).toBeLessThan(name.bottom);
        expect(buttons.bottom).toBeGreaterThan(name.top);
        expect(buttons.right).toBeLessThanOrEqual(dialog.getBoundingClientRect().right);
        for (const chip of essentialChips) {
          await expect.element(chip).toBeVisible();
        }
        for (const metadata of secondaryMetadata) {
          if (width <= 400) {
            await expect.element(metadata).not.toBeVisible();
          } else {
            await expect.element(metadata).toBeVisible();
          }
        }
        expect(getComputedStyle(body).paddingInlineStart).toBe(normalInset);
        const footerTop = footer.getBoundingClientRect().top;
        expect(footerTop).toBeGreaterThanOrEqual(body.getBoundingClientRect().bottom - 1);
        expect(edit.getBoundingClientRect().right).toBeLessThanOrEqual(
          dialog.getBoundingClientRect().right,
        );
        expect(footer.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          dialog.getBoundingClientRect().bottom + 1,
        );
        await expect.element(edit).toBeVisible();
        body.scrollTop = body.scrollHeight;
        expect(footer.getBoundingClientRect().top).toBe(footerTop);
        expect(body.scrollTop).toBeGreaterThan(0);
        body.scrollTop = 0;
      }
      if (width <= 400) {
        await page.viewport(1440, 900);
        for (const metadata of secondaryMetadata) {
          await expect.element(metadata).toBeVisible();
        }
      }
      const closed = afterOwnTransition(modal, "overlay-after-hide");
      await userEvent.keyboard("{Escape}");
      await closed;
      expect(dialog.open).toBe(false);
      expect(document.activeElement).toBe(preview);
    },
  );
});
