import { undoDepth } from "@codemirror/commands";
import { Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expectDefined } from "@openclaw/normalization-core";
import { createRoot } from "solid-js";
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
import { createReferenceComposerBinding } from "../../lib/reactive/composer-editor.ts";
import {
  composerFixture,
  mention,
  resetMentionComposerFixture,
} from "./chat-composer-mentions.test-support.ts";
import "./components/composer-editor-references.ts";

const historyModifier = isApplePlatform() ? "Meta" : "Control";

function countRecipientReads(text: string, action: () => void) {
  const scan = vi.spyOn(String.prototype, "charCodeAt");
  const stringify = vi.spyOn(Text.prototype, "toString");
  try {
    action();
    return {
      serializations: stringify.mock.results.filter((result) => result.value === text).length,
      scannedOffsets: scan.mock.calls.flatMap(([offset], index) =>
        scan.mock.contexts[index] === text ? [offset] : [],
      ),
    };
  } finally {
    scan.mockRestore();
    stringify.mockRestore();
  }
}

afterEach(resetMentionComposerFixture);
it.each(["positional edit", "controlled rewrite"] as const)(
  "keeps edits past a shell variable native, then admits a skill after a %s",
  async (kind) => {
    const initial = "literal $HOME " + "ordinary prose ".repeat(4600);
    const f = composerFixture("chat", initial);
    vi.useRealTimers();
    const input = f.query("textarea") as HTMLTextAreaElement;
    focusComposerInput(input);
    selectComposerInput(input, initial.length, initial.length);
    await userEvent.keyboard("abc");
    const middle = initial.indexOf("prose");
    selectComposerInput(input, middle, middle);
    await userEvent.keyboard("long ");
    const edited = initial.slice(0, middle) + "long " + initial.slice(middle) + "abc";
    f.expectValue(edited);
    expect(readComposerEditor(input)).toBeUndefined();

    await vi.dynamicImportSettled();
    replaceSlashCommands([
      {
        key: "home",
        name: "home",
        description: "Home skill",
        source: "skill",
        skillReferenceable: true,
        skillDisplayName: "Home skill",
      },
    ]);
    onTestFinished(() => replaceSlashCommands(buildFallbackSlashCommands()));
    if (kind === "controlled rewrite") {
      selectComposerInput(input, edited.length, edited.length);
      input.addEventListener(
        "beforeinput",
        () => {
          input.value = edited.replace("$HOME", "$home");
          input.setSelectionRange(edited.length, edited.length);
        },
        { once: true },
      );
      await userEvent.keyboard("z");
      f.expectValue(edited.replace("$HOME", "$home") + "z");
    } else {
      const name = edited.indexOf("$HOME") + 1;
      selectComposerInput(input, name, name + "HOME".length);
      await userEvent.keyboard("home ");
      f.expectValue(edited.replace("$HOME", "$home "));
    }
    const tokenStart = initial.indexOf("$HOME");
    await expect
      .poll(() => readComposerEditor(input)?.isAtomicRange(tokenStart, tokenStart + "$home".length))
      .toBe(true);
    selectComposerInput(input, tokenStart, tokenStart);
    await expect.poll(() => f.query(".chat-composer-skill")?.textContent).toBe("Home skill");
  },
);

