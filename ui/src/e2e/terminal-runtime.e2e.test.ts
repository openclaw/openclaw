import type { GhosttyTerminalController } from "@openclaw/libterminal/browser";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
  pauseVirtualClock,
  startControlUiE2eServer,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  observeTerminalControllers,
  readTerminalCanvasState,
} from "./terminal-controller.test-support.ts";
import { terminalSession } from "./workspace-terminal.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI terminal runtime isolation",
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not installed or cannot start at ${executablePath}. Run \`pnpm --dir ui exec playwright install --with-deps chromium\`, or set OPENCLAW_UI_E2E_ALLOW_MISSING_CHROMIUM=1 only when intentionally skipping this lane.`,
});

async function loadRuntime(page: Page): Promise<void> {
  const moduleUrl = new URL("src/components/terminal/terminal-runtime.ts", suite.server.baseUrl)
    .href;

  const fixtureUrl = new URL("terminal-runtime-fixture", suite.server.baseUrl).href;
  await page.route(fixtureUrl, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><html><body></body></html>",
    }),
  );
  await page.goto(fixtureUrl);
  await page.addScriptTag({
    content: `globalThis.openclawTerminalRuntimeModule = import(${JSON.stringify(moduleUrl)});`,
    type: "module",
  });
  await page.waitForFunction(() =>
    Boolean(
      (globalThis as unknown as { openclawTerminalRuntimeModule?: unknown })
        .openclawTerminalRuntimeModule,
    ),
  );
  await page.evaluate(() => {
    (window as RuntimeWindow).createFixtureTerminal = async (style, signal) => {
      const runtime = await (window as RuntimeWindow).openclawTerminalRuntimeModule;
      const host = document.body.appendChild(document.createElement("div"));
      host.style.cssText = style ?? "";
      try {
        const controller = await runtime.createIsolatedGhosttyTerminal({
          parent: host,
          autoFit: false,
          readOnly: true,
          size: { columns: 80, rows: 24 },
          signal,
        });
        return { host, controller };
      } catch (error) {
        host.remove();
        throw error;
      }
    };
  });
}

