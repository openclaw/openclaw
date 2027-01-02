import { asNullableRecord, asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal } from "solid-js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { SessionsRewindResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { registerChatSessionOptionalEnglish } from "../../i18n/locales/en-chat-session-optional.ts";
import { focusComposerInput } from "../../lib/composer-input.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { uiConversationMatches, uiSessionEventMatches } from "../../lib/sessions/session-key.ts";
import { readSessionChangedEvent } from "../../lib/sessions/session-row-reconcile.ts";
import { showToast } from "../../lib/toast.ts";
import { restoreChatEditorDraft } from "./chat-history-actions.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { ChatRewindNotice } from "./chat-view-notices.tsx";
import {
  chatAttachmentBatchBytes,
  resolveChatAttachmentLimits,
} from "./components/chat-attachment-admission.ts";
import type { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";

registerEnglishCatalog(registerChatSessionOptionalEnglish);

const REWIND_PROGRESS_DELAY_MS = 500;
const MAX_KEPT_ATTACHMENT_CHARS = 32 * 1024 * 1024;

type RewindRecovery = {
  client: ChatPageHost["client"];
  sessionKey: string;
  agentId: string | undefined;
  pending: number;
  slow: boolean;
  kept?: SessionsRewindResult;
  keptOrder?: number;
};

let keptCount = 0;

const attachmentChars = (result: SessionsRewindResult | undefined) =>
  result?.editorAttachments?.reduce((total, { data }) => total + data.length, 0) ?? 0;

class ChatRewindRecoveries {
  private entries: RewindRecovery[] = [];
  private stopGateway?: () => void;
  private readonly revision = createSignal(0, { ownedWrite: true });

  constructor(private readonly siblings: ReadonlyMap<string, ChatRewindRecoveries>) {}

  begin(
    gateway: ApplicationContext["gateway"],
    state: ChatPageHost,
    { client, sessionKey, agentId }: Pick<RewindRecovery, "client" | "sessionKey" | "agentId">,
  ) {
    this.stopGateway ??= this.followGateway(gateway);
    let entry = this.entries.find(
      (other) =>
        other.client === client &&
        uiConversationMatches(state, sessionKey, other.sessionKey, other.agentId, agentId),
    );
    if (!entry) {
      entry = { client, sessionKey, agentId, pending: 0, slow: false };
      this.entries = [
        ...this.entries.filter((other) => other.client === client && (other.kept || other.pending)),
        entry,
      ];
    }
    const recovery = entry;
    recovery.pending += 1;
    const progress = setTimeout(() => {
      recovery.slow = true;
      this.publish();
    }, REWIND_PROGRESS_DELAY_MS);
    this.publish();
    let settled = false;
    const settle = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(progress);
      recovery.pending -= 1;
      recovery.slow &&= recovery.pending > 0;
      this.publish();
    };
    return {
      complete: (kept?: SessionsRewindResult) => {
        recovery.kept = kept;
        recovery.keptOrder = keptCount += 1;
        this.releaseOlderAttachments();
        settle();
      },
      settle,
    };
  }

  notice(
    state: ChatPageHost,
    addToDraft: (result: SessionsRewindResult) => boolean,
  ): ChatRewindNotice | undefined {
    this.revision[0]();
    const recovery = this.find(state);
    if (recovery?.pending) {
      return recovery.slow ? { status: "pending" } : undefined;
    }
    const result = recovery?.kept;
    if (!recovery || !result) {
      return undefined;
    }
    const isCurrent = () => recovery.kept === result && !recovery.pending;
    const retire = () => {
      if (isCurrent()) {
        recovery.kept = undefined;
        this.publish();
      }
    };
    if (!result.editorText && !result.editorAttachments?.length) {
      return { status: "released", onDismiss: retire };
    }
    return {
      status: "kept",
      onAddToDraft: () => {
        if (isCurrent() && addToDraft(result)) {
          retire();
        }
      },
      onDismiss: retire,
    };
  }

  refresh(): void {
    if (this.entries.length) {
      this.publish();
    }
  }

  clear(): void {
    this.stopGateway?.();
    this.stopGateway = undefined;
    this.keepEntries([]);
  }

  private releaseOlderAttachments(): void {
    let chars = 0;
    for (const entry of [...this.siblings.values()]
      .flatMap(({ entries }) => entries)
      .toSorted((a, b) => (b.keptOrder ?? 0) - (a.keptOrder ?? 0))) {
      const size = attachmentChars(entry.kept);
      if (!entry.kept || !size) {
        continue;
      }
      if (chars && chars + size > MAX_KEPT_ATTACHMENT_CHARS) {
        entry.kept = {
          ...entry.kept,
          editorAttachments: undefined,
          editorAttachmentsIncomplete: true,
        };
      } else {
        chars += size;
      }
    }
    this.siblings.forEach((sibling) => sibling.refresh());
  }

  private followGateway(gateway: ApplicationContext["gateway"]): () => void {
    const stopConnection = gateway.subscribe(({ phase }) => {
      if (phase !== "connected") {
        this.keepEntries([]);
      }
    });
    const stopEvents = gateway.subscribeEvents((event) => {
      if (event.event === "socket.drain" || event.event === "sessions.changed") {
        this.retireChangedSession(gateway, event.payload);
      }
    });
    return () => {
      stopConnection();
      stopEvents();
    };
  }

  private keepEntries(entries: RewindRecovery[]): void {
    if (entries.length !== this.entries.length) {
      this.entries = entries;
      this.publish();
    }
  }

  private retireChangedSession(gateway: ApplicationContext["gateway"], payload: unknown): void {
    const reason = asNullableRecord(payload)?.reason;
    const changed = readSessionChangedEvent(payload);
    if (!changed || (reason !== "reset" && reason !== "new" && reason !== "delete")) {
      return;
    }
    const { hello } = gateway.snapshot;
    this.keepEntries(
      this.entries.filter(
        ({ sessionKey, agentId }) =>
          !uiSessionEventMatches(
            { hello, assistantAgentId: agentId, sessionKey },
            changed.key,
            changed.agentId,
          ),
      ),
    );
  }

  private find(state: ChatPageHost): RewindRecovery | undefined {
    return this.entries.find(
      ({ client, sessionKey, agentId }) =>
        client === state.client && visibleSessionMatches(state, sessionKey, agentId),
    );
  }

  private publish(): void {
    this.revision[1]((previous) => previous + 1);
  }
}

