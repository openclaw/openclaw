import { observeWindowMessage } from "../lib/reactive/window-message.ts";
import { generateUUID } from "../lib/uuid.ts";
import { buildWidgetInputShell, parseWidgetInputDocument } from "../lib/widget-input-document.ts";
import { postWidgetTheme, registerWidgetThemeFrame } from "../lib/widget-theme.ts";

/** The preview frame has no document authority, private port, or interactive messages. */
export function createCanvasWidgetInput(options: {
  currentFrame: () => HTMLIFrameElement | undefined;
  activeHtml: () => string | undefined;
  onHeight: (height: number) => void;
}) {
  let ready = false;
  let renderedHtml = "";
  let releaseMessages: (() => void) | undefined;
  let releaseTheme: (() => void) | undefined;

  function sync(documentVisible: boolean) {
    const frame = options.currentFrame();
    if (!frame?.isConnected || !frame.contentWindow) {
      return;
    }
    releaseMessages ??= observeWindowMessage(window, frame.contentWindow, handleMessage);
    const html = options.activeHtml();
    if (!ready || !documentVisible || html === undefined || html === renderedHtml) {
      return;
    }
    frame.contentWindow.postMessage(
      {
        type: "openclaw:widget-input",
        nodes: parseWidgetInputDocument(html),
        reset: !html.startsWith(renderedHtml),
      },
      "*",
    );
    renderedHtml = html;
  }

  function handleMessage(event: Event) {
    const frame = options.currentFrame();
    if (
      !(event instanceof MessageEvent) ||
      !frame?.isConnected ||
      event.source !== frame.contentWindow ||
      event.origin !== "null"
    ) {
      return;
    }
    if (event.data?.type === "openclaw:widget-input-ready") {
      ready = true;
      releaseTheme ??= registerWidgetThemeFrame(frame, "*");
      postWidgetTheme(frame);
      sync(document.visibilityState !== "hidden");
    } else if (
      event.data?.type === "openclaw:widget-size" &&
      typeof event.data.height === "number" &&
      Number.isFinite(event.data.height) &&
      event.data.height > 0
    ) {
      // Incomplete markup can briefly shrink before the next input arrives.
      options.onHeight(Math.min(8000, Math.max(48, Math.trunc(event.data.height))));
    }
  }

  return {
    sync,
    createShell: () =>
      buildWidgetInputShell(
        generateUUID(),
        new URL("../lib/widget-input-runtime.js?no-inline", import.meta.url).href,
      ),
    clear() {
      ready = false;
      renderedHtml = "";
      releaseMessages?.();
      releaseMessages = undefined;
      releaseTheme?.();
      releaseTheme = undefined;
    },
  };
}
