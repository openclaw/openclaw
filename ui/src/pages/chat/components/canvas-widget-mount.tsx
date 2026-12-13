import { spread } from "@solidjs/web";
import { createSignal, omit, onSettled, Show, useContext } from "solid-js";
import {
  CanvasWidgetView,
  type OpenClawCanvasWidgetView,
} from "../../../components/canvas-widget-view.tsx";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";

type WidgetProperties = Pick<
  OpenClawCanvasWidgetView,
  | "docId"
  | "sessionKey"
  | "messageTimestamp"
  | "title"
  | "preferredHeight"
  | "onHeightChange"
  | "allowScripts"
  | "inputPreview"
  | "connectionGeneration"
>;
type CanvasWidgetMountProps = WidgetProperties & {
  getInputViewId?: () => string | undefined;
  onElement?: (element: OpenClawCanvasWidgetView | undefined) => void;
};
type ParkedWidget = {
  element: OpenClawCanvasWidgetView;
  container: HTMLDivElement;
  surface: HTMLElement;
  timer: ReturnType<typeof setTimeout>;
};

const parkedWidgets = new Map<string, ParkedWidget>();
let parkingRoot: HTMLDivElement | undefined;

function releaseParking(key: string, parked: ParkedWidget): void {
  clearTimeout(parked.timer);
  parkedWidgets.delete(key);
  parked.container.remove();
  if (!parkingRoot?.childElementCount) {
    parkingRoot?.remove();
    parkingRoot = undefined;
  }
}

function CanvasWidgetHost(props: {
  properties: WidgetProperties;
  widgetKey: string;
  inputKey: () => string | undefined;
  onElement: CanvasWidgetMountProps["onElement"];
}) {
  const presented = useContext(ContentPresentation);
  let container!: HTMLSpanElement;
  const [element, setElement] = createSignal<OpenClawCanvasWidgetView>();
  onSettled(() => {
    // The predecessor belongs to this keyed mount, not to later property updates.
    // Use a callback from the caller so this read does not create a lazy JSX memo.
    const inputKey = props.inputKey();
    const onElement = props.onElement;
    const retained =
      container.isConnected && typeof container.moveBefore === "function"
        ? parkedWidgets.get(props.widgetKey)
        : undefined;
    const view = retained?.element ?? new CanvasWidgetView.Element();
    Object.assign(view, props.properties);
    view.presentationActive = presented();
    let surface = retained?.surface ?? view;
    const prior =
      !retained && inputKey && container.isConnected ? parkedWidgets.get(inputKey) : undefined;
    if (prior && inputKey && prior.element.inputPreview && prior.element.previewFrame) {
      // Move the already-painted inert view, not its markup. The real document
      // loads in a different frame with its own permissions and private port.
      const layers = document.createElement("span");
      const cover = document.createElement("span");
      const output = document.createElement("span");
      // Only the visible preview contributes geometry until the document paints.
      // A history receipt can drop the provisional height before that happens.
      layers.style.cssText = "display:block;position:relative";
      cover.style.display = "contents";
      output.style.cssText = "position:absolute;inset:0;visibility:hidden";
      cover.inert = true;
      cover.setAttribute("aria-hidden", "true");
      layers.append(output, cover);
      container.append(layers);
      view.inputFrameHeight = Number.parseFloat(prior.container.style.height) || undefined;
      cover.moveBefore(prior.element, null);
      releaseParking(inputKey, prior);
      view.onPresentationReady = () => {
        view.onPresentationReady = undefined;
        cover.remove();
        layers.style.cssText = output.style.cssText = "display:contents";
      };
      output.append(view);
      surface = layers;
    } else if (retained) {
      container.moveBefore(surface, null);
      releaseParking(props.widgetKey, retained);
    } else {
      container.append(view);
    }
    setElement(view);
    onElement?.(view);
    return () => {
      onElement?.(undefined);
      if (typeof Element.prototype.moveBefore !== "function" || !view.isConnected) {
        return;
      }
      const key = props.widgetKey;
      const older = parkedWidgets.get(key);
      if (older) {
        releaseParking(key, older);
      }
      if (!parkingRoot) {
        parkingRoot = document.createElement("div");
        parkingRoot.inert = true;
        parkingRoot.setAttribute("aria-hidden", "true");
        parkingRoot.style.cssText = "position:fixed;left:-100000px;top:0;pointer-events:none";
        document.body.append(parkingRoot);
      }
      // Atomic moves retain the iframe while its transcript row changes identity.
      // Reuse the last layout delivery rather than forcing layout during row teardown.
      const box = view.previewFrameSize ?? (view.previewFrame ?? container).getBoundingClientRect();
      const parkedContainer = document.createElement("div");
      parkedContainer.style.width = `${box.width}px`;
      parkedContainer.style.height = `${box.height}px`;
      parkingRoot.append(parkedContainer);
      view.presentationActive = false;
      parkedContainer.moveBefore(surface, null);
      const parked: ParkedWidget = {
        element: view,
        surface,
        container: parkedContainer,
        timer: setTimeout(() => releaseParking(key, parked), 1_000),
      };
      parkedWidgets.set(key, parked);
    };
  });
  return (
    <span
      ref={(node) => {
        container = node;
      }}
      style={{ display: "contents" }}
    >
      <Show when={element()} keyed>
        {(view) => {
          // Bind after adoption so an outgoing row can park its existing widget first.
          spread(
            view,
            () => ({
              "prop:docId": props.properties.docId,
              "prop:sessionKey": props.properties.sessionKey,
              "prop:messageTimestamp": props.properties.messageTimestamp,
              "prop:title": props.properties.title,
              "prop:preferredHeight": props.properties.preferredHeight,
              "prop:onHeightChange": props.properties.onHeightChange,
              "prop:allowScripts": props.properties.allowScripts,
              "prop:inputPreview": props.properties.inputPreview,
              "prop:connectionGeneration": props.properties.connectionGeneration,
              "prop:presentationActive": presented(),
            }),
            true,
          );
          return null;
        }}
      </Show>
    </span>
  );
}

export function CanvasWidgetMount(props: CanvasWidgetMountProps) {
  const properties = omit(props, "onElement", "getInputViewId");
  const inputKey = () => {
    const viewId = props.getInputViewId?.();
    return viewId ? `${props.sessionKey}\0${viewId}` : undefined;
  };
  return (
    <Show when={`${props.sessionKey}\0${props.docId}`} keyed>
      {(widgetKey) => (
        <CanvasWidgetHost
          properties={properties}
          widgetKey={widgetKey}
          inputKey={inputKey}
          onElement={props.onElement}
        />
      )}
    </Show>
  );
}
