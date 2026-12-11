import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { t } from "../../i18n/index.ts";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import type { formatUiError } from "../../lib/format-error.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import type { getChatHistoryLoadState, setChatError } from "./chat-history-state.ts";
import type { getChatPendingInputs } from "./chat-pending-inputs.ts";
import type { resolveDisplayedLeafEntryId } from "./chat-send-request.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { getChatComposerState } from "./components/chat-composer-state.ts";
import type { AgentChatStart, ExplicitAgentStartPane } from "./explicit-agent-start.ts";
import type { hasDirectSessionRun } from "./run-lifecycle.ts";

registerPluginManagementEnglish();

export type ExplicitAgentStartReaders = {
  history: typeof getChatHistoryLoadState;
  pending: typeof getChatPendingInputs;
  leaf: typeof resolveDisplayedLeafEntryId;
  directRun: typeof hasDirectSessionRun;
  composer: typeof getChatComposerState;
  setError: typeof setChatError;
  formatError: typeof formatUiError;
};

export function requestExplicitAgentStart(context: ApplicationContext, sessionKey: string): void {
  const owner = chatInputOwnerForContext(context);
  owner.firstChat?.finish();
  const client = context.gateway.snapshot.client;
  if (!client || context.gateway.snapshot.phase !== "connected") {
    return;
  }
  const pathname = context.router.getState().location.pathname;
  const scope = gatewayPresentationScope(context.gateway).key;
  let retired = false;
  const stops: Array<() => void> = [];
  const observedDrafts = new WeakSet<ChatPageHost>();
  const request: AgentChatStart = {
    text: t("custodian.hatchDraft"),
    submit: (props, composer) => {
      if (
        !request.isCurrent() ||
        !areUiSessionKeysEquivalent(props.sessionKey, sessionKey) ||
        composer.composerComposing ||
        props.suggestionComposer ||
        props.goalDraftMode ||
        composer.composerTextarea?.value ||
        (props.getDraft?.() ?? props.draft) ||
        (props.getAttachments?.() ?? props.attachments ?? []).length ||
        props.replyTarget
      ) {
        return false;
      }
      const completion = props.onSend(undefined, undefined, request.text);
      if (completion) {
        void completion.then(undefined, () => undefined);
      }
      return true;
    },
    sessionKey,
    client,
    claimed: false,
    isCurrent: () =>
      !retired &&
      context.gateway.snapshot.client === client &&
      context.gateway.snapshot.phase === "connected" &&
      gatewayPresentationScope(context.gateway).key === scope &&
      context.router.getState().location.pathname === pathname,
    cancelFor: (state) => {
      if (state.client === client && areUiSessionKeysEquivalent(state.sessionKey, sessionKey)) {
        request.finish();
      }
    },
    resume: (pane) => {
      const state = pane.state;
      if (
        !state ||
        request.claimed ||
        state.client !== client ||
        !areUiSessionKeysEquivalent(state.sessionKey, sessionKey) ||
        !request.isCurrent()
      ) {
        return;
      }
      if (!observedDrafts.has(state)) {
        observedDrafts.add(state);
        stops.push(
          pane.chatState.composerDraft.subscribe(() => {
            const draft = pane.chatState.composerDraft.read();
            if (
              draft.draft ||
              draft.attachments.length ||
              draft.pendingAttachmentReads ||
              draft.goalDraftMode
            ) {
              request.finish();
            }
          }),
        );
      }
      if (
        !pane.active ||
        !pane.presented ||
        pane.explicitAgentStartReaders.history(state).phase !== "committed"
      ) {
        return;
      }
      request.claimed = true;
      void completeExplicitAgentStart(request, pane, state)
        .catch((error: unknown) => {
          if (request.isCurrent() && pane.state === state) {
            const readers = pane.explicitAgentStartReaders;
            readers.setError(state, readers.formatError(error));
          }
        })
        .finally(request.finish);
    },
    finish: () => {
      retired = true;
      for (const stop of stops) {
        stop();
      }
      if (owner.firstChat === request) {
        owner.firstChat = undefined;
      }
    },
  };
  owner.firstChat = request;
  const reconcile = () => {
    if (!request.isCurrent()) {
      request.finish();
    }
  };
  stops.push(context.gateway.subscribe(reconcile), context.router.subscribe(reconcile));
  owner.notify();
}

async function completeExplicitAgentStart(
  start: AgentChatStart,
  pane: ExplicitAgentStartPane,
  state: ChatPageHost,
): Promise<void> {
  await pane.chatState.composerPersistence.restoring;
  await pane.awaitDomCommit();
  if (!start.isCurrent() || pane.state !== state || !pane.active || !pane.presented) {
    return;
  }
  const readers = pane.explicitAgentStartReaders;
  if (
    readers.leaf(state) !== null ||
    state.chatMessages.length ||
    state.chatMessage ||
    state.chatAttachments.length ||
    pane.chatState.attachmentReads.pendingReads ||
    state.chatReplyTarget ||
    state.chatGoalDraftMode ||
    state.chatQueue.length ||
    readers.pending(state)?.page.items.length ||
    state.chatSending ||
    readers.directRun(state)
  ) {
    return;
  }
  readers.composer(pane.presentationId).sendDraft?.(start);
}
