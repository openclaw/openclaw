/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionsDiffResult } from "../../../../../packages/gateway-protocol/src/index.js";
import { createDeferred as deferred } from "../../../../../test/helpers/promise.js";
import * as diffSplit from "../../../lib/chat/session-diff-split.ts";
import * as diffParser from "../../../lib/chat/session-diff.ts";
import {
  clearNativeGatewayTestState,
  setNativeGatewayTestState,
} from "../../../test-helpers/native-gateways.ts";
import { stubResizeObserver } from "../../../test-helpers/resize-observer.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import * as diffSyntax from "./chat-diff-highlight.runtime.ts";
import type { SessionDiffProps } from "./chat-sidebar-content-types.ts";
import {
  fileResult,
  FRESH_PATCH,
  mountPanel,
  result,
  SNAPSHOT_PATCH,
} from "./session-diff-panel.test-support.tsx";

function settlePanel(panel: HTMLElement) {
  return waitForSolid(() =>
    expect(panel.querySelector(".session-diff")?.getAttribute("aria-busy")).toBe("false"),
  );
}

function namedFileResult(paths: string[]): SessionsDiffResult {
  const snapshot = fileResult(SNAPSHOT_PATCH);
  return {
    ...snapshot,
    files: paths.map((path) => ({ ...snapshot.files[0]!, path })),
    additions: paths.length,
    deletions: paths.length,
  };
}

