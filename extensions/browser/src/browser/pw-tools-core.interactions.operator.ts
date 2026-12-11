import type { Frame, Page, Request } from "playwright-core";
import { assertBrowserNavigationResultAllowed } from "./navigation-guard.js";
import { dismissPanelPasskey } from "./pw-panel-passkeys.js";
import {
  finishPanelSelect,
  isPanelSelectOpen,
  readPanelSelect,
  type PanelSelectMenu,
} from "./pw-panel-select.js";
import { runActionExecution } from "./pw-tools-core.interactions.execution.js";
import {
  createInteractionFrameListener,
  type GuardedInteractionOptions,
  interactionNavigationPolicy,
  runGuardedPageInteraction,
} from "./pw-tools-core.interactions.navigation.js";

/** One human input forwarded from the Control UI browser panel. */
export type BrowserOperatorInput =
  | { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: "dismissPasskey" }
  | { kind: "selectOption"; menuId: string; index: number | null }
  | { kind: "press"; key: string }
  | { kind: "insertText"; text: string }
  | { kind: "clickCoords"; x: number; y: number };

export type BrowserOperatorInputResult = {
  /** Inputs dispatched, in order. Inputs after `sent` were not delivered. */
  sent: number;
  /** The main frame navigated, so later inputs were withheld from the new document. */
  navigated?: true;
  blockedByDialog?: true;
  selectMenu?: PanelSelectMenu;
  browserState?: unknown;
  targetId?: string;
};

async function dispatchOperatorInput(
  page: Page,
  input: BrowserOperatorInput,
  signal?: AbortSignal,
): Promise<PanelSelectMenu | undefined | void> {
  if (
    input.kind === "dismissPasskey" ||
    input.kind === "clickCoords" ||
    (input.kind === "press" && input.key === "Escape")
  ) {
    const dismissed = await dismissPanelPasskey(page);
    if (
      dismissed ||
      input.kind === "dismissPasskey" ||
      (await finishPanelSelect(page, null, null))
    ) {
      return;
    }
  }
  switch (input.kind) {
    case "wheel":
      await page.mouse.move(input.x, input.y);
      await page.mouse.wheel(input.deltaX, input.deltaY);
      return;
    case "press":
      await page.keyboard.press(input.key);
      return;
    case "insertText":
      try {
        await page.keyboard.insertText(input.text);
      } catch {
        // Playwright errors can contain the inserted text, including pasted passwords.
        throw new Error(
          "Unable to paste text into the browser. Focus an editable field and try again.",
        );
      }
      return;
    case "selectOption":
      await finishPanelSelect(page, input.menuId, input.index, signal);
      return;
    case "clickCoords":
      await page.mouse.click(input.x, input.y);
      // A click can navigate and destroy its document. The navigation guard owns that outcome.
      return await readPanelSelect(page).catch((error: unknown) => {
        if (
          page.isClosed() ||
          (error instanceof Error &&
            /execution context was destroyed|frame was detached/i.test(error.message))
        ) {
          return;
        }
        throw error;
      });
  }
}

/**
 * Deliver one burst of operator input in order under one navigation guard, so
 * the burst pays the guard's post-action window once instead of per input. A
 * main-frame navigation request or commit stops the burst before any later
 * input; a subframe navigation stops it only when its URL is denied.
 */
export async function sendOperatorInputViaPlaywright(
  opts: GuardedInteractionOptions & { inputs: BrowserOperatorInput[] },
): Promise<BrowserOperatorInputResult> {
  const { inputs, ...executionOpts } = opts;
  let sent = 0;
  let openedSelect: { page: Page; menu: PanelSelectMenu } | undefined;
  let navigated = false;
  let subframeDenied = false;
  const outcome = await runActionExecution(executionOpts, true, async (page, execution) => {
    const markNavigated = () => {
      navigated = true;
    };
    const subframes: string[] = [];
    const frameListener = createInteractionFrameListener(
      page,
      page.url(),
      subframes,
      markNavigated,
    );
    const policy = interactionNavigationPolicy(execution);
    const onFrameNavigated = (frame: Frame) => {
      const checked = subframes.length;
      frameListener(frame);
      // An iframe reload does not change where input goes; only a denied one stops
      // the burst. The guard rechecks every subframe and rejects with the denial.
      for (const url of subframes.slice(checked)) {
        assertBrowserNavigationResultAllowed({ url, ...policy }).catch(() => {
          subframeDenied = true;
        });
      }
    };
    const onRequest = (request: Request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        markNavigated();
      }
    };
    page.on("framenavigated", onFrameNavigated);
    page.on("request", onRequest);
    try {
      await runGuardedPageInteraction(page, execution, async () => {
        for (const input of inputs) {
          if (navigated || subframeDenied || execution.signal?.aborted) {
            return;
          }
          const opened = await dispatchOperatorInput(page, input, execution.signal);
          sent += 1;
          if (opened) {
            openedSelect = { page, menu: opened };
            return;
          }
        }
      });
    } finally {
      page.off("framenavigated", onFrameNavigated);
      page.off("request", onRequest);
    }
    return {};
  });
  if ("blockedByDialog" in outcome) {
    return {
      sent,
      blockedByDialog: true,
      browserState: outcome.browserState,
      ...(outcome.targetId ? { targetId: outcome.targetId } : {}),
    };
  }
  // Navigation or detachment of the owning iframe can settle during the guard's
  // post-click window, after the list was read but before this reply is sent.
  const selectMenu =
    openedSelect && !navigated && (await isPanelSelectOpen(openedSelect.page, openedSelect.menu.id))
      ? openedSelect.menu
      : undefined;
  return {
    sent,
    ...(navigated ? { navigated: true as const } : {}),
    ...(selectMenu ? { selectMenu } : {}),
    ...(outcome.targetId ? { targetId: outcome.targetId } : {}),
  };
}
