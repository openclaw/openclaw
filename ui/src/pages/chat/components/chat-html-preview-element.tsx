import type {
  CanvasDocumentViewResult,
  SessionsFilesAssetsResult,
  SessionsFilesPreviewResult,
} from "@openclaw/gateway-protocol";
import { defaultTreeAdapter, html, parse, type DefaultTreeAdapterTypes } from "parse5";
import { Errored, Show, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import type { ApplicationContext } from "../../../app/context.ts";
import { derivedRemoteSandboxOrigin } from "../../../components/board/board-widget-error.tsx";
import { resolveSandboxHostUrl } from "../../../components/sandbox-host.ts";
import { registerBoardEnglish } from "../../../i18n/locales/en-board.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerFilePreviewEnglish } from "../../../i18n/locales/en-file-preview.ts";
import type { EmbedSandboxMode } from "../../../lib/chat/canvas-embed-policy.ts";
import { getCanvasWidgetFrameConnectionGeneration } from "../../../lib/chat/canvas-widget-frame-generation.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { projectGateway } from "../../../lib/reactive/application.ts";
import { useApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../../lib/solid-bridge.ts";
import { WidgetSandboxHost, WIDGET_LOAD_TIMEOUT_MS } from "../../../lib/widget-sandbox-host.ts";
import { inspectHtmlPreviewSource, prepareHtmlPreviewAssets } from "./chat-html-preview-assets.ts";
import { applyHtmlPreviewEdits, type HtmlPreviewEdit } from "./chat-html-preview-source.ts";
import { HtmlPreviewLoading } from "./chat-html-preview-view.tsx";
import type { SessionFileSource } from "./chat-sidebar-content-types.ts";

registerEnglishCatalog(registerChatComposerEnglish);

registerEnglishCatalog(registerFilePreviewEnglish);
registerEnglishCatalog(registerBoardEnglish);

/** Prepare display bytes without serializing the author's document or changing its base URL. */
function prepareHtmlPreviewLinks(source: string, allowScripts: boolean): string {
  if (!source.includes("#") && !source.includes("&")) {
    return source;
  }
  const document = parse(source, {
    scriptingEnabled: allowScripts,
    sourceCodeLocationInfo: true,
  });
  const links: DefaultTreeAdapterTypes.Element[] = [];
  const pending: DefaultTreeAdapterTypes.Node[] = document.childNodes.toReversed();
  let baseTarget: string | undefined;
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (!defaultTreeAdapter.isElementNode(node)) {
      continue;
    }
    // Template contents are inert and are not in childNodes. Foreign links keep their own semantics.
    if (node.namespaceURI === html.NS.HTML) {
      if (node.tagName === "base") {
        if (node.attrs.some((attribute) => attribute.name === "href")) {
          return source;
        }
        baseTarget ??= node.attrs.find((attribute) => attribute.name === "target")?.value;
      } else if (node.tagName === "a" || node.tagName === "area") {
        links.push(node);
      }
    }
    pending.push(...node.childNodes.toReversed());
  }
  const replacements: HtmlPreviewEdit[] = [];
  for (const link of links) {
    // URL parsing ignores leading C0 controls and space, but not other Unicode whitespace.
    const authoredHref = link.attrs.find((attribute) => attribute.name === "href")?.value ?? "";
    let fragmentStart = 0;
    while (fragmentStart < authoredHref.length && authoredHref.charCodeAt(fragmentStart) <= 0x20) {
      fragmentStart += 1;
    }
    const href = authoredHref.slice(fragmentStart);
    const target = link.attrs.find((attribute) => attribute.name === "target")?.value ?? baseTarget;
    const location = link.sourceCodeLocation?.attrs?.href;
    if (
      !href.startsWith("#") ||
      !location ||
      (target && target.toLowerCase() !== "_self") ||
      link.attrs.some((attribute) => attribute.name === "download")
    ) {
      continue;
    }
    const escapedHref = href.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    replacements.push({
      start: location.startOffset,
      end: location.endOffset,
      text: `href="about:srcdoc${escapedHref}"`,
    });
  }
  return applyHtmlPreviewEdits(source, replacements);
}

type HtmlPreviewProps = {
  desktop: boolean;
  html: string;
  sourceIdentity: string;
  sessionFileSource?: SessionFileSource;
  assetBaseUrl?: string;
  title: string;
  embedSandboxMode: EmbedSandboxMode;
};
export type ChatHtmlPreviewElement = SolidBridgeElement<HtmlPreviewProps>;

type PreviewBinding = {
  client: NonNullable<ApplicationContext["gateway"]["snapshot"]["client"]>;
  generation: number;
  html: string;
  sourceIdentity: string;
  sessionFileSource?: SessionFileSource;
  assetBaseUrl?: string;
  cspMode?: EmbedSandboxMode;
};

type PreviewView = {
  document: CanvasDocumentViewResult;
  binding: PreviewBinding;
  url: string;
  origin: string;
  preparedCsp?: SessionsFilesPreviewResult;
  release: () => void;
};

/** Only transfers document bytes. Ordinary files never receive widget host APIs. */
export const ChatHtmlPreview = defineSolidBridge<HtmlPreviewProps>(
  "openclaw-chat-html-preview",
  (props, host) => {
    const context = useApplication();
    const gateway = context && projectGateway(context.gateway);
    const [retry, setRetry] = createSignal(0);
    let binding: PreviewBinding | undefined;
    let sandboxHost: WidgetSandboxHost | undefined;
    let frameGeneration = 0;

    const isCurrent = (candidate: PreviewBinding | undefined): candidate is PreviewBinding =>
      Boolean(
        candidate &&
        host.isConnected &&
        binding === candidate &&
        context?.gateway.snapshot.phase === "connected" &&
        context.gateway.snapshot.client === candidate.client &&
        candidate.generation === getCanvasWidgetFrameConnectionGeneration() &&
        candidate.html === host.html &&
        candidate.sourceIdentity === host.sourceIdentity &&
        candidate.assetBaseUrl === host.assetBaseUrl &&
        (candidate.cspMode === undefined || candidate.cspMode === host.embedSandboxMode) &&
        candidate.sessionFileSource?.sessionKey === host.sessionFileSource?.sessionKey &&
        candidate.sessionFileSource?.agentId === host.sessionFileSource?.agentId &&
        candidate.sessionFileSource?.path === host.sessionFileSource?.path &&
        candidate.sessionFileSource?.messageEntryId === host.sessionFileSource?.messageEntryId,
      );

    const sourceFacts = createMemo(() =>
      inspectHtmlPreviewSource(props.html, props.embedSandboxMode !== "strict"),
    );
    const sourceInput = createMemo(
      () => {
        const snapshot = gateway?.read().snapshot;
        const facts = sourceFacts();
        return [
          props.html,
          props.sourceIdentity,
          props.sessionFileSource?.sessionKey,
          props.sessionFileSource?.agentId,
          props.sessionFileSource?.path,
          props.sessionFileSource?.messageEntryId,
          snapshot?.client,
          snapshot?.phase === "connected",
          getCanvasWidgetFrameConnectionGeneration(),
          retry(),
          facts.hasAuthoredCsp ? props.embedSandboxMode : undefined,
          facts.hasAuthoredCsp && facts.hasRelativeAssets,
          props.assetBaseUrl,
        ] as const;
      },
      { equals: (previous, next) => previous.every((value, index) => value === next[index]) },
    );

    const ErrorNotice = (notice: { message: string; hint?: boolean }) => (
      <div class="chat-html-preview__error" role="alert" style={{ "flex-wrap": "wrap" }}>
        {notice.message}
        <button
          class="btn btn--sm"
          type="button"
          onClick={() => {
            binding = undefined;
            setRetry((value) => value + 1);
          }}
        >
          {t("common.retry")}
        </button>
        <Show when={notice.hint}>
          <details style={{ "flex-basis": "100%" }}>
            <summary>{t("board.widget.moreInfo")}</summary>
            <p>{t("board.widget.sandboxUnreachableHint")}</p>
          </details>
        </Show>
      </div>
    );

    // The keyed branches pass plain identity values and own all transport presentation state.
    const renderFrame = (preview: PreviewView, mode: EmbedSandboxMode) => {
      const [frameError, setFrameError] = createSignal("");
      const [unreachable, setUnreachable] = createSignal(false);
      const [rendered, setRendered] = createSignal(false);
      const [omittedAssets, setOmittedAssets] = createSignal(preview.preparedCsp?.omitted ?? 0);
      const generation = ++frameGeneration;
      let frame!: HTMLIFrameElement;
      let transport: WidgetSandboxHost | undefined;
      const source = preview.binding.sessionFileSource;
      const currentFrame = () =>
        isCurrent(preview.binding) && host.embedSandboxMode === mode && sandboxHost === transport;
      const release = () => {
        transport?.dispose();
        preview.release();
        if (sandboxHost === transport) {
          sandboxHost = undefined;
        }
      };
      const fail = (reason: unknown) => {
        if (currentFrame()) {
          release();
          setFrameError(formatUiError(reason));
        }
      };
      onSettled(() => {
        const allowScripts = mode !== "strict";
        transport = new WidgetSandboxHost({
          frame,
          sandboxUrl: preview.url,
          sandboxOrigin: preview.origin,
          sandboxShellHtml: preview.preparedCsp?.sandboxPath
            ? undefined
            : preview.document.sandboxShellHtml,
          documentKey: String(generation),
          allowScripts,
          loadDocument: async (signal) => {
            const ensureCurrent = () => {
              if (!currentFrame() || signal.aborted) {
                throw new DOMException("Preview changed", "AbortError");
              }
            };
            ensureCurrent();
            if (preview.preparedCsp) {
              return preview.preparedCsp.status === "ready"
                ? prepareHtmlPreviewLinks(preview.preparedCsp.html, allowScripts)
                : prepareHtmlPreviewLinks(preview.binding.html, allowScripts);
            }
            let content = prepareHtmlPreviewLinks(preview.document.html, allowScripts);
            const assetBaseUrl = preview.binding.assetBaseUrl;
            const readAssets = source
              ? (refs: string[]) =>
                  preview.binding.client.request<SessionsFilesAssetsResult>(
                    "sessions.files.assets",
                    { ...source, refs },
                  )
              : assetBaseUrl
                ? async (refs: string[]) =>
                    (
                      await import("./chat-html-preview-gateway-assets.ts")
                    ).readGatewayDocumentAssets(assetBaseUrl, refs, signal)
                : undefined;
            if (readAssets) {
              const prepared = await prepareHtmlPreviewAssets(content, allowScripts, (refs) => {
                ensureCurrent();
                return readAssets(refs);
              });
              ensureCurrent();
              setOmittedAssets(prepared.omitted);
              content = prepared.html;
            }
            return content;
          },
          onLoaded: () => {},
          onRendered: () => {
            if (currentFrame()) {
              setRendered(true);
            }
          },
          onError: fail,
          // A failed frame stays terminal until Retry or a mode change.
          onReadyTimeout: () => {
            fail(new Error(t("board.widget.sandboxUnavailable")));
            setUnreachable(
              derivedRemoteSandboxOrigin(
                preview.preparedCsp?.sandboxPath ? preview.preparedCsp : preview.document,
                preview.origin,
              ),
            );
          },
        });
        sandboxHost = transport;
        const stopMessages = listen(window, "message", (event) => {
          if (!(event instanceof MessageEvent) || event.source !== frame.contentWindow) {
            return;
          }
          // Close this frame's unsupported ports without interfering with sibling widgets.
          for (const port of event.ports) {
            port.close();
          }
          if (currentFrame() && event.origin === new URL(frame.src).origin) {
            transport?.handleMessage(event);
          }
        });
        return () => {
          stopMessages();
          release();
        };
      });
      return (
        <Show
          when={!frameError()}
          fallback={<ErrorNotice message={frameError()} hint={unreachable()} />}
        >
          <Show when={preview.preparedCsp?.status === "unsupported"}>
            <div class="file-view__save-notice" role="status">
              {t("chat.detailPanel.cspPreviewUnsupported")}
            </div>
          </Show>
          <Show when={omittedAssets()}>
            <div class="file-view__save-notice" role="status">
              {t("chat.detailPanel.assetsUnavailable", { count: String(omittedAssets()) })}
            </div>
          </Show>
          <div class="chat-html-preview__viewport">
            <Show when={!rendered()}>
              <HtmlPreviewLoading overlay />
            </Show>
            <iframe
              ref={(element) => (frame = element)}
              class="chat-html-preview__frame"
              style={{ visibility: rendered() ? undefined : "hidden" }}
              title={props.title}
              src={preview.url}
              sandbox="allow-scripts allow-same-origin allow-forms"
              referrerpolicy="origin"
              onError={() => fail(new Error(t("board.widget.sandboxUnavailable")))}
            />
          </div>
        </Show>
      );
    };

    const renderDocument = (input: ReturnType<typeof sourceInput>) => {
      const client = input[6];
      if (!context || !client || !input[7]) {
        binding = undefined;
        return <ErrorNotice message={t("chat.attachments.previewUnavailable")} />;
      }
      const current: PreviewBinding = {
        client,
        html: input[0],
        sourceIdentity: input[1],
        sessionFileSource: host.sessionFileSource && { ...host.sessionFileSource },
        assetBaseUrl: input[12],
        generation: input[8],
        cspMode: input[10],
      };
      const view = createMemo<PreviewView | undefined>(
        async () => {
          binding = current;
          let previewId: string | undefined;
          const release = () => {
            const id = previewId;
            previewId = undefined;
            if (id && current.sessionFileSource) {
              // The original connection/source own this grant, even after replacement.
              void client
                .request("sessions.files.preview.release", {
                  ...current.sessionFileSource,
                  previewId: id,
                })
                .catch(() => {
                  // Connection teardown and grant expiry retain the server-side fallback.
                });
            }
          };
          onCleanup(() => {
            release();
            if (binding === current) {
              binding = undefined;
            }
          });
          try {
            // Native bridge bindings settle in the render flush; discard superseded defaults.
            await Promise.resolve();
            if (!isCurrent(current)) {
              return undefined;
            }
            const document = await client.request<CanvasDocumentViewResult>(
              "canvas.document.preview",
              { html: current.html },
              { timeoutMs: WIDGET_LOAD_TIMEOUT_MS },
            );
            if (!isCurrent(current)) {
              return undefined;
            }
            let preparedCsp: SessionsFilesPreviewResult | undefined;
            if (current.cspMode !== undefined) {
              preparedCsp = current.sessionFileSource
                ? await client.request<SessionsFilesPreviewResult>("sessions.files.preview", {
                    ...current.sessionFileSource,
                    html: current.html,
                    allowScripts: current.cspMode !== "strict",
                  })
                : { status: input[11] ? "unsupported" : "ready", html: current.html, omitted: 0 };
              previewId = preparedCsp.previewId;
              if (!isCurrent(current)) {
                release();
                return undefined;
              }
            }
            const url = resolveSandboxHostUrl(
              preparedCsp?.sandboxPath ?? document.sandboxUrl,
              document.sandboxPort,
              preparedCsp?.sandboxPath ? preparedCsp.sandboxOrigin : document.sandboxOrigin,
              context.gateway.connection.gatewayUrl,
              window.location.origin,
              undefined,
              preparedCsp?.sandboxPath,
            );
            return {
              document,
              binding: current,
              url,
              origin: new URL(url).origin,
              preparedCsp,
              release,
            };
          } catch (reason) {
            release();
            if (isCurrent(current)) {
              throw reason;
            }
            return undefined;
          }
        },
        { loadingValue: undefined },
      );
      return (
        <Errored fallback={(reason) => <ErrorNotice message={formatUiError(reason())} />}>
          <Show when={view()} keyed fallback={<HtmlPreviewLoading />}>
            {(preview) => (
              <Show when={props.embedSandboxMode} keyed>
                {(mode) => renderFrame(preview, mode)}
              </Show>
            )}
          </Show>
        </Errored>
      );
    };

    return (
      <Show when={sourceInput()} keyed>
        {renderDocument}
      </Show>
    );
  },
  {
    properties: {
      desktop: { default: false, type: Boolean },
      html: { default: "", attribute: false },
      sourceIdentity: { default: "" },
      sessionFileSource: { default: undefined, attribute: false },
      assetBaseUrl: { default: undefined, attribute: false },
      title: { default: "" },
      embedSandboxMode: { default: "scripts" },
    },
  },
);

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-chat-html-preview": ChatHtmlPreviewElement;
  }
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-chat-html-preview": HTMLAttributes<ChatHtmlPreviewElement> & {
        [Key in keyof HtmlPreviewProps as `prop:${Key}`]?: HtmlPreviewProps[Key];
      };
    }
  }
}
