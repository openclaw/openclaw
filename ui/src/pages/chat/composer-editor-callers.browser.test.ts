import { Text } from "@codemirror/state";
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
        const prefix = "[Review](/chat?session=agent%3Amain%3Areview) ";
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
      const draft = "[Review](/chat?session=agent%3Amain%3Areview) Use $project";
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

    it("sends a literal skill name inside a Markdown destination", async () => {
      const before = "[Review](/chat?session=agent:main:review) [docs](https://example.org/?q=";
      const { f, input } = withSkill(`${before})`);
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      focusComposerInput(input);
      selectComposerInput(input, before.length, before.length);
      await userEvent.keyboard("$cla");
      await vi.dynamicImportSettled();
      expect(f.options()).toHaveLength(0);
      await userEvent.keyboard("{Enter}");
      expect(f.send).toHaveBeenCalledWith({ draft: `${before}$cla)`, mentions: [] });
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

    it("undoes the first typing group in a restored URL draft", async () => {
      const initial = "Review https://example.org/notes Budget $20: ";
      const { f, input } = withSkill(initial);
      focusComposerInput(input);
      selectComposerInput(input, initial.length, initial.length);
      await vi.dynamicImportSettled();
      await userEvent.keyboard("$clawhub ");
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
      f.expectValue(initial);
      await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
      f.expectValue(`${initial}$clawhub `);
    });

    it.each(["typed", "pasted"])("keeps a URL paste and a %s skill undoable", async (mode) => {
      const { f, input } = withSkill("");
      const initial = "Budget $20: ";
      focusComposerInput(input);
      await userEvent.keyboard(initial);
      await vi.dynamicImportSettled();
      const url = "`https://example.org/notes` ";
      const pasted = initial + url;
      f.edit(pasted, { inputType: "insertFromPaste", data: url });
      const skill = mode === "typed" ? "$clawhub " : "$clawhub";
      if (mode === "typed") {
        await userEvent.keyboard(skill);
      } else {
        f.edit(pasted + skill, { inputType: "insertFromPaste", data: skill });
      }
      await expect.poll(() => readComposerEditor(input)).toBeDefined();
      for (const value of [pasted, initial]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(value);
      }
      for (const value of [pasted, pasted + skill]) {
        await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
        f.expectValue(value);
      }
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

    it("undoes a URL and a copied mention as separate pastes", async () => {
      const f = composerFixture(kind, "", []);
      vi.useRealTimers();
      const input = f.query("textarea") as HTMLTextAreaElement;
      focusComposerInput(input);
      const url = "https://example.org/notes ";
      f.edit(url, { inputType: "insertFromPaste", data: url });
      await vi.dynamicImportSettled();
      const clipboard = new DataTransfer();
      clipboard.setData("text/plain", "@Alex");
      clipboard.setData(
        "application/x-openclaw-mentions",
        JSON.stringify([mention("alex-one", 0, 5)]),
      );
      input.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }),
      );
      const pasted = {
        draft: url + "@Alex",
        mentions: [mention("alex-one", url.length, url.length + 5)],
      };
      await expect.poll(() => f.value()).toEqual(pasted);
      for (const draft of [url, ""]) {
        await userEvent.keyboard(`{${historyModifier}>}z{/${historyModifier}}`);
        f.expectValue(draft);
      }
      await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
      f.expectValue(url);
      await userEvent.keyboard(`{${historyModifier}>}{Shift>}Z{/Shift}{/${historyModifier}}`);
      expect(f.value()).toEqual(pasted);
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
