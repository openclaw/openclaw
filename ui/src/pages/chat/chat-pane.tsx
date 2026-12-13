import { onCleanup } from "solid-js";
import { useApplication } from "../../lib/reactive/context.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import type { GatewaySpeechPlayback } from "../../lib/speech-playback.ts";
import { registerChatPane } from "./chat-pane-elements.ts";
import {
  chatPaneProperties,
  chatPanePropertyKeys,
  type ChatPaneProps,
} from "./chat-pane-inputs.ts";
import { ChatPaneRuntime } from "./chat-pane-render.ts";
import { createChatPaneView } from "./chat-pane-runtime-view.tsx";
import type { ChatPaneInputChanges } from "./chat-pane-state-owner.ts";
import { getChatComposerState } from "./components/chat-composer-state.ts";
import {
  captureChatComposerOwner,
  isChatComposerOwnerCurrent,
} from "./composer-persistence-state.ts";
import type { SidebarBinding, SidebarInsertion } from "./sidebar-draft.ts";

export type { ChatPaneProps } from "./chat-pane-inputs.ts";
type PaneMethods = Pick<
  ChatPaneRuntime,
  | "prepareForEviction"
  | "discardStagedAttachments"
  | "resumeStagedAttachments"
  | "captureNavigationFace"
  | "focusComposerInput"
  | "stageSelectionComment"
> & {
  startRealtimeTalk(playback: GatewaySpeechPlayback): void;
  captureDraftInsertion(pending?: SidebarBinding): SidebarInsertion | undefined;
};
export type ChatPaneElement = SolidBridgeElement<ChatPaneProps, PaneMethods> &
  Pick<
    ChatPaneRuntime,
    | "transcriptLoading"
    | "transcriptReady"
    | "historyRecovering"
    | "conversationPresented"
    | "hasQueuedMessageEdit"
    | "runActivity"
    | "composerReady"
  > & {
    readonly composerElement: HTMLTextAreaElement | null;
    readonly composerRestorePending: boolean;
    readonly composerRestoring: Promise<void>;
    readonly headerElement: HTMLElement | null;
  };
const runtimes = new WeakMap<HTMLElement, ChatPaneRuntime>();
const pendingInputs = new WeakSet<ChatPaneRuntime>();

function synchronizeInputs(runtime: ChatPaneRuntime, host: ChatPaneProps) {
  // Publish a queued stream before the input change admits its next pane frame.
  runtime.chatState.publishPendingRunState();
  const changes: ChatPaneInputChanges = {
    catalogProfileRelation:
      JSON.stringify(runtime.catalogProfileRelation) !==
      JSON.stringify(host.catalogProfileRelation),
    sessionKey: !Object.is(runtime.sessionKey, host.sessionKey),
    inputRegion: !Object.is(runtime.inputRegion, host.inputRegion),
    draft: !Object.is(runtime.draft, host.draft),
    focusComposer: !Object.is(runtime.focusComposer, host.focusComposer),
    routeResolutionPending: !Object.is(runtime.routeResolutionPending, host.routeResolutionPending),
  };
  Object.assign(runtime, Object.fromEntries(chatPanePropertyKeys.map((key) => [key, host[key]])));
  if (runtime.isConnected) {
    runtime.synchronizeInputs(changes);
    runtime.refreshBoardSubscriptions();
  }
}

