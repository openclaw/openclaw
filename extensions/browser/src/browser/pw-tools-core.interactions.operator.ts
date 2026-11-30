import type { Frame, Page, Request } from "playwright-core";
import { assertBrowserNavigationResultAllowed } from "./navigation-guard.js";
import { dismissPanelPasskey } from "./pw-panel-passkeys.js";
import { runActionExecution } from "./pw-tools-core.interactions.execution.js";
import {
  createInteractionFrameListener,
  type GuardedInteractionOptions,
  interactionNavigationPolicy,
  runGuardedPageInteraction,
} from "./pw-tools-core.interactions.navigation.js";

/** One human input forwarded from the Control UI browser panel. */
export type BrowserOperatorInput =
  | { kind: "dismissPasskey" }
  | { kind: "press"; key: string }
  | { kind: "insertText"; text: string }
  | { kind: "clickCoords" | "mouseDown" | "mouseMove" | "mouseUp"; x: number; y: number };

export type BrowserOperatorInputResult = {
  /** Inputs dispatched, in order. Inputs after `sent` were not delivered. */
  sent: number;
  /** The main frame navigated, so later inputs were withheld from the new document. */
  navigated?: true;
  blockedByDialog?: true;
  browserState?: unknown;
  targetId?: string;
};

type OperatorInputOptions = GuardedInteractionOptions & { connectionSignal?: AbortSignal };

type HeldOperatorButton = {
  owner?: AbortSignal;
  refresh: () => void;
  release: () => Promise<void>;
};

const OPERATOR_BUTTON_IDLE_MS = 5_000;
const heldOperatorButtons = new WeakMap<Page, HeldOperatorButton>();

function holdOperatorButton(page: Page, opts: OperatorInputOptions): HeldOperatorButton {
  const { connectionSignal, cdpUrl, targetId, browserProxyMode, standingSsrfPolicy, ssrfPolicy } =
    opts;
  let timer: NodeJS.Timeout;
  const held: HeldOperatorButton = {
    owner: connectionSignal,
    refresh: () => {
      clearTimeout(timer);
      const deadline = setTimeout(() => cancel(deadline), OPERATOR_BUTTON_IDLE_MS);
      timer = deadline.unref();
    },
    release: async () => {
      dispose();
      await page.mouse.up();
    },
  };
  const dispose = () => {
    clearTimeout(timer);
    heldOperatorButtons.delete(page);
    page.off("close", dispose);
    connectionSignal?.removeEventListener("abort", onDisconnect);
  };
  const cancel = (deadline?: NodeJS.Timeout) => {
    // Releasing can run page handlers. Keep navigation policy active even when
    // the originating request or connection has already ended.
    void runGuardedPageInteraction(
      page,
      { cdpUrl, targetId, browserProxyMode, ssrfPolicy: standingSsrfPolicy ?? ssrfPolicy },
      async () => {
        if (heldOperatorButtons.get(page) === held && (!deadline || timer === deadline)) {
          await held.release();
        }
      },
    ).catch(() => {});
  };
  const onDisconnect = () => cancel();
  heldOperatorButtons.set(page, held);
  held.refresh();
  connectionSignal?.addEventListener("abort", onDisconnect, { once: true });
  page.once("close", dispose);
  return held;
}

async function dispatchOperatorInput(
  page: Page,
  input: BrowserOperatorInput,
  opts: OperatorInputOptions,
): Promise<void> {
  if (
    input.kind === "dismissPasskey" ||
    input.kind === "clickCoords" ||
    (input.kind === "press" && input.key === "Escape")
  ) {
    const dismissed = await dismissPanelPasskey(page);
    if (dismissed || input.kind === "dismissPasskey") {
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
        // Playwright errors can contain the inserted text, including pasted passwords.
        throw new Error(
          "Unable to paste text into the browser. Focus an editable field and try again.",
        );
      }
      return;
    case "clickCoords":
      await heldOperatorButtons.get(page)?.release();
      await page.mouse.click(input.x, input.y);
      return;
    case "mouseDown": {
      await heldOperatorButtons.get(page)?.release();
      await page.mouse.move(input.x, input.y);
      opts.signal?.throwIfAborted();
      opts.connectionSignal?.throwIfAborted();
      if (heldOperatorButtons.has(page)) {
        return;
      }
      const held = holdOperatorButton(page, opts);
      try {
        // In Chromium the press sets the click count. Reserve clicks for
        // clickCoords so an abandoned drag can release without activating a link.
        await page.mouse.down({ clickCount: 0 });
      } catch (err) {
        if (heldOperatorButtons.get(page) === held) {
          await held.release().catch(() => {});
        }
        throw err;
      }
      return;
    }
    case "mouseMove": {
      const held = heldOperatorButtons.get(page);
      if (!held || held.owner === opts.connectionSignal) {
        held?.refresh();
        await page.mouse.move(input.x, input.y);
      }
      return;
    }
    case "mouseUp": {
      const held = heldOperatorButtons.get(page);
      if (held && held.owner === opts.connectionSignal) {
        held.refresh();
        await page.mouse.move(input.x, input.y);
        if (heldOperatorButtons.get(page) === held) {
          await held.release();
        }
      }
    }
  }
}

/**
 * Deliver one burst of operator input in order under one navigation guard, so
 * the burst pays the guard's post-action window once instead of per input. A
 * main-frame navigation request or commit stops the burst before any later
 * input; a subframe navigation stops it only when its URL is denied.
 */
export async function sendOperatorInputViaPlaywright(
  opts: OperatorInputOptions & { inputs: BrowserOperatorInput[] },
): Promise<BrowserOperatorInputResult> {
  const { inputs, connectionSignal, ...executionOpts } = opts;
  let sent = 0;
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
    const inputOpts = { ...execution, connectionSignal };
    try {
      await runGuardedPageInteraction(page, execution, async () => {
        for (const input of inputs) {
          if (navigated || subframeDenied || execution.signal?.aborted) {
            return;
          }
          await dispatchOperatorInput(page, input, inputOpts);
          sent += 1;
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
  return {
    sent,
    ...(navigated ? { navigated: true as const } : {}),
    ...(outcome.targetId ? { targetId: outcome.targetId } : {}),
  };
}