afterEach(async () => {
  await vi.dynamicImportSettled();
  document.body.replaceChildren();
  clearNativeGatewayTestState();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("SessionDiffPanel", () => {
  it.each(["__proto__", "constructor"])(
    "retains %s disclosure on refresh and applies presentation entry resets",
    async (path) => {
      setNativeGatewayTestState(null);
      stubResizeObserver();
      const { panel, update } = mountPanel();
      const toggles = () => [
        ...panel.querySelectorAll<HTMLButtonElement>(".session-diff__file-toggle"),
      ];
      const expanded = () => toggles().map((toggle) => toggle.getAttribute("aria-expanded"));
      update({ mobile: true, loader: async () => namedFileResult([path]) });
      await waitForSolid(() => expect(expanded()).toEqual(["true"]));
      toggles()[0]!.click();
      await waitForSolid(() => expect(expanded()).toEqual(["false"]));
      update({ active: false });
      flush();
      update({ active: true });
      await waitForSolid(() => expect(expanded()).toEqual(["false"]));

      update({ loader: async () => namedFileResult([path, "added.txt"]) });
      await waitForSolid(() => expect(expanded()).toEqual(["false", "true"]));
      update({ mobile: false });
      await waitForSolid(() => expect(expanded()).toEqual(["false", "false"]));
      toggles()[0]!.click();
      await waitForSolid(() => expect(expanded()).toEqual(["true", "false"]));
      const originalToggle = toggles()[0];
      update({ loader: async () => namedFileResult([path, "added.txt"]) });
      await settlePanel(panel);
      expect(expanded()).toEqual(["true", "false"]);
      expect(toggles()[0]).toBe(originalToggle);
      update({ active: false });
      flush();
      update({ active: true });
      await waitForSolid(() => expect(expanded()).toEqual(["false", "false"]));

      panel.querySelector<HTMLButtonElement>('button[aria-label="Expand all"]')!.click();
      await waitForSolid(() => expect(expanded()).toEqual(["true", "true"]));
      panel.querySelector<HTMLButtonElement>('button[aria-label="Collapse all"]')!.click();
      await waitForSolid(() => expect(expanded()).toEqual(["false", "false"]));
      update({ mobile: true });
      await waitForSolid(() => expect(expanded()).toEqual(["true", "true"]));
    },
  );

  it.each(["src", "__proto__"])(
    "retains the %s tree disclosure on refresh and reopens it for a new search",
    async (directory) => {
      setNativeGatewayTestState(null);
      stubResizeObserver();
      const { panel, update } = mountPanel();
      const paths = ["first.ts", "Cafe\u0301.ts"].map((name) => `${directory}/${name}`);
      update({ mobile: false, loader: async () => namedFileResult(paths) });
      await waitForSolid(() =>
        expect(panel.querySelectorAll(".session-diff__file")).toHaveLength(2),
      );
      panel.querySelector<HTMLButtonElement>('button[aria-label="Changed files tree"]')!.click();
      const folder = panel.querySelector<HTMLButtonElement>(
        `.session-diff__tree-row[title="${directory}"]`,
      )!;
      folder.click();
      await waitForSolid(() => expect(folder.getAttribute("aria-expanded")).toBe("false"));
      update({ loader: async () => namedFileResult([...paths, `${directory}/third.ts`]) });
      await waitForSolid(() =>
        expect(panel.querySelectorAll(".session-diff__file")).toHaveLength(3),
      );
      expect(folder.getAttribute("aria-expanded")).toBe("false");
      expect(folder.isConnected).toBe(true);

      panel.querySelector<HTMLButtonElement>('button[aria-label="Search changed files"]')!.click();
      flush();
      const search = panel.querySelector<HTMLInputElement>('input[type="search"]')!;
      search.value = "CAFÉ";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await waitForSolid(() => {
        expect(folder.getAttribute("aria-expanded")).toBe("true");
        expect(panel.querySelectorAll(".session-diff__tree-row")).toHaveLength(2);
      });
    },
  );

  it("keeps Unicode jump selection, disclosure, and highlighting across modes", async () => {
    setNativeGatewayTestState(null);
    stubResizeObserver();
    localStorage.removeItem("openclaw.control.sessionDiff.v1");
    const { panel, update } = mountPanel();
    update({ mobile: false });
    const before = "const count = 2;";
    const after = "const count = 3;";
    const data = fileResult(`@@ -1 +1 @@\n-${before}\n+${after}`);
    data.files[0]!.path = "src/Mu\u0308ller.ts";
    update({ loader: async () => data });
    await settlePanel(panel);
    const click = (selector: string) => panel.querySelector<HTMLButtonElement>(selector)!.click();
    const chooseViewOption = async (value: string) => {
      click(".session-diff__toolbar-icon");
      const selector = `button[data-value="${value}"]`;
      await waitForSolid(() => expect(panel.querySelector(selector)).not.toBeNull());
      click(selector);
      flush();
    };
    expect(panel.querySelector(".session-diff__file-body")).toBeNull();
    const file = panel.querySelector<HTMLElement>(".session-diff__file")!;
    let disclosedAtScroll = false;
    const scrollIntoView = vi.fn(() => {
      disclosedAtScroll = file.querySelector(".session-diff__file-body") !== null;
    });
    file.scrollIntoView = scrollIntoView;
    click(".session-diff__jump");
    flush();
    flush();
    const search = panel.querySelector<HTMLInputElement>("input.session-diff-menu__search")!;
    search.value = "M\u00fcller";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await waitForSolid(() =>
      expect(panel.querySelector('button[data-value="jump:0"]')).not.toBeNull(),
    );
    click('button[data-value="jump:0"]');
    await waitForSolid(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" }));
    expect(disclosedAtScroll).toBe(true);
    expect(document.activeElement).toBe(file.querySelector(".session-diff__file-toggle"));
    await waitForSolid(() =>
      expect(panel.querySelector(".chat-diff__change--add")?.textContent).toBe("3"),
    );
    await chooseViewOption("word-diffs");
    await waitForSolid(() => expect(panel.querySelector(".chat-diff__change--add")).toBeNull());
    expect(panel.querySelector(".chat-diff__row--del .chat-diff__text")?.textContent).toBe(before);
    expect(panel.querySelector(".chat-diff__row--add .chat-diff__text")?.textContent).toBe(after);
    expect(JSON.parse(localStorage.getItem("openclaw.control.sessionDiff.v1")!).wordDiffs).toBe(
      false,
    );
    click('button[aria-label="Wrap lines"]');
    flush();
    click('button[aria-label="Diff mode: auto. Switch to next mode"]');
    flush();
    click('button[aria-label="Diff mode: unified. Switch to next mode"]');
    flush();
    update({ active: false });
    flush();
    update({ active: true });
    await waitForSolid(() => expect(panel.querySelector(".session-diff__file-body")).toBeNull());
    update({ mobile: true });
    await waitForSolid(() =>
      expect(panel.querySelector(".chat-diff__change--add")?.textContent).toBe("3"),
    );
    expect(panel.querySelector(".session-diff--desktop")).toBeNull();
    await chooseViewOption("toggle-split");
    expect(JSON.parse(localStorage.getItem("openclaw.control.sessionDiff.v1")!)).toEqual({
      split: true,
      wrap: true,
      mode: "split",
      wordDiffs: false,
    });
    localStorage.removeItem("openclaw.control.sessionDiff.v1");
  });

  it("reverses desktop context and carries expanded lines into native presentation only once", async () => {
    setNativeGatewayTestState(null);
    stubResizeObserver();
    const { panel, update } = mountPanel();
    update({ mobile: false });
    const fileText = deferred<string | null>();
    update({ loadFileText: () => fileText.promise });
    update({ loader: async () => fileResult(SNAPSHOT_PATCH) });
    await settlePanel(panel);
    panel.querySelector<HTMLButtonElement>(".session-diff__file-toggle")!.click();
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__context-toggle")).not.toBeNull(),
    );
    const contextToggle = panel.querySelector<HTMLButtonElement>(".session-diff__context-toggle")!;
    contextToggle.click();
    contextToggle.click();
    fileText.resolve("first context\nsecond context\nsnapshot line\n");
    await waitForSolid(() => expect(panel.textContent).toContain("first context"));
    expect(
      [...panel.querySelectorAll(".chat-diff__text")].filter(
        (element) => element.textContent === "first context",
      ),
    ).toHaveLength(1);
    panel.querySelector<HTMLButtonElement>(".session-diff__context-toggle")!.click();
    await waitForSolid(() => expect(panel.textContent).not.toContain("first context"));
    expect(panel.textContent).not.toContain("second context");
    expect(panel.querySelector(".chat-diff__row--add .chat-diff__text")?.textContent).toBe(
      "snapshot line",
    );
    expect(panel.querySelector(".chat-diff__row--del .chat-diff__text")?.textContent).toBe(
      "before",
    );
    panel.querySelector<HTMLButtonElement>(".session-diff__context-toggle")!.click();
    await waitForSolid(() => expect(panel.textContent).toContain("first context"));
    update({ mobile: true });
    await waitForSolid(() => {
      expect(panel.querySelector(".session-diff--desktop")).toBeNull();
      expect(panel.querySelector(".session-diff__gap-controls")).toBeNull();
      expect(panel.querySelector(".chat-diff__row--skip")).toBeNull();
      for (const text of ["first context", "second context", "snapshot line", "before"]) {
        expect(
          [...panel.querySelectorAll(".chat-diff__text")].filter(
            (element) => element.textContent === text,
          ),
        ).toHaveLength(1);
      }
    });
  });

  it("distinguishes incomplete diff results from a clean checkout", async () => {
    setNativeGatewayTestState(null);
    const { panel, update } = mountPanel();
    update({ loader: async () => ({ ...result("feature/test"), truncated: true }) });
    await settlePanel(panel);

    expect(panel.textContent).not.toContain("No changes yet in this session’s checkout.");
    expect(panel.textContent).toContain("This view doesn’t show all changes.");
    expect(panel.querySelector(".session-diff__file")).toBeNull();

    update({
      loader: async () => ({
        ...result("feature/test"),
        truncated: true,
        files: [
          { path: "example.txt", status: "added", additions: 0, deletions: 0, truncated: true },
        ],
      }),
    });
    await settlePanel(panel);

    expect(panel.querySelector(".session-diff__filename")?.textContent).toBe("example.txt");
    expect(panel.textContent).toContain("There’s no change preview for this file.");
    expect(panel.textContent).toContain("This view doesn’t show all changes.");
    expect(panel.textContent).not.toContain("No changes yet in this session’s checkout.");

    update({ loader: async () => ({ ...fileResult(SNAPSHOT_PATCH), truncated: true }) });
    await settlePanel(panel);

    expect(panel.querySelector(".session-diff__filename")?.textContent).toBe("example.txt");
    expect(panel.textContent).toContain("snapshot line");
    expect(panel.textContent).not.toContain("There’s no change preview for this file.");
    expect(panel.textContent).toContain("This view doesn’t show all changes.");
    expect(panel.textContent).not.toContain("No changes yet in this session’s checkout.");

    update({ loader: async () => result("feature/test") });
    await settlePanel(panel);

    expect(panel.textContent).toContain("No changes yet in this session’s checkout.");
    expect(panel.textContent).not.toContain("This view doesn’t show all changes.");
    expect(panel.querySelector(".session-diff__file")).toBeNull();
  });

  it("keeps stopped cloud changes visible with restart guidance and no local checkout action", async () => {
    setNativeGatewayTestState("local");
    const { panel, update } = mountPanel();
    update({
      loader: async () => ({
        ...result("cloud/session"),
        unavailableReason: "workspace_stopped",
        files: [{ path: "saved.txt", status: "modified", additions: 0, deletions: 0 }],
      }),
    });
    await waitForSolid(() => expect(panel.textContent).toContain("Saved changed files are shown."));
    expect(panel.textContent).toContain("saved.txt");
    expect(panel.textContent).toContain("Start the cloud session to load this diff.");
    expect(panel.textContent).not.toContain("Diff preview is unavailable.");
    expect(panel.textContent).not.toContain("No changes in this session");
    expect(panel.querySelector(".session-diff__toolbar-button")).toBeNull();
    panel.querySelector<HTMLButtonElement>(".session-diff__file-menu")?.click();
    flush();
    expect(panel.querySelector("openclaw-session-diff-menu")?.textContent).not.toContain(
      "Open in editor",
    );
  });

  it.each([true])("highlights source in split=%s without changing its text", async (split) => {
    setNativeGatewayTestState(null);
    localStorage.setItem("openclaw.control.sessionDiff.v1", JSON.stringify({ split }));
    const { panel, update } = mountPanel();
    localStorage.removeItem("openclaw.control.sessionDiff.v1");
    const patch = [
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@ -1,5 +1,5 @@",
      " /* comment",
      "-old comment",
      "+new comment",
      " */",
      " ",
      '-const value = "before";',
      '+const value = "<img src=x onerror=alert(1)>";',
    ].join("\n");
    const data = fileResult(patch);
    data.files[0]!.path = "example.ts";
    update({ loader: async () => data });
    flush();
    await vi.dynamicImportSettled();
    await waitForSolid(() =>
      expect(
        [...panel.querySelectorAll(".tok-string")].map((node) => node.textContent).join(""),
      ).toContain("before"),
    );
    expect(
      [...panel.querySelectorAll(".tok-comment")].map((node) => node.textContent).join(""),
    ).toContain("new comment");
    expect(panel.querySelector(".tok-keyword")?.textContent).toBe("const");
    expect(panel.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(panel.querySelector("img")).toBeNull();
    const textSelector = split ? ".session-diff-split__text" : ".chat-diff__text";
    expect([...panel.querySelectorAll(textSelector)].map((line) => line.textContent)).toContain("");

    update({
      loader: async () => ({ ...data, files: [{ ...data.files[0]!, path: "example.txt" }] }),
    });
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__filename")?.textContent).toBe("example.txt"),
    );
    expect(panel.querySelector(".tok-keyword")).toBeNull();
    expect([...panel.querySelectorAll(textSelector)].map((line) => line.textContent)).toContain("");
  });

  it.each([
    { surface: "file", failed: true, feedback: "Couldn’t copy. Try again." },
    { surface: "sync", failed: false, feedback: "Copied" },
  ])(
    "keeps $surface path copy feedback visible: $feedback",
    async ({ surface, failed, feedback }) => {
      const writeText = failed
        ? vi.fn().mockRejectedValue(new DOMException("Clipboard access denied", "NotAllowedError"))
        : vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      setNativeGatewayTestState(null);
      const { panel, update } = mountPanel();
      update({
        loader: vi.fn(async () => ({ ...fileResult(SNAPSHOT_PATCH), root: "/workspace" })),
      });

      const triggerSelector =
        surface === "file" ? ".session-diff__file-menu" : ".session-diff__toolbar-button";
      await waitForSolid(() => expect(panel.querySelector(triggerSelector)).not.toBeNull());
      panel.querySelector<HTMLButtonElement>(triggerSelector)?.click();
      flush();

      const menu = panel.querySelector("openclaw-session-diff-menu");
      expect(menu).not.toBeNull();
      const nativeMenu = menu?.querySelector<HTMLElement>(".session-diff-menu__surface");
      await waitForSolid(() => expect(nativeMenu?.matches(":popover-open")).toBe(true));
      const label = surface === "file" ? "Copy path" : "Checkout path";
      const button = menu?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      expect(button).toBeInstanceOf(HTMLButtonElement);
      if (surface === "sync") {
        const command = menu?.querySelector<HTMLButtonElement>(
          'button[aria-label="Copy sync command"]',
        );
        expect(command).toBeInstanceOf(HTMLButtonElement);
        await waitForSolid(() => expect(document.activeElement).toBe(command));
      }

      button?.click();
      await waitForSolid(() => expect(button?.getAttribute("aria-label")).toBe(feedback));

      expect(writeText).toHaveBeenCalledWith(surface === "file" ? "example.txt" : "/workspace");
      const status = button?.parentElement?.querySelector<HTMLElement>('[role="status"]');
      expect(status?.textContent).toBe(feedback);
      expect(status?.hidden).toBe(false);
      expect(panel.querySelector("openclaw-session-diff-menu")).toBe(menu);
      expect(nativeMenu?.matches(":popover-open")).toBe(true);
    },
  );

  it.each([
    { name: "plain browser", nativeGateway: null, offered: false },
    { name: "native remote gateway", nativeGateway: "remote", offered: false },
    {
      name: "remote execution node",
      nativeGateway: "local",
      execNode: "build-mac",
      offered: false,
    },
  ] as const)("offers file editors only for native-local checkouts: $name", async (testCase) => {
    setNativeGatewayTestState(testCase.nativeGateway);
    const { panel, update } = mountPanel();
    update({ execNode: "execNode" in testCase ? (testCase.execNode ?? null) : null });
    update({ loader: vi.fn(async () => ({ ...fileResult(SNAPSHOT_PATCH), root: "/workspace" })) });

    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__file-menu")).not.toBeNull(),
    );
    panel.querySelector<HTMLButtonElement>(".session-diff__file-menu")?.click();
    flush();

    const menu = panel.querySelector("openclaw-session-diff-menu");
    expect(menu?.textContent?.includes("Open in editor")).toBe(testCase.offered);
    expect(menu?.textContent?.includes("Cursor")).toBe(testCase.offered);
  });

  it("keeps a replacement menu open and applies its action after retiring the file menu", async () => {
    setNativeGatewayTestState(null);
    const { panel, update } = mountPanel();
    update({ loader: async () => fileResult(SNAPSHOT_PATCH) });
    await settlePanel(panel);

    const fileTrigger = panel.querySelector<HTMLButtonElement>(".session-diff__file-menu");
    expect(fileTrigger).toBeInstanceOf(HTMLButtonElement);
    fileTrigger!.click();
    await waitForSolid(() =>
      expect(
        panel
          .querySelector(".session-diff-menu--file .session-diff-menu__surface")
          ?.matches(":popover-open"),
      ).toBe(true),
    );
    const originalMenu = panel.querySelector(
      ".session-diff-menu--file .session-diff-menu__surface",
    );
    const viewTrigger = panel.querySelector<HTMLButtonElement>(".session-diff__toolbar-icon");
    expect(viewTrigger).toBeInstanceOf(HTMLButtonElement);
    viewTrigger!.click();

    await waitForSolid(() =>
      expect(
        panel
          .querySelector(".session-diff-menu--view .session-diff-menu__surface")
          ?.matches(":popover-open"),
      ).toBe(true),
    );
    expect(originalMenu?.isConnected).toBe(false);
    expect(panel.querySelector(".session-diff__file-body")).not.toBeNull();
    const collapse = panel.querySelector<HTMLButtonElement>(
      '.session-diff-menu--view button[data-value="collapse-all"]',
    );
    expect(collapse).toBeInstanceOf(HTMLButtonElement);
    collapse!.click();
    await waitForSolid(() => expect(panel.querySelector(".session-diff__file-body")).toBeNull());
    expect(panel.querySelector("openclaw-session-diff-menu")).toBeNull();
    expect(document.activeElement).toBe(viewTrigger);
  });

  it("closes an open editor menu when the native gateway switches to remote", async () => {
    setNativeGatewayTestState("local");
    const { panel, update } = mountPanel();
    update({ loader: vi.fn(async () => ({ ...fileResult(SNAPSHOT_PATCH), root: "/workspace" })) });

    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__file-menu")).not.toBeNull(),
    );
    panel.querySelector<HTMLButtonElement>(".session-diff__file-menu")?.click();
    flush();
    expect(panel.querySelector("openclaw-session-diff-menu")?.textContent).toContain(
      "Open in editor",
    );

    setNativeGatewayTestState("remote");
    flush();

    expect(panel.querySelector("openclaw-session-diff-menu")).toBeNull();
  });

  it("commits only the latest loader result after a rapid loader change", async () => {
    const first = deferred<SessionsDiffResult>();
    const second = deferred<SessionsDiffResult>();
    const firstLoader = vi.fn(() => first.promise);
    const secondLoader = vi.fn(() => second.promise);
    const { panel, update } = mountPanel();
    update({ loader: firstLoader });

    await waitForSolid(() => expect(firstLoader).toHaveBeenCalledOnce());
    expect(firstLoader).toHaveBeenCalledWith({ scope: "all" });
    update({ loader: secondLoader });
    await waitForSolid(() => expect(secondLoader).toHaveBeenCalledOnce());

    second.resolve(result("feature/latest"));
    await waitForSolid(() => expect(panel.textContent).toContain("feature/latest"));
    first.resolve(result("feature/stale"));
    flush();

    expect(panel.textContent).toContain("feature/latest");
    expect(panel.textContent).not.toContain("feature/stale");
  });

  it("reveals unchanged lines before a deletion and between zero-context hunks", async () => {
    const patch = ["@@ -2 +1,0 @@", "-removed", "@@ -4,0 +4 @@", "+added"].join("\n");
    const { panel, update } = mountPanel();
    update({
      loader: async () => fileResult(patch),
      loadFileText: async () => "first line\nbetween one\nbetween two\nadded\nlast line\n",
    });

    const nextGap = () => panel.querySelector<HTMLButtonElement>(".session-diff__gap-count");
    await waitForSolid(() => expect(nextGap()).not.toBeNull());
    nextGap()!.click();
    await waitForSolid(() => expect(panel.textContent).toContain("first line"));
    nextGap()!.click();
    await waitForSolid(() => expect(panel.textContent).toContain("between two"));
    expect(panel.textContent).toContain("between one");
  });

  it.each(["open", "folded"])(
    "reveals unchanged lines in a file with %s code regions",
    async (state) => {
      const region = (name: string) => [
        `function ${name}() {`,
        "  const a = 1;",
        "  return a;",
        "}",
      ];
      const before = [
        ...region("first"),
        ...Array.from({ length: 30 }, (_, index) => `const gap${index} = ${index};`),
        ...region("second"),
      ];
      const after = before.map((line) => line.replace("const a = 1;", "const a = 2;"));
      const hunk = (start: number) => [
        `@@ -${start},4 +${start},4 @@`,
        ` ${before[start - 1]}`,
        `-${before[start]}`,
        `+${after[start]}`,
        ` ${before[start + 1]}`,
        ` ${before[start + 2]}`,
      ];
      const response = fileResult([...hunk(1), ...hunk(35)].join("\n"));
      const { panel, update } = mountPanel();
      update({
        loader: async () => ({
          ...response,
          files: [{ ...response.files[0]!, path: "example.ts" }],
        }),
        loadFileText: async () => after.join("\n"),
      });
      const click = (selector: string) => panel.querySelector<HTMLButtonElement>(selector)!.click();
      await waitForSolid(() =>
        expect(panel.querySelector(".session-diff__code-toggle")).not.toBeNull(),
      );
      if (state === "folded") {
        click(".session-diff__code-toggle");
        await waitForSolid(() =>
          expect(panel.querySelector(".session-diff__code-placeholder")).not.toBeNull(),
        );
      }

      click(".session-diff__gap-count");

      await waitForSolid(() => expect(panel.textContent).toContain("const gap15 = 15;"));
      await waitForSolid(() =>
        expect(panel.querySelector(".session-diff__code-toggle")).not.toBeNull(),
      );
      click(".session-diff__file-toggle");
      await waitForSolid(() => expect(panel.querySelector(".session-diff__file-body")).toBeNull());
    },
  );

  it("refreshes the diff instead of expanding file text from a stale gap snapshot", async () => {
    const loader = vi
      .fn<NonNullable<SessionDiffProps["loader"]>>()
      .mockResolvedValueOnce(fileResult(SNAPSHOT_PATCH))
      .mockResolvedValueOnce(fileResult(FRESH_PATCH));
    const loadFileText = vi
      .fn<NonNullable<SessionDiffProps["loadFileText"]>>()
      .mockResolvedValue(["expanded current file line", "context", "snapshot line"].join("\n"));
    const { panel, update } = mountPanel();
    update({ loader });
    update({ loadFileText });

    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__gap-count")).not.toBeNull(),
    );
    (panel.querySelector(".session-diff__gap-count") as HTMLButtonElement).click();

    await waitForSolid(() => expect(panel.textContent).toContain("fresh snapshot line"));
    expect(loader).toHaveBeenCalledTimes(2);
    expect(loadFileText).not.toHaveBeenCalled();
    expect(panel.textContent).not.toContain("expanded current file line");
    expect(panel.querySelector(".session-diff__gap-controls")).toBeNull();
  });
});