const recoveriesByContext = new WeakMap<ApplicationContext, Map<string, ChatRewindRecoveries>>();

export function rewindRecoveriesForPane(
  context: ApplicationContext,
  paneId: string,
): ChatRewindRecoveries {
  let byPane = recoveriesByContext.get(context);
  if (!byPane) {
    byPane = new Map();
    recoveriesByContext.set(context, byPane);
  }
  let recoveries = byPane.get(paneId);
  if (!recoveries) {
    recoveries = new ChatRewindRecoveries(byPane);
    byPane.set(paneId, recoveries);
  }
  return recoveries;
}

export function clearRewindRecoveries(context: ApplicationContext, paneId: string): void {
  const byPane = recoveriesByContext.get(context);
  byPane?.get(paneId)?.clear();
  byPane?.delete(paneId);
}

export function formatRewindError(error: unknown): string | undefined {
  return error instanceof GatewayRequestError &&
    asOptionalRecord(error.details)?.reason === "off-active-path"
    ? t("chat.rewindRecovery.messageMoved")
    : undefined;
}

export function addRewindToDraft(
  state: ChatPageHost,
  result: SessionsRewindResult,
  composer: {
    attachmentReads: Pick<ChatAttachmentReadLifecycle, "pendingBytes">;
    input: HTMLTextAreaElement | null | undefined;
    anchor: HTMLElement;
    signal: AbortSignal;
    onAttachmentsChange: (attachments: ChatPageHost["chatAttachments"]) => void;
    onIncompleteRestore: () => void;
  },
): boolean {
  const { draft, attachments, editorAttachmentsIncomplete } = restoreChatEditorDraft(result);
  const limits = resolveChatAttachmentLimits(state.hello?.policy);
  const addedBytes = chatAttachmentBatchBytes(attachments);
  const stagedBytes =
    chatAttachmentBatchBytes(state.chatAttachments) + composer.attachmentReads.pendingBytes(limits);
  if (
    limits &&
    addedBytes > 0 &&
    stagedBytes > 0 &&
    stagedBytes + addedBytes > limits.maxBatchBytes
  ) {
    showToast({
      message: t("chat.rewindRecovery.draftTooLarge"),
      anchor: composer.anchor,
      severity: "error",
      signal: composer.signal,
    });
    return false;
  }
  composer.onAttachmentsChange([...state.chatAttachments, ...attachments]);
  if (draft) {
    state.handleChatDraftChange(
      state.chatMessage ? `${state.chatMessage}\n\n${draft}` : draft,
      state.chatMentions,
    );
  }
  state.composerDraftChanged?.();
  if (editorAttachmentsIncomplete) {
    composer.onIncompleteRestore();
  }
  focusComposerInput(composer.input);
  return true;
}
