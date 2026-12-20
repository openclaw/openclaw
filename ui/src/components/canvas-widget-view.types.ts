import type { WidgetInputPreview } from "../../../src/shared/widget-input-preview.js";

export type CanvasWidgetViewProps = {
  docId: string;
  sessionKey: string;
  messageTimestamp?: number;
  title: string;
  preferredHeight?: number;
  inputFrameHeight?: number;
  onHeightChange?: (height: number | null, settled?: boolean) => number | undefined;
  onPresentationReady?: () => void;
  connectionGeneration: number;
  presentationActive: boolean;
  allowScripts: boolean;
  inputPreview?: WidgetInputPreview;
};
