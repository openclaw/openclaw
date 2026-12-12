import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  createMemo,
  createSignal,
  Errored,
  lazy,
  Loading,
  onSettled,
  Show,
  untrack,
  useContext,
} from "solid-js";
import type { OpenClawCanvasWidgetView } from "../../../components/canvas-widget-view.tsx";
import { dispatchWidgetPrompt } from "../../../components/mcp-app-security.ts";
import type { McpAppViewProps } from "../../../components/mcp-app-view-types.ts";
import { IconButton } from "../../../components/solid/icon-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerChatToolWidgetsEnglish } from "../../../i18n/locales/en-chat-tool-widgets.ts";
import { registerMcpAppEnglish } from "../../../i18n/locales/en-mcp-app.ts";
import {
  canvasWidgetNameForDocument,
  mcpAppWidgetNameForViewId,
  type BoardProvider,
} from "../../../lib/board/provider.ts";
import {
  isInternalCanvasEntryUrl,
  resolveCanvasIframeUrl,
  resolveEmbedSandbox,
  type EmbedSandboxMode,
} from "../../../lib/chat/canvas-embed-policy.ts";
import { createCanvasFramePresentation } from "../../../lib/chat/canvas-frame-presentation.ts";
import { getCanvasWidgetFrameConnectionGeneration } from "../../../lib/chat/canvas-widget-frame-generation.ts";
import { isLoaderUncarriedFrame } from "../../../lib/chat/loader-frame.ts";
import type {
  CanvasToolPreview,
  ToolPreview as ToolPreviewModel,
} from "../../../lib/chat/tool-cards.ts";
import { parseYouTubeVideoUrl } from "../../../lib/chat/youtube-video.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { showToast } from "../../../lib/toast.ts";
import { postWidgetTheme, registerWidgetThemeFrame } from "../../../lib/widget-theme.ts";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";
import { RawOutputToggle } from "./chat-tool-content.solid.tsx";
import { TranscriptRowKeyContext } from "./chat-transcript-layout.ts";
import type { LoaderCanvasExportSource } from "./loader-canvas-frame.tsx";
import { widgetActionsPlacementRef } from "./widget-actions-placement.ts";
import { WidgetCardMenu, type WidgetRawDetailsLabel } from "./widget-card-menu.tsx";
import {
  createWidgetCommentInteraction,
  widgetInspectionOutlineStyle,
} from "./widget-comment-interaction.ts";
import { exportWidget } from "./widget-export.ts";
import { WidgetPinButton, type WidgetPinTarget } from "./widget-pin-button.tsx";
import {
  isManagedCanvasDocumentPreview,
  widgetPreviewHeight,
  widgetPreviewLayoutKey,
} from "./widget-preview-layout.ts";

registerEnglishCatalog(registerChatToolWidgetsEnglish);

const LoaderCanvasFrame = lazy(() => import("./loader-canvas-frame.tsx"), {
  export: "LoaderCanvasFrame",
});

registerEnglishCatalog(registerChatSessionEnglish);

registerMcpAppEnglish();

const YouTubeVideoCard = lazy(() => import("./youtube-video-card.tsx"), {
  export: "YouTubeVideoCard",
});

const CanvasWidgetMount = lazy(() => import("./canvas-widget-mount.tsx"), {
  export: "CanvasWidgetMount",
});

const McpAppPreview = lazy(async () => {
  await import("../../../components/mcp-app-view.tsx");
  // Native hosts retain their context admission when a transcript is detached.
  return { default: McpAppHost };
});

function McpAppHost(
  props: Pick<McpAppViewProps, "sessionKey" | "viewId" | "height" | "onHeightChange" | "title">,
) {
  return (
    <mcp-app-view
      prop:sessionKey={props.sessionKey}
      prop:viewId={props.viewId}
      prop:height={props.height}
      prop:onHeightChange={props.onHeightChange}
      style={{ "min-height": `${props.height}px` }}
      title={props.title}
    />
  );
}