describe.each(["chat", "new-session"] as const)(
  "%s rich composer controller integration",
  (kind) => {
    const rawSkillUrl = "https://example.org/?ref=$clawhub";
    function withSkill(initial: string, shortcut?: "enter" | "modifier-enter") {
      const f = composerFixture(kind, initial, [], undefined, false, false, shortcut);
      const skill = {
        name: "clawhub",
        description: "Find skills",
        source: "skill" as const,
        skillReferenceable: true,
      };
      f.setCommands([{ ...skill, acceptsArgs: true, scope: "both", textAliases: ["/clawhub"] }]);
      replaceSlashCommands([{ ...skill, key: skill.name }]);
      onTestFinished(() => replaceSlashCommands(buildFallbackSlashCommands()));
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      return { f, input };
    }

    const separateSkillPrefixes = [
      "(https://example.org)",
      "'https://example.org'",
      "https://example.org/path｜",
      "Use https:///",
      "https://example.org:65536/",
      "Use https://example.org/path(",
      "Use prefixhttps://example.org/",
      "https://example.org/\u00a0",
      "Review <https://example.org/guide ",
      "[docs](https://example.org/guide)",
      "https://example.org/ use (",
      "https://example.org/ use ",
      "[docs](<https://example.org/a b>) ",
      "[a](https://example.org)[b](<https://example.net/a b>) ",
      "https://github.com/openclaw/openclaw/issues/123，",
      "See docs](https://github.com/openclaw/openclaw/issues/123，",
      "[notes]\n\nSee docs](https://github.com/openclaw/openclaw/issues/123，",
      "See `[` docs](https://github.com/openclaw/openclaw/issues/123，",
      '"https://example.org/"',
    ];
    it.each(separateSkillPrefixes)(
      "completes a separate skill after %j on plain Enter before the matcher loads in modifier mode",
      async (prefix) => {
        const { f, input } = withSkill("", "modifier-enter");
        focusComposerInput(input);
        f.edit(`${prefix}$cla`);
        expect(f.key("Enter").defaultPrevented).toBe(true);
        await vi.dynamicImportSettled();
        await expect.poll(() => f.value().draft).toBe(`${prefix}$clawhub `);
        expect(f.send).not.toHaveBeenCalled();
      },
    );

    it("completes a skill inside a relative destination alongside a web link", async () => {
      const { f, input } = withSkill("", "modifier-enter");
      focusComposerInput(input);
      const draft = "[docs](guide-$cla) https://example.org";
      f.edit(draft, { caret: draft.indexOf(")") });
      expect(f.key("Enter").defaultPrevented).toBe(true);
      await expect.poll(() => f.value().draft).toBe(draft.replace("$cla", "$clawhub"));
      expect(f.send).not.toHaveBeenCalled();
    });

    it("leaves plain Enter native without a matching separate skill in modifier mode", async () => {
      const { f, input } = withSkill("", "modifier-enter");
      focusComposerInput(input);
      f.edit("https://example.org/ $nomatch");
      expect(f.key("Enter").defaultPrevented).toBe(false);
      await vi.dynamicImportSettled();
      expect(f.send).not.toHaveBeenCalled();
    });

    function withPendingProject(reordered = false, names?: string[]) {
      const { f, input } = withSkill("", "modifier-enter");
      const refresh = Promise.withResolvers<void>();
      const command = (name: string, skillDisplayName?: string) => ({
        name,
        key: name,
        description: "Project",
        source: "skill" as const,
        skillReferenceable: true,
        skillDisplayName,
        acceptsArgs: true,
        scope: "both" as const,
        textAliases: [`/${name}`],
      });
      const commands = names
        ? names.map((name) => command(name))
        : reordered
          ? [command("project", "Project"), command("project-audit", "Audit Project")]
          : [command("project")];
      if (kind === "chat") {
        f.onSlashIntent.mockReturnValue(refresh.promise);
      } else {
        f.setCommands(commands, refresh.promise);
      }
      function publish() {
        if (kind === "chat") {
          replaceSlashCommands(commands);
        }
        refresh.resolve();
      }
      return { f, input, publish };
    }

    it.each([
      { names: ["release_notes"], requested: "release-notes", expected: "release_notes" },
      {
        names: ["release-notes", "release_notes"],
        requested: "release_notes",
        expected: "release_notes",
      },
      { names: ["release_notes"], requested: "Release_Notes", expected: "release_notes" },
    ])(
      "resolves refreshed $requested with exact names first",
      async ({ names, requested, expected }) => {
        const { f, input, publish } = withPendingProject(false, names);
        focusComposerInput(input);
        f.edit(`Use $${requested}`);
        await expect.poll(() => f.query('[id$="skill-menu-listbox"]')).not.toBeNull();
        expect(f.key("Enter").defaultPrevented).toBe(true);
        publish();
        await expect.poll(() => f.value().draft).toBe(`Use $${expected} `);
        expect(f.send).not.toHaveBeenCalled();
      },
    );

    it("resolves deferred Enter by name even when the exact skill sorts second", async () => {
      const { f, input, publish } = withPendingProject(true);
      focusComposerInput(input);
      f.edit("Use $project");
      await expect.poll(() => f.query('[id$="skill-menu-listbox"]')).not.toBeNull();
      expect(f.key("Enter").defaultPrevented).toBe(true);
      publish();
      await expect.poll(() => f.value().draft).toBe("Use $project ");
      expect(f.send).not.toHaveBeenCalled();
    });

    it("cancels deferred Enter when only the selection end changes", async () => {
      const { f, input, publish } = withPendingProject();
      const value = "Use $project";
      const caret = value.length - 1;
      focusComposerInput(input);
      f.edit(value, { caret });
      await expect.poll(() => f.query('[id$="skill-menu-listbox"]')).not.toBeNull();
      expect(f.key("Enter").defaultPrevented).toBe(true);
      await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
      expect([input.selectionStart, input.selectionEnd]).toEqual([caret, value.length]);
      publish();
      await vi.dynamicImportSettled();
      f.expectValue(value);
      expect([input.selectionStart, input.selectionEnd]).toEqual([caret, value.length]);
      expect(f.send).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      "honors deferred Enter across skill publication (already mounted=%s)",
      async (mounted) => {
        const { f, input, publish } = withPendingProject();
        const prefix = "https://example.org/ ";
        const draft = `${prefix}Use $project`;
        focusComposerInput(input);
        if (mounted) {
          f.edit(prefix, { inputType: "insertFromPaste", data: prefix });
          await vi.dynamicImportSettled();
          expect(readComposerEditor(input)).toBeDefined();
          await userEvent.keyboard("Use $project");
        } else {
          f.edit(draft, { inputType: "insertFromPaste", data: draft });
          await Promise.resolve();
          expect(readComposerEditor(input)).toBeUndefined();
        }
        f.expectValue(draft);
        expect(f.key("Enter").defaultPrevented).toBe(true);
        await vi.dynamicImportSettled();
        expect(readComposerEditor(input)?.focusElement).toBe(document.activeElement);
        publish();
        await expect.poll(() => f.value().draft).toBe(`${draft} `);
        expect(f.send).not.toHaveBeenCalled();
      },
    );

    it("cancels deferred Enter on leaving the activated editor before publication", async () => {
      const { f, input, publish } = withPendingProject();
      const draft = "https://example.org/ Use $project";
      const previous = document.createElement("button");
      input.before(previous);
      focusComposerInput(input);
      f.edit(draft, { inputType: "insertFromPaste", data: draft });
      await Promise.resolve();
      expect(f.key("Enter").defaultPrevented).toBe(true);
      await vi.dynamicImportSettled();
      const editor = expectDefined(readComposerEditor(input), "activated editor");
      expect(document.activeElement).toBe(editor.focusElement);
      previous.focus();
      expect(document.activeElement).toBe(previous);
      editor.focus();
      expect(document.activeElement).toBe(editor.focusElement);
      publish();
      await vi.dynamicImportSettled();
      f.expectValue(draft);
      expect(f.send).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      "cancels deferred Enter when Shift+Tab leaves the composer (return=%s)",
      async (back) => {
        const { f, input, publish } = withPendingProject();
        const previous = document.createElement("button");
        input.before(previous);
        focusComposerInput(input);
        f.edit("Use $project");
        await expect.poll(() => f.query('[id$="skill-menu-listbox"]')).not.toBeNull();
        expect(f.key("Enter").defaultPrevented).toBe(true);
        await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
        expect(document.activeElement).toBe(previous);
        if (back) {
          await userEvent.keyboard("{Tab}");
          expect(document.activeElement).toBe(input);
          expect(input.selectionStart).toBe("Use $project".length);
        }
        publish();
        await vi.dynamicImportSettled();
        f.expectValue("Use $project");
        expect(document.activeElement).toBe(back ? input : previous);
        if (back) {
          expect(f.key("Enter").defaultPrevented).toBe(true);
          f.expectValue("Use $project ");
        }
        expect(f.send).not.toHaveBeenCalled();
      },
    );

    if (kind === "chat") {
      it.each(["enter", "modifier-enter"] as const)(
        "queues a literal URL offline without waiting for classification on %s",
        async (shortcut) => {
          const { f, input } = withSkill("", shortcut);
          f.disconnect();
          focusComposerInput(input);
          const draft = "https://example.org/?q=$cla";
          f.edit(draft, { inputType: "insertFromPaste", data: draft });
          expect(f.key("Enter", { ctrlKey: shortcut === "modifier-enter" }).defaultPrevented).toBe(
            true,
          );
          expect(f.send).toHaveBeenCalledExactlyOnceWith({ draft, mentions: [] });
          await vi.dynamicImportSettled();
          expect(f.send).toHaveBeenCalledOnce();
        },
      );

      it.each([false, true])(
        "offers refreshed skill choices without selecting an unseen result (cached=%s)",
        async (cached) => {
          const { f, input } = withSkill("", "modifier-enter");
          const refresh = Promise.withResolvers<void>();
          f.onSlashIntent.mockReturnValue(refresh.promise);
          const commands = ["project-deploy", "project-status"].map((name) => ({
            key: name,
            name,
            description: name,
            source: "skill" as const,
            skillReferenceable: true,
          }));
          if (cached) {
            replaceSlashCommands(commands.slice(0, 1));
          }
          focusComposerInput(input);
          f.edit("Use $pro");
          await expect.poll(() => f.query('[id$="skill-menu-listbox"]')).not.toBeNull();
          expect(f.options()).toHaveLength(0);
          expect(f.key("Enter").defaultPrevented).toBe(true);
          replaceSlashCommands(commands);
          refresh.resolve();
          await vi.dynamicImportSettled();
          f.expectValue("Use $pro");
          await expect
            .poll(
              () =>
                f.query('[id$="skill-menu-listbox"]')?.querySelectorAll('[role="option"]').length,
            )
            .toBe(2);
          expect(f.key("Enter").defaultPrevented).toBe(true);
          f.expectValue("Use $project-deploy ");
          expect(f.send).not.toHaveBeenCalled();
        },
      );

      it("holds Enter for a matching skill missing from the refreshing catalog", async () => {
        const { f, input } = withSkill("", "modifier-enter");
        const refresh = Promise.withResolvers<void>();
        f.onSlashIntent.mockReturnValue(refresh.promise);
        focusComposerInput(input);
        f.edit("Use $project");
        await expect.poll(() => f.query('[id$="skill-menu-listbox"]')).not.toBeNull();
        expect(f.key("Enter").defaultPrevented).toBe(true);
        f.expectValue("Use $project");
        replaceSlashCommands([
          {
            key: "project",
            name: "project",
            description: "Project",
            source: "skill",
            skillReferenceable: true,
          },
        ]);
        refresh.resolve();
        await expect.poll(() => f.value().draft).toBe("Use $project ");
        expect(f.send).not.toHaveBeenCalled();
      });

      it("sends a literal URL on the first click before classification", async () => {
        const { f, input } = withSkill("");
        focusComposerInput(input);
        const draft = "https://example.org/?q=$cla";
        f.edit(draft, { inputType: "insertFromPaste", data: draft });
        await Promise.resolve();
        const send = f.query<HTMLButtonElement>(".chat-send-btn--send");
        expect(send).not.toBeNull();
        send?.click();
        await vi.dynamicImportSettled();
        expect(f.send).toHaveBeenCalledExactlyOnceWith({ draft, mentions: [] });
      });

      it("guards Send while resolving a separate skill after a URL", async () => {
        const { f, input } = withSkill("");
        const refresh = Promise.withResolvers<void>();
        f.onSlashIntent.mockReturnValue(refresh.promise);
        focusComposerInput(input);
        f.edit("https://example.org/ use $cla");
        await Promise.resolve();
        const send = f.query<HTMLButtonElement>(".chat-send-btn--send");
        expect(send).not.toBeNull();
        send?.click();
        refresh.resolve();
        expect(f.send).not.toHaveBeenCalled();
        await vi.dynamicImportSettled();
      });
    }

    it("leaves plain Enter native while waiting to classify a modifier-submit draft", async () => {
      const { f, input } = withSkill("", "modifier-enter");
      focusComposerInput(input);
      const url = "https://example.org/?q=$cla";
      f.edit(url, { inputType: "insertFromPaste", data: url });
      expect(f.key("Enter").defaultPrevented).toBe(false);
      await vi.dynamicImportSettled();
      expect(f.send).not.toHaveBeenCalled();
    });

    it("submits a literal URL with modifier Enter after classification", async () => {
      const { f, input } = withSkill("", "modifier-enter");
      focusComposerInput(input);
      const draft = "https://example.org/?q=$cla";
      f.edit(draft, { inputType: "insertFromPaste", data: draft });
      expect(f.key("Enter", { ctrlKey: true }).defaultPrevented).toBe(true);
      await vi.dynamicImportSettled();
      expect(f.send).toHaveBeenCalledExactlyOnceWith({ draft, mentions: [] });
    });

    it("cancels pending skill Enter when the draft changes before classification", async () => {
      const { f, input } = withSkill("");
      focusComposerInput(input);
      f.edit("https://example.org/ use ($cla");
      f.key("Enter");
      f.edit("replacement");
      await vi.dynamicImportSettled();
      f.expectValue("replacement");
      expect(f.send).not.toHaveBeenCalled();
    });

    it.each(
      ["native", "mounted"].flatMap((mode) =>
        [
          ["[docs](<https://example.org/a ", ">)"],
          ["[docs](https://example.org/a<", ">)"],
          ["[docs](https://example.org/a\\<", ">)"],
          ["[type `]`](https://github.com/openclaw/openclaw/issues/123，", ")"],
          ["<https://github.com/openclaw/openclaw/issues/123，", ">"],
          ["[docs](https://github.com/openclaw/openclaw/issues/123，", ")"],
          ["[docs]\n\n[docs]: https://github.com/openclaw/openclaw/issues/123，", ""],
        ].map(([prefix, suffix]) => ({ mode, prefix, suffix })),
      ),
    )(
      "sends a literal skill inside a Markdown destination after $prefix in the $mode composer",
      async ({ mode, prefix, suffix }) => {
        const initial = mode === "mounted" ? "https://example.net/ " : "";
        const before = `${initial}${prefix}`;
        const draft = `${before}$cla${suffix}`;
        const { f, input } = withSkill(initial ? `${before}${suffix}` : "");
        if (initial) {
          await expect.poll(() => readComposerEditor(input)).toBeDefined();
        }
        focusComposerInput(input);
        if (initial) {
          selectComposerInput(input, before.length, before.length);
          await userEvent.keyboard("$cla");
          await vi.dynamicImportSettled();
          expect.soft(f.options().length).toBe(0);
          await userEvent.keyboard("{Enter}");
        } else {
          f.edit(draft, { caret: before.length + 4 });
          expect(readComposerEditor(input)).toBeUndefined();
          f.key("Enter");
          await vi.dynamicImportSettled();
        }
        expect.soft(f.value().draft).toBe(draft);
        expect(f.send).toHaveBeenCalledWith({ draft, mentions: [] });
      },
    );

    it.each(separateSkillPrefixes)(
      "completes a separate skill on Enter before the URL parser loads after %j",
      async (prefix) => {
        const { f, input } = withSkill("");
        focusComposerInput(input);
        f.edit(`${prefix}$cla`);
        expect(readComposerEditor(input)).toBeUndefined();
        f.key("Enter");
        await vi.dynamicImportSettled();
        expect(f.send).not.toHaveBeenCalled();
        f.expectValue(`${prefix}$clawhub `);
      },
    );

    it("completes a separate skill in a www address containing a nested HTTP address", async () => {
      const { f, input } = withSkill("", "modifier-enter");
      focusComposerInput(input);
      const draft = "www.example.org/redirect?next=(https://example.net/?q=$cla)";
      f.edit(draft, { caret: draft.length - 1 });
      expect(f.key("Enter").defaultPrevented).toBe(true);
      await expect.poll(() => f.value().draft).toBe(draft.replace("$cla", "$clawhub"));
      expect(f.send).not.toHaveBeenCalled();
    });

    it.each(["typed", "pasted"])(
      "preserves both edits when mounting with a %s skill",
      async (mode) => {
        const { f, input } = withSkill("");
        const initial = "Budget $20: ";
        focusComposerInput(input);
        await userEvent.keyboard(initial);
        await vi.dynamicImportSettled();
        expect(readComposerEditor(input)).toBeUndefined();
        const url = "https://example.org/notes ";
        const pasted = initial + url;
        f.edit(pasted, { inputType: "insertFromPaste", data: url });
        if (mode === "pasted") {
          f.edit(`${pasted}$clawhub`, { inputType: "insertFromPaste", data: "$clawhub" });
        } else {
          for (const char of "$clawhub") {
            f.edit(input.value + char, { inputType: "insertText", data: char });
          }
        }
        expect(readComposerEditor(input)).toBeUndefined();
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        const undo = `{${historyModifier}>}z{/${historyModifier}}`;
        await userEvent.keyboard(undo);
        f.expectValue(pasted);
        await userEvent.keyboard(undo);
        f.expectValue(initial);
        const redo = `{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`;
        await userEvent.keyboard(redo);
        f.expectValue(pasted);
        await userEvent.keyboard(redo);
        f.expectValue(`${pasted}$clawhub`);
      },
    );

    it("keeps a skill paste undoable after a literal URL in code", async () => {
      const { f, input } = withSkill("");
      const initial = "Budget $20: ";
      focusComposerInput(input);
      await userEvent.keyboard(initial);
      await vi.dynamicImportSettled();
      const code = "`https://example.org/notes` ";
      for (const data of [code, "$clawhub", " today"]) {
        f.edit(input.value + data, { inputType: "insertFromPaste", data });
      }
      expect(readComposerEditor(input)).toBeUndefined();
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      expect(f.query(".chat-composer-web-link")).toBeNull();
      const undo = `{${historyModifier}>}z{/${historyModifier}}`;
      await userEvent.keyboard(undo);
      f.expectValue(`${initial}${code}$clawhub`);
      await userEvent.keyboard(undo);
      f.expectValue(initial + code);
      const redo = `{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`;
      await userEvent.keyboard(redo);
      f.expectValue(`${initial}${code}$clawhub`);
      await userEvent.keyboard(redo);
      f.expectValue(`${initial}${code}$clawhub today`);
    });

    it("keeps a pasted URL undoable when the native skill probe is warm", async () => {
      const { f, input } = withSkill("");
      const initial = "Budget $20: ";
      focusComposerInput(input);
      const listeners = vi.spyOn(input, "addEventListener");
      await userEvent.keyboard(initial);
      await vi.dynamicImportSettled();
      expect(listeners.mock.calls.some(([type]) => type === "selectionchange")).toBe(true);
      listeners.mockRestore();
      expect(readComposerEditor(input)).toBeUndefined();
      const pasted = initial + rawSkillUrl;
      f.edit(pasted, { inputType: "insertFromPaste", data: rawSkillUrl });
      expect(readComposerEditor(input)).toBeUndefined();
      f.edit(`${pasted} `, { data: " " });
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(pasted);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(initial);
    });

    it.each([" ", ""])(
      "sends a pasted URL ending in a skill name after Markdown with separator %j",
      async (separator) => {
        const initial = "https://example.net/ [docs](https://example.org)";
        const { f, input } = withSkill(initial);
        await expect.poll(() => readComposerEditor(input)).toBeDefined();
        focusComposerInput(input);
        selectComposerInput(input, initial.length, initial.length);
        await userEvent.keyboard("$cla");
        await expect.poll(() => f.options().length).toBe(1);
        await userEvent.keyboard("{Escape}{Backspace}{Backspace}{Backspace}{Backspace}");
        f.expectValue(initial);
        if (separator) {
          await userEvent.keyboard(separator);
        }
        const data = new DataTransfer();
        data.setData("text/plain", rawSkillUrl);
        readComposerEditor(input)!.focusElement.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
        );
        const draft = initial + separator + rawSkillUrl;
        f.expectValue(draft);
        await vi.dynamicImportSettled();
        expect.soft(f.options().length).toBe(0);
        await userEvent.keyboard("{Enter}");
        expect.soft(f.value().draft).toBe(draft);
        expect(f.send).toHaveBeenCalledWith({ draft, mentions: [] });
      },
    );

    it.each(["", "See [docs]: ", "[docs]:\n\n", "[docs]: \t\n \t\n", "See docs]("])(
      "offers skills after fullwidth punctuation at the end of a GitHub URL following %j",
      async (prefix) => {
        const initial = `${prefix}https://github.com/openclaw/openclaw/issues/123，`;
        const { f, input } = withSkill(initial);
        await expect.poll(() => readComposerEditor(input)).toBeDefined();
        focusComposerInput(input);
        selectComposerInput(input, initial.length, initial.length);
        await userEvent.keyboard("$cla");
        await expect.poll(() => f.options().length, { timeout: 1200 }).toBe(1);
        await userEvent.keyboard("{Enter}");
        f.expectValue(`${initial}$clawhub `);
        expect(readComposerEditor(input)?.isAtomicRange(initial.length, initial.length + 8)).toBe(
          true,
        );
        expect(f.send).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["inline", "[docs](", ")"],
      ["reference", "[docs]\n\n[docs]: ", ""],
      ["next-line reference", "[docs]\n\n[docs]: \t\n  ", ""],
    ])(
      "keeps skills literal after punctuation inside a Markdown %s destination",
      async (_, prefix, suffix) => {
        const before = `https://example.net/ ${prefix}https://example.org/search?q=甲，`;
        const { f, input } = withSkill(before + suffix);
        await expect.poll(() => readComposerEditor(input)).toBeDefined();
        focusComposerInput(input);
        const at = before.length;
        selectComposerInput(input, at, at);
        await userEvent.keyboard("$cla");
        await vi.dynamicImportSettled();
        expect.soft(f.options().length).toBe(0);
        await userEvent.keyboard(suffix ? "whub{ArrowRight}" : "whub{Home}");
        f.expectValue(`${before}$clawhub${suffix}`);
        expect(readComposerEditor(input)?.isAtomicRange(at, at + 8)).toBe(false);
      },
    );

    it.each(["pending", "settled"])(
      "preserves paste and replacement when Undo restores the last URL with import %s",
      async (load) => {
        const initial = "Review ";
        const f = composerFixture(kind, initial, []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        selectComposerInput(input, initial.length, initial.length);
        const url = "https://example.org/notes";
        const pasted = initial + url;
        f.edit(pasted, { inputType: "insertFromPaste", data: url });
        f.edit(`${initial}draft`, { start: initial.length, end: pasted.length, data: "draft" });
        if (load === "settled") {
          await vi.dynamicImportSettled();
        }
        expect(readComposerEditor(input)).toBeUndefined();
        f.edit(pasted, { inputType: "historyUndo" });
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(initial);
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(pasted);
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(`${initial}draft`);
      },
    );

    it("keeps both paste steps after a complete native undo and redo cycle", async () => {
      const initial = "Review ";
      const f = composerFixture(kind, initial, []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      selectComposerInput(input, initial.length, initial.length);
      const url = "https://example.org/notes";
      const pasted = initial + url;
      const final = `${pasted} today`;
      f.edit(pasted, { inputType: "insertFromPaste", data: url });
      f.edit(final, { inputType: "insertFromPaste", data: " today" });
      f.edit(pasted, { inputType: "historyUndo" });
      f.edit(initial, { inputType: "historyUndo" });
      f.edit(pasted, { inputType: "historyRedo" });
      f.edit(final, { inputType: "historyRedo" });
      expect(readComposerEditor(input)).toBeUndefined();
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(pasted);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(initial);
    });

    it.each([0, 1])(
      "restores the pre-paste caret when undoing a replayed Redo at end minus %i",
      async (offset) => {
        const f = composerFixture(kind, "", []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        const url = "https://example.org/notes";
        const prefixed = `X ${url}`;
        f.edit(url, { inputType: "insertFromPaste", data: url });
        f.edit(prefixed, { start: 0, end: 0, caret: 2, inputType: "insertFromPaste", data: "X " });
        const point = prefixed.length - offset;
        const final = `${prefixed.slice(0, point)} Y${prefixed.slice(point)}`;
        f.edit(final, {
          start: point,
          end: point,
          caret: point + 2,
          inputType: "insertFromPaste",
          data: " Y",
        });
        f.edit(prefixed, { caret: point, inputType: "historyUndo" });
        f.edit(url, { caret: 0, inputType: "historyUndo" });
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        for (const expected of [prefixed, final]) {
          await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
          f.expectValue(expected);
        }
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(prefixed);
        expect([input.selectionStart, input.selectionEnd]).toEqual([point, point]);
      },
    );

    it.each([
      ["insertText", true],
      ["insertText", false],
      ["insertFromPaste", true],
    ] as const)(
      "keeps a restored URL draft edit together after %s (undo before mount: %s)",
      async (inputType, undoBeforeMount) => {
        const initial = "Review https://example.org/notes ";
        const f = composerFixture(kind, initial, []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        let draft = initial;
        for (const data of inputType === "insertText" ? "today" : ["today"]) {
          draft += data;
          f.edit(draft, { inputType, data });
        }
        if (undoBeforeMount) {
          f.edit(initial, { inputType: "historyUndo" });
        }
        expect(readComposerEditor(input)).toBeUndefined();
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(initial);
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(`${initial}today`);
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(initial);
        expect(input.selectionStart).toBe(initial.length);
      },
    );

    it.each(["deleteContentBackward", "deleteContentForward"])(
      "restores a native %s group and caret in an existing URL draft",
      async (inputType) => {
        const initial = "Review https://example.org/notes draft";
        const f = composerFixture(kind, initial, []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        const end = initial.length;
        const backward = inputType === "deleteContentBackward";
        const start = backward ? end : end - 2;
        f.edit(backward ? initial.slice(0, -1) : `${initial.slice(0, -2)}t`, {
          inputType,
          start,
          caret: backward ? end - 1 : end - 2,
        });
        f.edit(initial.slice(0, -2), {
          inputType,
          start: backward ? end - 1 : end - 2,
          caret: end - 2,
        });
        expect(readComposerEditor(input)).toBeUndefined();
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(initial);
        expect([input.selectionStart, input.selectionEnd]).toEqual([start, start]);
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(initial.slice(0, -2));
        expect(input.selectionStart).toBe(end - 2);
      },
    );

    it("keeps Redo across an editor mount after a native Undo", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const url = "https://example.org/notes";
      f.edit(url, { inputType: "insertFromPaste", data: url });
      f.edit(`${url} today`, { inputType: "insertFromPaste", data: " today" });
      f.edit(url, { inputType: "historyUndo" });
      expect(readComposerEditor(input)).toBeUndefined();
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
      f.expectValue(`${url} today`);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(url);
    });

    it("anchors mixed paste history on the first eligible URL", async () => {
      const f = composerFixture(kind, "the draft", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const code = "`https://example.org/` ";
      const url = "https://example.net/notes";
      f.edit(`${code}the draft`, {
        start: 0,
        caret: code.length,
        inputType: "insertFromPaste",
        data: code,
      });
      f.edit(code + url, {
        start: code.length,
        end: code.length + 9,
        inputType: "insertFromPaste",
        data: url,
      });
      f.edit(`${code}${url} for review`, { inputType: "insertFromPaste", data: " for review" });
      expect(readComposerEditor(input)).toBeUndefined();
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(code + url);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(`${code}the draft`);
      expect([input.selectionStart, input.selectionEnd]).toEqual([code.length, code.length + 9]);
    });

    it.each(["undo", "undo and redo"])(
      "replays only applied native paste steps after %s before mount",
      async (action) => {
        const initial = "Review ";
        const f = composerFixture(kind, initial, []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        const url = "https://example.org/notes";
        const first = initial + url;
        f.edit(first, { inputType: "insertFromPaste", data: url });
        f.edit(`${first} today`, { inputType: "insertFromPaste", data: " today" });
        f.edit(first, { inputType: "historyUndo" });
        if (action === "undo and redo") {
          f.edit(`${first} today`, { inputType: "historyRedo" });
        }
        expect(readComposerEditor(input)).toBeUndefined();
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        if (action === "undo and redo") {
          f.expectValue(`${first} today`);
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        }
        f.expectValue(first);
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(initial);
      },
    );

    it.each(["prefix", "space", "prefix and another paste"])(
      "undoes a %s separately from a paste before mount",
      async (edit) => {
        const initial = "Review the draft today";
        const f = composerFixture(kind, initial, []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        const raw = "https://example.org/notes";
        const at = 7 + raw.length;
        f.edit(`Review ${raw} today`, {
          start: 7,
          end: 16,
          caret: at,
          inputType: "insertFromPaste",
          data: raw,
        });
        expect(readComposerEditor(input)).toBeUndefined();
        if (edit !== "space") {
          f.edit(`Please Review ${raw} today`, { start: 0, caret: 7, data: "Please " });
          if (edit === "prefix and another paste") {
            f.edit(`Please Review ${raw} today for review`, {
              inputType: "insertFromPaste",
              data: " for review",
            });
          }
        } else {
          f.edit(`Review ${raw}  today`, { start: at, caret: at + 1, data: " " });
        }
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        if (edit === "prefix and another paste") {
          f.expectValue(`Please Review ${raw} today`);
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        }
        f.expectValue(`Review ${raw} today`);
        const caret = edit === "space" ? at : 0;
        expect([input.selectionStart, input.selectionEnd]).toEqual([caret, caret]);
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.refresh();
        f.expectValue(initial);
        expect([input.selectionStart, input.selectionEnd]).toEqual([7, 16]);
      },
    );

    it.each(["space", "line break", "delete and continue", "replace"] as const)(
      "keeps paste history tied to the native draft after a deferred mount: %s",
      async (action) => {
        const initial = "Review the draft today";
        const raw = "https://example.org/";
        const f = composerFixture(kind, initial, []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        const at = 7 + raw.length;
        f.edit(`Review ${raw} today`, {
          start: 7,
          end: 16,
          caret: at,
          inputType: "insertFromPaste",
          data: raw,
        });
        f.edit(`Review ${raw}a today`, { start: at, caret: at + 1, data: "a" });
        await vi.dynamicImportSettled();
        await new Promise(requestAnimationFrame);
        expect(readComposerEditor(input)).toBeUndefined();
        expect(input.selectionStart).toBe(at + 1);
        if (action === "replace") {
          f.restoreDraft(`Review ${raw}b today`);
        } else if (action === "line break") {
          await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
          f.expectValue(`Review ${raw}a\n today`);
          expect(f.send).not.toHaveBeenCalled();
        } else {
          if (action === "delete and continue") {
            await userEvent.keyboard("{Backspace}bc");
            expect(readComposerEditor(input)).toBeUndefined();
          }
          await userEvent.keyboard(" ");
          f.expectValue(`Review ${raw}${action === "space" ? "a" : "bc"}  today`);
        }
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        for (let step = 0; step < 3 && input.value !== initial; step++) {
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        }
        f.refresh();
        if (action === "replace") {
          f.expectValue(`Review ${raw}b today`);
        } else {
          f.expectValue(initial);
          expect([input.selectionStart, input.selectionEnd]).toEqual([7, 16]);
        }
      },
    );

    it.each(["", "the notes "])(
      "retains the plain paste and %j before a URL paste",
      async (typed) => {
        const f = composerFixture(kind, "", []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        const url = "https://example.org/notes";
        f.edit("Review ", { inputType: "insertFromPaste", data: "Review " });
        if (typed) {
          f.edit(`Review ${typed}`, { inputType: "insertText", data: typed });
        }
        f.edit(`Review ${typed}${url}`, { inputType: "insertFromPaste", data: url });
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        for (const expected of [...(typed ? [`Review ${typed}`] : []), "Review ", ""]) {
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
          f.refresh();
          f.expectValue(expected);
        }
      },
    );

    it.each(["{End}{ArrowLeft}{Backspace}", "{End}{ArrowLeft}{ArrowLeft}{Delete}"])(
      "retains a deletion before the first URL paste with Undo and Redo (%s)",
      async (keys) => {
        const f = composerFixture(kind, "Review draft ", []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        await userEvent.keyboard(`${keys}{End}`);
        const deleted = "Review draf ";
        f.expectValue(deleted);
        const url = "https://example.org/notes";
        f.edit(deleted + url, { inputType: "insertFromPaste", data: url });
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        for (const expected of [deleted, "Review draft "]) {
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
          f.expectValue(expected);
        }
        for (const expected of [deleted, deleted + url]) {
          await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
          f.expectValue(expected);
        }
      },
    );

    it.each([
      ["", "Review ", "Review "],
      ["Review draft", "{End}{Shift>}{Enter}{/Shift}", "Review draft\n"],
    ])(
      "restores native edits to %j before the first URL paste with Undo and Redo",
      async (initial, keys, edited) => {
        const f = composerFixture(kind, initial, []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        const url = "https://example.org/notes";
        await userEvent.keyboard(keys);
        f.expectValue(edited);
        f.edit(edited + url, { inputType: "insertFromPaste", data: url });
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        for (const expected of [edited, initial]) {
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
          f.refresh();
          f.expectValue(expected);
        }
        for (const expected of [edited, edited + url]) {
          await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
          f.refresh();
          f.expectValue(expected);
        }
      },
    );

    it("keeps earlier native Undo steps when typing a URL after a plain paste", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const url = "https://example.org/notes";
      f.edit("Review ", { inputType: "insertFromPaste", data: "Review " });
      await userEvent.keyboard(url);
      await vi.dynamicImportSettled();
      expect(readComposerEditor(input)).toBeUndefined();
      await userEvent.keyboard(" ");
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      for (const expected of [`Review ${url}`, "Review ", ""]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.refresh();
        f.expectValue(expected);
      }
    });

    it.each(["\n", " today"])("replays a typed URL and standalone %j only once", async (suffix) => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const url = "https://example.org/notes";
      await userEvent.keyboard(url);
      await vi.dynamicImportSettled();
      expect(readComposerEditor(input)).toBeUndefined();
      if (suffix === "\n") {
        await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
      } else {
        f.edit(url + suffix, { inputType: "insertFromPaste", data: suffix });
      }
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      for (const expected of [url, ""]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(expected);
      }
      for (const expected of [url, url + suffix]) {
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(expected);
      }
    });

    it("undoes the trailing space separately after correcting a typed URL", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const base = "https://example.org/";
      await userEvent.keyboard(`${base}x{Backspace}notes `);
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      const history = ["", `${base}x`, base, `${base}notes`];
      for (const expected of history.toReversed()) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(expected);
      }
      for (const expected of [...history.slice(1), `${base}notes `]) {
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(expected);
      }
    });

    it.each(["insertText", "insertFromPaste"])(
      "keeps the original %s boundary after native Redo before activation",
      async (inputType) => {
        const f = composerFixture(kind, "", []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        const base = "https://example.org/";
        f.edit("Review ", { inputType: "insertFromPaste", data: "Review " });
        const url = `Review ${base}`;
        f.edit(url, { inputType, data: base });
        f.edit("Review ", { inputType: "historyUndo" });
        f.edit(url, { inputType: "historyRedo" });
        f.edit(`${url}notes`, { data: "notes" });
        f.edit(`${url}notes `, { data: " " });
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        const history = ["", "Review ", url];
        if (inputType === "insertText") {
          history.push(`${url}notes`);
        }
        for (const expected of history.toReversed()) {
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
          f.expectValue(expected);
        }
        for (const expected of [...history.slice(1), `${url}notes `]) {
          await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
          f.expectValue(expected);
        }
      },
    );

    it.each(["t", "tmp"])(
      "does not replay a native line break undone with %s before a URL paste",
      async (text) => {
        const initial = "Review ";
        const f = composerFixture(kind, initial, []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        await userEvent.keyboard(`{End}{Shift>}{Enter}{/Shift}${text}`);
        f.expectValue(`${initial}\n${text}`);
        const undo = `{${historyModifier}>}z{/${historyModifier}}`;
        await userEvent.keyboard(undo);
        if (input.value !== initial) {
          await userEvent.keyboard(undo);
        }
        f.expectValue(initial);
        const url = "https://example.org/";
        f.edit(initial + url, { inputType: "insertFromPaste", data: url });
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        await userEvent.keyboard(undo);
        f.expectValue(initial);
        await userEvent.keyboard(undo);
        f.expectValue(initial);
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(initial + url);
      },
    );

    it.each(["", " today"])(
      "replays a native correction outside the caret before a URL paste followed by %j",
      async (suffix) => {
        const initial = "teh ";
        const corrected = "the ";
        const f = composerFixture(kind, initial, []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        f.edit(corrected, {
          inputType: "insertReplacementText",
          start: initial.length,
          data: "the",
        });
        const url = "https://example.org/notes";
        const pasted = corrected + url;
        f.edit(pasted, { inputType: "insertFromPaste", data: url });
        if (suffix) {
          f.edit(pasted + suffix, { inputType: "insertText", data: suffix });
        }
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        const values = [initial, corrected, pasted];
        if (suffix) {
          values.push(pasted + suffix);
        }
        for (const expected of values.slice(0, -1).toReversed()) {
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
          f.expectValue(expected);
        }
        expect([input.selectionStart, input.selectionEnd]).toEqual([
          initial.length,
          initial.length,
        ]);
        for (const expected of values.slice(1)) {
          await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
          f.expectValue(expected);
        }
      },
    );

    it("preserves a committed IME replacement and selection as one edit before URL paste", async () => {
      const initial = "Review draft";
      const f = composerFixture(kind, initial, []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      input.setSelectionRange(7, 12);
      input.dispatchEvent(new CompositionEvent("compositionstart"));
      for (const data of ["に", "日本語"]) {
        f.edit(`Review ${data}`, {
          inputType: "insertCompositionText",
          data,
          start: 7,
          end: input.value.length,
        });
      }
      input.dispatchEvent(new CompositionEvent("compositionend", { data: "日本語" }));
      const url = " https://example.org/notes";
      f.edit(`Review 日本語${url}`, { inputType: "insertFromPaste", data: url });
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      for (const expected of ["Review 日本語", initial]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(expected);
      }
      expect([input.selectionStart, input.selectionEnd]).toEqual([7, 12]);
      for (const expected of ["Review 日本語", `Review 日本語${url}`]) {
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(expected);
      }
    });

    it("bounds native history replay while keeping the newest edit before the first URL paste", async () => {
      const f = composerFixture(kind, "Review", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      for (let i = 0; i < 48; i++) {
        f.edit(input.value + "\n", { inputType: "insertLineBreak", data: null });
      }
      const before = input.value;
      const url = "https://example.org/notes";
      f.edit(before + url, { inputType: "insertFromPaste", data: url });
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      const view = expectDefined(
        EditorView.findFromDOM(f.query(".cm-editor") as HTMLElement),
        "rich editor",
      );
      expect(undoDepth(view.state)).toBeLessThanOrEqual(32);
      for (const expected of [before, before.slice(0, -1)]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(expected);
      }
    });

    it("keeps the deleted first URL undoable after typing a second URL", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const first = "https://example.org/first";
      const second = "https://example.org/second";
      f.edit(first, { inputType: "insertFromPaste", data: first });
      f.edit("", { start: 0, end: first.length, inputType: "deleteContentBackward", data: null });
      f.edit(second, { data: second });
      f.edit(`${second} `, { data: " " });
      expect(readComposerEditor(input)).toBeUndefined();
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      for (const expected of [second, "", first, ""]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(expected);
      }
      for (const expected of [first, "", second, `${second} `]) {
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(expected);
      }
    });

    it("keeps completion separate when a corrected URL replaces a deleted paste", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const first = "https://example.org/first";
      const stem = "https://example.org/secon";
      const second = `${stem}d`;
      f.edit(first, { inputType: "insertFromPaste", data: first });
      f.edit("", { start: 0, end: first.length, inputType: "deleteContentBackward", data: null });
      f.edit(`${stem}x`, { data: `${stem}x` });
      f.edit(stem, { inputType: "deleteContentBackward", data: null });
      f.edit(second, { data: "d" });
      f.edit(`${second} `, { data: " " });
      expect(readComposerEditor(input)).toBeUndefined();
      const chip = () => f.query(".chat-composer-web-link");
      await expect.poll(chip).not.toBeNull();
      const steps = ["", first, "", `${stem}x`, stem, second, `${second} `];
      for (const expected of steps.slice(0, -1).toReversed()) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(expected);
        if (expected === second) {
          expect(chip()).toBeNull();
        }
      }
      for (const expected of steps.slice(1)) {
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(expected);
      }
      expect(chip()).not.toBeNull();
    });

    it("reveals a typed URL when undoing the space that compacted it", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const raw = "https://example.org/releases?view=compact";
      await userEvent.keyboard(`${raw} `);
      const chip = () => f.query(".chat-composer-web-link");
      await expect.poll(chip).not.toBeNull();
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(raw);
      expect(chip()).toBeNull();
      expect(f.query(".cm-content")?.textContent).toContain(raw);
      await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
      f.expectValue(`${raw} `);
      expect(chip()).not.toBeNull();
    });

    it.each(["type", "paste", "correct then type", "correct then paste"])(
      "restores the editable URL before a native space without extra history: %s",
      async (mode) => {
        const f = composerFixture(kind, "", []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        const url = "https://example.org/notes";
        const correct = mode.startsWith("correct");
        await userEvent.keyboard(correct ? `${url}x{Backspace}` : url);
        f.expectValue(url);
        expect(readComposerEditor(input)).toBeUndefined();
        if (mode.endsWith("paste")) {
          f.edit(`${url} `, { inputType: "insertFromPaste", data: " " });
        } else {
          await userEvent.keyboard(" ");
        }
        const chip = () => f.query(".chat-composer-web-link");
        await expect.poll(chip).not.toBeNull();
        const states = ["", ...(correct ? [`${url}x`] : []), url, `${url} `];
        for (const expected of states.slice(0, -1).toReversed()) {
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
          f.expectValue(expected);
          expect(chip()).toBeNull();
        }
        for (const expected of states.slice(1)) {
          await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
          f.expectValue(expected);
          expect(Boolean(chip())).toBe(expected.endsWith(" "));
        }
      },
    );

    it.each(["selection", "word"])(
      "retains a deliberate %s deletion that cancels all typed text",
      async (mode) => {
        const f = composerFixture(kind, "", []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        await userEvent.keyboard("Draft");
        if (mode === "selection") {
          input.select();
          await userEvent.keyboard("{Backspace}");
        } else {
          await userEvent.keyboard("{Control>}{Backspace}{/Control}");
        }
        f.expectValue("");
        const raw = "https://example.org/notes";
        f.edit(raw, { inputType: "insertFromPaste", data: raw });
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        for (const expected of ["", "Draft", ""]) {
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
          f.expectValue(expected);
        }
        for (const expected of ["Draft", "", raw]) {
          await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
          f.expectValue(expected);
        }
      },
    );

    it.each([0, 600])(
      "restores compact state after typing at the end of an unopened chip (%i ms)",
      async (elapsed) => {
        const f = composerFixture(kind, "", []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        const raw = "https://example.org/notes?view=compact";
        f.edit(raw, { inputType: "insertFromPaste", data: raw });
        const chip = () => f.query(".chat-composer-web-link");
        await expect.poll(chip).not.toBeNull();
        const now = Date.now;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + elapsed);
        try {
          await userEvent.keyboard("x");
        } finally {
          clock.mockRestore();
        }
        f.expectValue(`${raw}x`);
        expect(chip()).toBeNull();
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(raw);
        expect(chip()).not.toBeNull();
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(`${raw}x`);
        expect(chip()).toBeNull();
      },
    );

    it("keeps an unopened URL compact through Undo and Redo of a pasted space", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const raw = "https://example.org/releases?view=compact";
      f.edit(raw, { inputType: "insertFromPaste", data: raw });
      const chip = () => f.query(".chat-composer-web-link");
      await expect.poll(chip).not.toBeNull();
      const data = new DataTransfer();
      data.setData("text/plain", " ");
      readComposerEditor(input)!.focusElement.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
      );
      f.expectValue(`${raw} `);
      for (let cycle = 0; cycle < 2; cycle++) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(raw);
        expect(chip()).not.toBeNull();
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(`${raw} `);
        expect(chip()).not.toBeNull();
      }
    });

    it("retains an earlier paste after undoing a literal URL and typing another", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const prefix = "Review ";
      const url = "https://example.net/";
      for (const data of [prefix, "`https://example.org/`"]) {
        f.edit(input.value + data, { inputType: "insertFromPaste", data });
      }
      await vi.dynamicImportSettled();
      expect(readComposerEditor(input)).toBeUndefined();
      f.edit(prefix, { inputType: "historyUndo" });
      await userEvent.keyboard(`${url} `);
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      for (const expected of [prefix + url, prefix, ""]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(expected);
      }
      for (const expected of [prefix, prefix + url, `${prefix}${url} `]) {
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
        f.expectValue(expected);
      }
    });

    it("does not replay typing undone before a URL is entered", async () => {
      const f = composerFixture(kind, "draft", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      await userEvent.keyboard("{End}X");
      f.edit("draft", { inputType: "historyUndo" });
      const typed = "draft https://example.org/notes";
      await userEvent.keyboard(" https://example.org/notes ");
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      for (const expected of [typed, "draft", "draft"]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.refresh();
        f.expectValue(expected);
      }
    });

    it.each(["continuous", "disjoint", "after deletion"])(
      "undoes a typed URL after undoing its trailing space (%s)",
      async (mode) => {
        const disjoint = mode !== "continuous";
        const f = composerFixture(kind, disjoint ? "draft" : "", []);
        vi.useRealTimers();
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        if (disjoint) {
          await userEvent.keyboard("{Home}X{End}");
        }
        if (mode === "after deletion") {
          await userEvent.keyboard("Y{Backspace}{Backspace}");
        }
        const initial = mode === "after deletion" ? "Xdraf" : disjoint ? "Xdraft" : "";
        const url = `${disjoint ? " " : ""}https://example.org/notes`;
        const typed = initial + url;
        await userEvent.keyboard(url);
        await vi.dynamicImportSettled();
        await userEvent.keyboard(" ");
        await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
        const history =
          mode === "after deletion"
            ? ["draft", "Xdraft", "XdraftY", initial, typed]
            : disjoint
              ? ["draft", initial, typed]
              : [initial, typed];
        for (const expected of history.toReversed()) {
          await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
          f.refresh();
          f.expectValue(expected);
        }
        for (const expected of [...history.slice(1), `${typed} `]) {
          await userEvent.keyboard(`{${historyModifier}>}{Shift>}z{/Shift}{/${historyModifier}}`);
          f.refresh();
          f.expectValue(expected);
        }
      },
    );

    it("restores a selected URL prefix even when the suffix repeats", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const url = "https://example.org/";
      f.edit(`${url}aaa`, { inputType: "insertText", data: `${url}aaa` });
      f.edit(`${url}aa`, {
        inputType: "insertFromPaste",
        data: url,
        start: 0,
        end: url.length + 1,
        caret: url.length,
      });
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      f.expectValue(`${url}aaa`);
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, url.length + 1]);
    });

    it("does not replay a removed URL when a skill activates the editor", async () => {
      const { f, input } = withSkill("Review");
      focusComposerInput(input);
      const url = "https://example.org/";
      f.edit(url, { start: 0, end: 6, inputType: "insertFromPaste", data: url });
      f.edit("draft", { start: 0, end: url.length, data: "draft" });
      f.edit("draft $clawhub ", { start: 5, inputType: "insertText", data: " $clawhub " });
      expect(readComposerEditor(input)).toBeUndefined();
      await expect.poll(() => readComposerEditor(input)?.isAtomicRange(6, 14)).toBe(true);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      f.expectValue("draft");
    });

    it("does not resurrect a replaced URL when typing a different link activates the editor", async () => {
      const f = composerFixture(kind, "Review", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const url = "https://example.org/";
      f.edit(url, { start: 0, end: 6, inputType: "insertFromPaste", data: url });
      f.edit(`${url}a`, { start: url.length, data: "a" });
      await vi.dynamicImportSettled();
      expect(readComposerEditor(input)).toBeUndefined();
      selectComposerInput(input, 0, input.value.length);
      input.setAttribute("aria-label", "Edit draft");
      await new Promise(requestAnimationFrame);
      expect(readComposerEditor(input)).toBeUndefined();
      const next = "See https://example.net/";
      await userEvent.keyboard(next);
      await vi.dynamicImportSettled();
      await userEvent.keyboard(" ");
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      f.expectValue(next);
    });

    it("keeps the active second URL editable when the first paste mounts the editor", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const first = "https://example.org/ ";
      const second = "https://example.net/notes?view=compact";
      f.edit(first, { inputType: "insertFromPaste", data: first });
      f.edit(first + second, { inputType: "insertText", data: second });
      expect(readComposerEditor(input)).toBeUndefined();
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      expect(f.query(".cm-content")?.textContent).toContain(second);
      await userEvent.keyboard(" ");
      await expect
        .poll(() => f.query(".cm-content")?.querySelectorAll(".chat-composer-web-link").length)
        .toBe(2);
      f.expectValue(first + second + " ");
    });

    it("does not undo a previous code paste when a later URL activates the editor", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const code = "`https://example.org/`";
      f.edit(code, { inputType: "insertFromPaste", data: code });
      await vi.dynamicImportSettled();
      expect(readComposerEditor(input)).toBeUndefined();
      const next = " See https://example.net/";
      await userEvent.keyboard(next);
      await vi.dynamicImportSettled();
      await userEvent.keyboard(" ");
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      f.expectValue(code + next);
    });

    it("undoes a first URL paste over selected prose with the original selection", async () => {
      const initial = "Review the draft today";
      const f = composerFixture(kind, initial, []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      selectComposerInput(input, 7, 16);
      input.dispatchEvent(
        new InputEvent("beforeinput", { bubbles: true, inputType: "insertFromPaste" }),
      );
      input.setRangeText("https://example.org/notes", 7, 16, "end");
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }));
      await expect.poll(() => f.query(".chat-composer-web-link")).not.toBeNull();
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      f.expectValue(initial);
      expect([input.selectionStart, input.selectionEnd]).toEqual([7, 16]);
    });

    it("keeps real rich scrolling without synthetic native scroll or unused fades", async () => {
      const f = composerFixture(kind, "@Alex\n" + "A long draft line.\n".repeat(40), [
        mention("alex-one", 0, 5),
      ]);
      vi.useRealTimers();
      await expect.poll(() => f.query('[data-composer-editor="true"]')).not.toBeNull();
      const input = f.query("textarea") as HTMLTextAreaElement;
      const editor = readComposerEditor(input)!;
      const port = editor.scrollElement;
      await expect.poll(() => port.scrollHeight > port.clientHeight).toBe(true);
      const writes = [
        vi.spyOn(input, "toggleAttribute"),
        vi.spyOn(editor.element, "toggleAttribute"),
      ];
      const dispatch = vi.spyOn(input, "dispatchEvent");
      const scroll = vi.fn<(event: Event) => void>();
      port.addEventListener("scroll", scroll);
      port.scrollTop = 0;
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      for (const fraction of [1, 0]) {
        scroll.mockClear();
        port.scrollTop = (port.scrollHeight - port.clientHeight) * fraction;
        await expect.poll(() => scroll.mock.calls.some(([event]) => event.isTrusted)).toBe(true);
        expect(input.hidden).toBe(true);
        expect(input.hasAttribute("data-composer-overflow")).toBe(true);
        expect(editor.element.hasAttribute("data-composer-overflow")).toBe(true);
        expect(getComputedStyle(editor.element).maskImage).toBe("none");
        expect(getComputedStyle(port).maskImage).toBe("none");
      }
      const fadeWrites = writes.flatMap((spy) =>
        spy.mock.calls.filter(([name]) => name.startsWith("data-scroll-fade-")),
      );
      writes.forEach((spy) => spy.mockRestore());
      expect(fadeWrites).toEqual([]);
      expect(dispatch.mock.calls.filter(([event]) => event.type === "scroll")).toEqual([]);
      focusComposerInput(input);
      const tokenStart = input.value.length;
      selectComposerInput(input, tokenStart, tokenStart);
      await userEvent.keyboard(":smi");
      f.refresh();
      await expect
        .poll(() => document.querySelector('[aria-label="Emoji suggestions"]'))
        .not.toBeNull();
      await expect.poll(() => input.hasAttribute("aria-activedescendant")).toBe(true);
      await expect
        .poll(
          () => {
            const token = editor.coordsAtPos(tokenStart);
            const bounds = port.getBoundingClientRect();
            return token !== null && token.bottom > bounds.top && token.top < bounds.bottom;
          },
          { message: "The editor has revealed the emoji token before scrolling away" },
        )
        .toBe(true);
      expect(port.scrollTop).toBeGreaterThan(0);
      scroll.mockClear();
      port.scrollTop = 0;
      await expect.poll(() => scroll.mock.calls.some(([event]) => event.isTrusted)).toBe(true);
      await expect.poll(() => input.hasAttribute("aria-activedescendant")).toBe(false);
      port.removeEventListener("scroll", scroll);
    });

    it("retains native fades and refreshes rich overflow after restores, edits and width changes", async () => {
      const long = "@Alex\n" + "A long draft line.\n".repeat(40);
      const f = composerFixture(kind, long);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      expect(input.hidden).toBe(false);
      await expect.poll(() => input.scrollHeight > input.clientHeight).toBe(true);
      input.scrollTop = input.scrollHeight;
      await expect
        .poll(() => [
          input.hasAttribute("data-scroll-fade-top"),
          input.hasAttribute("data-scroll-fade-bottom"),
        ])
        .toEqual([true, false]);
      input.scrollTop = 0;
      await expect
        .poll(() => [
          input.hasAttribute("data-scroll-fade-top"),
          input.hasAttribute("data-scroll-fade-bottom"),
        ])
        .toEqual([false, true]);
      f.restoreDraft(long, [mention("alex-one", 0, 5)]);
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      const editor = readComposerEditor(input)!;
      const port = editor.scrollElement;
      const overflow = (expected: boolean) =>
        expect
          .poll(() => [
            port.scrollHeight > port.clientHeight + 1,
            input.hasAttribute("data-composer-overflow"),
            editor.element.hasAttribute("data-composer-overflow"),
          ])
          .toEqual([expected, expected, expected]);
      await overflow(true);
      const beforeEditRead = vi.spyOn(port, "scrollHeight", "get");
      try {
        editor.focusElement.dispatchEvent(
          new InputEvent("beforeinput", { bubbles: true, inputType: "insertText", data: "x" }),
        );
        expect(beforeEditRead).not.toHaveBeenCalled();
      } finally {
        beforeEditRead.mockRestore();
      }
      f.restoreDraft("@Alex", [mention("alex-one", 0, 5)]);
      await overflow(false);
      focusComposerInput(input);
      selectComposerInput(input, 5, 5);
      await userEvent.keyboard("line{Shift>}{Enter}{/Shift}".repeat(12));
      f.refresh();
      await overflow(true);
      selectComposerInput(input, 5, input.value.length);
      await userEvent.keyboard("{Backspace}");
      f.refresh();
      await overflow(false);
      const surface = f.query(".agent-chat__input") as HTMLElement;
      surface.style.width = "320px";
      f.restoreDraft("@Alex " + "wrapped words ".repeat(32), [mention("alex-one", 0, 5)]);
      await overflow(true);
      surface.style.width = "1200px";
      await overflow(false);
      surface.style.width = "320px";
      await overflow(true);
    });

    it("validates recipients once at the rich synchronization boundary", async () => {
      const recipients = [mention("alex-one", 0, 5)];
      const f = composerFixture(kind, "@Alex", recipients);
      vi.useRealTimers();
      await expect.poll(() => f.query('[data-composer-editor="true"]')).not.toBeNull();
      const input = f.query("textarea") as HTMLTextAreaElement;
      const editor = readComposerEditor(input)!;
      const { serializations, scannedOffsets } = countRecipientReads("@Alex", () => editor.sync());
      expect(serializations).toBe(1);
      expect(scannedOffsets).toEqual([0, 1, 2, 3, 4]);
      expect(f.query(".chat-composer-mention")?.textContent).toContain("Alex");

      recipients.push(mention("overlapping", 0, 5));
      editor.sync();
      expect(f.query(".chat-composer-mention")).toBeNull();
      recipients.splice(0, recipients.length, mention("alex-two", 0, 5));
      editor.sync();
      expect(f.query(".chat-composer-mention")?.getAttribute("data-profile-id")).toBe("alex-two");
    });

    it("does not rescan mapped recipients for an empty rich restoration", async () => {
      const f = composerFixture(kind, "@Alex", [mention("alex-one", 0, 5)]);
      vi.useRealTimers();
      await expect.poll(() => f.query('[data-composer-editor="true"]')).not.toBeNull();
      const input = f.query("textarea") as HTMLTextAreaElement;
      const { serializations, scannedOffsets } = countRecipientReads("@Alex!", () =>
        readComposerEditor(input)!.replace("!", 5, 5),
      );
      expect(serializations).toBe(1);
      expect(scannedOffsets).toEqual([0, 1, 2, 3, 4]);
      expect(f.value()).toEqual({ draft: "@Alex!", mentions: [mention("alex-one", 0, 5)] });
      expect(f.query(".chat-composer-mention")?.getAttribute("data-profile-id")).toBe("alex-one");
    });

    it.each([
      ["@Bo", false],
      ["@Bob ", false],
      ["@Bo", true],
      ["@Bob ", true],
      ["@Bo", false, true],
    ] as const)(
      "undoes and redoes a person selected from %s (existing mention: %s)",
      async (query, existing, dollar?: boolean) => {
        const prefix = existing ? "Ask @Alex after " : dollar ? "Use $HOME and " : "";
        const f = composerFixture(
          kind,
          prefix.trimEnd(),
          existing ? [mention("alex-one", 4, 9)] : [],
        );
        vi.useRealTimers();
        if (existing) {
          await expect.poll(() => f.query('[data-composer-editor="true"]')).not.toBeNull();
        }
        f.request.mockResolvedValue({
          users: [{ profileId: "bob", displayName: "Bob", online: true }],
          truncated: false,
        });
        const input = f.query("textarea") as HTMLTextAreaElement;
        focusComposerInput(input);
        selectComposerInput(input, input.value.length, input.value.length);
        await userEvent.keyboard((prefix ? " " : "") + query);
        f.refresh();
        const beforePick = f.value();
        expect(beforePick.draft).toBe(prefix + query);
        await expect
          .poll(() => document.querySelector('[role="option"]')?.textContent ?? "")
          .toContain("Bob");
        await userEvent.keyboard("{Enter}");
        f.refresh();
        await expect.poll(() => f.query('[data-composer-editor="true"]')).not.toBeNull();
        await expect
          .poll(() => f.value().mentions.some((person) => person.profileId === "bob"))
          .toBe(true);
        f.refresh();
        await expect
          .poll(() =>
            [...f.container.querySelectorAll(".chat-composer-mention")]
              .map((label) => label.textContent)
              .join(" "),
          )
          .toContain("Bob");
        const picked = f.value();
        expect(picked).toEqual({
          draft: prefix + "@Bob ",
          mentions: [
            ...(existing ? [mention("alex-one", 4, 9)] : []),
            mention("bob", prefix.length, prefix.length + 4),
          ],
        });
        await expect
          .poll(() => f.query('[data-composer-editor="true"]')?.contains(document.activeElement))
          .toBe(true);
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.refresh();
        expect(f.value()).toEqual(beforePick);
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
        f.refresh();
        expect(f.value()).toEqual(picked);
        selectComposerInput(input, picked.draft.length, picked.draft.length);
        await userEvent.keyboard("done");
        f.refresh();
        expect(f.value().draft).toBe(prefix + "@Bob done");
      },
    );

    it("undoes and redoes a skill picker edit that opens the editor", async () => {
      const { f, input } = withSkill("");
      focusComposerInput(input);
      await userEvent.keyboard("Use $cla");
      await expect.poll(() => f.query('[id$="skill-menu-listbox"]')).not.toBeNull();
      expect(readComposerEditor(input)).toBeUndefined();
      await userEvent.keyboard("{Enter}");
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      f.expectValue("Use $clawhub ");
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue("Use $cla");
      await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
      f.expectValue("Use $clawhub ");
      expect(f.send).not.toHaveBeenCalled();
    });

    it("keeps paste and typing steps before a skill choice while activation is pending", async () => {
      const { f, input } = withSkill("");
      const pasted = "https://example.org/notes ";
      const query = `${pasted}Use $cla`;
      const picked = `${pasted}Use $clawhub `;
      focusComposerInput(input);
      f.edit(pasted, { inputType: "insertFromPaste", data: pasted });
      f.edit(query, { data: "Use $cla" });
      expect(f.key("Enter").defaultPrevented).toBe(true);
      expect(readComposerEditor(input)).toBeUndefined();
      await expect.poll(() => f.value().draft).toBe(picked);
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      f.expectValue(picked);
      for (const value of [query, pasted, ""]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(value);
      }
      for (const value of [pasted, query, picked]) {
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
        f.expectValue(value);
      }
      expect(f.send).not.toHaveBeenCalled();
    });

    it("keeps a pasted suffix editable before the editor opens", async () => {
      const f = composerFixture(kind, "");
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      await userEvent.keyboard("https://");
      expect(readComposerEditor(input)).toBeUndefined();
      const suffix = "example.org/notes?view=compact";
      const raw = "https://" + suffix;
      f.edit(raw, { inputType: "insertFromPaste", data: suffix });
      await vi.dynamicImportSettled();
      f.expectValue(raw);
      expect(f.query(".chat-composer-web-link")).toBeNull();
      await userEvent.keyboard(" ");
      await expect
        .poll(() => f.query(".chat-composer-web-link")?.getAttribute("aria-label"))
        .toContain(raw);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(raw);
      expect(f.query(".chat-composer-web-link")).toBeNull();
    });

    it("retains picked recipients when undoing later native typing", async () => {
      const f = composerFixture(kind, "");
      vi.useRealTimers();
      f.request.mockResolvedValue({
        users: [{ profileId: "bob", displayName: "Bob", online: true }],
        truncated: false,
      });
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const prefix = "https://example.org/notes ";
      const parent = vi.spyOn(input, "parentElement", "get").mockImplementation(() => {
        throw new Error("test mount unavailable");
      });
      const picked = {
        draft: prefix + "@Bob ",
        mentions: [mention("bob", prefix.length, prefix.length + 4)],
      };
      try {
        f.edit(prefix, { inputType: "insertFromPaste", data: prefix });
        await userEvent.keyboard("@Bo");
        await expect
          .poll(() => document.querySelector('[role="option"]')?.textContent)
          .toContain("Bob");
        await userEvent.keyboard("{Enter}");
        f.refresh();
        expect(f.value()).toEqual(picked);
        expect(readComposerEditor(input)).toBeUndefined();
      } finally {
        parent.mockRestore();
      }
      f.edit(picked.draft + "tomorrow", { data: "tomorrow" });
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual(picked);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual({ draft: prefix + "@Bo", mentions: [] });
      await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual(picked);
    });

    it("undoes and redoes a person picked after a native paste", async () => {
      const f = composerFixture(kind, "");
      vi.useRealTimers();
      f.request.mockResolvedValue({
        users: [{ profileId: "bob", displayName: "Bob", online: true }],
        truncated: false,
      });
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      f.edit("Ask ", { inputType: "insertFromPaste", data: "Ask " });
      await userEvent.keyboard("@Bo");
      f.refresh();
      await expect
        .poll(() => document.querySelector('[role="option"]')?.textContent)
        .toContain("Bob");
      expect(readComposerEditor(input)).toBeUndefined();
      await userEvent.keyboard("{Enter}");
      f.refresh();
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      const picked = { draft: "Ask @Bob ", mentions: [mention("bob", 4, 8)] };
      expect(f.value()).toEqual(picked);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual({ draft: "Ask @Bo", mentions: [] });
      for (const draft of ["Ask ", ""]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.refresh();
        expect(f.value()).toEqual({ draft, mentions: [] });
      }
      for (const draft of ["Ask ", "Ask @Bo"]) {
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
        f.refresh();
        expect(f.value()).toEqual({ draft, mentions: [] });
      }
      await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual(picked);
    });

    it("does not undo a recalled URL draft over an empty focus snapshot", async () => {
      const f = composerFixture(kind, "");
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const recalled = "Review https://example.org/notes";
      f.restoreDraft(recalled);
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      f.expectValue(recalled);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(recalled);
    });

    it("does not turn a restored selected draft into a new undoable insertion", async () => {
      const f = composerFixture(kind, "@Alex", [mention("alex-one", 0, 5)]);
      vi.useRealTimers();
      await expect.poll(() => f.query('[data-composer-editor="true"]')).not.toBeNull();
      focusComposerInput(f.query("textarea") as HTMLTextAreaElement);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual({ draft: "@Alex", mentions: [mention("alex-one", 0, 5)] });
    });

    it("pastes plain text when the editor cannot mount, then binds recipients once it can", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      const clipboard = new DataTransfer();
      clipboard.setData("text/plain", "@Alex");
      clipboard.setData(
        "application/x-openclaw-mentions",
        JSON.stringify([mention("alex-one", 0, 5)]),
      );
      const paste = () =>
        input.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: clipboard,
          }),
        );
      const parent = vi.spyOn(input, "parentElement", "get").mockImplementation(() => {
        throw new Error("test mount unavailable");
      });
      try {
        paste();
        await expect.poll(() => f.value()).toEqual({ draft: "@Alex", mentions: [] });
        expect(parent).toHaveBeenCalled();
        expect(input.hidden).toBe(false);
        expect(readComposerEditor(input)).toBeUndefined();
      } finally {
        parent.mockRestore();
      }
      f.refresh();
      input.setSelectionRange(5, 5);
      paste();
      await expect
        .poll(() => f.value())
        .toEqual({ draft: "@Alex @Alex", mentions: [mention("alex-one", 6, 11)] });
      f.refresh();
      await expect
        .poll(() => f.container.querySelectorAll(".chat-composer-mention").length)
        .toBe(1);
      focusComposerInput(input);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual({ draft: "@Alex", mentions: [] });
    });

    it("pastes recipients atomically before and after the editor loads", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      expect(input.hidden).toBe(false);
      expect(f.query('[data-composer-editor="true"]')).toBeNull();
      const clipboard = new DataTransfer();
      clipboard.setData("text/plain", "@Alex");
      clipboard.setData(
        "application/x-openclaw-mentions",
        JSON.stringify([mention("alex-one", 0, 5)]),
      );
      input.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }),
      );
      await expect
        .poll(() => f.value())
        .toEqual({ draft: "@Alex", mentions: [mention("alex-one", 0, 5)] });
      f.refresh();
      await expect.poll(() => f.query(".chat-composer-mention")?.textContent).toContain("Alex");
      expect(input.hidden).toBe(true);
      focusComposerInput(input);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual({ draft: "", mentions: [] });
      await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual({ draft: "@Alex", mentions: [mention("alex-one", 0, 5)] });
      selectComposerInput(input, input.value.length, input.value.length);
      const reads = vi.spyOn(clipboard, "getData");
      let metadataReads: number;
      try {
        f.query("[data-composer-editor]")!.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: clipboard,
          }),
        );
        metadataReads = reads.mock.calls.filter(
          ([type]) => type === "application/x-openclaw-mentions",
        ).length;
      } finally {
        reads.mockRestore();
      }
      expect(metadataReads).toBe(1);
      f.refresh();
      await expect
        .poll(() => f.container.querySelectorAll(".chat-composer-mention").length)
        .toBe(2);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual({ draft: "@Alex", mentions: [mention("alex-one", 0, 5)] });
      await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual({
        draft: "@Alex @Alex",
        mentions: [mention("alex-one", 0, 5), mention("alex-one", 6, 11)],
      });
    });

    it("edits like a textarea and keeps owner clears and over-limit pastes safe", async () => {
      const f = composerFixture(kind, "  @Alex", [mention("alex-one", 2, 7)]);
      vi.useRealTimers();
      await expect.poll(() => f.query('[data-composer-editor="true"]')).not.toBeNull();
      const content = f.query('[data-composer-editor="true"]')!;
      expect([content.getAttribute("spellcheck"), content.getAttribute("autocapitalize")]).toEqual([
        "true",
        "sentences",
      ]);
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      selectComposerInput(input, 7, 7);
      await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
      f.refresh();
      expect(f.value().draft).toBe("  @Alex\n");
      f.restoreDraft("", []);
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.refresh();
      expect(f.value()).toEqual({ draft: "", mentions: [] });
      const six = Array.from({ length: 6 }, (_, index) =>
        mention("alex-one", index * 6, index * 6 + 5),
      );
      const text = Array.from({ length: 6 }, () => "@Alex").join(" ");
      f.restoreDraft(text, six);
      await expect
        .poll(() => f.container.querySelectorAll(".chat-composer-mention").length)
        .toBe(6);
      selectComposerInput(input, text.length, text.length);
      const clipboard = new DataTransfer();
      clipboard.setData("text/plain", text);
      clipboard.setData("application/x-openclaw-mentions", JSON.stringify(six));
      content.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }),
      );
      f.refresh();
      expect(f.value().mentions).toHaveLength(10);
      expect(f.value().mentions?.slice(0, 6)).toEqual(six);
    });

    it("lazily mounts one real textbox and routes editing, selection and send through the existing owner", async () => {
      const f = composerFixture(kind, "Ask @Alex after", [mention("alex-one", 4, 9)]);
      vi.useRealTimers();
      await expect.poll(() => f.query('[data-composer-editor="true"]')).not.toBeNull();
      const input = f.query("textarea") as HTMLTextAreaElement;
      const editor = f.query('[data-composer-editor="true"]') as HTMLElement;
      expect(input.hidden).toBe(true);
      focusComposerInput(input);
      selectComposerInput(input, 0, 0);
      await userEvent.keyboard("Hello ");
      f.refresh();
      expect(f.value()).toEqual({
        draft: "Hello Ask @Alex after",
        mentions: [mention("alex-one", 10, 15)],
      });
      await expect.poll(() => f.query(".chat-composer-mention")?.textContent).toContain("Alex");
      expect(editor.contains(document.activeElement)).toBe(true);
      expect(input.selectionStart).toBe(6);
      await userEvent.keyboard("{Enter}");
      expect(f.send).toHaveBeenCalledWith({
        draft: "Hello Ask @Alex after",
        mentions: [mention("alex-one", 10, 15)],
      });
    });
  },
);

