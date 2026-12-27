import { composerInputHasFocus, focusComposerInput } from "../../lib/composer-input.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";
import { chatPanesWithin } from "./chat-pane-elements.ts";
import type { SessionChatRouteData } from "./route-loader.ts";

const HANDOFF_TTL_MS = 30_000;
const MAINTENANCE_MS = 15_000;
const RETRY_MS = 250;

type PendingHandoff = {
  expiresAt: number;
  sessionKey: string;
  sourceData: SessionChatRouteData;
};

let pendingHandoff: PendingHandoff | undefined;

function pendingMatches(sessionKey: string, data: SessionChatRouteData): boolean {
  if (!pendingHandoff) {
    return false;
  }
  if (pendingHandoff.expiresAt <= Date.now()) {
    pendingHandoff = undefined;
    return false;
  }
  return (
    pendingHandoff.sourceData !== data &&
    areUiSessionKeysEquivalent(pendingHandoff.sessionKey, sessionKey)
  );
}

export class RouteDraftComposerFocus {
  private cancelMaintenance: (() => void) | undefined;

  constructor(private readonly host: HTMLElement) {}

  rendered(
    data: SessionChatRouteData | undefined,
    activeSessionKey: string | null | undefined,
    consumedData: SessionChatRouteData | null,
  ): boolean {
    const matchesActivePane = Boolean(
      data &&
      (activeSessionKey === undefined ||
        (activeSessionKey !== null &&
          areUiSessionKeysEquivalent(activeSessionKey, data.sessionKey))),
    );
    if (data && !data.draft && matchesActivePane && pendingMatches(data.sessionKey, data)) {
      pendingHandoff = undefined;
      this.maintain(data.sessionKey);
    }
    return Boolean(
      data &&
      consumedData !== data &&
      matchesActivePane &&
      (data.draft !== undefined || data.focusComposer),
    );
  }

  shouldFocusPane(
    active: boolean,
    hasDraft: unknown,
    sessionKey: string,
    data?: SessionChatRouteData,
  ): boolean {
    return Boolean(
      active &&
      data &&
      ((hasDraft && data.focusComposer) || (!hasDraft && pendingMatches(sessionKey, data))),
    );
  }

  beforeDraftCleanup(data: SessionChatRouteData): void {
    if (!data.focusComposer) {
      return;
    }
    pendingHandoff = {
      expiresAt: Date.now() + HANDOFF_TTL_MS,
      sessionKey: data.sessionKey,
      sourceData: data,
    };
  }

  dispose(): void {
    this.cancelMaintenance?.();
  }

  private maintain(sessionKey: string): void {
    this.cancelMaintenance?.();
    const deadline = Date.now() + resolveUiTimeoutMs("ui.chat.focus-handoff", MAINTENANCE_MS);
    let ownedComposer: HTMLTextAreaElement | undefined;
    let timer: number | undefined;
    const doc = this.host.ownerDocument;
    const cancel = () => {
      window.clearTimeout(timer);
      stopEvents.forEach((stop) => stop());
      this.cancelMaintenance = undefined;
    };
    const onFocus = () => {
      if (!composerInputHasFocus(ownedComposer)) {
        cancel();
      }
    };
    const stopEvents = [
      listen(doc, "pointerdown", cancel, true),
      listen(doc, "keydown", cancel, true),
      listen(doc, "focusin", onFocus, true),
    ];
    this.cancelMaintenance = cancel;

    const focusCurrentComposer = () => {
      if (!this.host.isConnected) {
        cancel();
        return;
      }
      const pane = chatPanesWithin(this.host).find(
        (candidate) =>
          candidate.active &&
          candidate.sessionKey !== undefined &&
          areUiSessionKeysEquivalent(candidate.sessionKey, sessionKey),
      );
      const composer = pane?.composerElement;
      const activeElement = doc.activeElement;
      const focusStillOwned =
        composerInputHasFocus(ownedComposer) ||
        activeElement === doc.body ||
        (activeElement instanceof HTMLElement && !activeElement.isConnected);

      if (composer && (!ownedComposer || focusStillOwned)) {
        ownedComposer = composer;
        focusComposerInput(composer, { preventScroll: true });
      } else if (ownedComposer && !focusStillOwned) {
        cancel();
        return;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) {
        timer = window.setTimeout(focusCurrentComposer, Math.min(remainingMs, RETRY_MS));
      } else {
        cancel();
      }
    };

    focusCurrentComposer();
  }
}