type WidgetCardOptions = {
  rawText?: string | null;
  toggleRawDetails?: () => boolean;
  canvasPluginSurfaceUrl?: string | null;
  mediaReadAllowed?: boolean;
  embedSandboxMode?: EmbedSandboxMode;
  allowExternalEmbedUrls?: boolean;
  sessionKey?: string;
  messageTimestamp?: number;
  boardProvider?: BoardProvider;
  widgetLayout?: import("../session-message-cache.ts").ChatWidgetLayout;
};

type WidgetExportSource =
  | HTMLIFrameElement
  | OpenClawCanvasWidgetView
  | LoaderCanvasExportSource
  | undefined;

// Sandboxed widget documents report their content height via postMessage so the
// preview iframe can fit short/tall widgets. The event source must be one of our
// preview frames and the height is clamped, so widget code can only resize its
// own frame within the same bounds the preview contract allows.
const WIDGET_SIZE_MESSAGE_TYPE = "openclaw:widget-size";
const WIDGET_PROMPT_OFFER_MESSAGE_TYPE = "openclaw:widget-prompt-offer";
const WIDGET_PROMPT_MESSAGE_TYPE = "openclaw:widget-prompt";
const WIDGET_PROMPT_HOST_READY_MESSAGE_TYPE = "openclaw:widget-prompt-host-ready";
const WIDGET_CHAT_HOST_MESSAGE_TYPE = "openclaw:widget-chat-host";
const WIDGET_FRAME_MIN_HEIGHT = 48;
// The ceiling is an abuse bound, not a layout preference: a widget that reports
// a runaway size cannot blow up the transcript, but ordinary tall widgets must
// fit their content here — a frame shorter than its document scrolls inside the
// row, which hides content behind a nested scrollbar the transcript cannot see.
const WIDGET_FRAME_MAX_HEIGHT = 8000;
// Frames register on load so messages can be matched to their owning preview.
const widgetFrameRegistry = new Set<HTMLIFrameElement>();
const widgetFrameResize = new WeakMap<HTMLIFrameElement, (height: number) => void>();
const widgetFramePromptActive = new WeakMap<HTMLIFrameElement, () => boolean>();
const loadedWidgetFrames = new WeakSet<HTMLIFrameElement>();
// Keyed by window, not a module boolean: non-isolated test workers swap the
// global window between files while module state persists.
const widgetSizeListenerWindows = new WeakSet<Window>();

function handleWidgetPromptMessage(frame: HTMLIFrameElement, data: unknown) {
  if (
    !isRecord(data) ||
    data.type !== WIDGET_PROMPT_MESSAGE_TYPE ||
    !widgetFramePromptActive.get(frame)?.()
  ) {
    return;
  }
  void dispatchWidgetPrompt(frame, data.prompt, frame.getAttribute("src") ?? "");
}

// Prompt authority is a MessagePort OFFERED by the trusted bridge script that
// wraps every hosted widget document. The bridge posts its offer at document
// parse time — before any widget code can run, steal the endpoint, or navigate
// the frame — so buffering only the FIRST offer per content window and adopting
// it once, at the frame's first load, binds the capability to the genuine
// widget document. A document that navigates away closes its ports with it,
// externally allowed embed URLs are never adopted, and later offers or loads
// cannot re-arm a consumed frame.
const pendingWidgetPromptPorts = new WeakMap<object, MessagePort>();
const offeredWidgetPromptSources = new WeakSet<object>();
const promptEligibleFrames = new WeakSet<HTMLIFrameElement>();
const adoptedWidgetPromptFrames = new WeakSet<HTMLIFrameElement>();
// Keyed by window, not a module boolean: non-isolated test workers swap the
// global window between files while module state persists.
const widgetPromptOfferListenerWindows = new WeakSet<Window>();