suite.define(() => {
  it("copies soft wraps without hard newlines through scrollback and resize", async () => {
    await suite.withPage(
      { serviceWorkers: "block", permissions: ["clipboard-read", "clipboard-write"] },
      async ({ page }) => {
        await loadRuntime(page);
        await page.evaluate(async () => {
          const { host, controller } = await (window as RuntimeWindow).createFixtureTerminal(
            "width:600px;height:400px",
          );
          const soft = "soft-wrap-" + "a".repeat(75);
          const hard = "hard-break-" + "b".repeat(69);
          const rows = Array.from({ length: 40 }, (_, index) => `history-${index}`);
          controller.write(new TextEncoder().encode(`${soft}\r\n${hard}\r\n${rows.join("\r\n")}`));
          (window as RuntimeWindow).liveTerminal = { host, controller };
          (window as RuntimeWindow).copySelection = (start, end) => {
            const terminal = controller.terminal;
            const renderer = terminal.renderer;
            const wasmTerm = terminal.wasmTerm;
            if (!renderer || !wasmTerm) {
              throw new Error("The terminal is not ready");
            }
            wasmTerm.setSelectionRange(start, end);
            const selection = terminal.getSelection();
            terminal.clearSelection();
            return {
              selection,
              rows: terminal.buffer.active.length,
              metrics: renderer.getMetrics(),
            };
          };
        });
        const initial = await page.evaluate(() => {
          const runtime = window as RuntimeWindow;
          return runtime.copySelection({ x: 0, y: 0 }, { x: 8, y: 3 });
        });
        expect(initial.selection).toBe(
          `${"soft-wrap-" + "a".repeat(75)}\n${"hard-break-" + "b".repeat(69)}\nhistory-0`,
        );
        expect(initial.rows).toBe(43);

        await page.evaluate(() => {
          const terminal = (window as RuntimeWindow).liveTerminal!.controller.terminal;
          const renderer = terminal.renderer;
          if (!renderer) {
            throw new Error("The terminal renderer is not ready");
          }
          terminal.resize(20, 6);
          (window as RuntimeWindow).liveTerminal!.host.style.width =
            renderer.getCanvas().style.width;
          terminal.scrollToTop();
        });
        const resized = await page.evaluate(() => {
          return (window as RuntimeWindow).copySelection({ x: 0, y: 0 }, { x: 8, y: 9 });
        });
        expect(resized.selection).toBe(
          `${"soft-wrap-" + "a".repeat(75)}\n${"hard-break-" + "b".repeat(69)}\nhistory-0`,
        );

        const bounds = await page.locator("canvas").boundingBox();
        if (!bounds) {
          throw new Error("Terminal canvas is not visible");
        }
        expect({
          width: bounds.width,
          height: bounds.height,
          cellWidth: initial.metrics.width,
          cellHeight: initial.metrics.height,
        }).toEqual({
          width: 20 * initial.metrics.width,
          height: 6 * initial.metrics.height,
          cellWidth: initial.metrics.width,
          cellHeight: initial.metrics.height,
        });
        await page.mouse.move(bounds.x + 1, bounds.y + 1);
        await page.mouse.down();
        await page.mouse.move(
          bounds.x + initial.metrics.width * 10,
          bounds.y + initial.metrics.height * 3.5,
          { steps: 8 },
        );
        await page.mouse.up();
        await page.waitForFunction(() =>
          navigator.clipboard.readText().then((text) => text.length > 0),
        );
        const copied = await page.evaluate(() => navigator.clipboard.readText());
        expect({
          copied,
          selection: await page.evaluate(() =>
            (window as RuntimeWindow).liveTerminal!.controller.terminal.getSelection(),
          ),
        }).toEqual({
          copied: ("soft-wrap-" + "a".repeat(75)).slice(0, 70),
          selection: ("soft-wrap-" + "a".repeat(75)).slice(0, 70),
        });
        await page.evaluate(() => {
          const live = (window as RuntimeWindow).liveTerminal;
          live?.controller.dispose();
          live?.host.remove();
          delete (window as RuntimeWindow).liveTerminal;
        });
      },
    );
  });

  it("confirms successful terminal selection copies without claiming failed or pending copies", async () => {
    await suite.withPage(
      {
        serviceWorkers: "block",
        viewport: { width: 1280, height: 900 },
        permissions: ["clipboard-read", "clipboard-write"],
      },
      async ({ page }) => {
        await observeTerminalControllers(page);
        const gateway = await installMockGateway(page, {
          terminalEnabled: true,
          featureMethods: [...defaultControlUiFeatureMethods, "terminal.open"],
          methodResponses: {
            "terminal.list": {
              sessions: [{ ...terminalSession("copy-terminal"), attached: true, createdAtMs: 1 }],
            },
            "terminal.input": { ok: true },
            "terminal.resize": { ok: true },
            "terminal.attach": {
              agentId: "main",
              confined: false,
              cwd: "/workspace",
              sessionId: "copy-terminal",
              shell: "/bin/bash",
              buffer: "$ echo hello\r\nhello\r\n$ ",
              seq: 23,
            },
            "terminal.open": terminalSession("copy-terminal"),
          },
        });
        await page.goto(suite.server.baseUrl + "chat");
        await waitForControlUiGatewayReady(page);
        await page.locator(".agent-chat__composer-combobox textarea").waitFor();
        await page.keyboard.press("Control+Backquote");
        const panel = page
          .locator("openclaw-terminal-panel")
          .filter({ has: page.locator(".tp-host") });
        const canvas = panel.locator("canvas");
        await canvas.waitFor();
        await gateway.waitForRequest("terminal.open");
        const output = "$ echo hello\r\nhello\r\n$ ";
        await gateway.emitGatewayEvent("terminal.data", {
          sessionId: "copy-terminal",
          seq: output.length,
          data: output,
        });
        await page.clock.install();
        await pauseVirtualClock(page);
        const drag = async () => {
          const bounds = await canvas.boundingBox();
          if (!bounds) {
            throw new Error("Terminal canvas is not visible");
          }
          const metrics = await readTerminalCanvasState(canvas);
          await page.mouse.move(bounds.x + 1, bounds.y + metrics.cellHeight * 1.5);
          await page.mouse.down();
          await page.mouse.move(
            bounds.x + metrics.cellWidth * 5.5,
            bounds.y + metrics.cellHeight * 1.5,
            {
              steps: 5,
            },
          );
          await page.mouse.up();
        };
        await drag();
        await page.waitForFunction(() =>
          navigator.clipboard.readText().then((text) => text === "hello"),
        );
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("hello");
        await page.clock.runFor(32);

        const toast = page.locator('.app-toast[role="status"][data-active="true"]');
        expect(await toast.getAttribute("data-active")).toBe("true");
        expect(await toast.textContent()).toContain("Copied to clipboard");
        expect(await toast.getAttribute("aria-live")).toBe("polite");

        expect(await panel.evaluate((element) => element.contains(document.activeElement))).toBe(
          true,
        );
        await page.keyboard.type("pwd");
        expect(await gateway.getRequests("terminal.input")).toEqual(
          expect.arrayContaining(
            ["p", "w", "d"].map((data) =>
              expect.objectContaining({
                params: { sessionId: "copy-terminal", data },
              }),
            ),
          ),
        );
        await page.clock.runFor(1_000);
        await drag();
        await page.mouse.move(0, 0);
        await page.clock.runFor(1_100);
        expect(await toast.getAttribute("data-active")).toBe("true");
        expect(await toast.count()).toBe(1);
        await page.mouse.move(0, 0);
        await page.clock.runFor(1_500);
        await expect.poll(() => toast.count()).toBe(0);

        await page.getByRole("button", { name: "Dock to bottom", exact: true }).click();
        await panel.locator(".tp-host canvas:visible").waitFor();
        await page.clock.runFor(32);
        await drag();
        expect(await toast.textContent()).toContain("Copied to clipboard");

        await page.clock.runFor(2_500);

        await page.evaluate(() => {
          const state = {
            fallback: false,
            fallbackCalls: 0,
            writes: 0,
            settle: undefined as (() => void) | undefined,
          };
          Object.assign(window, { terminalClipboard: state, ClipboardItem: undefined });
          Object.defineProperty(navigator.clipboard, "write", {
            configurable: true,
            value: undefined,
          });
          Object.defineProperty(navigator.clipboard, "writeText", {
            configurable: true,
            value: () => {
              state.writes++;
              return Promise.reject(new DOMException("Clipboard denied", "NotAllowedError"));
            },
          });
          document.execCommand = () => {
            state.fallbackCalls++;
            return state.fallback;
          };
        });
        await drag();
        await expect
          .poll(() =>
            page.evaluate(() => (window as ClipboardWindow).terminalClipboard.fallbackCalls),
          )
          .toBe(1);
        expect(
          await page.evaluate(() => (window as ClipboardWindow).terminalClipboard.fallbackCalls),
        ).toBe(1);
        expect(await toast.count()).toBe(0);
        await page.evaluate(() => {
          (window as ClipboardWindow).terminalClipboard.fallback = true;
        });
        await drag();
        await expect
          .poll(() =>
            page.evaluate(() => (window as ClipboardWindow).terminalClipboard.fallbackCalls),
          )
          .toBe(2);
        expect(
          await page.evaluate(() => (window as ClipboardWindow).terminalClipboard.fallbackCalls),
        ).toBe(2);
        expect(await toast.textContent()).toContain("Copied to clipboard");
        await page.clock.runFor(2_500);
        expect(await toast.count()).toBe(0);

        await page.evaluate(() => {
          const state = (window as ClipboardWindow).terminalClipboard;
          Object.defineProperty(navigator.clipboard, "writeText", {
            configurable: true,
            value: () => {
              state.writes++;
              return new Promise<void>((resolve) => {
                state.settle = resolve;
              });
            },
          });
        });
        await drag();
        await expect
          .poll(() => page.evaluate(() => (window as ClipboardWindow).terminalClipboard.writes))
          .toBe(3);
        expect(
          await page.evaluate(() => (window as ClipboardWindow).terminalClipboard.writes),
        ).toBe(3);
        expect(await toast.count()).toBe(0);
        await page.evaluate(() => (window as ClipboardWindow).terminalClipboard.settle!());
        expect(await toast.textContent()).toContain("Copied to clipboard");
        await page.clock.runFor(2_500);
        await drag();
        await panel.getByRole("button", { name: "Hide terminal", exact: true }).click();
        await canvas.waitFor({ state: "hidden" });
        await page.evaluate(() => (window as ClipboardWindow).terminalClipboard.settle!());
        expect(await toast.count()).toBe(0);

        await page.clock.resume();
        await page.setViewportSize({ width: 420, height: 800 });
        await page.emulateMedia({ colorScheme: "dark" });
        await page.evaluate(() => sessionStorage.removeItem("openclaw.terminal.sessions.v1"));
        await page.goto(suite.server.baseUrl + "focus/terminal");
        await canvas.waitFor();
        await page.evaluate(() => navigator.clipboard.writeText("before focus selection"));
        await gateway.emitGatewayEvent("terminal.data", {
          sessionId: "copy-terminal",
          seq: output.length,
          data: output,
        });
        await panel.locator(".tabstrip-tab.is-live").waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await pauseVirtualClock(page);
        await drag();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("hello");
        expect(await toast.textContent()).toContain("Copied to clipboard");
      },
    );
  });
  it("forwards committed text once while preserving app-handled keys and terminal controls", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      await loadRuntime(page);
      const result = await page.evaluate(async () => {
        const runtime = await (window as RuntimeWindow).openclawTerminalRuntimeModule;
        const host = document.body.appendChild(document.createElement("div"));
        const input: string[] = [];
        const controller = await runtime.createIsolatedGhosttyTerminal({
          parent: host,
          autoFit: false,
          readOnly: false,
          size: { columns: 80, rows: 24 },
          onData: (bytes) => input.push(new TextDecoder().decode(bytes)),
        });
        controller.terminal.focus();
        const inputTarget = document.activeElement;
        if (!(inputTarget instanceof HTMLElement)) {
          throw new Error("Public terminal focus did not focus the input host");
        }
        const key = (value: string, ctrlKey = false, keyCode = 0, code?: string) =>
          inputTarget.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: value,
              code:
                code ??
                (value === "Unidentified"
                  ? ""
                  : value === "Enter"
                    ? "Enter"
                    : value === "`"
                      ? "Backquote"
                      : `Key${value.toUpperCase()}`),
              keyCode,
              ctrlKey,
              bubbles: true,
              cancelable: true,
            }),
          );
        const beforeInput = (data: string | null, inputType = "insertText", isComposing = false) =>
          inputTarget.dispatchEvent(
            new InputEvent("beforeinput", {
              data,
              inputType,
              isComposing,
              bubbles: true,
              cancelable: true,
            }),
          );
        const committedText = (data: string) => {
          beforeInput(data);
        };
        key("Unidentified", false, 229);
        committedText("g");
        const gboardAfterFocus = input.splice(0);
        const handleShortcut = (event: KeyboardEvent) => event.preventDefault();
        document.addEventListener("keydown", handleShortcut, { capture: true, once: true });
        key("`", true);
        document.addEventListener("keydown", handleShortcut, { capture: true, once: true });
        committedText("x");
        const handled = input.splice(0);
        key("a");
        beforeInput("a");
        key("c", true);
        key("v", true);
        const controls = input.splice(0);
        key("`", true);
        const unhandled = input.splice(0);
        key("Enter", false, 13);
        const hardwareEnter = input.splice(0);
        for (const character of "ls abc123") {
          committedText(character);
        }
        key("Enter", false, 13, "");
        beforeInput(null, "insertParagraph");
        const committed = input.splice(0);
        host.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        key("Unidentified", false, 229);
        beforeInput("あ", "insertCompositionText", true);
        host.dispatchEvent(new CompositionEvent("compositionend", { data: "あ", bubbles: true }));
        beforeInput("あ");
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", "paste");
        host.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
        beforeInput("paste", "insertFromPaste");
        const compositionAndPaste = input.splice(0);
        const multiline = "first\nsecond\r\nthird\r";
        controller.write(new TextEncoder().encode("\x1b[?2004h"));
        controller.terminal.paste(multiline);
        const bracketedPaste = input.splice(0);
        const clipboardHistory = "echo CLIP_A\necho CLIP_B";
        key("Unidentified", false, 229);
        committedText(clipboardHistory);
        const bracketedClipboardHistory = input.splice(0);
        committedText(multiline);
        beforeInput(multiline);
        const bracketedCommit = input.splice(0);
        committedText("z");
        key("Enter", false, 13, "");
        beforeInput(null, "insertParagraph");
        const bracketedTyping = input.splice(0);
        controller.write(new TextEncoder().encode("\x1b[?2004l"));
        committedText(multiline);
        const unbracketedCommit = input.splice(0);
        controller.write(new TextEncoder().encode("\x1b[?2004h"));
        controller.setReadOnly(true);
        key("b");
        committedText(multiline);
        const readOnly = input.splice(0);
        controller.dispose();
        key("d");
        committedText(multiline);
        host.remove();
        return {
          focusedHost: inputTarget === host,
          gboardAfterFocus,
          handled,
          controls,
          unhandled,
          hardwareEnter,
          committed,
          compositionAndPaste,
          bracketedPaste,
          bracketedClipboardHistory,
          bracketedCommit,
          bracketedTyping,
          unbracketedCommit,
          readOnly,
          disposed: input,
        };
      });
      expect(result.focusedHost).toBe(true);
      expect(result.gboardAfterFocus).toEqual(["g"]);
      expect(result.handled).toEqual(["x"]);
      expect(result.controls).toEqual(["a", "\u0003"]);
      expect(result.unhandled.join("")).not.toBe("");
      expect(result.hardwareEnter).toEqual(["\r"]);
      expect(result.committed.join("")).toBe("ls abc123\r");
      expect(result.compositionAndPaste).toEqual(["あ", "paste"]);
      expect(result.bracketedPaste).toEqual(["\x1b[200~first\nsecond\r\nthird\r\x1b[201~"]);
      expect(result.bracketedClipboardHistory).toEqual([
        "\x1b[200~echo CLIP_A\necho CLIP_B\x1b[201~",
      ]);
      expect(result.unbracketedCommit).toEqual(["first\rsecond\r\rthird\r"]);
      expect(result.bracketedTyping).toEqual(["z", "\r"]);
      expect(result.bracketedCommit).toEqual([
        "\x1b[200~first\nsecond\r\nthird\r\x1b[201~",
        "\x1b[200~first\nsecond\r\nthird\r\x1b[201~",
      ]);
      expect(result.readOnly).toEqual([]);
      expect(result.disposed).toEqual([]);
    });
  });

  it("does not reuse freed terminal cells in the next tab", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      await loadRuntime(page);
      const sentinel = "CLOSE_RESET_SENTINEL";
      const result = await page.evaluate(
        async ({ staleText }) => {
          const createTerminal = () =>
            (window as RuntimeWindow).createFixtureTerminal("width:800px;height:400px");
          const lineText = (controller: GhosttyTerminalController) =>
            (controller.terminal.wasmTerm?.getLine(0) ?? [])
              .map((cell) =>
                cell.codepoint > 0 && cell.codepoint <= 0x10ffff
                  ? String.fromCodePoint(cell.codepoint)
                  : " ",
              )
              .join("");

          const first = await createTerminal();
          first.controller.write(new TextEncoder().encode(`${staleText} 👋🏽`));
          const firstLine = lineText(first.controller);
          first.controller.dispose();
          first.host.remove();

          const second = await createTerminal();
          const initialSecondLine = lineText(second.controller);
          second.controller.write(new TextEncoder().encode("FRESH"));
          const finalSecondLine = lineText(second.controller);
          second.controller.dispose();
          second.host.remove();
          return { finalSecondLine, firstLine, initialSecondLine };
        },
        { staleText: sentinel },
      );

      expect(result.firstLine).toContain(sentinel);
      expect(result.initialSecondLine).not.toContain(sentinel);
      expect(result.initialSecondLine.trim()).toBe("");
      expect(result.finalSecondLine).toContain("FRESH");
    });
  });

  it("releases disposed terminal document listeners without breaking live selection", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page, context }) => {
      await loadRuntime(page);
      const cdp = await context.newCDPSession(page);
      const documentListeners = async () => {
        try {
          const { result } = await cdp.send("Runtime.evaluate", {
            expression: "document",
            objectGroup: "terminal-listeners",
          });
          const { listeners } = await cdp.send("DOMDebugger.getEventListeners", {
            objectId: result.objectId!,
          });
          return listeners.map((listener) => listener.type).toSorted();
        } finally {
          await cdp.send("Runtime.releaseObjectGroup", { objectGroup: "terminal-listeners" });
        }
      };
      const emptyDocumentListeners = await documentListeners();
      let finalDocumentListeners: string[] = [];
      try {
        await page.evaluate(async () => {
          const { host, controller } = await (window as RuntimeWindow).createFixtureTerminal(
            "width:800px;height:400px",
          );
          controller.write(new TextEncoder().encode("MEMORY_LIFETIME_SENTINEL"));
          (window as RuntimeWindow).liveTerminal = { host, controller };
        });
        const liveDocumentListeners = await documentListeners();
        expect(liveDocumentListeners.length).toBeGreaterThan(emptyDocumentListeners.length);
        await page.evaluate(async () => {
          for (let index = 0; index < 3; index++) {
            const abort = new AbortController();
            const { host, controller } = await (window as RuntimeWindow).createFixtureTerminal(
              "",
              abort.signal,
            );
            try {
              controller.write(new TextEncoder().encode("DISPOSED_TERMINAL"));
            } finally {
              try {
                if (index === 1) {
                  abort.abort();
                }
                controller.dispose();
                controller.dispose();
              } finally {
                host.remove();
              }
            }
          }
          (window as RuntimeWindow).liveTerminal!.controller.write(
            new TextEncoder().encode(" LIVE_STILL_WRITES"),
          );
        });
        expect(await documentListeners()).toEqual(liveDocumentListeners);
        const line = await page.evaluate(() =>
          ((window as RuntimeWindow).liveTerminal!.controller.terminal.wasmTerm?.getLine(0) ?? [])
            .map((cell) => String.fromCodePoint(cell.codepoint || 32))
            .join(""),
        );
        expect(line).toContain("LIVE_STILL_WRITES");
        const bounds = await page.locator("canvas").boundingBox();
        if (!bounds) {
          throw new Error("Live terminal canvas is not visible");
        }
        await page.mouse.move(bounds.x + 1, bounds.y + 4);
        await page.mouse.down();
        await page.mouse.move(bounds.x + (bounds.width / 80) * 6, bounds.y + 4);
        await page.mouse.up();
        const selection = () =>
          page.evaluate(() =>
            (window as RuntimeWindow).liveTerminal!.controller.terminal.getSelection(),
          );
        expect(await selection()).toContain("MEMORY");
        await page.mouse.click(bounds.x + bounds.width + 10, bounds.y + 4);
        expect(await selection()).toBe("");
      } finally {
        try {
          await page.evaluate(() => {
            const live = (window as RuntimeWindow).liveTerminal;
            live?.controller.dispose();
            live?.host.remove();
            delete (window as RuntimeWindow).liveTerminal;
          });
          finalDocumentListeners = await documentListeners();
        } finally {
          await cdp.detach();
        }
      }
      expect(finalDocumentListeners).toEqual(emptyDocumentListeners);
    });
  });
});
type ClipboardWindow = typeof window & {
  terminalClipboard: {
    fallback: boolean;
    fallbackCalls: number;
    writes: number;
    settle?: () => void;
  };
};

type RuntimeWindow = typeof window & {
  openclawTerminalRuntimeModule: Promise<
    typeof import("../components/terminal/terminal-runtime.ts")
  >;
  liveTerminal?: { host: HTMLElement; controller: GhosttyTerminalController };
  copySelection: (
    start: { x: number; y: number },
    end: { x: number; y: number },
  ) => {
    selection: string;
    rows: number;
    metrics: { width: number; height: number };
  };
  createFixtureTerminal: (
    style?: string,
    signal?: AbortSignal,
  ) => Promise<{
    host: HTMLElement;
    controller: GhosttyTerminalController;
  }>;
};