export const ChatPaneView = defineSolidBridge<ChatPaneProps, PaneMethods>(
  "openclaw-chat-pane",
  (_props, element) => {
    const runtime = new ChatPaneRuntime(element, useApplication());
    runtimes.set(element, runtime);
    const bridgeCompletion = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(element),
      "updateComplete",
    )?.get?.bind(element);
    if (!bridgeCompletion) {
      throw new Error("Chat pane requires the bridge commit fence");
    }
    Object.defineProperty(element, "updateComplete", {
      configurable: true,
      get: () => {
        const frame = runtime.updateComplete;
        return Promise.resolve(bridgeCompletion()).then(() => frame);
      },
    });
    for (const key of [
      "transcriptLoading",
      "transcriptReady",
      "historyRecovering",
      "conversationPresented",
      "hasQueuedMessageEdit",
      "runActivity",
      "composerReady",
    ] as const) {
      Object.defineProperty(element, key, { configurable: true, get: () => runtime[key] });
    }
    Object.defineProperties(element, {
      composerRestorePending: {
        configurable: true,
        get: () => runtime.chatState.composerPersistence.restorePending,
      },
      composerRestoring: {
        configurable: true,
        get: () => runtime.chatState.composerPersistence.restoring,
      },
      composerElement: {
        configurable: true,
        get: () => getChatComposerState(runtime.presentationId).composerTextarea,
      },
      headerElement: { configurable: true, get: () => runtime.headerElement },
    });
    // The bridge owns input publication, including while this pane's frame is parked.
    synchronizeInputs(runtime, element);
    // Parent commit work discovers pane membership before child settled callbacks run.
    const unregister = registerChatPane(element);
    onCleanup(() => {
      unregister();
      runtimes.delete(element);
    });
    return createChatPaneView(runtime);
  },
  {
    properties: chatPaneProperties,
    propertyChanged: (host) => {
      const runtime = runtimes.get(host);
      if (!runtime || pendingInputs.has(runtime)) {
        return;
      }
      pendingInputs.add(runtime);
      queueMicrotask(() => {
        pendingInputs.delete(runtime);
        if (runtimes.get(host) === runtime) {
          synchronizeInputs(runtime, host);
        }
      });
      void runtime.awaitDomCommit();
    },
    methods: {
      captureDraftInsertion: (host, pending) => {
        const runtime = runtimes.get(host);
        const state = runtime?.state;
        if (
          !runtime ||
          !state ||
          !areUiSessionKeysEquivalent(state.sessionKey, runtime.sessionKey)
        ) {
          return undefined;
        }
        pending?.draft.bind(
          getChatComposerState(runtime.presentationId),
          pending.flush,
          () => state.chatMessage,
        );
        const owner = captureChatComposerOwner(state);
        const custody = state.captureComposerRecoveryOwner?.();
        const persistence = runtime.chatState.composerPersistence;
        const restoring = persistence.restoring;
        const key = state.sessionKey;
        // A parked pane has no fresh DOM frame. Merge into its restored draft,
        // never into its stale textarea or a replacement session's state.
        return (prefix: string, edit?: Parameters<SidebarInsertion>[1]) => {
          if (
            runtimes.get(host) !== runtime ||
            runtime.state !== state ||
            !persistence.active ||
            persistence.restoring !== restoring ||
            (custody && custody.resolveOwner() !== state) ||
            state.sessionKey !== key ||
            !isChatComposerOwnerCurrent(state, owner)
          ) {
            return undefined;
          }
          const value = state.chatMessage;
          // Replace only a known, nonempty tab prefix. Otherwise keep the
          // recovered draft intact and append the complete provisional text.
          const original = edit?.original ?? "";
          const replace = original.length > 0 && value.startsWith(original);
          if (!prefix && edit && original === edit.value) {
            return replace ? 0 : undefined;
          }
          const text = prefix + (edit?.value ?? "");
          if (original && value === text) {
            return 0;
          }
          const start = replace ? 0 : value.length;
          const draft = replace ? text + value.slice(original.length) : value + text;
          state.handleChatDraftChange(draft);
          persistence.persistNow();
          return start;
        };
      },
      prepareForEviction: (host) => runtimes.get(host)?.prepareForEviction(),
      discardStagedAttachments: (host) => runtimes.get(host)?.discardStagedAttachments(),
      resumeStagedAttachments: (host) => runtimes.get(host)?.resumeStagedAttachments(),
      captureNavigationFace: (host) => runtimes.get(host)?.captureNavigationFace(),
      stageSelectionComment: (host, annotation) =>
        runtimes.get(host)?.stageSelectionComment(annotation) ?? false,
      focusComposerInput: (host) => runtimes.get(host)?.focusComposerInput() ?? false,
      startRealtimeTalk: (host, playback) => {
        const pane = runtimes.get(host);
        const state = pane?.state;
        if (
          pane?.active &&
          pane.conversationPresented &&
          state?.connected &&
          !state.realtimeTalk.snapshot.realtimeTalkActive
        ) {
          void state.toggleRealtimeTalk(playback);
        }
      },
    },
  },
);

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-chat-pane": ChatPaneElement;
  }
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-chat-pane": HTMLAttributes<ChatPaneElement> & {
        [Key in keyof ChatPaneProps as `prop:${Key}`]?: ChatPaneProps[Key];
      };
    }
  }
}