function tryAdoptWidgetPromptPort(frame: HTMLIFrameElement) {
  const source = frame.contentWindow;
  if (adoptedWidgetPromptFrames.has(frame) || !promptEligibleFrames.has(frame) || !source) {
    return;
  }
  const port = pendingWidgetPromptPorts.get(source);
  if (!port) {
    return;
  }
  adoptedWidgetPromptFrames.add(frame);
  pendingWidgetPromptPorts.delete(source);
  listen(port, "message", (message) => {
    handleWidgetPromptMessage(frame, message.data);
  });
  port.start();
  // The wrapper waits for this trusted adoption signal before using the
  // legacy inline channel, so board widgets can wait for their view ticket.
  port.postMessage({ type: WIDGET_PROMPT_HOST_READY_MESSAGE_TYPE });
}

function installWidgetPromptOfferListener() {
  if (typeof window === "undefined" || widgetPromptOfferListenerWindows.has(window)) {
    return;
  }
  widgetPromptOfferListenerWindows.add(window);
  // Window-lifetime transport: offers can arrive before any preview frame mounts.
  listen(window, "message", (event) => {
    const data: unknown = event.data;
    if (!isRecord(data) || data.type !== WIDGET_PROMPT_OFFER_MESSAGE_TYPE) {
      return;
    }
    const source = event.source;
    const port = event.ports[0];
    // Hosted widget documents run in an opaque origin; anything else is not a
    // Canvas widget bridge.
    if (!source || !port || event.origin !== "null") {
      return;
    }
    if (offeredWidgetPromptSources.has(source)) {
      // Only the first offer per content window can win; a replacement
      // document's offer must never displace the genuine bridge's.
      port.close();
      return;
    }
    offeredWidgetPromptSources.add(source);
    pendingWidgetPromptPorts.set(source, port);
    // Posted-message and iframe-load tasks have no guaranteed cross-source
    // ordering, so the offer may arrive after the eligible frame's load;
    // adopt for it now instead of stranding the widget without a channel.
    for (const frame of widgetFrameRegistry) {
      if (frame.contentWindow === source) {
        tryAdoptWidgetPromptPort(frame);
        return;
      }
    }
  });
}

function installWidgetSizeListener() {
  if (typeof window === "undefined" || widgetSizeListenerWindows.has(window)) {
    return;
  }
  widgetSizeListenerWindows.add(window);
  // Window-lifetime transport shared by the registered iframe islands.
  listen(window, "message", (event) => {
    const data: unknown = event.data;
    if (
      !isRecord(data) ||
      data.type !== WIDGET_SIZE_MESSAGE_TYPE ||
      typeof data.height !== "number" ||
      !Number.isFinite(data.height)
    ) {
      return;
    }
    for (const frame of widgetFrameRegistry) {
      if (!frame.isConnected) {
        widgetFrameRegistry.delete(frame);
        continue;
      }
      if (frame.contentWindow === event.source) {
        const measured = Math.min(
          Math.max(Math.trunc(data.height), WIDGET_FRAME_MIN_HEIGHT),
          WIDGET_FRAME_MAX_HEIGHT,
        );
        widgetFrameResize.get(frame)?.(measured);
        return;
      }
    }
  });
}

type PreviewFrameParams = {
  title: string;
  src?: string;
  frameKey?: string;
  height?: number;
  onHeightChange?: (height: number | null, settled?: boolean) => number | undefined;
  sandbox?: string;
  promptCapable?: boolean;
};

