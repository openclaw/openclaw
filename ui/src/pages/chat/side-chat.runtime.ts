import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { PendingChatCreateDraft } from "../../app/chat-submissions.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { SessionCreateParams } from "../../lib/sessions/create.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { CreationComposer } from "../new-session/creation-composer.ts";
import { resolveNewSessionMentionDirectory } from "../new-session/mention-directory.ts";
import { buildChatApiAttachments } from "./attachment-api.ts";
import {
  cloneChatAttachmentsForIndependentOwner,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import type {
  PaneSessionChangeOptions,
  PendingSplitPane,
  SplitPanePage,
  SplitPaneRestore,
} from "./chat-pane-shared.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { selectedChatSessionRow } from "./chat-state-route.ts";
import { attachmentBatchRejection } from "./components/chat-attachment-admission.ts";
import { foldPastedTextAttachments } from "./pasted-text-card.ts";
import { openPendingSplitPane, openSplitPane, reopenSplitPane } from "./side-chat-split.ts";
import { rememberSideChats, sideChatsOf } from "./side-chats.ts";
import { buildLocalUserMessage } from "./user-message-content.ts";

type SideChatInput = Omit<CreationComposer["inputs"][number], "id">;

type SideChatTurn = {
  message: string;
  mentions: NonNullable<SessionCreateParams["mentions"]>;
  attachments: SessionCreateParams["attachments"];
};

type PendingSideChat = {
  key: string;
  handoff?: (rejected: boolean) => { draft: string; restore: SplitPaneRestore } | undefined;
  open: (draft: string, restore?: SplitPaneRestore) => void;
  fail: (error?: string) => boolean;
};

export type SideChatHost = {
  owner: object;
  context: ApplicationContext;
  state: ChatPageHost;
  parentSessionKey: string;
  agentId: string;
  current: () => boolean;
  focused: { element: Element | null; value: string | null };
  split: (sessionKey: string, options: PaneSessionChangeOptions) => boolean | void;
  takeOver?: { current: () => boolean };
  focusComposer?: () => boolean;
};

type DraftOptions = {
  foreground: boolean;
  key: string;
  busy: () => boolean;
  create: (pane: PendingSideChat, question: string, turn: SideChatTurn | undefined) => void;
};

const openDrafts = new WeakMap<
  object,
  { key: string; reopen: () => void; isOpen: () => boolean; close: () => void }
>();
const forking = new WeakSet<object>();
const latestOpen = new WeakMap<object, symbol>();
type SetAsideDraft = { paneId: string; composer: CreationComposer; submit: { run: () => void } };
const setAsideDrafts = new WeakMap<
  ApplicationContext["chatSubmissions"],
  Map<string, SetAsideDraft[]>
>();

function setDraftAside(context: ApplicationContext, parentKey: string, draft: SetAsideDraft): void {
  const { chatSubmissions, gateway } = context;
  let drafts = setAsideDrafts.get(chatSubmissions);
  if (!drafts) {
    const kept = new Map<string, SetAsideDraft[]>();
    drafts = kept;
    setAsideDrafts.set(chatSubmissions, kept);
    const scope = gatewayPresentationScope(gateway);
    const stop = gateway.subscribe(() => {
      if (gatewayPresentationScope(gateway) === scope) {
        return;
      }
      stop();
      setAsideDrafts.delete(chatSubmissions);
      for (const { composer } of [...kept.values()].flat()) {
        composer.dispose();
      }
    });
  }
  drafts.set(parentKey, [...(drafts.get(parentKey) ?? []), draft]);
}

function takeSetAside(host: SideChatHost, pane: PendingSplitPane): SetAsideDraft | undefined {
  const kept = setAsideDrafts.get(host.context.chatSubmissions)?.get(host.parentSessionKey) ?? [];
  const own = kept.findLastIndex((draft) => draft.paneId === pane.id);
  const index = own < 0 ? kept.findLastIndex((draft) => !pane.hasPane(draft.paneId)) : own;
  return index < 0 ? undefined : kept.splice(index, 1)[0];
}

function prepareTurn(context: ApplicationContext, input: SideChatInput): SideChatTurn {
  const body = foldPastedTextAttachments(input.text, input.attachments);
  const attachments = body.attachments.filter((item) => !item.selectionAnnotation);
  const rejection = attachmentBatchRejection(attachments, context.gateway.snapshot.hello?.policy);
  if (rejection !== undefined) {
    throw new Error(rejection);
  }
  return {
    message: body.text,
    mentions: (input.mentions ?? []).map(({ profileId, start, end, access }) => ({
      profileId,
      start,
      end,
      access,
    })),
    attachments: attachments.length ? buildChatApiAttachments(attachments) : undefined,
  };
}

function restoreInput(composer: CreationComposer, input: SideChatInput): void {
  composer.setMessage(input.text, input.mentions);
  composer.attachmentDraft.replace(input.attachments);
}

function focusUnchanged(focused: SideChatHost["focused"]): () => boolean {
  const { element: from, value } = focused;
  return () => {
    const active = document.activeElement;
    if (!active || active === document.body) {
      return !from || from === document.body || !from.isConnected;
    }
    return (
      active === from &&
      (value === null ||
        ((active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) &&
          active.value === value))
    );
  };
}

function pendingPaneHasFocus(sessionKey: string): boolean | undefined {
  const focused = document.activeElement;
  if (!focused || focused === document.body) {
    return undefined;
  }
  const pending = focused.closest("openclaw-pending-session-create");
  return pending !== null && "sessionKey" in pending && pending.sessionKey === sessionKey;
}

function openDraft(host: SideChatHost, options: DraftOptions): boolean {
  const { context } = host;
  const { key } = options;
  const open = openDrafts.get(host.owner);
  if (open) {
    if (open.isOpen() && context.chatSubmissions.readCreateFor(open.key)?.draft) {
      open.reopen();
      return true;
    }
    open.close();
  }
  const owns = focusUnchanged(host.focused);
  const scope = gatewayPresentationScope(context.gateway);
  const creation = { sessionKey: key, admitted: false };
  const canDisplay = () => gatewayPresentationScope(context.gateway) === scope;
  const displayName = t("chat.sidePanel.companion");
  let drafting = false;
  let stopScope = () => {};
  const setDrafting = (next: boolean) => {
    drafting = next;
    stopScope();
    stopScope = next
      ? context.gateway.subscribe(() => {
          if (drafting && !canDisplay()) {
            draft.close();
          }
        })
      : () => {};
  };
  let sent: SideChatInput | undefined;
  let carried: (SplitPaneRestore & { draft: string }) | undefined;
  let dictationFailed: ((error: Error) => void) | undefined;
  let pane: PendingSplitPane | undefined;
  let submit = { run: send };
  const ownSubmit = submit;
  let composer = new CreationComposer(context, host.agentId, false, () =>
    queueMicrotask(() => ownSubmit.run()),
  );
  const configure = () => {
    composer.assistantName = host.state.assistantName;
    composer.acceptsCommands = true;
    composer.prepareDictationSession = () => {
      if (!drafting || options.busy()) {
        return Promise.reject(new Error(t("newSession.createFailed")));
      }
      composer.flushInput?.();
      carried = {
        draft: composer.message,
        attachments: cloneChatAttachmentsForIndependentOwner(composer.attachmentDraft.attachments),
        ...(composer.mentions.length ? { mentions: composer.mentions } : {}),
        dictate: true,
      };
      setDrafting(false);
      handle.update({ creation, displayName, canDisplay, message: null });
      options.create(pending, "", undefined);
      return new Promise<string | undefined>((_resolve, reject) => {
        dictationFailed = reject;
      });
    };
    composer.mentionDirectory = () =>
      resolveNewSessionMentionDirectory({ context, agentId: host.agentId, draftOwnerKey: key });
  };
  configure();
  const draft: PendingChatCreateDraft = {
    sideChat: {
      parentSessionKey: host.parentSessionKey,
      select: (sessionKey) => {
        if (!drafting) {
          return;
        }
        composer.flushInput?.();
        const parked = composer.hasInput && pane !== undefined;
        if (parked) {
          submit.run = () => {};
          setDraftAside(context, host.parentSessionKey, { paneId: pane!.id, composer, submit });
        }
        setDrafting(false);
        pane?.select(sessionKey);
        handle.clear();
        if (!parked) {
          composer.dispose();
        }
      },
    },
    focus: { mount: () => owns() && pane?.selected() !== false },
    close: () => {
      if (!drafting) {
        return;
      }
      setDrafting(false);
      pane?.close();
      handle.clear();
      composer.dispose();
    },
    unmounted: () => {
      if (!pane?.isOpen() || !canDisplay()) {
        draft.close();
      }
    },
  };
  const draftEntry = () => ({ creation, message: null, displayName, canDisplay, composer, draft });
  const handle = context.chatSubmissions.beginBackgroundCreate(draftEntry());
  const release = () => {
    if (sent) {
      releaseChatAttachmentPayloads(sent.attachments);
      sent = undefined;
    }
    composer.dispose();
  };
  const pending: PendingSideChat = {
    key,
    handoff: (rejected) =>
      carried
        ? { draft: carried.draft, restore: carried }
        : sent && rejected
          ? {
              draft: sent.text,
              restore: {
                attachments: cloneChatAttachmentsForIndependentOwner(sent.attachments),
                ...(sent.mentions?.length ? { mentions: sent.mentions } : {}),
              },
            }
          : undefined,
    open: (draftText, restore) => {
      creation.admitted = true;
      pane?.open(draftText, pendingPaneHasFocus(key), restore);
      handle.clear();
      release();
    },
    fail: (error) => {
      const input = sent;
      if (carried) {
        releaseChatAttachmentPayloads(carried.attachments);
        carried = undefined;
        dictationFailed?.(new Error(error ?? t("newSession.createFailed")));
        dictationFailed = undefined;
        if (error !== undefined && pane?.isOpen() && canDisplay()) {
          setDrafting(true);
          handle.update(draftEntry());
          showToast({ severity: "error", message: error });
          return true;
        }
      }
      if (error === undefined || !input || !pane?.isOpen() || !canDisplay()) {
        handle.clear();
        release();
        pane?.close();
        return false;
      }
      sent = undefined;
      setDrafting(true);
      restoreInput(composer, input);
      handle.update(draftEntry());
      showToast({ severity: "error", message: error });
      return true;
    },
  };
  function send() {
    const input = drafting ? composer.inputs[0] : undefined;
    if (!input) {
      return;
    }
    composer.inputs = [];
    if (options.busy()) {
      restoreInput(composer, input);
      return;
    }
    let turn: SideChatTurn;
    try {
      turn = prepareTurn(context, input);
    } catch (error) {
      restoreInput(composer, input);
      showToast({ severity: "error", message: formatUiError(error) });
      return;
    }
    setDrafting(false);
    sent = input;
    handle.update({
      creation,
      displayName,
      canDisplay,
      message: buildLocalUserMessage(input, "available"),
    });
    options.create(pending, input.text, turn);
  }
  const openPendingPane = openPendingSplitPane((next) => (pane = next));
  const openPane = (page: SplitPanePage) =>
    (options.foreground || !page.narrow()) && openPendingPane(page);
  if (
    !host.split(key, host.takeOver ? { takeOver: openPane } : { splitRight: openPane }) ||
    !pane
  ) {
    handle.clear();
    composer.dispose();
    return false;
  }
  if (!pane.visible()) {
    composer.dispose();
    handle.update({ creation, displayName, canDisplay, message: null });
    const opened = pane;
    options.create(
      {
        key,
        open: (draftText, restore) => {
          creation.admitted = true;
          opened.open(draftText, undefined, restore);
          handle.clear();
        },
        fail: () => {
          handle.clear();
          opened.close();
          return false;
        },
      },
      "",
      undefined,
    );
    return true;
  }
  const kept = takeSetAside(host, pane);
  if (kept) {
    composer.dispose();
    ({ composer, submit } = kept);
    submit.run = send;
    configure();
    handle.update(draftEntry());
  }
  setDrafting(true);
  openDrafts.set(host.owner, {
    key,
    isOpen: () => pane?.isOpen() === true,
    close: draft.close,
    reopen: () => {
      if (!pane?.visible()) {
        pane?.activate();
      }
      requestAnimationFrame(() => draft.focus.current?.());
    },
  });
  return true;
}

function openPending(
  host: SideChatHost,
  key: string,
  input: SideChatInput,
): PendingSideChat | undefined {
  const { context } = host;
  const scope = gatewayPresentationScope(context.gateway);
  const creation = { sessionKey: key, admitted: false };
  const handle = context.chatSubmissions.beginBackgroundCreate({
    creation,
    message: input.attachments.length ? null : buildLocalUserMessage(input, "available"),
    displayName: t("chat.sidePanel.companion"),
    canDisplay: () => gatewayPresentationScope(context.gateway) === scope,
  });
  let pane: PendingSplitPane | undefined;
  if (!host.split(key, { splitRight: openPendingSplitPane((next) => (pane = next)) }) || !pane) {
    handle.clear();
    return undefined;
  }
  const settled = pane;
  return {
    key,
    open: (draft, restore) => {
      creation.admitted = true;
      settled.open(draft, undefined, restore);
      handle.clear();
    },
    fail: () => {
      handle.clear();
      settled.close();
      return false;
    },
  };
}

async function create(
  host: SideChatHost,
  key: string | undefined,
  pendingPane: PendingSideChat | undefined,
  question: string,
  turn: SideChatTurn | undefined,
  draft: string,
): Promise<boolean> {
  const { state, parentSessionKey, agentId, current } = host;
  const loaded = current()
    ? selectedChatSessionRow(state)
    : state.sessionsResult?.sessions.find((candidate) => candidate.key === parentSessionKey);
  const fail = (error: string) => {
    if (!pendingPane?.fail(error) && (host.takeOver?.current() ?? current())) {
      showToast({ severity: "error", message: error });
    }
    return false;
  };
  const message = turn?.message ?? question;
  forking.add(host.owner);
  try {
    const row =
      loaded ??
      (
        await state.client?.request<{ session: GatewaySessionRow | null }>("sessions.describe", {
          key: parentSessionKey,
          agentId,
        })
      )?.session;
    const created = await state.sessions.createResult({
      agentId,
      parentSessionKey,
      fork: true,
      surface: "side-chat",
      ...(key && pendingPane ? { key } : {}),
      ...(row?.hasActiveRun || (current() && state.chatRunId)
        ? { forkFrom: "last-completed" as const }
        : {}),
      ...(isIncognitoSessionKey(parentSessionKey) ? { incognito: true } : {}),
      ...(message ? { message } : {}),
      ...(turn?.mentions.length ? { mentions: turn.mentions } : {}),
      ...(turn?.attachments?.length ? { attachments: turn.attachments } : {}),
    });
    if (!created) {
      return fail(state.sessionsError ?? t("newSession.createFailed"));
    }
    const rejected = created.initialRun.status === "rejected" ? created.initialRun : undefined;
    if (
      turn?.attachments?.length &&
      !pendingPane?.handoff &&
      created.initialRun.status !== "started"
    ) {
      return fail(rejected?.error ?? t("chat.sendErrors.sendFailed"));
    }
    const handoff = pendingPane?.handoff?.(rejected !== undefined);
    const nextDraft = handoff?.draft ?? (rejected ? question : draft);
    let opened: boolean | void = true;
    if (pendingPane && areUiSessionKeysEquivalent(created.key, pendingPane.key)) {
      pendingPane.open(nextDraft, handoff?.restore);
    } else {
      pendingPane?.fail();
      if (!(host.takeOver?.current() ?? current())) {
        return created.initialRun.status === "started";
      }
      const openPane = openSplitPane(nextDraft, handoff?.restore);
      opened = host.split(
        created.key,
        host.takeOver ? { takeOver: openPane } : { splitRight: openPane },
      );
    }
    if (rejected) {
      showToast({ severity: "error", message: rejected.error });
    }
    return opened !== false || created.initialRun.status === "started";
  } catch (error) {
    return fail(formatUiError(error));
  } finally {
    forking.delete(host.owner);
  }
}

async function findSideChats(host: SideChatHost): Promise<GatewaySessionRow[]> {
  const loaded = sideChatsOf(host.state.sessionsResult?.sessions, host.parentSessionKey);
  const client = host.state.client;
  if (!client || loaded.some((row) => !host.context.sessions.archiveVisibility(row.key))) {
    return loaded;
  }
  const result = await client.request<{ sessions?: GatewaySessionRow[] }>("sessions.list", {
    rowMode: "compact",
    excludeDock: true,
    limit: 200,
    spawnedBy: host.parentSessionKey,
  });
  return sideChatsOf(result.sessions, host.parentSessionKey);
}

export async function openSideChat(
  host: SideChatHost,
  question: string,
  draft: string,
  attachments: SideChatInput["attachments"],
): Promise<boolean> {
  if (forking.has(host.owner)) {
    if (attachments.length) {
      showToast({ severity: "error", message: t("chat.sendErrors.newSessionLoading") });
    }
    return false;
  }
  const { chatMessage } = host.state;
  const request = Symbol("open side chat");
  latestOpen.set(host.owner, request);
  if (
    !question &&
    !draft &&
    !attachments.length &&
    !host.takeOver &&
    !openDrafts.get(host.owner)?.isOpen()
  ) {
    if (selectedChatSessionRow(host.state)?.createdSurface === "side-chat") {
      return host.focusComposer?.() ?? true;
    }
    const ownsFocus = focusUnchanged(host.focused);
    const replaced = () => !host.current() || latestOpen.get(host.owner) !== request;
    let existing: GatewaySessionRow[];
    try {
      existing = await findSideChats(host);
    } catch (error) {
      if (replaced()) {
        return false;
      }
      throw error;
    }
    if (replaced()) {
      return false;
    }
    if (host.state.client) {
      rememberSideChats(host.context.gateway, host.state.client, host.parentSessionKey, existing);
    }
    const reopenable = existing.filter((row) => !host.context.sessions.archiveVisibility(row.key));
    if (reopenable[0]) {
      const opened = host.split(reopenable[0].key, {
        splitRight: reopenSplitPane(
          reopenable.map((row) => row.key),
          ownsFocus(),
          host.state.chatMessage === chatMessage,
        ),
      });
      return opened !== false;
    }
  }
  const key = isIncognitoSessionKey(host.parentSessionKey)
    ? undefined
    : `agent:${host.agentId}:dashboard:${generateUUID()}`;
  if (key && !question && !draft && !attachments.length) {
    return openDraft(host, {
      key,
      foreground: host.state.chatMessage === chatMessage,
      busy: () => forking.has(host.owner),
      create: (pane, text, turn) => void create(host, key, pane, text, turn, ""),
    });
  }
  const input = { text: question, attachments, createdAt: Date.now() };
  const turn = attachments.length ? prepareTurn(host.context, input) : undefined;
  const pendingPane = key ? openPending(host, key, input) : undefined;
  return create(host, key, pendingPane, question, turn, draft);
}
