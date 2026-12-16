import { createComponent } from "solid-js";
import "../../../styles.css";
import "../../../styles/chat.ts";
import "../../../styles/chat/side-panel.css";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { SessionsDiffResult } from "../../../../../packages/gateway-protocol/src/index.js";
import type { SessionWorkspaceGetResult } from "../../../api/types.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createSessionCapabilityFixture } from "../chat-session-capability.test-support.ts";
import { createSessionWorkspaceHost } from "./chat-session-workspace-host.test-support.ts";
import { resolveSessionDiffSidebarContent } from "./chat-session-workspace.ts";
import { SessionDiffPanel } from "./session-diff-panel.tsx";

const browserMode = "__vitest_browser__" in globalThis;
const branch = "openclaw/investigating-why-a-pr-was-not-merged";
const root = "/workspace/investigating-why-a-pr-was-not-merged";

afterEach(() => document.body.replaceChildren());

describe.runIf(browserMode)("Review layout", () => {
  it.each([true, false])(
    "retries the exact failed scope and opens the selected patch (mobile=%s)",
    async (mobile) => {
      const { page } = await import("vitest/browser");
      await page.viewport(mobile ? 390 : 1440, mobile ? 844 : 900);
      const owner = { sessionKey: "agent:main:review", agentId: "main" };
      const scope = { scope: "uncommitted" } as const;
      const filePath = (suffix: string) =>
        "observatory/Calibration verification — " + suffix + ".md";
      const result: SessionsDiffResult = {
        sessionKey: owner.sessionKey,
        additions: 2,
        deletions: 2,
        files: ["Amber", "Violet"].map((suffix) => ({
          path: filePath(suffix),
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: "@@ -1 +1 @@\n-baseline\n+" + suffix + " exact patch",
        })),
      };
      const pending = Promise.withResolvers<SessionsDiffResult>();
      onTestFinished(() => pending.resolve(result));
      const loader = vi
        .fn()
        .mockRejectedValueOnce(new Error("Changes read refused"))
        .mockReturnValueOnce(pending.promise);
      const mounted = mountSolid(() =>
        createComponent(SessionDiffPanel, {
          mobile,
          owner,
          scopeRequest: { owner, scope },
          execNode: null,
          loader,
          loadFileText: null,
          openFile: null,
          revealFile: null,
        }),
      );
      const panel = mounted.container.querySelector<HTMLElement>("openclaw-session-diff")!;
      panel.style.cssText = `display:flex;position:fixed;inset-block:0;right:0;width:${mobile ? 390 : 480}px`;
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await expect.element(page.getByText("Changes read refused", { exact: false })).toBeVisible();
      await expect.element(retry, { timeout: 2_000 }).toBeVisible();
      expect(loader).toHaveBeenCalledExactlyOnceWith(scope);
      await retry.click();
      await waitForSolid(() => expect(loader).toHaveBeenNthCalledWith(2, scope, { refresh: true }));
      expect(document.activeElement === panel).toBe(true);

      pending.resolve(result);
      const file = (suffix: string) =>
        page.getByRole("button", { name: filePath(suffix) + " — Modified", exact: true });
      const amber = file("Amber");
      const violet = file("Violet");
      await expect.element(violet).toBeVisible();
      expect(document.activeElement === panel).toBe(true);
      if (mobile) {
        await amber.click();
        await violet.click();
      }
      await violet.click();
      await expect.element(violet).toHaveAttribute("aria-expanded", "true");
      await expect.element(amber).toHaveAttribute("aria-expanded", "false");
      await expect.element(page.getByText("Violet exact patch", { exact: true })).toBeVisible();
      const violetFile = violet.element().closest("section")!;
      expect(violetFile.textContent).toContain("Violet exact patch");
      expect(violetFile.textContent).not.toContain("Amber exact patch");
      await expect.element(violet).toHaveFocus();
    },
  );

  it.each([true, false])(
    "shows a long filename in the diff heading with mobile=%s",
    async (mobile) => {
      const { userEvent } = await import("vitest/browser");
      const name =
        "coastal-observation-register.compatibilityverificationforportablemonitoringstationsacrossallregionaldeployments";
      const mounted = mountSolid(() =>
        createComponent(SessionDiffPanel, {
          mobile,
          desktop: !mobile,
          owner: null,
          execNode: null,
          loadFileText: null,
          openFile: null,
          revealFile: null,
          loader: async () => ({
            sessionKey: "main",
            additions: 1,
            deletions: 0,
            files: [
              { path: "src/" + name, status: "added", additions: 1, deletions: 0 },
              { path: "src/chat.ts", status: "modified", additions: 1, deletions: 0 },
              { path: "src/map.png", status: "added", additions: 1, deletions: 0 },
            ],
          }),
        }),
      );
      const panel = mounted.container.querySelector<HTMLElement>("openclaw-session-diff")!;
      panel.style.cssText = "display:flex;position:fixed;top:0;left:0;width:390px;height:500px";
      await waitForSolid(() =>
        expect(panel.querySelector(".session-diff__filename")?.textContent).toBe(name),
      );
      const label = panel.querySelector<HTMLElement>(".session-diff__filename")!;
      expect(label.title).toBe(name);
      const stem = label.querySelector(".session-diff__basename bdi")!.firstChild!;
      const range = document.createRange();
      range.selectNodeContents(stem);
      expect(new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size).toBe(1);
      range.setStart(stem, stem.textContent!.lastIndexOf("-") + 1);
      const suffix = range.getBoundingClientRect();
      const bounds = label.getBoundingClientRect();
      expect(suffix.width).toBeGreaterThan(0);
      expect(suffix.left).toBeGreaterThanOrEqual(bounds.left - 1);
      expect(suffix.right).toBeLessThanOrEqual(bounds.right + 1);
      for (const short of ["chat.ts", "map.png"]) {
        const extension = panel.querySelector<HTMLElement>(
          `.session-diff__filename[title="${short}"] .session-diff__extension`,
        )!;
        range.selectNodeContents(extension);
        expect(range.getBoundingClientRect().right).toBeLessThanOrEqual(
          extension.getBoundingClientRect().right + 1,
        );
      }
      const toggle = panel.querySelector<HTMLButtonElement>(".session-diff__file-toggle")!;
      const initial = toggle.getAttribute("aria-expanded");
      await userEvent.click(toggle);
      await waitForSolid(() => expect(toggle.getAttribute("aria-expanded")).not.toBe(initial));
      await userEvent.keyboard("{Enter}");
      await waitForSolid(() => expect(toggle.getAttribute("aria-expanded")).toBe(initial));
    },
  );

  it("identifies a selected file in the compact tree and in the reading pane", async () => {
    const { page, userEvent } = await import("vitest/browser");
    await page.viewport(1180, 820);
    const name =
      "coastal-observation-register.compatibilityverificationforportablemonitoringstationsacrossallregionaldeployments";
    const mounted = mountSolid(() =>
      createComponent(SessionDiffPanel, {
        desktop: true,
        mobile: false,
        owner: null,
        execNode: null,
        loadFileText: null,
        openFile: null,
        revealFile: null,
        loader: async () => ({
          sessionKey: "main",
          additions: 1,
          deletions: 0,
          files: [
            {
              path: "src/" + name,
              oldPath: "archive/previous-observation-register.csv",
              status: "renamed",
              additions: 3,
              deletions: 2,
              patch: "@@ -1 +1 @@\n-old\n+new",
            },
            { path: "src/chat.ts", status: "modified", additions: 1, deletions: 1 },
            { path: "src/map.png", status: "added", additions: 1, deletions: 0 },
          ],
        }),
      }),
    );
    const host = mounted.container.querySelector<HTMLElement>("openclaw-session-diff")!;
    host.style.cssText = "display:flex;position:fixed;top:0;left:0;width:480px;height:600px";
    await waitForSolid(() => expect(host.querySelector(".session-diff__filename")).not.toBeNull());
    await userEvent.click(
      host.querySelector<HTMLButtonElement>('[aria-label="Changed files tree"]')!,
    );
    const leaf = host.querySelector<HTMLButtonElement>(
      '.session-diff__tree-row[title="src/' + name + '"]',
    )!;
    await userEvent.click(leaf);

    await waitForSolid(() =>
      expect(host.querySelector(".session-diff__file-toggle")).toBe(document.activeElement),
    );
    expect(host.querySelector<HTMLElement>(".session-diff__filename")!.offsetWidth).toBeGreaterThan(
      0,
    );
    const selected = host.querySelector<HTMLElement>(".session-diff__filename")!;
    expect(selected.title).toBe(name);
    const stem = selected.querySelector("bdi")!.firstChild!;
    const range = document.createRange();
    range.selectNodeContents(stem);
    expect(new Set(Array.from(range.getClientRects(), (r) => r.top)).size).toBe(1);
    expect(host.querySelector('[title="src/chat.ts"]')?.textContent).toContain("chat.ts");
    expect(host.querySelector('[title="src/map.png"]')?.textContent).toContain("map.png");
    for (const shortName of ["chat.ts", "map.png"]) {
      const ext = host.querySelector<HTMLElement>(
        `.session-diff__filename[title="${shortName}"] .session-diff__extension`,
      )!;
      range.selectNodeContents(ext);
      expect(range.getBoundingClientRect().right).toBeLessThanOrEqual(
        ext.getBoundingClientRect().right + 1,
      );
    }
    const selectedToggle = host.querySelector<HTMLButtonElement>(".session-diff__file-toggle")!;
    const expanded = selectedToggle.getAttribute("aria-expanded");
    await userEvent.keyboard("{Enter}");
    await waitForSolid(() =>
      expect(selectedToggle.getAttribute("aria-expanded")).not.toBe(expanded),
    );
    expect(leaf.querySelector<HTMLElement>(".session-diff__basename")!.offsetWidth).toBeGreaterThan(
      16,
    );
  });

  it.each([false, true])("contains complete split lines with mobile=%s", async (mobile) => {
    const { page, userEvent } = await import("vitest/browser");
    await page.viewport(1200, 800);
    const key = "openclaw.control.sessionDiff.v1";
    const saved = localStorage.getItem(key);
    localStorage.setItem(key, JSON.stringify({ mode: "split", split: true, wrap: false }));
    onTestFinished(() => {
      if (saved === null) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, saved);
      }
      window.getSelection()?.removeAllRanges();
    });
    const oldLines = [
      `const usage = "before ${"--option value ".repeat(40)}OLD-END";`,
      `const token = "${"abcdefghij".repeat(80)}OLD-END";`,
    ];
    const newLines = oldLines.map((line) => line.replace("OLD-END", "NEW-END"));
    const added = "const added = true;";
    const expected = [oldLines[0], newLines[0], oldLines[1], newLines[1], "", added];
    const mounted = mountSolid(() =>
      createComponent(SessionDiffPanel, {
        mobile,
        owner: null,
        execNode: null,
        loadFileText: null,
        openFile: null,
        revealFile: null,
        loader: async () => ({
          sessionKey: "main",
          additions: 3,
          deletions: 2,
          files: [
            {
              path: "long.ts",
              status: "modified",
              additions: 3,
              deletions: 2,
              patch: [
                "@@ -1,4 +1,5 @@",
                ` // ${"unchanged context ".repeat(45)}`,
                ...oldLines.map((line) => `-${line}`),
                ...newLines.map((line) => `+${line}`),
                `+${added}`,
                " // short control",
              ].join("\n"),
            },
          ],
        }),
      }),
    );
    const panel = mounted.container.querySelector<HTMLElement>("openclaw-session-diff")!;
    panel.style.cssText = "display:flex;position:fixed;left:0;top:0;width:1100px;height:500px";
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__file-toggle")).not.toBeNull(),
    );
    const toggle = panel.querySelector<HTMLButtonElement>(".session-diff__file-toggle")!;
    if (toggle.getAttribute("aria-expanded") !== "true") {
      await userEvent.click(toggle);
    }
    await waitForSolid(() => expect(panel.querySelector(".session-diff-split")).not.toBeNull());
    const split = panel.querySelector<HTMLElement>(".session-diff-split")!;
    for (const wrap of [false, true]) {
      if (Boolean(panel.querySelector(".session-diff--wrap")) !== wrap) {
        if (mobile) {
          await userEvent.click(
            panel.querySelector<HTMLButtonElement>('[aria-label="Change view options"]')!,
          );
          await userEvent.click(
            panel.querySelector<HTMLButtonElement>('[data-value="toggle-wrap"]')!,
          );
        } else {
          await userEvent.click(
            panel.querySelector<HTMLButtonElement>('[aria-label="Wrap lines"]')!,
          );
        }
      }
      await waitForSolid(() =>
        expect(Boolean(panel.querySelector(".session-diff--wrap"))).toBe(wrap),
      );
      for (const width of [480, 1100]) {
        panel.style.width = `${width}px`;
        split.scrollLeft = 0;
        if (!mobile) {
          const disclosure = panel.querySelector<HTMLElement>(".session-diff__disclosure")!;
          // ResizeObserver queues Review's height animation in the next layout frame.
          // Deliver the new content size before checking whether that animation finished.
          await new Promise<void>((resolve) => {
            const observer = new ResizeObserver(() => {
              observer.disconnect();
              requestAnimationFrame(() => resolve());
            });
            observer.observe(disclosure.firstElementChild!);
          });
          await expect
            .poll(() => ({
              animations: disclosure.getAnimations().length,
              height: disclosure.style.height,
            }))
            .toEqual({ animations: 0, height: "" });
        }
        const sides = [...split.querySelectorAll<HTMLElement>(".session-diff-split__side")];
        expect(
          sides.map((side) => side.querySelector(".session-diff-split__text")!.textContent),
        ).toEqual(expected);
        const divider = sides[0]!.getBoundingClientRect().right;
        for (const [index, side] of sides.entries()) {
          const bounds = side.getBoundingClientRect();
          expect(index % 2 ? bounds.left : bounds.right).toBeCloseTo(divider, 0);
          const text = side.querySelector<HTMLElement>(".session-diff-split__text")!;
          const range = document.createRange();
          range.selectNodeContents(text);
          for (const rect of range.getClientRects()) {
            expect(rect.left).toBeGreaterThanOrEqual(bounds.left - 1);
            expect(rect.right).toBeLessThanOrEqual(bounds.right + 1);
          }
          window.getSelection()!.removeAllRanges();
          window.getSelection()!.addRange(range);
          expect(window.getSelection()!.toString()).toBe(expected[index]);
        }
        if (wrap) {
          expect(split.scrollWidth).toBe(split.clientWidth);
          expect(sides[0]!.clientHeight).toBeGreaterThan(22);
          const viewport = panel.querySelector<HTMLElement>(
            mobile ? ".session-diff-mobile__scroll" : ".session-diff__files",
          )!;
          viewport.scrollTop = viewport.scrollHeight;
          const tail = split.lastElementChild!.getBoundingClientRect();
          expect(tail.top).toBeGreaterThanOrEqual(viewport.getBoundingClientRect().top);
          expect(tail.bottom).toBeLessThanOrEqual(viewport.getBoundingClientRect().bottom);
          viewport.scrollTop = 0;
        } else {
          expect(split.scrollWidth).toBeGreaterThan(split.clientWidth);
          for (const side of sides) {
            const text = side.querySelector<HTMLElement>(".session-diff-split__text")!;
            if (!text.textContent) {
              continue;
            }
            const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
            let last: Node | null = null;
            while (walker.nextNode()) {
              last = walker.currentNode;
            }
            const range = document.createRange();
            range.setStart(last!, last!.textContent!.length - 1);
            range.setEnd(last!, last!.textContent!.length);
            split.scrollLeft +=
              range.getBoundingClientRect().right - split.getBoundingClientRect().right + 8;
            const end = range.getBoundingClientRect();
            expect(end.left).toBeGreaterThanOrEqual(split.getBoundingClientRect().left - 1);
            expect(end.right).toBeLessThanOrEqual(split.getBoundingClientRect().right + 1);
          }
        }
      }
    }
  });

  it("keeps keyboard focus and activation when file edit eligibility settles", async () => {
    const { page, userEvent } = await import("vitest/browser");
    await page.viewport(1200, 800);
    const pending = Promise.withResolvers<SessionWorkspaceGetResult>();
    const getFile = vi.fn(() => pending.promise);
    const host = createSessionWorkspaceHost({
      hello: gatewayHelloForMethods(["sessions.diff", "sessions.files.get", "sessions.files.set"]),
      sessions: createSessionCapabilityFixture({ getFile }),
    });
    const content = resolveSessionDiffSidebarContent(host);
    if (content?.kind !== "session-diff") {
      throw new Error("Expected Review content");
    }
    const result: SessionWorkspaceGetResult = {
      sessionKey: host.sessionKey,
      root: "/workspace",
      file: {
        kind: "modified",
        path: "report.md",
        name: "report.md",
        missing: false,
        previewKind: "text",
        contentEncoding: "utf8",
        content: "# Report\n",
        hash: "a".repeat(64),
      },
    };
    onTestFinished(() => pending.resolve(result));
    const mounted = mountSolid(() =>
      createComponent(SessionDiffPanel, {
        mobile: false,
        owner: content.owner,
        execNode: null,
        loader: async () => ({
          sessionKey: host.sessionKey,
          branch,
          baseRef: "main",
          additions: 1,
          deletions: 0,
          files: [{ path: "report.md", status: "modified", additions: 1, deletions: 0 }],
        }),
        loadFileText: null,
        openFile: content.openFile ?? null,
        revealFile: null,
        openFileView: vi.fn(),
        canEditFile: content.canEditFile,
      }),
    );
    const panel = mounted.container.querySelector<HTMLElement>("openclaw-session-diff")!;
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__file-menu")).not.toBeNull(),
    );
    await userEvent.click(panel.querySelector<HTMLButtonElement>(".session-diff__file-menu")!);
    await waitForSolid(() => expect(getFile).toHaveBeenCalledOnce());
    const surface = panel.querySelector<HTMLElement>(".session-diff-menu__surface")!;
    const copy = surface.querySelector<HTMLButtonElement>('button[aria-label="Copy path"]')!;
    const toggle = surface.querySelector<HTMLButtonElement>('button[value="toggle-file"]')!;
    await waitForSolid(() => expect(document.activeElement).toBe(copy));
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(toggle);
    pending.resolve(result);
    await waitForSolid(() => expect(surface.querySelector('button[value="edit"]')).not.toBeNull());
    expect.soft(document.activeElement).toBe(toggle);
    await userEvent.keyboard("{Enter}");
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__file")?.getAttribute("data-collapsed")).toBe(
        "false",
      ),
    );
  });

  it("settles Review navigation before focusing and scrolling its destination", async () => {
    const { page, userEvent } = await import("vitest/browser");
    await page.viewport(1200, 800);
    const paths = ["first.txt", "selected.txt", "last.txt"];
    const mounted = mountSolid(() =>
      createComponent(SessionDiffPanel, {
        mobile: false,
        owner: null,
        execNode: null,
        loadFileText: null,
        openFile: null,
        revealFile: null,
        loader: async () => ({
          sessionKey: "main",
          additions: 90,
          deletions: 0,
          files: paths.map((path) => ({
            path,
            status: "added",
            additions: 30,
            deletions: 0,
            patch: `@@ -0,0 +1,30 @@\n${Array.from({ length: 30 }, (_, index) => `+line ${index + 1}`).join("\n")}`,
          })),
        }),
      }),
    );
    const panel = mounted.container.querySelector<HTMLElement>("openclaw-session-diff")!;
    panel.style.cssText = "display:flex;position:fixed;left:0;top:0;width:1100px;height:500px";
    await waitForSolid(() => expect(panel.querySelectorAll(".session-diff__file")).toHaveLength(3));
    const files = [...panel.querySelectorAll<HTMLElement>(".session-diff__file")];
    const selected = files[1]!;
    const toggle = selected.querySelector<HTMLButtonElement>(".session-diff__file-toggle")!;
    const viewport = selected.parentElement!;
    const searchTrigger = panel.querySelector<HTMLButtonElement>(
      'button[aria-label="Search changed files"]',
    )!;
    searchTrigger.focus();
    await userEvent.keyboard("{Enter}");
    const search = panel.querySelector<HTMLInputElement>(
      'input[aria-label="Search changed files"]',
    )!;
    expect(document.activeElement).toBe(search);
    await userEvent.fill(search, "selected");
    expect(panel.querySelectorAll(".session-diff__tree-row")).toHaveLength(1);
    await userEvent.keyboard("{Escape}");
    expect(panel.querySelector('input[aria-label="Search changed files"]')).toBeNull();
    expect(document.activeElement).toBe(searchTrigger);
    expect(panel.querySelectorAll(".session-diff__tree-row")).toHaveLength(3);
    await userEvent.keyboard("{Enter}");
    const reopenedSearch = panel.querySelector<HTMLInputElement>(
      'input[aria-label="Search changed files"]',
    )!;
    expect(document.activeElement).toBe(reopenedSearch);
    expect(reopenedSearch.value).toBe("");

    // Keep content below the selected file so viewport clamping cannot mask its scroll target.
    const lastToggle = files[2]!.querySelector<HTMLButtonElement>(".session-diff__file-toggle")!;
    lastToggle.focus();
    await userEvent.keyboard("{Enter}");
    expect(lastToggle.getAttribute("aria-expanded")).toBe("true");

    const jump = panel.querySelector<HTMLButtonElement>(".session-diff__jump")!;
    jump.focus();
    await userEvent.keyboard("{Enter}");
    const destination = panel.querySelector<HTMLButtonElement>('button[data-value="jump:1"]')!;
    await userEvent.click(destination);
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const body = selected.querySelector<HTMLElement>(".session-diff__file-body")!;
    expect(body.checkVisibility()).toBe(true);
    expect(selected.getBoundingClientRect().top).toBeCloseTo(
      viewport.getBoundingClientRect().top,
      0,
    );

    viewport.scrollTop += 120;
    expect(selected.getBoundingClientRect().top).toBeLessThan(viewport.getBoundingClientRect().top);
    // The sticky header remains reachable while reading farther down this file.
    await userEvent.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(selected.querySelector(".session-diff__file-body")).toBeNull();
    expect(selected.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      viewport.getBoundingClientRect().top,
    );
    expect(document.activeElement).toBe(toggle);
    expect([...panel.querySelectorAll(".session-diff__file")]).toEqual(files);
  });

  it("uses available width before truncating and preserves keyboard access to sync actions", async () => {
    const { page, userEvent } = await import("vitest/browser");
    await page.viewport(1200, 800);
    const mounted = mountSolid(() =>
      createComponent(SessionDiffPanel, {
        owner: null,
        execNode: null,
        loadFileText: null,
        openFile: null,
        revealFile: null,
        loader: async () => ({
          sessionKey: "main",
          root,
          branch,
          baseRef: "main",
          additions: 700,
          deletions: 120,
          files: [
            { path: "added.ts", status: "added", additions: 600, deletions: 0 },
            { path: "removed.ts", status: "deleted", additions: 0, deletions: 20 },
            { path: "changed.ts", status: "modified", additions: 100, deletions: 100 },
          ],
        }),
      }),
    );
    const panel = mounted.container.querySelector<HTMLElement>("openclaw-session-diff")!;
    panel.style.cssText = "display:block;width:1100px;padding:8px";
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__branch-label")?.textContent).toBe(
        `main → ${branch}`,
      ),
    );
    const summary = panel.querySelector<HTMLElement>(".session-diff__summary")!;
    const label = panel.querySelector<HTMLElement>(".session-diff__branch-label")!;
    expect(label.clientWidth).toBe(label.scrollWidth);
    const wideWidth = label.clientWidth;
    expect(panel.querySelector(".session-diff__branch")?.getAttribute("title")).toBe(
      `main → ${branch}\n${root}`,
    );

    const controls = [...summary.querySelectorAll(".chat-diffstat, button")];
    const widths = controls.map((control) => control.getBoundingClientRect().width);
    for (const width of [360, 540, 1100]) {
      panel.style.width = `${width}px`;
      const bounds = summary.getBoundingClientRect();
      expect(summary.scrollWidth).toBe(summary.clientWidth);
      if (width < 1100) {
        expect(label.clientWidth).toBeLessThan(label.scrollWidth);
        expect(label.clientWidth).toBeLessThan(wideWidth);
      } else {
        expect(label.clientWidth).toBe(label.scrollWidth);
      }
      controls.forEach((control, index) => {
        const rect = control.getBoundingClientRect();
        expect(rect.width).toBeCloseTo(widths[index]!, 1);
        expect(rect.right).toBeLessThanOrEqual(bounds.right);
        expect(rect.left).toBeGreaterThanOrEqual(label.getBoundingClientRect().right);
      });
    }

    const sync = panel.querySelector<HTMLButtonElement>(".session-diff__toolbar-button")!;
    const view = panel.querySelector<HTMLButtonElement>(".session-diff__toolbar-icon")!;
    await userEvent.click(sync);
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff-menu__surface")?.matches(":popover-open")).toBe(
        true,
      ),
    );
    const command = panel.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy sync command"]',
    );
    const checkout = panel.querySelector<HTMLButtonElement>('button[aria-label="Checkout path"]');
    const branchCopy = panel.querySelector<HTMLButtonElement>('button[aria-label="Branch name"]');
    expect(command).toBeInstanceOf(HTMLButtonElement);
    expect(checkout).toBeInstanceOf(HTMLButtonElement);
    expect(branchCopy).toBeInstanceOf(HTMLButtonElement);
    await waitForSolid(() => expect(document.activeElement).toBe(command));
    await userEvent.tab();
    expect(document.activeElement).toBe(checkout);
    await userEvent.tab();
    expect(document.activeElement).toBe(branchCopy);

    let returnedToSync = false;
    sync.addEventListener(
      "focus",
      () => {
        returnedToSync = true;
      },
      { once: true },
    );
    await userEvent.tab();
    await waitForSolid(() => expect(panel.querySelector("openclaw-session-diff-menu")).toBeNull());
    expect(returnedToSync).toBe(true);
    // Native Tab continues past the restored Sync trigger.
    expect(document.activeElement).toBe(view);

    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    onTestFinished(() => writeText.mockRestore());
    const fileMenu = panel.querySelector<HTMLButtonElement>(".session-diff__file-menu")!;
    fileMenu.focus();
    await userEvent.keyboard("{Enter}");
    const fileSurface = panel.querySelector<HTMLElement>(".session-diff-menu__surface")!;
    await waitForSolid(() => expect(fileSurface.matches(":popover-open")).toBe(true));
    const copyPath = fileSurface.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy path"]',
    )!;
    await waitForSolid(() => expect(document.activeElement).toBe(copyPath));
    for (const key of ["{Enter}", " "]) {
      const calls = writeText.mock.calls.length;
      await userEvent.keyboard(key);
      await waitForSolid(() => {
        expect(writeText).toHaveBeenCalledTimes(calls + 1);
        expect(writeText).toHaveBeenLastCalledWith("added.ts");
        expect(copyPath.disabled).toBe(false);
      });
      expect(fileSurface.matches(":popover-open")).toBe(true);
      expect(document.activeElement).toBe(copyPath);
    }
  });
  it("keeps a disabled path copy mounted through clipboard fallback focus changes", async () => {
    const { page, userEvent } = await import("vitest/browser");
    await page.viewport(1200, 800);
    let rejectWrite: ((error: Error) => void) | undefined;
    const write = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          rejectWrite = reject;
        }),
    );
    const fallback = vi.spyOn(document, "execCommand").mockReturnValue(true);
    onTestFinished(() => {
      rejectWrite?.(new Error("test finished"));
      write.mockRestore();
      fallback.mockRestore();
    });
    const mounted = mountSolid(() =>
      createComponent(SessionDiffPanel, {
        mobile: false,
        owner: null,
        execNode: null,
        loadFileText: null,
        openFile: null,
        revealFile: null,
        loader: async () => ({
          sessionKey: "main",
          root,
          branch,
          baseRef: "main",
          additions: 1,
          deletions: 0,
          files: [{ path: "added.ts", status: "added", additions: 1, deletions: 0 }],
        }),
      }),
    );
    const panel = mounted.container.querySelector<HTMLElement>("openclaw-session-diff")!;
    panel.style.cssText = "display:block;position:fixed;left:0;top:0;width:1100px;height:600px";
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff__file-menu")).not.toBeNull(),
    );
    const trigger = panel.querySelector<HTMLButtonElement>(".session-diff__file-menu")!;
    await userEvent.click(trigger);
    const surface = panel.querySelector<HTMLElement>(".session-diff-menu__surface")!;
    await waitForSolid(() => expect(surface.matches(":popover-open")).toBe(true));
    const copy = surface.querySelector<HTMLButtonElement>('[data-value="copy-path"]')!;
    await userEvent.click(copy);
    expect(write).toHaveBeenCalledExactlyOnceWith("added.ts");
    expect(copy.disabled).toBe(true);
    rejectWrite?.(new DOMException("Clipboard denied", "NotAllowedError"));
    await waitForSolid(() => expect(copy.getAttribute("aria-label")).toBe("Copied"));
    expect(fallback).toHaveBeenCalledExactlyOnceWith("copy");
    expect(copy.isConnected).toBe(true);
    expect(surface.matches(":popover-open")).toBe(true);
    await userEvent.keyboard("{Escape}");
    await waitForSolid(() => expect(panel.querySelector("openclaw-session-diff-menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps mobile Review menus reachable inside a translated dock and restores the real trigger", async () => {
    const { page, userEvent } = await import("vitest/browser");
    await page.viewport(390, 800);
    const openPage = vi.fn();
    const pending = Promise.withResolvers<SessionsDiffResult>();

    const mounted = mountSolid(() =>
      createComponent(SessionDiffPanel, {
        mobile: true,
        onOpenMobilePage: openPage,
        owner: null,
        execNode: null,
        loadFileText: null,
        openFile: null,
        revealFile: null,
        loader: () => pending.promise,
      }),
    );
    const panel = mounted.container.querySelector<HTMLElement>("openclaw-session-diff")!;
    // The sheet's resting translate establishes a fixed-position containing block.
    panel.style.cssText =
      "display:block;position:fixed;left:0;top:400px;width:390px;height:400px;translate:0 0";
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff-mobile__rail")).not.toBeNull(),
    );
    const view = panel.querySelector<HTMLButtonElement>('[aria-label="Change view options"]')!;
    await userEvent.hover(view);
    await expect.poll(() => view.style.getPropertyValue("anchor-name")).not.toBe("");
    const tooltipAnchor = view.style.getPropertyValue("anchor-name");
    await userEvent.click(view);
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff-menu__surface")?.matches(":popover-open")).toBe(
        true,
      ),
    );
    const surface = panel.querySelector<HTMLElement>(".session-diff-menu__surface")!;
    const menuBounds = surface.getBoundingClientRect();
    expect(menuBounds.top).toBeGreaterThanOrEqual(0);
    expect(menuBounds.left).toBeGreaterThanOrEqual(0);
    expect(menuBounds.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(menuBounds.right).toBeLessThanOrEqual(window.innerWidth);
    const baseRef =
      "release/regional-calibration-and-extended-verification-for-portable-monitoring-stations";
    const headRef =
      "feature/field-survey/regional-calibration/portable-monitoring-stations/verify-observation-receipts-before-autumn-deployment";
    pending.resolve({
      sessionKey: "main",
      root,
      branch: headRef,
      baseRef,
      additions: 1,
      deletions: 0,
      files: [{ path: "added.ts", status: "added", additions: 1, deletions: 0 }],
    });
    await waitForSolid(() => expect(panel.querySelector(".session-diff__file")).not.toBeNull());
    expect(panel.querySelector('[aria-label="Change view options"]')).toBe(view);
    await userEvent.keyboard("{Escape}");
    await waitForSolid(() => expect(panel.querySelector("openclaw-session-diff-menu")).toBeNull());
    expect(document.activeElement).toBe(view);
    expect(view.style.getPropertyValue("anchor-name")).toBe(tooltipAnchor);
    const refs = Array.from(
      panel.querySelectorAll<HTMLElement>(".session-diff-mobile__branch > span > *"),
    );
    expect(refs.map((ref) => ref.textContent)).toEqual([baseRef, headRef]);
    for (const ref of refs) {
      expect(ref.title).toBe(ref.textContent);
      const text = ref.querySelector("bdi")!.firstChild!;
      const range = document.createRange();
      range.selectNodeContents(text);
      expect(new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size).toBe(1);
      range.setStart(text, text.textContent!.lastIndexOf("-") + 1);
      const rect = range.getBoundingClientRect();
      const bounds = ref.getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(bounds.left - 1);
      expect(rect.right).toBeLessThanOrEqual(bounds.right + 1);
    }
    await userEvent.click(view);
    await waitForSolid(() =>
      expect(panel.querySelector(".session-diff-menu__surface")?.matches(":popover-open")).toBe(
        true,
      ),
    );
    await userEvent.click(panel.querySelector<HTMLButtonElement>('[data-value="sync"]')!);
    await waitForSolid(() => expect(openPage).toHaveBeenCalledTimes(1));
    expect(panel.querySelector("openclaw-session-diff-menu")).toBeNull();
    expect(view.style.getPropertyValue("anchor-name")).toBe(tooltipAnchor);
  });
});
