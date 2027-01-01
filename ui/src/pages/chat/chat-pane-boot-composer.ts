import { retireBootComposer, takeBootComposer } from "../../app/boot-composer.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import {
  composerInputHasFocus,
  focusComposerInput,
  readComposerEditor,
  selectComposerInput,
} from "../../lib/composer-input.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { showToast } from "../../lib/toast.ts";
import type { ChatPaneRuntime } from "./chat-pane-render.ts";
import { getChatComposerState, queueComposerSubmit } from "./components/chat-composer-state.ts";

function recoverBootDraft(gateway: ApplicationGateway, text: string, signal: AbortSignal) {
  const owner = gatewayPresentationScope(gateway);
  const { client, selfUser } = gateway.snapshot;
  const stop = gateway.subscribe((next) => {
    if (
      next.phase !== "connected" ||
      next.client !== client ||
      next.selfUser?.id !== selfUser?.id ||
      gatewayPresentationScope(gateway) !== owner
    ) {
      retireBootComposer();
    }
  });
  listen(signal, "abort", stop, { once: true });
  const active = () => !signal.aborted;
  const offer = (description?: string) =>
    showToast({
      severity: "warning",
      message: t("lazyView.bootDraftUnsent"),
      description,
      signal,
      durationMs: null,
      actionLabel: t("common.copy"),
      onDismiss: (reason) => {
        if (reason !== "action" && active()) {
          retireBootComposer();
        }
      },
      onAction: () => void copy(),
    });
  async function copy() {
    const copied = active() && (await copyToClipboard(text, active));
    if (!active()) {
      return;
    }
    if (copied) {
      retireBootComposer();
    } else {
      offer(t("common.copyFailed"));
    }
  }
  offer();
}

export function adoptBootComposer(
  pane: Pick<
    ChatPaneRuntime,
    "ownsRouteComposer" | "state" | "context" | "presentationId" | "awaitDomCommit"
  >,
): void {
  const state = pane.state;
  const { selfUser, phase, client } = pane.context.gateway.snapshot;
  const boot =
    pane.ownsRouteComposer &&
    state &&
    phase === "connected" &&
    client?.recoveryScopeReady &&
    selfUser !== undefined
      ? takeBootComposer(
          selfUser?.id ?? null,
          pane.context.gateway.connection.gatewayUrl,
          client.recoveryScope,
          (text, signal) => recoverBootDraft(pane.context.gateway, text, signal),
        )
      : null;
  if (!state || !boot) {
    return;
  }
  const composer = getChatComposerState(pane.presentationId);
  const saved = state.chatMessage.trim() ? state.chatMessage : "";
  const draft = saved && boot.text !== saved ? `${saved}\n${boot.text}` : boot.text;
  if (boot.text) {
    state.handleChatDraftChange(draft, saved ? (state.chatMentions ?? []) : []);
    if (boot.submit && !saved) {
      queueComposerSubmit(composer, draft);
    }
  }
  if (!boot.focused) {
    return;
  }
  const textarea = composer.composerTextarea;
  if (!textarea?.isConnected) {
    composer.restoreComposerFocus = true;
    return;
  }
  focusComposerInput(textarea, { preventScroll: true });
  const offset = draft.length - boot.text.length;
  const [start, end, direction] = boot.selection;
  void pane.awaitDomCommit().then(() => {
    if (textarea.value === draft && composerInputHasFocus(textarea)) {
      selectComposerInput(textarea, start + offset, end + offset, direction);
      if (!saved) {
        const scroll = readComposerEditor(textarea)?.scrollElement ?? textarea;
        [scroll.scrollLeft, scroll.scrollTop] = boot.scroll;
      }
    }
  });
}