function WidgetFrame(props: {
  params: PreviewFrameParams;
  promptAllowed: () => boolean;
  onFrame: (frame: HTMLIFrameElement | undefined) => void;
}) {
  let frame: HTMLIFrameElement | undefined;
  const [reportedHeight, setReportedHeight] = createSignal<number>();
  // Prompt policy is fixed by the outer URL/sandbox identity.
  const initialPromptCapable = untrack(() => props.params.promptCapable);
  installWidgetSizeListener();
  // A hosted bridge keeps the initialized document through capability refreshes.
  // Failed HTTP documents never adopt a bridge and can be replaced on refresh.
  const src = createMemo(() => {
    const requested = props.params.src ?? "";
    return frame && adoptedWidgetPromptFrames.has(frame)
      ? (frame.getAttribute("src") ?? "")
      : requested;
  });
  const height = () => reportedHeight() ?? props.params.height;
  const Frame = () => {
    let element!: HTMLIFrameElement;
    onSettled(() => {
      widgetFramePromptActive.set(element, () => props.promptAllowed());
      widgetFrameResize.set(element, (nextHeight) => {
        const appliedHeight = props.params.onHeightChange?.(nextHeight, true) ?? nextHeight;
        setReportedHeight(appliedHeight);
      });
      const releaseTheme = registerWidgetThemeFrame(element, "*");
      props.onFrame(element);
      return () => {
        props.onFrame(undefined);
        releaseTheme();
        widgetFrameRegistry.delete(element);
        widgetFrameResize.delete(element);
        widgetFramePromptActive.delete(element);
      };
    });
    return (
      <iframe
        ref={(next) => {
          element = next;
          frame = next;
        }}
        src={src() || undefined}
        class="chat-tool-card__preview-frame"
        title={props.params.title}
        sandbox={props.params.sandbox ?? ""}
        style={height() ? `height:${height()}px;min-height:${height()}px` : ""}
        onError={() => props.params.onHeightChange?.(null, true)}
        onLoad={() => {
          loadedWidgetFrames.add(element);
          widgetFrameRegistry.add(element);
          if (initialPromptCapable) {
            promptEligibleFrames.add(element);
            tryAdoptWidgetPromptPort(element);
          }
          postWidgetTheme(element);
          element.contentWindow?.postMessage({ type: WIDGET_CHAT_HOST_MESSAGE_TYPE }, "*");
        }}
      />
    );
  };
  if (initialPromptCapable) {
    installWidgetPromptOfferListener();
  }
  // Use a truthy tuple because an empty src still renders the sandboxed frame.
  const identity = createMemo(() => [src()] as const);
  return (
    <Show when={identity()} keyed>
      {(_key) => <Frame />}
    </Show>
  );
}

function PreviewFrame(props: {
  params: PreviewFrameParams;
  onExportSource: (source: WidgetExportSource) => void;
}) {
  let frame: HTMLIFrameElement | undefined;
  const presentation = createCanvasFramePresentation(
    () =>
      `${props.params.sandbox ?? ""}\0${props.params.frameKey ?? ""}\0${props.params.src ? 1 : 0}`,
    () => props.params.src,
    () =>
      Boolean(
        frame &&
        (adoptedWidgetPromptFrames.has(frame) ||
          (!props.params.sandbox?.includes("allow-scripts") && loadedWidgetFrames.has(frame))),
      ),
  );
  return (
    <Show when={presentation.identity()} keyed>
      {(_key) => (
        <WidgetFrame
          params={{ ...props.params, src: presentation.src() }}
          promptAllowed={presentation.active}
          onFrame={(next) => {
            frame = next;
            props.onExportSource(next);
          }}
        />
      )}
    </Show>
  );
}

