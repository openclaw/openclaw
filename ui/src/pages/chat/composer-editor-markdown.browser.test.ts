import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { buildFallbackSlashCommands, replaceSlashCommands } from "../../lib/chat/commands.ts";
import {
  focusComposerInput,
  readComposerEditor,
  selectComposerInput,
} from "../../lib/composer-input.ts";
import { isApplePlatform } from "../../lib/keyboard-shortcut-contract.ts";
import "../../test-helpers/load-styles.ts";
import {
  composerFixture,
  mention,
  resetMentionComposerFixture,
} from "./chat-composer-mentions.test-support.ts";

const historyModifier = isApplePlatform() ? "Meta" : "Control";
afterEach(resetMentionComposerFixture);

// Exercise the actual native-to-rich binding and composer callbacks, not a second
// editor mounted by the test. These short drafts are fully rendered in the browser.
describe.each(["chat", "new-session"] as const)("%s Markdown composer", (kind) => {
  it("activates for completed Markdown without references and sends its exact source", async () => {
    const f = composerFixture(kind, "Before **bold");
    vi.useRealTimers();
    await vi.dynamicImportSettled();
    const input = f.query<HTMLTextAreaElement>("textarea")!;
    expect(readComposerEditor(input)).toBeUndefined();
    expect(input.hidden).toBe(false);
    focusComposerInput(input);
    selectComposerInput(input, input.value.length, input.value.length);
    await userEvent.keyboard("** after");
    const source = "Before **bold** after";
    f.refresh();
    await expect.poll(() => readComposerEditor(input)).toBeDefined();
    expect(input.hidden).toBe(true);
    selectComposerInput(input, source.length, source.length);
    await expect.poll(() => f.query(".chat-composer-rich-strong")?.textContent).toBe("bold");
    expect(input.value).toBe(source);
    f.expectValue(source);
    expect(f.query(".chat-composer-mention, .chat-composer-skill")).toBeNull();
    await userEvent.keyboard("{Enter}");
    expect(f.send).toHaveBeenCalledExactlyOnceWith({ draft: source, mentions: [] });
  });

  it("reveals source markers at the caret and undoes an edit without losing Markdown", async () => {
    const source = "**bold** tail";
    const f = composerFixture(kind, source);
    vi.useRealTimers();
    const input = f.query<HTMLTextAreaElement>("textarea")!;
    await expect.poll(() => readComposerEditor(input)).toBeDefined();
    const editor = readComposerEditor(input)!;
    focusComposerInput(input);
    selectComposerInput(input, source.length, source.length);
    await expect.poll(() => editor.focusElement.textContent).toBe("bold tail");
    selectComposerInput(input, 3, 3);
    await expect.poll(() => editor.focusElement.textContent).toBe(source);
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3]);
    expect(f.send).not.toHaveBeenCalled();
    await userEvent.keyboard("X");
    f.refresh();
    f.expectValue("**bXold** tail");
    expect(input.value).toBe("**bXold** tail");
    await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
    f.refresh();
    f.expectValue(source);
    expect(input.value).toBe(source);
    selectComposerInput(input, source.length, source.length);
    await expect.poll(() => editor.focusElement.textContent).toBe("bold tail");
    await expect.poll(() => f.query(".chat-composer-rich-strong")?.textContent).toBe("bold");
  });

  it("retains the native replacement and its selection in rich undo and redo", async () => {
    const before = "Keep ordinary draft";
    const after = "Keep **bold** draft";
    const f = composerFixture(kind, before);
    vi.useRealTimers();
    await vi.dynamicImportSettled();
    const input = f.query<HTMLTextAreaElement>("textarea")!;
    expect(readComposerEditor(input)).toBeUndefined();
    focusComposerInput(input);
    selectComposerInput(input, 5, 13);
    // Synthetic paste transport, not an OS clipboard claim. The browser textarea
    // performs the selected replacement; the production binding owns the handoff.
    input.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertFromPaste",
        data: "**bold**",
      }),
    );
    input.setRangeText("**bold**", 5, 13, "end");
    input.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        inputType: "insertFromPaste",
        data: "**bold**",
      }),
    );
    f.refresh();
    await expect.poll(() => readComposerEditor(input)).toBeDefined();
    f.expectValue(after);
    expect(input.value).toBe(after);
    expect([input.selectionStart, input.selectionEnd]).toEqual([13, 13]);
    focusComposerInput(input);
    await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
    f.refresh();
    f.expectValue(before);
    expect(input.value).toBe(before);
    expect([input.selectionStart, input.selectionEnd]).toEqual([5, 13]);
    await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
    f.refresh();
    f.expectValue(after);
    expect(input.value).toBe(after);
    expect([input.selectionStart, input.selectionEnd]).toEqual([13, 13]);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("activates Markdown in an already-mounted reference-only editor without losing chip identities", async () => {
    replaceSlashCommands([
      {
        key: "clawhub",
        name: "clawhub",
        description: "Find skills",
        source: "skill",
        skillReferenceable: true,
        skillDisplayName: "ClawHub",
      },
    ]);
    onTestFinished(() => replaceSlashCommands(buildFallbackSlashCommands()));
    const before = "@Alex $clawhub tail ";
    const source = "@Alex $clawhub tail **bold** after";
    const selected = [mention("alex-one", 0, 5)];
    const f = composerFixture(kind, before, selected);
    vi.useRealTimers();
    const input = f.query<HTMLTextAreaElement>("textarea")!;
    await expect.poll(() => readComposerEditor(input)).toBeDefined();
    const editor = readComposerEditor(input)!;
    const chips = () => ({
      person: f.query(".chat-composer-mention")?.getAttribute("data-profile-id"),
      skill: f.query(".chat-composer-skill")?.getAttribute("data-skill-name"),
      label: f.query(".chat-composer-skill")?.textContent,
    });
    await expect.poll(chips).toEqual({ person: "alex-one", skill: "clawhub", label: "ClawHub" });
    expect(f.query(".chat-composer-rich-strong")).toBeNull();
    expect(input.hidden).toBe(true);
    f.expectValue(before, selected);
    focusComposerInput(input);
    selectComposerInput(input, before.length, before.length);
    await userEvent.keyboard("**bold** after");
    f.refresh();
    selectComposerInput(input, source.length, source.length);
    await expect.poll(() => f.query(".chat-composer-rich-strong")?.textContent).toBe("bold");
    expect(getComputedStyle(f.query(".chat-composer-rich-strong")!).fontWeight).toBe("700");
    expect(readComposerEditor(input)).toBe(editor);
    await expect.poll(chips).toEqual({ person: "alex-one", skill: "clawhub", label: "ClawHub" });
    expect(input.value).toBe(source);
    f.expectValue(source, selected);
    expect(f.send).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(f.send).toHaveBeenCalledExactlyOnceWith({ draft: source, mentions: selected });
  });

  it("keeps person identities and skill chips alongside Markdown through editing and send", async () => {
    replaceSlashCommands([
      {
        key: "clawhub",
        name: "clawhub",
        description: "Find skills",
        source: "skill",
        skillReferenceable: true,
        skillDisplayName: "ClawHub",
      },
    ]);
    onTestFinished(() => replaceSlashCommands(buildFallbackSlashCommands()));
    const source = "@Alex **bold** $clawhub end";
    const selected = [mention("alex-one", 0, 5)];
    const f = composerFixture(kind, source, selected);
    vi.useRealTimers();
    const input = f.query<HTMLTextAreaElement>("textarea")!;
    await expect.poll(() => readComposerEditor(input)).toBeDefined();
    focusComposerInput(input);
    selectComposerInput(input, source.length, source.length);
    const chips = () => ({
      person: f.query(".chat-composer-mention")?.getAttribute("data-profile-id"),
      skill: f.query(".chat-composer-skill")?.textContent,
      strong: f.query(".chat-composer-rich-strong")?.textContent,
    });
    await expect.poll(chips).toEqual({ person: "alex-one", skill: "ClawHub", strong: "bold" });
    expect(input.value).toBe(source);
    f.expectValue(source, selected);
    selectComposerInput(input, source.length, source.length);
    await userEvent.keyboard("!");
    f.refresh();
    f.expectValue(source + "!", selected);
    await expect.poll(chips).toEqual({ person: "alex-one", skill: "ClawHub", strong: "bold" });
    await userEvent.keyboard("{Enter}");
    expect(f.send).toHaveBeenCalledExactlyOnceWith({ draft: source + "!", mentions: selected });
  });
});
