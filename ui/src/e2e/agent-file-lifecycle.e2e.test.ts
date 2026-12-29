import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  takeControlUiScreenshotFrame,
  waitForControlUiProofSurface,
} from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, reconnectMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { selectAgentFileWorkspace } from "./agent-file-lifecycle.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI agent file lifecycle",
  browserLaunchOptions: { headless: true },
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not available at ${executablePath}`,
});

function fileList(agentId: string) {
  const workspace = `/tmp/openclaw-e2e/workspace-${agentId}`;
  return {
    agentId,
    workspace,
    files: [{ name: "AGENTS.md", path: `${workspace}/AGENTS.md`, missing: false }],
  };
}

function fileGet(agentId: string, content: string) {
  return {
    ...fileList(agentId),
    file: { ...fileList(agentId).files[0], content },
  };
}

function requestAgentId(request: { params?: unknown }) {
  return (request.params as { agentId?: unknown } | undefined)?.agentId;
}

const fileListResponses = {
  cases: [
    { match: { agentId: "main" }, response: fileList("main") },
    { match: { agentId: "writer" }, response: fileList("writer") },
    { response: fileList("main") },
  ],
};

function fileGetResponses(mainContent: string) {
  return {
    cases: [
      ...Object.entries({ main: mainContent, writer: "# Writer instructions\n" }).map(
        ([agentId, content]) => ({
          match: { agentId, name: "AGENTS.md" },
          response: fileGet(agentId, content),
        }),
      ),
      { response: fileGet("main", mainContent) },
    ],
  };
}

type FileOptions = Pick<
  NonNullable<Parameters<typeof installMockGateway>[1]>,
  "deferredMethods" | "methodResponses" | "operatorScopes"
> & { writer?: boolean };

function withFilePage(
  content: string,
  run: (fixture: Awaited<ReturnType<typeof prepareFilePage>>) => Promise<void>,
  options: FileOptions = {},
) {
  return suite.withPage(
    {
      locale: "en-US",
      serviceWorkers: "block",
      viewport: { height: 900, width: 1440 },
    },
    async ({ page }) => run(await prepareFilePage(page, content, options)),
  );
}

async function prepareFilePage(page: Page, content: string, options: FileOptions) {
  const gateway = await installMockGateway(page, {
    featureMethods: [
      "agents.files.get",
      "agents.files.list",
      "agents.files.set",
      "agents.list",
      ...Object.keys(options.methodResponses ?? {}).filter((method) =>
        method.startsWith("templates.scripts."),
      ),
    ],
    operatorScopes: options.operatorScopes ?? ["operator.admin", "operator.read", "operator.write"],
    deferredMethods: options.deferredMethods,
    methodResponses: {
      "agents.list": {
        defaultId: "main",
        mainKey: "main",
        scope: "per-sender",
        agents: [
          { id: "main", name: "Main" },
          ...(options.writer ? [{ id: "writer", name: "Writer" }] : []),
        ],
      },
      "agents.files.get": fileGetResponses(content),
      "agents.files.list": fileListResponses,
      "templates.scripts.list": { paths: [] },
      ...options.methodResponses,
    },
  });
  await page.goto(`${suite.server.baseUrl}settings/agents/main/files`);
  const actions = page.locator(".agent-file-actions");
  return {
    page,
    gateway,
    editor: page.locator(".agent-file-textarea"),
    reset: actions.getByRole("button", { name: "Reset" }),
    save: actions.getByRole("button", { name: "Save" }),
    preview: actions.getByRole("button", { name: "Preview", exact: true }),
    refresh: page
      .locator(".settings-section")
      .filter({ has: page.getByRole("heading", { name: "Core files" }) })
      .getByRole("button", { name: "Refresh", exact: true }),
    waitForRequests: (method: string, count: number) =>
      expect.poll(async () => (await gateway.getRequests(method)).length).toBe(count),
    respondWith: (value: string) =>
      gateway.setMethodResponse("agents.files.get", fileGetResponses(value)),
    confirmSave: (value: string) =>
      gateway.setMethodResponse("agents.files.set", { ok: true, ...fileGet("main", value) }),
  };
}

suite.define(() => {
  it("refreshes an empty script list when the agent setup finishes", async () => {
    await withFilePage(
      "# Research brief",
      async ({ page, gateway, waitForRequests }) => {
        await waitForRequests("templates.scripts.list", 1);
        await gateway.setMethodResponse("templates.scripts.list", { paths: ["scripts/brief.py"] });
        await page.locator(".agents-refresh-btn").click();
        await page.getByRole("button", { name: "Review script", exact: true }).waitFor();
      },
      { methodResponses: { "templates.scripts.list": { paths: [] } } },
    );
  });

  it("shows a missing script list method and retries independently of Core Files", async () => {
    await withFilePage(
      "# Research brief",
      async ({ page, gateway, editor, waitForRequests }) => {
        await expect.poll(() => editor.inputValue()).toBe("# Research brief");
        await waitForRequests("templates.scripts.list", 1);
        await waitForControlUiProofSurface(page.locator(".agents-main"), [editor]);
        const editorTop = () =>
          editor.evaluate(
            (field) =>
              field.getBoundingClientRect().top -
              field.closest(".agents-main")!.getBoundingClientRect().top,
          );
        const initialTop = await editorTop();
        await gateway.rejectDeferred("templates.scripts.list", {
          code: "INVALID_REQUEST",
          message: "unknown method: templates.scripts.list",
        });
        const alert = page
          .getByRole("alert")
          .filter({ hasText: "Couldn’t load optional scripts." });
        await alert.waitFor();
        expect.soft(await editorTop()).toBe(initialTop);
        const retry = alert.getByRole("button", { name: "Retry loading optional scripts" });
        expect(await retry.count()).toBe(1);
        const after = await gateway.deferNext("templates.scripts.list");
        await retry.click();
        await gateway.waitForRequest("templates.scripts.list", { after });
        await gateway.resolveDeferred("templates.scripts.list", { paths: ["scripts/brief.py"] });
        await page.getByRole("button", { name: "Review script", exact: true }).waitFor();
        expect(await editorTop()).toBe(initialTop);
        expect(await gateway.getRequests("agents.files.list")).toHaveLength(1);
      },
      { deferredMethods: ["templates.scripts.list"] },
    );
  });

  it("retries script reviews after conflicts and temporary failures", async () => {
    await withFilePage(
      "# Research brief",
      async ({ page, gateway }) => {
        const review = page.getByRole("button", { name: "Review script", exact: true });
        await review.click();
        await page.getByText(/A file or folder already has this name/).waitFor();
        await gateway.setMethodResponse("templates.scripts.review", {
          conflict: true,
          blockingPath: "scripts",
        });
        await review.click();
        await page.getByText(/needs a folder at “scripts”/).waitFor();
        await gateway.setMethodResponse("templates.scripts.review", {
          __mockError: { code: "UNAVAILABLE", message: "Try again." },
        });
        await review.click();
        const alert = page.getByRole("alert").filter({ hasText: "Couldn’t open this script" });
        await alert.waitFor();
        expect(await alert.textContent()).toContain("Review script");
        await gateway.setMethodResponse("templates.scripts.review", {
          content: "print(1)",
          enabled: false,
          reviewToken: "sha256:" + "a".repeat(64),
        });
        await review.click();
        await page.getByRole("button", { name: "Turn on script" }).waitFor();
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
        await gateway.setMethodResponse("templates.scripts.review", { unavailable: true });
        await review.click();
        await page.getByText("This script can’t be displayed, so it stays off.").waitFor();
        expect(await review.count()).toBe(0);
      },
      {
        methodResponses: {
          "templates.scripts.list": { paths: ["scripts/brief.py"] },
          "templates.scripts.review": { conflict: true },
        },
      },
    );
  });

  it("keeps long paths and editor actions inside the phone card beside Add file", async () => {
    const workspace = "/worktrees/" + "0123456789abcdef".repeat(4) + "/review";
    const content = "# Example file";
    const file = { name: "AGENTS.md", path: workspace + "/AGENTS.md", missing: false };
    const files = [
      file,
      ...["SOUL.md", "USER.md", "BOOTSTRAP.md"].map((name) => ({
        name,
        path: `${workspace}/${name}`,
        missing: false,
      })),
      { name: "MEMORY.md", path: workspace + "/MEMORY.md", missing: true, expectedAbsent: true },
    ];
    await withFilePage(
      content,
      async ({ page, editor, save }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await expect.poll(() => editor.inputValue()).toBe(content);
        for (const [selector, expected] of [
          [".agent-files-workspace", workspace],
          [".agent-file-sub", file.path],
        ] as const) {
          const label = page.locator(selector);
          expect(await label.textContent()).toBe(expected);
          expect(
            await label.evaluate((element) => {
              const bounds = element.closest(".settings-section")!.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(element);
              return Array.from(range.getClientRects()).every(
                (rect) => rect.left >= bounds.left && rect.right <= bounds.right,
              );
            }),
          ).toBe(true);
        }
        expect(
          await editor.evaluate((element) => {
            const card = element.closest(".settings-group")!.getBoundingClientRect();
            const bounds = element.getBoundingClientRect();
            return bounds.left >= card.left && bounds.right <= card.right;
          }),
        ).toBe(true);
        const editorBounds = (await editor.boundingBox())!;
        const saveBounds = (await save.boundingBox())!;
        expect(
          Math.abs(saveBounds.x + saveBounds.width - editorBounds.x - editorBounds.width),
        ).toBeLessThanOrEqual(1);
      },
      {
        methodResponses: {
          "agents.files.list": { agentId: "main", workspace, files },
          "agents.files.get": { agentId: "main", workspace, file: { ...file, content } },
        },
      },
    );
  });

  it("keeps keyboard retries on the same file action after a refusal", async () => {
    const name = "BOOTSTRAP.md";
    const original = "Violet baseline";
    const draft = "Violet draft";
    const canonical = "Violet canonical revision";
    const originalHash = "a".repeat(64);
    const { workspace, files } = fileList("main");
    const file = { name, path: `${workspace}/${name}`, missing: false };
    const match = { agentId: "main", name };
    await withFilePage(
      original,
      async ({ page, gateway, editor }) => {
        const save = page.locator(".agent-file-header .primary");
        const reload = page.getByRole("button", { name: "Reload", exact: true });
        const overwrite = page.getByRole("button", { name: "Overwrite", exact: true });
        const alert = page.locator("openclaw-agents-page").getByRole("alert");
        const focused = (control: typeof save) =>
          control.evaluate((element) => element === document.activeElement);
        const traverseBack = async (control: typeof save) => {
          for (let i = 0; i < 12 && !(await focused(control)); i++) {
            await page.keyboard.press("Shift+Tab");
          }
          expect(await focused(control)).toBe(true);
        };
        const write = async (expectedHash: string) => {
          const after = await gateway.deferNext("agents.files.set", match);
          await page.keyboard.press("Enter");
          expect(
            (await gateway.waitForRequest("agents.files.set", { after, match })).params,
          ).toEqual({
            ...match,
            content: draft,
            expectedWorkspace: workspace,
            expectedHash,
          });
          await expect.poll(() => save.textContent()).toBe("Saving…");
          expect(await focused(save)).toBe(true);
        };
        const conflict = {
          message: "Synthetic stale file",
          code: "INVALID_REQUEST",
          details: { type: "agent_file_conflict", name },
        };
        await page.getByRole("tab", { name: "BOOTSTRAP", exact: true }).click();
        await expect.poll(() => editor.inputValue()).toBe(original);
        await editor.click();
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.insertText(draft);
        await page.keyboard.press("Shift+Tab");
        expect(await focused(save)).toBe(true);
        await write(originalHash);
        await page.keyboard.press("Enter");
        await save.click({ force: true });
        expect(await gateway.getRequests("agents.files.set")).toHaveLength(1);
        await gateway.rejectDeferred("agents.files.set", {
          message: "Synthetic write refused",
          code: "UNAVAILABLE",
        });
        await expect.poll(() => alert.textContent()).toContain("Synthetic write refused");
        expect(await editor.inputValue()).toBe(draft);
        await write(originalHash);
        await gateway.rejectDeferred("agents.files.set", conflict);
        await expect.poll(() => alert.textContent()).toContain(conflict.message);
        await traverseBack(reload);
        for (const accepted of [false, true]) {
          const after = await gateway.deferNext("agents.files.get", match);
          await page.keyboard.press("Enter");
          expect(
            (await gateway.waitForRequest("agents.files.get", { after, match })).params,
          ).toEqual(match);
          expect(await reload.evaluate((element) => element === document.activeElement)).toBe(true);
          if (accepted) {
            await gateway.resolveDeferred("agents.files.get", {
              agentId: "main",
              workspace,
              file: { ...file, content: canonical, hash: "b".repeat(64) },
            });
          } else {
            await gateway.rejectDeferred("agents.files.get", {
              code: "UNAVAILABLE",
              message: "Synthetic reload refused",
            });
            await expect.poll(() => alert.textContent()).toContain("Synthetic reload refused");
            expect(await editor.inputValue()).toBe(draft);
            expect(await reload.evaluate((element) => element === document.activeElement)).toBe(
              true,
            );
          }
        }
        await expect.poll(() => editor.inputValue()).toBe(canonical);
        await expect
          .poll(() => editor.evaluate((element) => element === document.activeElement))
          .toBe(true);
        expect(await reload.count()).toBe(0);

        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.insertText(draft);
        await page.keyboard.press("Shift+Tab");
        await write("b".repeat(64));
        await gateway.rejectDeferred("agents.files.set", conflict);
        await traverseBack(overwrite);
        const readAfter = await gateway.deferNext("agents.files.get", match);
        const writeAfter = await gateway.deferNext("agents.files.set", match);
        await page.keyboard.press("Enter");
        expect(
          (await gateway.waitForRequest("agents.files.get", { after: readAfter, match })).params,
        ).toEqual(match);
        expect(await gateway.getRequests("agents.files.set")).toHaveLength(writeAfter);
        const newHash = "c".repeat(64);
        await gateway.resolveDeferred("agents.files.get", {
          agentId: "main",
          workspace,
          file: { ...file, content: canonical, hash: newHash },
        });
        expect(
          (await gateway.waitForRequest("agents.files.set", { after: writeAfter, match })).params,
        ).toEqual({
          ...match,
          content: draft,
          expectedWorkspace: workspace,
          expectedHash: newHash,
        });
        await expect.poll(() => save.textContent()).toBe("Saving…");
        expect(await focused(save)).toBe(true);
        await page.keyboard.press("Enter");
        expect(await gateway.getRequests("agents.files.set")).toHaveLength(writeAfter + 1);
        await gateway.rejectDeferred("agents.files.set", {
          code: "UNAVAILABLE",
          message: "Synthetic overwrite refused",
        });
        await expect.poll(() => alert.textContent()).toContain("Synthetic overwrite refused");
        expect(await focused(save)).toBe(true);
        expect(await editor.inputValue()).toBe(draft);
        await write(newHash);
        await gateway.resolveDeferred("agents.files.set", {
          agentId: "main",
          workspace,
          file: { ...file, content: draft, hash: "d".repeat(64) },
        });
        await expect
          .poll(() => save.evaluate((element) => element.matches(":disabled")))
          .toBe(true);
        await page.keyboard.press("Tab");
        expect(await focused(editor)).toBe(true);
      },
      {
        methodResponses: {
          "agents.files.list": { agentId: "main", workspace, files: [...files, file] },
          "agents.files.get": {
            cases: [
              {
                match,
                response: {
                  agentId: "main",
                  workspace,
                  file: { ...file, content: original, hash: originalHash },
                },
              },
              { response: fileGet("main", original) },
            ],
          },
        },
      },
    );
  });

  it("keeps the pending file draft across agent navigation and reconnect", async () => {
    const original = "Original instructions";
    const draft = "Unsaved instructions";
    await withFilePage(
      original,
      async ({ page, gateway, editor, save }) => {
        await expect.poll(() => editor.inputValue()).toBe(original);
        await editor.fill(draft);
        const match = { agentId: "main", name: "AGENTS.md" };
        const after = await gateway.deferNext("agents.files.set", match);
        await save.click();
        const pending = page.getByRole("button", { name: /^Saving/ });
        await expect.poll(() => pending.getAttribute("aria-disabled")).toBe("true");
        expect(
          (await gateway.waitForRequest("agents.files.set", { after, match })).params,
        ).toMatchObject({ ...match, content: draft });

        await selectAgentFileWorkspace(page, "Writer");
        expect(new URL(page.url()).pathname).toMatch(/\/agents\/writer\/files$/);
        await expect.poll(() => editor.inputValue()).toBe("# Writer instructions\n");
        await selectAgentFileWorkspace(page, "Main");
        await expect.poll(() => editor.inputValue()).toBe(draft);

        await reconnectMockGateway(page, gateway);
        await expect.poll(() => editor.inputValue()).toBe(draft);
        await expect.poll(() => save.isEnabled()).toBe(true);
        expect(await gateway.getRequests("agents.files.set")).toHaveLength(after + 1);
      },
      { writer: true },
    );
  });

  it("does not ask users to load agent files while the inventory read is already running", async () => {
    await withFilePage(
      "# Synthetic agent instructions",
      async ({ page, gateway, editor }) => {
        await gateway.waitForRequest("agents.files.list");
        await page.getByRole("heading", { name: "Core files", exact: true }).waitFor();
        const manualHints = await page
          .getByText("Load the agent workspace files to edit core instructions.", { exact: true })
          .count();
        await gateway.resolveDeferred("agents.files.list", fileList("main"));
        await expect.poll(() => editor.inputValue()).toBe("# Synthetic agent instructions");
        expect(manualHints).toBe(0);
      },
      { deferredMethods: ["agents.files.list"] },
    );
  });

  it("keeps script review open through Core Files recovery and agent refresh", async () => {
    await withFilePage(
      "",
      async ({ page, gateway, editor, refresh }) => {
        await gateway.waitForRequest("agents.files.list");
        await page.getByRole("heading", { name: "Core files", exact: true }).waitFor();
        await gateway.rejectDeferred("agents.files.list", {
          message: "Workspace inventory unavailable",
        });
        const error = page.locator(".agents-main").getByRole("alert");
        await expect.poll(() => error.textContent()).toContain("Workspace inventory unavailable");
        expect(await refresh.isEnabled()).toBe(true);
        expect(await editor.count()).toBe(0);
        const review = page.getByRole("button", { name: "Review script", exact: true });
        await expect.poll(() => review.count()).toBe(1);
        await review.click();
        const enable = page.getByRole("button", { name: "Turn on script" });
        await enable.waitFor();
        const after = await gateway.deferNext("agents.files.list");
        await refresh.click();
        await gateway.waitForRequest("agents.files.list", { after });
        await gateway.resolveDeferred("agents.files.list", { ...fileList("main"), files: [] });
        await page.getByText("No files yet.", { exact: true }).waitFor();
        expect(await enable.count()).toBe(1);
        expect(await gateway.getRequests("templates.scripts.list")).toHaveLength(1);
        expect(await error.count()).toBe(0);
        expect(await editor.count()).toBe(0);
        expect(await refresh.isEnabled()).toBe(true);
        await gateway.setMethodResponse("templates.scripts.list", {
          paths: ["scripts/brief.py", "scripts/summary.py"],
        });
        await page.locator(".agents-refresh-btn").click();
        await page.getByText("scripts/summary.py", { exact: true }).waitFor();
        expect(await enable.count()).toBe(1);
      },
      {
        deferredMethods: ["agents.files.list"],
        methodResponses: {
          "templates.scripts.list": { paths: ["scripts/brief.py"] },
          "templates.scripts.review": {
            content: "print(1)",
            enabled: false,
            reviewToken: "sha256:" + "a".repeat(64),
          },
        },
      },
    );
  });

  it.each([false, true])(
    "announces a failed file save (conflict: %s) without losing the draft",
    async (conflict) => {
      const draft = "# Garden helper\n\nKeep these synthetic instructions.";
      const message = conflict
        ? "Synthetic workspace changed; Reload or Overwrite to recover."
        : "Synthetic write rejected; retry Save.";
      await withFilePage(
        "Original synthetic instructions",
        async ({ page, gateway, editor, save, confirmSave }) => {
          await expect.poll(() => editor.inputValue()).toBe("Original synthetic instructions");
          expect(await page.locator(".agents-main").getByRole("alert").count()).toBe(0);
          await editor.fill(draft);
          await gateway.deferNext("agents.files.set", { agentId: "main", name: "AGENTS.md" });
          await save.click();
          await gateway.waitForRequest("agents.files.set");
          await editor.fill(draft + "\nA newer edit.");
          await gateway.resolveDeferred("agents.files.set", {
            __mockError: {
              code: conflict ? "INVALID_REQUEST" : "UNAVAILABLE",
              message,
              ...(conflict ? { details: { type: "agent_file_conflict", name: "AGENTS.md" } } : {}),
            },
          });
          await page.getByText(message, { exact: true }).waitFor();
          expect(await editor.inputValue()).toBe(draft + "\nA newer edit.");
          expect(await editor.isEnabled()).toBe(true);
          const frame = await takeControlUiScreenshotFrame(
            page,
            page.locator(".agents-main"),
            [editor, page.getByText(message, { exact: true })],
            { animations: "disabled" },
          );
          writeFileSync(
            path.join(suite.artifactDir, conflict ? "save-conflict.png" : "save-failure.png"),
            frame.png,
          );
          writeFileSync(
            path.join(
              suite.artifactDir,
              conflict ? "save-conflict.aria.txt" : "save-failure.aria.txt",
            ),
            await page.locator(".agents-main").ariaSnapshot(),
          );
          const alert = page.locator(".agents-main").getByRole("alert");
          await expect.poll(() => alert.count()).toBe(1);
          expect(await alert.textContent()).toContain(message);
          if (conflict) {
            expect(
              await alert.getByRole("button", { name: "Reload", exact: true }).isEnabled(),
            ).toBe(true);
            expect(
              await alert.getByRole("button", { name: "Overwrite", exact: true }).isEnabled(),
            ).toBe(true);
          }
          await confirmSave(draft + "\nA newer edit.");
          await save.click();
          await expect.poll(() => save.isDisabled()).toBe(true);
          expect(await alert.count()).toBe(0);
          expect(await editor.inputValue()).toBe(draft + "\nA newer edit.");
        },
      );
    },
  );
  it("does not show another file's read error when returning to a loaded file", async () => {
    const content = "# Garden helper\n\nWater the seedlings before noon.";
    const error = "Could not read SOUL.md from the workspace.";
    const main = fileList("main");
    await withFilePage(
      content,
      async ({ page, gateway, editor }) => {
        const agents = page.getByRole("tab", { name: "AGENTS", exact: true });
        const soul = page.getByRole("tab", { name: "SOUL", exact: true });
        const alert = page.locator(".agents-main").getByRole("alert");
        await expect.poll(() => editor.inputValue()).toBe(content);
        expect(await alert.count()).toBe(0);

        await soul.click();
        await alert.filter({ hasText: error }).waitFor();
        expect(await soul.getAttribute("aria-selected")).toBe("true");
        expect(await editor.isDisabled()).toBe(true);

        await agents.click();
        await expect.poll(() => editor.inputValue()).toBe(content);
        expect(await agents.getAttribute("aria-selected")).toBe("true");
        expect(await agents.evaluate((tab) => tab === document.activeElement)).toBe(true);
        expect(
          (await gateway.getRequests("agents.files.get")).map((request) => request.params),
        ).toEqual([
          { agentId: "main", name: "AGENTS.md" },
          { agentId: "main", name: "SOUL.md" },
        ]);
        expect(await gateway.getRequests("agents.files.set")).toEqual([]);
        expect(await alert.allTextContents()).toEqual([]);
      },
      {
        operatorScopes: ["operator.read"],
        methodResponses: {
          "agents.files.list": {
            ...main,
            files: [
              ...main.files,
              { name: "SOUL.md", path: main.workspace + "/SOUL.md", missing: false },
            ],
          },
          "agents.files.get": {
            cases: [
              {
                match: { agentId: "main", name: "SOUL.md" },
                response: { __mockError: { code: "INTERNAL_ERROR", message: error } },
              },
              ...fileGetResponses(content).cases,
            ],
          },
        },
      },
    );
  });

  it("keeps preview tooltip aligned with its expand state", async () => {
    const content = "# Preview tooltip fixture\n\nSynthetic preview instructions.\n";
    await withFilePage(content, async ({ page, gateway, editor, preview }) => {
      await expect.poll(() => editor.inputValue()).toBe(content);
      const modal = page.locator("openclaw-modal-dialog:has(.md-preview-expand-btn)");
      const dialog = modal.locator("dialog");
      const panel = modal.locator(".md-preview-dialog__panel");
      const reader = modal.locator(".md-preview-dialog__reader");
      const expand = modal.locator(".md-preview-expand-btn");
      const tooltipHost = modal.locator("openclaw-tooltip:has(.md-preview-expand-btn)");
      await tooltipHost.evaluate((element) => element.setAttribute("delay", "0"));
      const tooltip = tooltipHost.locator(".tooltip-surface[popover]");
      const hint = tooltip.locator(".tooltip-content");
      const settlePreview = async () => {
        await waitForControlUiProofSurface(dialog, [reader]);
        await waitForControlUiProofSurface(panel, [reader]);
      };
      const assertHint = async (label: string) => {
        await reader.hover();
        await expand.hover();
        await waitForControlUiProofSurface(tooltip, [hint, expand]);
        expect(
          await expand.evaluate((anchor) => {
            const host = anchor.closest<HTMLElement & { anchor?: Element }>("openclaw-tooltip");
            const tooltipAnchor =
              host?.anchor ??
              host?.shadowRoot
                ?.querySelector<HTMLSlotElement>("slot:not([name])")
                ?.assignedElements({ flatten: true })[0];
            return tooltipAnchor === anchor;
          }),
        ).toBe(true);
        expect((await hint.textContent())?.trim()).toBe(label);
        expect(await expand.getAttribute("aria-label")).toBe(label);
        expect(await hint.isVisible()).toBe(true);
      };
      const toggle = async () => {
        await expand.click();
        await hint.waitFor({ state: "hidden" });
        await settlePreview();
      };
      const assertExpanded = async (expanded: boolean) => {
        expect(await expand.getAttribute("aria-pressed")).toBe(String(expanded));
        expect(await panel.evaluate((element) => element.classList.contains("fullscreen"))).toBe(
          expanded,
        );
      };
      await preview.click();
      await settlePreview();
      const normalBox = await dialog.boundingBox();
      expect(normalBox).not.toBeNull();
      await assertExpanded(false);
      await assertHint("Expand preview");
      for (const action of ["collapse", "Close preview", "Edit file", "Escape"]) {
        await toggle();
        await assertExpanded(true);
        const expandedBox = await dialog.boundingBox();
        expect(Boolean(normalBox && expandedBox && expandedBox.width > normalBox.width)).toBe(true);
        await assertHint("Collapse preview");
        if (action === "collapse") {
          await toggle();
        } else {
          if (action === "Escape") {
            await page.keyboard.press("Escape");
            await hint.waitFor({ state: "hidden" });
            expect(await dialog.isVisible()).toBe(true);
            await page.keyboard.press("Escape");
          } else {
            await modal.getByRole("button", { name: action, exact: true }).click();
          }
          await dialog.waitFor({ state: "hidden" });
          expect(await editor.inputValue()).toBe(content);
          await preview.click();
          await settlePreview();
        }
        await assertExpanded(false);
        const resetBox = await dialog.boundingBox();
        expect(Boolean(resetBox && expandedBox && resetBox.width < expandedBox.width)).toBe(true);
        await assertHint("Expand preview");
      }
      await modal.getByRole("button", { name: "Close preview", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      expect(await editor.inputValue()).toBe(content);
      expect((await page.locator(".agent-file-sub").textContent())?.trim()).toBe(
        "/tmp/openclaw-e2e/workspace-main/AGENTS.md",
      );
      expect(
        (await gateway.getRequests()).filter((request) =>
          ["agents.files.set", "config.set", "config.patch", "config.apply"].includes(
            request.method,
          ),
        ),
      ).toEqual([]);
    });
  });

  it("protects initial file reads, retries errors, and rejects stale cross-agent reads", async () => {
    await withFilePage(
      "# Main instructions\n",
      async (fixture) => {
        const { page, gateway, editor, save, preview, refresh } = fixture;
        const { waitForRequests, respondWith, confirmSave } = fixture;
        const initialRead = await gateway.waitForRequest("agents.files.get");
        expect(initialRead.params).toMatchObject({ agentId: "main", name: "AGENTS.md" });
        await editor.waitFor({ state: "visible" });
        expect(
          await Promise.all([editor.isDisabled(), preview.isDisabled(), save.isDisabled()]),
        ).toEqual([true, true, true]);

        await gateway.resolveDeferred("agents.files.get", {
          __mockError: { code: "INTERNAL_ERROR", message: "workspace read failed; retry Refresh" },
        });
        await page.getByText("workspace read failed; retry Refresh", { exact: true }).waitFor();
        expect(await Promise.all([editor.isDisabled(), preview.isDisabled()])).toEqual([
          true,
          true,
        ]);
        expect(await gateway.getRequests("agents.files.set")).toHaveLength(0);
        await refresh.click();
        await expect.poll(() => editor.inputValue()).toBe("# Main instructions\n");
        expect(await Promise.all([editor.isEnabled(), preview.isEnabled()])).toEqual([true, true]);

        await editor.fill("Updated main instructions");
        await save.click();
        await waitForRequests("agents.files.set", 1);
        await expect
          .poll(() => page.getByText(/workspace write failed; retry Save/).isVisible())
          .toBe(true);
        expect(await gateway.getRequests("agents.files.list")).toHaveLength(2);

        await confirmSave("Updated main instructions");
        await save.click();
        await waitForRequests("agents.files.set", 2);
        await expect
          .poll(() => page.getByText(/workspace write failed; retry Save/).count())
          .toBe(0);
        await expect.poll(() => save.isDisabled()).toBe(true);

        await respondWith("Updated main instructions");
        await gateway.deferNext("agents.files.get", { agentId: "writer", name: "AGENTS.md" });
        await selectAgentFileWorkspace(page, "Writer");
        await gateway.waitForRequest("agents.files.get", { match: { agentId: "writer" } });
        await selectAgentFileWorkspace(page, "Main");
        await expect.poll(() => editor.inputValue()).toBe("Updated main instructions");
        await gateway.resolveDeferred("agents.files.get", fileGet("writer", "stale writer"));
        await expect.poll(() => editor.inputValue()).toBe("Updated main instructions");

        await selectAgentFileWorkspace(page, "Writer");
        await expect.poll(() => editor.inputValue()).toBe("# Writer instructions\n");
        const writes = await gateway.getRequests("agents.files.set");
        expect(writes.every((request) => requestAgentId(request) === "main")).toBe(true);
      },
      {
        writer: true,
        deferredMethods: ["agents.files.get"],
        methodResponses: {
          "agents.files.set": {
            __mockError: {
              code: "INTERNAL_ERROR",
              message: "workspace write failed; retry Save",
              retryable: true,
            },
          },
        },
      },
    );
  });

  it("requires explicit recovery before saving a draft to a replacement workspace", async () => {
    const draft = "Draft from workspace A";
    await withFilePage(
      "Shared starter instructions",
      async ({ page, gateway, editor, refresh, save }) => {
        await expect.poll(() => editor.inputValue()).toBe("Shared starter instructions");
        await editor.fill(draft);
        const replacement = {
          ...fileGet("main", "Shared starter instructions"),
          workspace: "/tmp/openclaw-e2e/workspace-b",
          file: {
            ...fileGet("main", "Shared starter instructions").file,
            path: "/tmp/openclaw-e2e/workspace-b/AGENTS.md",
          },
        };
        await gateway.setMethodResponse("agents.files.list", {
          ...replacement,
          files: [replacement.file],
        });
        await gateway.setMethodResponse("agents.files.get", replacement);
        await gateway.setMethodResponse("agents.files.set", {
          cases: [
            {
              match: { expectedWorkspace: fileList("main").workspace },
              response: {
                __mockError: {
                  code: "INVALID_REQUEST",
                  message:
                    'Agent workspace changed since "AGENTS.md" was read. Reload to use the current workspace file, or Overwrite to save this draft there.',
                  details: { type: "agent_file_conflict", name: "AGENTS.md" },
                },
              },
            },
            {
              response: { ok: true, ...replacement, file: { ...replacement.file, content: draft } },
            },
          ],
        });
        await refresh.click();
        await page.locator(".agent-file-sub").filter({ hasText: "workspace-b" }).waitFor();
        await expect.poll(() => refresh.isEnabled()).toBe(true);
        await save.click();
        const conflict = page.locator(".callout.danger");
        await expect
          .poll(async () => (await conflict.count()) > 0 || (await save.isDisabled()))
          .toBe(true);
        const frame = await takeControlUiScreenshotFrame(page, editor, [editor], {
          animations: "disabled",
        });
        writeFileSync(path.join(suite.artifactDir, "workspace-change.png"), frame.png);
        await conflict.filter({ hasText: "workspace changed" }).waitFor();
        expect(await editor.inputValue()).toBe(draft);
        await conflict.getByRole("button", { name: "Overwrite", exact: true }).click();
        await expect.poll(() => save.isDisabled()).toBe(true);
        expect(await conflict.count()).toBe(0);
        const writes = await gateway.getRequests("agents.files.set");
        expect(writes.map((request) => request.params)).toMatchObject([
          { expectedWorkspace: fileList("main").workspace, content: draft },
          { expectedWorkspace: replacement.workspace, content: draft },
        ]);
      },
    );
  });

  it("blocks draft actions during a refresh and recovers after a failed inventory read", async () => {
    const draft = "Unsaved example instructions";
    const listError = "Synthetic inventory refresh refused";
    const writeError = "Synthetic save refused";
    await withFilePage("Original example instructions", async (fixture) => {
      const { page, gateway, editor, refresh, reset, save, waitForRequests } = fixture;
      const alert = page.locator(".agents-main").getByRole("alert");
      await expect.poll(() => editor.inputValue()).toBe("Original example instructions");
      await editor.fill(draft);
      await expect.poll(() => save.isEnabled()).toBe(true);
      await expect.poll(() => reset.isEnabled()).toBe(true);

      await gateway.deferNext("agents.files.list", { agentId: "main" });
      await refresh.click();
      await waitForRequests("agents.files.list", 2);
      await expect.poll(() => save.isDisabled()).toBe(true);
      expect(await reset.isDisabled()).toBe(true);
      expect(await gateway.getRequests("agents.files.set")).toHaveLength(0);

      await gateway.rejectDeferred("agents.files.list", {
        code: "UNAVAILABLE",
        message: listError,
      });
      await expect.poll(() => alert.textContent()).toContain(listError);
      await expect.poll(() => save.isEnabled()).toBe(true);
      await expect.poll(() => reset.isEnabled()).toBe(true);
      expect(await editor.inputValue()).toBe(draft);

      await gateway.deferNext("agents.files.set", { agentId: "main", name: "AGENTS.md" });
      await save.click();
      await waitForRequests("agents.files.set", 1);
      await gateway.rejectDeferred("agents.files.set", {
        code: "UNAVAILABLE",
        message: writeError,
      });
      await expect.poll(() => alert.textContent()).toContain(writeError);
      expect(await alert.textContent()).not.toContain(listError);
      expect(await editor.inputValue()).toBe(draft);
    });
  });

  it("preserves drafts and confirmed saves across overlapping refreshes", async () => {
    await withFilePage("server revision 1", async (fixture) => {
      const { page, gateway, editor, refresh, reset, save } = fixture;
      const { waitForRequests, respondWith, confirmSave } = fixture;
      await expect.poll(() => editor.inputValue()).toBe("server revision 1");

      await respondWith("server revision 2");
      await refresh.click();
      await waitForRequests("agents.files.get", 2);
      await expect.poll(() => editor.inputValue()).toBe("server revision 2");
      await expect.poll(() => editor.isEnabled()).toBe(true);

      await editor.fill("local dirty draft");
      await respondWith("server revision 3");
      await refresh.click();
      await waitForRequests("agents.files.get", 3);
      await expect.poll(() => editor.inputValue()).toBe("local dirty draft");
      await expect.poll(() => editor.isEnabled()).toBe(true);
      await expect.poll(() => reset.isEnabled()).toBe(true);
      await reset.click();
      await expect.poll(() => editor.inputValue()).toBe("server revision 3");
      await expect.poll(() => reset.isDisabled()).toBe(true);
      await expect.poll(() => save.isDisabled()).toBe(true);

      await editor.fill("Saved latest instructions");
      await gateway.deferNext("agents.files.set", { agentId: "main", name: "AGENTS.md" });
      await save.click();
      await waitForRequests("agents.files.set", 1);
      await gateway.deferNext("agents.files.get", { agentId: "main", name: "AGENTS.md" });
      await refresh.click();
      await waitForRequests("agents.files.get", 4);
      await respondWith("Saved latest instructions");
      await gateway.resolveDeferred("agents.files.set", {
        ok: true,
        ...fileGet("main", "Saved latest instructions"),
      });
      await expect.poll(() => save.isDisabled()).toBe(true);
      await gateway.resolveDeferred("agents.files.get", fileGet("main", "server revision 3"));
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      await expect.poll(() => editor.inputValue()).toBe("Saved latest instructions");
      await expect.poll(() => reset.isDisabled()).toBe(true);

      const missingFile = { ...fileList("main").files[0], missing: true, content: "" };
      const missingList = { ...fileList("main"), files: [missingFile] };
      await gateway.setMethodResponse("agents.files.list", missingList);
      await gateway.setMethodResponse("agents.files.get", { ...missingList, file: missingFile });
      await refresh.click();
      await expect.poll(() => editor.inputValue()).toBe("");
      const missingHint = page.locator("#agent-file-panel .callout.info");
      await expect.poll(() => missingHint.isVisible()).toBe(true);
      await gateway.deferNext("agents.files.list", { agentId: "main" });
      const listsBeforeSave = (await gateway.getRequests("agents.files.list")).length;
      await refresh.click();
      await waitForRequests("agents.files.list", listsBeforeSave + 1);
      await editor.fill("Saved latest instructions");
      expect(await save.isDisabled()).toBe(true);
      expect(await reset.isDisabled()).toBe(true);
      await gateway.resolveDeferred("agents.files.list", missingList);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      await confirmSave("Saved latest instructions");
      await respondWith("Saved latest instructions");
      await save.click();
      await expect.poll(() => missingHint.count()).toBe(0);
      await page.locator(".agents-refresh-btn").click();
      await expect.poll(() => page.locator(".agents-refresh-btn").isEnabled()).toBe(true);
      await expect.poll(() => editor.inputValue()).toBe("Saved latest instructions");
      expect(await missingHint.count()).toBe(0);
    });
  });
});
