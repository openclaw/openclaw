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

export type BrowserOperatorInput =
  | { kind: "dismissPasskey" }
  | { kind: "selectOption"; menuId: string; index: number | null }
  | { kind: "press"; key: string }
  | { kind: "insertText"; text: string }
  | { kind: "clickCoords"; x: number; y: number };

export type BrowserOperatorInputResult = {
  sent: number;
  navigated?: true;
  openedTargetId?: string;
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
    case "press":
      await page.keyboard.press(input.key);
      return;
    case "insertText":
      try {
        await page.keyboard.insertText(input.text);
      } catch {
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

export async function sendOperatorInputViaPlaywright(
  opts: GuardedInteractionOptions & { inputs: BrowserOperatorInput[] },
): Promise<BrowserOperatorInputResult> {
  const { inputs, ...executionOpts } = opts;
  let sent = 0;
  let openedTargetId: string | undefined;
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
    const discovery = inputs.some(
      (input) => input.kind === "clickCoords" || (input.kind === "press" && input.key === "Enter"),
    )
      ? await page
          .context()
          .newCDPSession(page)
          .catch(() => undefined)
      : undefined;
    page.on("framenavigated", onFrameNavigated);
    page.on("request", onRequest);
    try {
      if (discovery) {
        await discovery
          .send("Target.setDiscoverTargets", { discover: true })
          .then(() => {
            discovery.on("Target.targetCreated", ({ targetInfo }) => {
              if (
                targetInfo.type === "page" &&
                targetInfo.openerId &&
                targetInfo.openerId === execution.targetId
              ) {
                openedTargetId = targetInfo.targetId;
              }
            });
          })
          .catch(() => {});
      }
      const guarded = { ...execution, failOnDeniedSubframe: true };
      await runGuardedPageInteraction(page, guarded, async () => {
        for (const input of inputs) {
          if (navigated || subframeDenied || execution.signal?.aborted) {
            return;
          }
          const opened = await dispatchOperatorInput(page, input, execution.signal);
          sent += 1;
          if (openedTargetId) {
            return;
          }
          if (opened) {
            openedSelect = { page, menu: opened };
            return;
          }
        }
      });
    } finally {
      page.off("framenavigated", onFrameNavigated);
      page.off("request", onRequest);
      await discovery?.detach().catch(() => {});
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
  const selectMenu =
    openedSelect && !navigated && (await isPanelSelectOpen(openedSelect.page, openedSelect.menu.id))
      ? openedSelect.menu
      : undefined;
  return {
    sent,
    ...(openedTargetId ? { openedTargetId } : {}),
    ...(navigated ? { navigated: true as const } : {}),
    ...(selectMenu ? { selectMenu } : {}),
    ...(outcome.targetId ? { targetId: outcome.targetId } : {}),
  };
}