function WidgetContent(props: {
  preview: CanvasToolPreview;
  sandbox: string;
  options?: WidgetCardOptions;
  onExportSource: (source: WidgetExportSource) => void;
}) {
  const rowKey = useContext(TranscriptRowKeyContext);
  const input = () => (props.preview.render === "input" ? props.preview.input : undefined);
  const allowScripts = createMemo(() => !input() && props.sandbox.includes("allow-scripts"));
  const managed = () =>
    Boolean(input()) ||
    (props.preview.sandbox !== "strict" && isManagedCanvasDocumentPreview(props.preview));
  const layoutKey = () => widgetPreviewLayoutKey(props.preview);
  const height = () => widgetPreviewHeight(props.preview, props.options?.widgetLayout);
  const frameSrc = createMemo(() =>
    resolveCanvasIframeUrl(
      props.preview.url,
      props.options?.canvasPluginSurfaceUrl,
      props.options?.allowExternalEmbedUrls ?? false,
    ),
  );
  return (
    <Show
      when={props.options?.mediaReadAllowed !== false}
      fallback={<div style={{ display: "block", "min-height": `${height()}px` }} />}
    >
      <Show
        when={props.preview.mcpApp}
        fallback={
          <Show
            when={managed()}
            fallback={
              <Show
                when={!isLoaderUncarriedFrame(frameSrc(), props.sandbox)}
                fallback={
                  <ChatLazyBoundary
                    fallback={<div style={{ display: "block", "min-height": `${height()}px` }} />}
                  >
                    <LoaderCanvasFrame
                      onExportSource={props.onExportSource}
                      src={frameSrc() ?? ""}
                      title={props.preview.title?.trim() || t("chat.toolCards.canvas")}
                      sandbox={props.sandbox}
                      height={height()}
                    />
                  </ChatLazyBoundary>
                }
              >
                <PreviewFrame
                  onExportSource={props.onExportSource}
                  params={{
                    title: props.preview.title?.trim() || t("chat.toolCards.canvas"),
                    src: frameSrc(),
                    frameKey: props.preview.url?.trim() || props.preview.viewId?.trim(),
                    height: height(),
                    onHeightChange: (nextHeight, settled) =>
                      props.options?.widgetLayout?.write(
                        layoutKey(),
                        nextHeight,
                        rowKey(),
                        settled,
                      ),
                    sandbox: props.sandbox,
                    promptCapable: isInternalCanvasEntryUrl(props.preview.url),
                  }}
                />
              </Show>
            }
          >
            {(_managed) => {
              return (
                <ChatLazyBoundary
                  fallback={
                    <div
                      style={{
                        display: "block",
                        "min-height": `${height()}px`,
                      }}
                    />
                  }
                >
                  <CanvasWidgetMount
                    onElement={props.onExportSource}
                    docId={props.preview.viewId!.trim()}
                    sessionKey={props.options?.sessionKey ?? ""}
                    messageTimestamp={props.options?.messageTimestamp}
                    title={props.preview.title?.trim() || t("chat.toolCards.canvas")}
                    preferredHeight={height()}
                    onHeightChange={(nextHeight, settled) =>
                      props.options?.widgetLayout?.write(layoutKey(), nextHeight, rowKey(), settled)
                    }
                    inputPreview={input()}
                    getInputViewId={() =>
                      props.preview.render === "url" ? props.preview.inputViewId : undefined
                    }
                    allowScripts={allowScripts()}
                    connectionGeneration={getCanvasWidgetFrameConnectionGeneration()}
                  />
                </ChatLazyBoundary>
              );
            }}
          </Show>
        }
      >
        {(app) => {
          return (
            <ChatLazyBoundary
              fallback={<div style={{ display: "block", "min-height": `${height()}px` }} />}
            >
              <McpAppPreview
                sessionKey={props.options?.sessionKey ?? ""}
                viewId={app().viewId}
                height={height()}
                onHeightChange={(nextHeight: number | null, settled?: boolean) =>
                  props.options?.widgetLayout?.write(layoutKey(), nextHeight, rowKey(), settled)
                }
                title={props.preview.title?.trim() || t("mcpApp.title")}
              />
            </ChatLazyBoundary>
          );
        }}
      </Show>
    </Show>
  );
}

