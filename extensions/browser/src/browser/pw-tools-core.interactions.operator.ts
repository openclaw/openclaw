import type { Frame, Page, Request } from "playwright-core";
import { BrowserConflictError } from "./errors.js";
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
  | { kind: "clickCoords" | "mouseDown" | "mouseMove" | "mouseUp"; x: number; y: number };

export type BrowserOperatorInputResult = {
  sent: number;
  navigated?: true;
  openedTargetId?: string;
  blockedByDialog?: true;
  selectMenu?: PanelSelectMenu;
  browserState?: unknown;
  targetId?: string;
};

type OperatorInputOptions = GuardedInteractionOptions & {
  /**
   * Owns a held button: one Gateway socket's signal for its whole lifetime. The
   * operator input route admits mouseDown, mouseMove and mouseUp only with one.
   */
  connectionSignal?: AbortSignal;
};

type HeldOperatorButton = {
  owner?: AbortSignal;
  refresh: () => void;
  press: () => Promise<void>;
  release: () => Promise<void>;
};

const OPERATOR_BUTTON_IDLE_MS = 5_000;
const heldOperatorButtons = new WeakMap<Page, HeldOperatorButton>();

/** The caller's own held button. Other callers' pointer input is refused while one is held. */
function ownHeldOperatorButton(page: Page, owner: AbortSignal | undefined) {
  const held = heldOperatorButtons.get(page);
  if (held && held.owner !== owner) {
    throw new BrowserConflictError(
      "Another connection is holding the mouse button in this tab. Try again after it lets go.",
    );
  }
  return held;
}

function holdOperatorButton(page: Page, opts: OperatorInputOptions): HeldOperatorButton {
  const {
    connectionSignal,
    cdpUrl,
    cdpPolicy,
    targetId,
    browserProxyMode,
    standingSsrfPolicy,
    ssrfPolicy,
  } = opts;
  let timer: NodeJS.Timeout | undefined;
  let down = false;
  const held: HeldOperatorButton = {
    owner: connectionSignal,
    refresh: () => {
      clearTimeout(timer);
      timer = setTimeout(cancel, OPERATOR_BUTTON_IDLE_MS).unref();
    },
    press: async () => {
      // The owner's own release may have come in since the claim.
      if (heldOperatorButtons.get(page) !== held) {
        return;
      }
      down = true;
      held.refresh();
      // In Chromium the press sets the click count. Reserve clicks for
      // clickCoords so an abandoned drag can release without activating a link.
      await page.mouse.down({ clickCount: 0 });
    },
    release: async () => {
      dispose();
      if (down) {
        await page.mouse.up();
      }
    },
  };
  const dispose = () => {
    clearTimeout(timer);
    if (heldOperatorButtons.get(page) === held) {
      heldOperatorButtons.delete(page);
    }
    page.off("close", dispose);
    connectionSignal?.removeEventListener("abort", cancel);
  };
  const cancel = () => {
    if (heldOperatorButtons.get(page) !== held) {
      return;
    }
    // Free the tab for other connections even if the release below is refused.
    dispose();
    if (!down) {
      return;
    }
    // Releasing can run page handlers. Keep navigation policy active even when
    // the originating request or connection has already ended.
    void runGuardedPageInteraction(
      page,
      {
        cdpUrl,
        cdpPolicy,
        targetId,
        browserProxyMode,
        ssrfPolicy: standingSsrfPolicy ?? ssrfPolicy,
      },
      async () => {
        // A press made since then owns the button and will release it.
        if (!heldOperatorButtons.has(page)) {
          await page.mouse.up();
        }
      },
    ).catch(() => {});
  };
  heldOperatorButtons.set(page, held);
  connectionSignal?.addEventListener("abort", cancel, { once: true });
  page.once("close", dispose);
  return held;
}

async function dispatchOperatorInput(
  page: Page,
  input: BrowserOperatorInput,
  opts: OperatorInputOptions,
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
      await finishPanelSelect(page, input.menuId, input.index, opts.signal);
      return;
    case "clickCoords":
      await ownHeldOperatorButton(page, opts.connectionSignal)?.release();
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
    case "mouseDown": {
      const previous = ownHeldOperatorButton(page, opts.connectionSignal);
      // Claim the button before any await, so no other connection's pointer
      // input can land between this move and the press.
      const held = holdOperatorButton(page, opts);
      try {
        await previous?.release();
        await page.mouse.move(input.x, input.y);
        opts.signal?.throwIfAborted();
        opts.connectionSignal?.throwIfAborted();
        await held.press();
      } catch (err) {
        if (heldOperatorButtons.get(page) === held) {
          await held.release().catch(() => {});
        }
        throw err;
      }
      return;
    }
    case "mouseMove":
      ownHeldOperatorButton(page, opts.connectionSignal)?.refresh();
      await page.mouse.move(input.x, input.y);
      return;
    case "mouseUp": {
      const held = ownHeldOperatorButton(page, opts.connectionSignal);
      if (held) {
        held.refresh();
        await page.mouse.move(input.x, input.y);
        if (heldOperatorButtons.get(page) === held) {
          await held.release();
        }
      }
    }
  }
}

export async function sendOperatorInputViaPlaywright(
  opts: OperatorInputOptions & { inputs: BrowserOperatorInput[] },
): Promise<BrowserOperatorInputResult> {
  const { inputs, connectionSignal, ...executionOpts } = opts;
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
    const inputOpts = { ...execution, connectionSignal };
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
          const opened = await dispatchOperatorInput(page, input, inputOpts);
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