describe("manual code folding", () => {
  it("defers changed-source analysis while a file is collapsed and reuses prepared syntax", async () => {
    const analyze = vi.spyOn(diffSyntax, "analyzeDiffSyntax");
    const patch = "@@ -1,3 +1,3 @@\n function greet() {\n-  return 1;\n+  return 2;\n }";
    let current = {
      ...fileResult(patch),
      files: [{ ...fileResult(patch).files[0]!, path: "example.ts" }],
    };
    const { panel, update } = mountPanel();
    update({ loader: async () => current });
    const click = (selector: string) => panel.querySelector<HTMLButtonElement>(selector)!.click();
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__code-toggle")).not.toBeNull(),
    );
    expect(analyze).toHaveBeenCalledTimes(1);
    click(".session-diff__file-toggle");
    flush();
    current = {
      ...current,
      files: [{ ...current.files[0]!, patch: patch.replace("return 2", "return 3") }],
    };
    click(".session-diff__refresh");
    await settlePanel(panel);
    await vi.dynamicImportSettled();
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(panel.querySelector(".session-diff__file-body")).toBeNull();
    click(".session-diff__file-toggle");
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__code-toggle")).not.toBeNull(),
    );
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(panel.textContent).toContain("return 3;");
    click(".session-diff__code-toggle");
    flush();
    click(".session-diff__file-toggle");
    flush();
    click(".session-diff__refresh");
    await settlePanel(panel);
    await vi.dynamicImportSettled();
    click(".session-diff__file-toggle");
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__code-placeholder")).not.toBeNull(),
    );
    await vi.dynamicImportSettled();
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(panel.textContent).not.toContain("return 3;");
  });

  it("refreshes metadata when a truncated file still has no patch", async () => {
    const refreshed = deferred<SessionsDiffResult>();
    let current: SessionsDiffResult = {
      ...result("feature/test"),
      additions: 100001,
      files: [
        {
          path: "large.ts",
          status: "added",
          additions: 100001,
          deletions: 0,
          untracked: true,
          truncated: true,
        },
      ],
    };
    const { panel, update } = mountPanel();
    update({
      loader: vi
        .fn<NonNullable<SessionDiffProps["loader"]>>()
        .mockResolvedValueOnce(current)
        .mockImplementationOnce(() => refreshed.promise),
    });
    await settlePanel(panel);
    expect(panel.querySelector(".session-diff__file .chat-diffstat__add")?.textContent).toBe(
      "+100001",
    );
    expect(panel.querySelector(".session-diff__badge")).not.toBeNull();
    const originalToggle = panel.querySelector(".session-diff__file-toggle");
    current = {
      ...current,
      additions: 100010,
      deletions: 2,
      files: [
        { path: "large.ts", status: "modified", additions: 100010, deletions: 2, truncated: true },
      ],
    };
    panel.querySelector<HTMLButtonElement>(".session-diff__refresh")!.click();
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff")?.getAttribute("aria-busy")).toBe("true"),
    );
    expect(panel.querySelector("openclaw-panel-loading-skeleton")).toBeNull();
    expect(panel.querySelector(".session-diff__file-toggle")).toBe(originalToggle);
    expect(panel.querySelector(".session-diff__file .chat-diffstat__add")?.textContent).toBe(
      "+100001",
    );
    refreshed.resolve(current);
    await settlePanel(panel);
    expect(panel.querySelector(".session-diff__file .chat-diffstat__add")?.textContent).toBe(
      "+100008",
    );
    expect(panel.querySelector(".session-diff__file .chat-diffstat__mod")?.textContent).toBe("~2");
    expect(panel.querySelector(".session-diff__file")?.getAttribute("data-status")).toBe(
      "modified",
    );
    expect(panel.querySelector(".session-diff__badge")).toBeNull();
    expect(panel.querySelector(".session-diff__file-toggle")).toBe(originalToggle);
  });

  it("removes folded rows, retains layout state, and resets only when source changes", async () => {
    localStorage.setItem(
      "openclaw.control.sessionDiff.v1",
      JSON.stringify({ split: true, wrap: false }),
    );
    const patch = `@@ -1,5 +1,5 @@
 function greet() {
   if (true) {
-    return 2;
+    return 3;
   }
 }`;
    const response = () => ({
      ...fileResult(patch),
      files: [{ ...fileResult(patch).files[0]!, path: "example.ts" }],
    });
    let current = response();
    const { panel, update } = mountPanel();
    update({ loader: async () => current });
    const click = (selector: string) => panel.querySelector<HTMLButtonElement>(selector)!.click();
    async function menu(trigger: string, action: string) {
      click(trigger);
      const selector = `.session-diff-menu__surface button[data-value="${action}"]`;
      await waitForSolid(() => expect(panel.querySelector(selector)).not.toBeNull());
      click(selector);
    }
    await waitForSolid(() =>
      expect(panel.querySelectorAll(".session-diff__code-toggle")).toHaveLength(2),
    );
    expect(panel.textContent).toContain("return 3;");
    expect(panel.querySelector(".chat-diff__change--add")?.textContent).toBe("3");
    click('.session-diff__code-toggle[aria-label="Collapse code at line 2"]');
    await waitForSolid(() => expect(panel.textContent).not.toContain("return 3;"));
    expect(panel.querySelector(".session-diff__code-placeholder")?.textContent).toContain("+1");
    await menu(".session-diff__toolbar-icon", "toggle-split");
    await waitForSolid(() => expect(panel.querySelector(".chat-diff")).not.toBeNull());
    expect(panel.textContent).not.toContain("return 2;");
    click(".session-diff__refresh");
    await settlePanel(panel);
    expect(panel.textContent).not.toContain("return 3;");
    await menu(".session-diff__file-menu", "expand-code");
    await waitForSolid(() => expect(panel.textContent).toContain("return 3;"));
    await menu(".session-diff__file-menu", "collapse-functions");
    await waitForSolid(() => expect(panel.textContent).not.toContain("if (true)"));
    click(".session-diff__code-placeholder");
    await waitForSolid(() => expect(panel.textContent).toContain("return 3;"));
    await menu(".session-diff__file-menu", "collapse-code");
    current = {
      ...response(),
      files: [{ ...response().files[0]!, patch: patch.replace("return 3", "return 4") }],
    };
    click(".session-diff__refresh");
    await waitForSolid(() => expect(panel.textContent).toContain("return 4;"));
    expect(panel.querySelector(".session-diff__code-placeholder")).toBeNull();
    await waitForSolid(() =>
      expect(panel.querySelectorAll(".session-diff__code-toggle")).toHaveLength(2),
    );
    await menu(".session-diff__file-menu", "collapse-functions");
    await waitForSolid(() => expect(panel.textContent).not.toContain("return 4;"));
    await menu(".session-diff__file-menu", "expand-code");
    await waitForSolid(() => expect(panel.textContent).toContain("return 4;"));
  });

  it("defers patch parsing for collapsed desktop files until expanded", async () => {
    setNativeGatewayTestState(null);
    stubResizeObserver();
    const parseSpy = vi.spyOn(diffParser, "parseSessionDiffPatch");
    const { panel, update } = mountPanel();
    const paths = Array.from({ length: 12 }, (_, index) => `src/file-${index}.ts`);
    update({ mobile: false, loader: async () => namedFileResult(paths) });
    await settlePanel(panel);
    expect(parseSpy).not.toHaveBeenCalled();

    const toggles = [...panel.querySelectorAll<HTMLButtonElement>(".session-diff__file-toggle")];
    toggles[0]!.click();
    await waitForSolid(() => expect(toggles[0]!.getAttribute("aria-expanded")).toBe("true"));
    expect(parseSpy).toHaveBeenCalledTimes(1);

    toggles[0]!.click();
    await waitForSolid(() => expect(toggles[0]!.getAttribute("aria-expanded")).toBe("false"));
    toggles[0]!.click();
    await waitForSolid(() => expect(toggles[0]!.getAttribute("aria-expanded")).toBe("true"));
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it("retains paired rows and DOM nodes for open sibling files when toggling another file", async () => {
    setNativeGatewayTestState(null);
    stubResizeObserver();
    vi.spyOn(diffSyntax, "analyzeDiffSyntax").mockResolvedValue({
      highlighted: new Map(),
      folds: [],
    });
    const pairSpy = vi.spyOn(diffSplit, "pairSessionDiffLines");
    const key = "openclaw.control.sessionDiff.v1";
    localStorage.setItem(key, JSON.stringify({ mode: "split" }));
    const { panel, update } = mountPanel();
    localStorage.removeItem(key);
    const paths = ["src/alpha.ts", "src/bravo.ts", "src/charlie.ts"];
    const data = namedFileResult(paths);
    const patch = [
      "@@ -1,64 +1,64 @@",
      ...Array<string>(64).fill("-export const previousValue = 'before';"),
      ...Array<string>(64).fill("+export const previousValue = 'after';"),
    ].join("\n");
    data.files = data.files.map((file) => ({ ...file, patch, additions: 64, deletions: 64 }));
    update({ mobile: false, loader: async () => data });
    await settlePanel(panel);
    const toggles = () => [
      ...panel.querySelectorAll<HTMLButtonElement>(".session-diff__file-toggle"),
    ];
    toggles()[0]!.click();
    toggles()[1]!.click();
    await waitForSolid(() =>
      expect(toggles().map((toggle) => toggle.getAttribute("aria-expanded"))).toEqual([
        "true",
        "true",
        "false",
      ]),
    );
    const sections = () => [...panel.querySelectorAll<HTMLElement>(".session-diff__file")];
    const alphaRowBefore = sections()[0]!.querySelector(
      ".session-diff-split__row, .chat-diff__line",
    );
    const bravoRowBefore = sections()[1]!.querySelector(
      ".session-diff-split__row, .chat-diff__line",
    );
    expect(alphaRowBefore).not.toBeNull();
    expect(bravoRowBefore).not.toBeNull();

    pairSpy.mockClear();
    toggles()[2]!.click();
    await waitForSolid(() =>
      expect(toggles().map((toggle) => toggle.getAttribute("aria-expanded"))).toEqual([
        "true",
        "true",
        "true",
      ]),
    );
    expect(pairSpy).toHaveBeenCalledTimes(1);
    expect(sections()[0]!.querySelector(".session-diff-split__row, .chat-diff__line")).toBe(
      alphaRowBefore,
    );
    expect(sections()[1]!.querySelector(".session-diff-split__row, .chat-diff__line")).toBe(
      bravoRowBefore,
    );
    toggles()[0]!.click();
    await waitForSolid(() => expect(toggles()[0]!.getAttribute("aria-expanded")).toBe("false"));
    expect(bravoRowBefore?.isConnected).toBe(true);
  });

  it("defers syntax analysis for offscreen expanded files until they intersect", async () => {
    setNativeGatewayTestState(null);
    stubResizeObserver();
    const observed: Array<{ target: Element; deliver: IntersectionObserverCallback }> = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        private readonly callback: IntersectionObserverCallback;
        constructor(callback: IntersectionObserverCallback) {
          this.callback = callback;
        }
        observe(target: Element) {
          observed.push({ target, deliver: this.callback });
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const analyze = vi.spyOn(diffSyntax, "analyzeDiffSyntax");
    const foldablePatch =
      "@@ -1,3 +1,3 @@\n function greet() {\n-  return 1;\n+  return 2;\n }\n@@ -6,3 +6,3 @@\n function bye() {\n-  return 3;\n+  return 4;\n }";
    const data = namedFileResult(["a.ts", "b.ts", "c.ts", "d.ts"]);
    data.files[3] = { ...data.files[3]!, patch: foldablePatch };
    const { panel, update } = mountPanel();
    update({
      mobile: true,
      loader: async () => data,
      loadFileText: async () =>
        "function greet() {\n  return 2;\n}\nconst a = 1;\nconst b = 2;\nfunction bye() {\n  return 4;\n}\n",
    });
    await settlePanel(panel);
    await waitForSolid(() => expect(analyze).toHaveBeenCalledTimes(2));
    expect(analyze.mock.calls.map(([, filePath]) => filePath)).toEqual(["a.ts", "b.ts"]);
    expect(panel.querySelectorAll(".session-diff__file")[2]!.textContent).toContain(
      "snapshot line",
    );
    expect(observed).toHaveLength(2);

    observed[0]!.deliver(
      [{ target: observed[0]!.target, isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await waitForSolid(() => expect(analyze).toHaveBeenCalledTimes(3));
    expect(analyze.mock.calls[2]?.[1]).toBe("c.ts");

    panel.querySelectorAll<HTMLButtonElement>(".session-diff__file-menu")[3]!.click();
    await waitForSolid(() =>
      expect(panel.querySelector('button[data-value="collapse-functions"]')).not.toBeNull(),
    );
    panel.querySelector<HTMLButtonElement>('button[data-value="collapse-functions"]')!.click();
    await waitForSolid(() =>
      expect(
        panel
          .querySelectorAll(".session-diff__file")[3]!
          .querySelectorAll(".session-diff__code-placeholder"),
      ).toHaveLength(2),
    );
    expect(analyze).toHaveBeenCalledTimes(4);
    panel
      .querySelectorAll(".session-diff__file")[3]!
      .querySelector<HTMLButtonElement>(".session-diff__gap-count")!
      .click();
    await waitForSolid(() =>
      expect(panel.querySelectorAll(".session-diff__file")[3]!.textContent).toContain(
        "const a = 1;",
      ),
    );
    expect(
      panel
        .querySelectorAll(".session-diff__file")[3]!
        .querySelectorAll(".session-diff__code-placeholder"),
    ).toHaveLength(2);
  });
});