it("retires native activation frames after handoff and across ref replacement", async () => {
  let recipients = [mention("alex-one", 0, 5)];
  const getMentions = vi.fn(() => recipients);
  const binding = createRoot((dispose) => ({
    ref: createReferenceComposerBinding(getMentions),
    dispose,
  }));
  const container = document.createElement("div");
  const first = document.createElement("textarea");
  first.value = "@Alex";
  container.append(first);
  document.body.append(container);
  onTestFinished(() => {
    binding.dispose();
    container.remove();
  });
  binding.ref(first);
  await expect.poll(() => readComposerEditor(first)).toBeDefined();
  const frames = vi.spyOn(window, "requestAnimationFrame");
  try {
    first.dispatchEvent(new CompositionEvent("compositionend"));
    expect(frames).not.toHaveBeenCalled();
  } finally {
    frames.mockRestore();
  }
  const next = document.createElement("textarea");
  container.append(next);
  recipients = [];
  binding.ref(next);
  expect(readComposerEditor(first)).toBeUndefined();
  next.dispatchEvent(new CompositionEvent("compositionstart"));
  next.value = "@Alex";
  recipients = [mention("alex-one", 0, 5)];
  next.setAttribute("aria-label", "Composing");
  await Promise.resolve();
  expect(next.hidden).toBe(false);
  const queued: FrameRequestCallback[] = [];
  const queue = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    queued.push(callback);
    return 0;
  });
  try {
    next.dispatchEvent(new CompositionEvent("compositionend"));
  } finally {
    queue.mockRestore();
  }
  expect(queued).toHaveLength(1);
  const replacement = document.createElement("textarea");
  container.append(replacement);
  recipients = [];
  binding.ref(replacement);
  getMentions.mockClear();
  expectDefined(queued[0], "deferred composition callback")(performance.now());
  expect(getMentions).not.toHaveBeenCalled();
  expect(readComposerEditor(next)).toBeUndefined();
  replacement.value = "@Alex";
  recipients = [mention("alex-one", 0, 5)];
  replacement.setAttribute("aria-label", "Replacement");
  await expect.poll(() => readComposerEditor(replacement)).toBeDefined();
});