function CanvasPreview(props: {
  preview: CanvasToolPreview;
  surface: string;
  options?: WidgetCardOptions;
}) {
  const [exportSource, setExportSource] = createSignal<WidgetExportSource>();
  const sandbox = () =>
    resolveEmbedSandbox(props.options?.embedSandboxMode ?? "scripts", props.preview.sandbox);
  const provider = () => props.options?.boardProvider;
  const mcpAppViewId = () => props.preview.mcpApp?.viewId?.trim();
  const pinName = () =>
    props.preview.mcpApp
      ? mcpAppViewId()
        ? mcpAppWidgetNameForViewId(mcpAppViewId()!)
        : undefined
      : props.preview.boardWidgetName ||
        (props.preview.viewId?.trim()
          ? canvasWidgetNameForDocument(props.preview.viewId.trim())
          : undefined);
  const canPin = () => {
    const board = provider();
    return (
      props.preview.render !== "input" &&
      board &&
      pinName() &&
      (props.preview.mcpApp
        ? board.canPinMcpApps && mcpAppViewId()
        : board.canPinWidgets &&
          sandbox().includes("allow-scripts") &&
          isManagedCanvasDocumentPreview(props.preview))
    );
  };
  const canExportImage = () => !props.preview.mcpApp && isInternalCanvasEntryUrl(props.preview.url);
  const hasMenu = () => canExportImage() || Boolean(props.options?.rawText);
  const canAnnotate = () =>
    props.preview.render !== "input" &&
    !props.preview.mcpApp &&
    sandbox().includes("allow-scripts") &&
    isManagedCanvasDocumentPreview(props.preview);
  const mediaAllowed = () => props.options?.mediaReadAllowed !== false;
  const annotationSource = () => {
    const source = exportSource();
    return source instanceof HTMLElement && !(source instanceof HTMLIFrameElement)
      ? source
      : undefined;
  };
  const annotation = createWidgetCommentInteraction({
    enabled: () => mediaAllowed() && canAnnotate(),
    source: annotationSource,
    title: () => props.preview.title?.trim() || t("chat.toolCards.canvas"),
  });
  const hasActions = () =>
    props.preview.render !== "input" &&
    mediaAllowed() &&
    Boolean(canAnnotate() || canPin() || hasMenu());
  const pinTarget = createMemo(
    (): WidgetPinTarget | undefined =>
      canPin()
        ? {
            board: provider()!,
            name: pinName()!,
            viewId: mcpAppViewId() || props.preview.viewId!.trim(),
            mcpApp: Boolean(props.preview.mcpApp),
          }
        : undefined,
    {
      equals: (previous, next) =>
        previous?.board === next?.board &&
        previous?.name === next?.name &&
        previous?.viewId === next?.viewId &&
        previous?.mcpApp === next?.mcpApp,
    },
  );
  return (
    <div
      ref={widgetActionsPlacementRef(hasActions)}
      class="chat-tool-card__preview"
      data-content-kind={
        props.preview.render === "input"
          ? "widget-input"
          : props.preview.mcpApp
            ? "mcp-app"
            : "canvas-html"
      }
      data-has-widget-actions={hasActions() ? "" : undefined}
      data-widget-inspecting={annotation.inspecting() ? "" : undefined}
      data-kind="canvas"
      data-surface={props.surface}
    >
      <Show when={hasActions()}>
        <div class="chat-tool-card__preview-actions" data-widget-actions>
          <Show when={canAnnotate()}>
            <IconButton
              class="chat-tool-card__widget-action"
              icon="penLine"
              label={t("chat.toolCards.annotateWidget")}
              pressed={annotation.inspecting()}
              disabled={!annotationSource()}
              ref={annotation.setPen}
              onClick={annotation.toggleAnnotation}
            />
          </Show>
          <Show when={pinTarget()} keyed>
            {(target) => <WidgetPinButton target={target} title={props.preview.title} />}
          </Show>
          <Show when={hasMenu()}>
            <WidgetCardMenu
              canExportImage={canExportImage()}
              hasRawDetails={Boolean(props.options?.rawText)}
              onAction={(value): WidgetRawDetailsLabel | void => {
                const source = exportSource();
                const title = props.preview.title;
                const toggleRawDetails = props.options?.toggleRawDetails;
                // Raw details belong to the enclosing tool card; canvas islands own their iframe DOM.
                if (value === "raw-details") {
                  return toggleRawDetails?.()
                    ? "chat.toolCards.hideRawDetails"
                    : "chat.toolCards.showRawDetails";
                }
                const frame =
                  source instanceof HTMLIFrameElement
                    ? source
                    : source && "previewFrame" in source
                      ? source.previewFrame
                      : undefined;
                const documentHtml =
                  source instanceof HTMLIFrameElement ? undefined : source?.documentHtml;
                if (!frame && documentHtml === undefined) {
                  showToast({ severity: "error", message: t("chat.toolCards.widgetExportFailed") });
                  return;
                }
                void exportWidget(value, frame, title, { documentHtml })
                  .then((result) => {
                    if (result === "rerender-required") {
                      showToast({
                        severity: "error",
                        message: t("chat.toolCards.widgetExportRerender"),
                      });
                    } else if (result === "html") {
                      showToast({
                        severity: undefined,
                        message: t("chat.toolCards.widgetExportHtmlFallback"),
                      });
                    } else if (value === "copy") {
                      showToast({ severity: "success", message: t("common.copied") });
                    }
                  })
                  .catch(() => {
                    showToast({
                      severity: "error",
                      message: t("chat.toolCards.widgetExportFailed"),
                    });
                  });
              }}
            />
          </Show>
        </div>
      </Show>
      <div
        class="chat-tool-card__preview-panel"
        data-side="canvas"
        ref={annotation.setPanel}
        style={{ position: "relative" }}
      >
        <WidgetContent
          preview={props.preview}
          sandbox={sandbox()}
          options={props.options}
          onExportSource={(source) => {
            if (!source) {
              annotation.reset();
            }
            setExportSource(source);
          }}
        />
        <Show when={annotation.outline()}>
          {(rect) => (
            <div
              class="widget-inspect-outline"
              aria-hidden="true"
              style={widgetInspectionOutlineStyle(rect())}
            />
          )}
        </Show>
      </div>
    </div>
  );
}

type ToolPreviewProps = {
  preview: ToolPreviewModel | undefined;
  surface: "chat_tool" | "chat_message";
  options?: WidgetCardOptions;
};

export function ToolPreview(props: ToolPreviewProps) {
  const canvas = () =>
    props.preview?.kind === "canvas" &&
    props.surface === "chat_message" &&
    props.preview.surface === "assistant_message"
      ? props.preview
      : undefined;
  return (
    <Show when={canvas()}>
      {(preview) => {
        const video = createMemo(() =>
          !preview().mcpApp ? parseYouTubeVideoUrl(preview().url) : undefined,
        );
        return (
          <Show
            when={props.options?.mediaReadAllowed !== false && video()}
            fallback={
              <CanvasPreview preview={preview()} surface={props.surface} options={props.options} />
            }
          >
            {(item) => {
              const Fallback = () => (
                <openclaw-youtube-video>
                  <a href={item().watchUrl} target="_blank" rel="noopener noreferrer">
                    {preview().title?.trim() || t("chat.youtube.video")}
                    <Icon name="externalLink" />
                  </a>
                </openclaw-youtube-video>
              );
              return (
                <Show when={`${props.options?.sessionKey ?? ""}\0${item().watchUrl}`} keyed>
                  {(_key) => (
                    <Errored fallback={<Fallback />}>
                      <Loading fallback={<Fallback />}>
                        <YouTubeVideoCard
                          video={item()}
                          videoTitle={preview().title ?? ""}
                          enabled={
                            props.options?.embedSandboxMode !== "strict" &&
                            preview().sandbox !== "strict"
                          }
                        />
                      </Loading>
                    </Errored>
                  )}
                </Show>
              );
            }}
          </Show>
        );
      }}
    </Show>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-youtube-video": HTMLAttributes<HTMLElement>;
    }
  }
}

/** Widget actions and their raw disclosure share the existing deferred renderer. */
export function AssistantViewPreview(props: ToolPreviewProps) {
  let rawToggle: HTMLButtonElement | undefined;
  return (
    <>
      <ToolPreview
        preview={props.preview}
        surface={props.surface}
        options={{
          ...props.options,
          toggleRawDetails: () => {
            const open = rawToggle?.getAttribute("aria-expanded") !== "true";
            rawToggle?.click();
            return Boolean(rawToggle && open);
          },
        }}
      />
      <Show when={props.options?.rawText}>
        <div class="chat-tool-card__widget-raw">
          <openclaw-chat-tool-raw style={{ display: "contents" }}>
            <RawOutputToggle
              text={props.options!.rawText!}
              toggleRef={(element) => (rawToggle = element)}
            />
          </openclaw-chat-tool-raw>
        </div>
      </Show>
    </>
  );
}
