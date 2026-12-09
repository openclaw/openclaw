import type { WidgetInputPreview } from "../../../src/shared/widget-input-preview.js";

export type CanvasWidgetViewProps = {
  docId: string;
  sessionKey: string;
  messageTimestamp?: number;
  title: string;
  preferredHeight?: number;
  /** Last painted input frame, before the saved document reports its own height. */
  inputFrameHeight?: number;
  onHeightChange?: (height: number | null, settled?: boolean) => number | undefined;
  /** Release an inert cover when the document or a visible status takes over. */
  onPresentationReady?: () => void;
  connectionGeneration: number;
  presentationActive: boolean;
  allowScripts: boolean;
  /** Live input only; never a saved document or a script/host capability. */
  inputPreview?: WidgetInputPreview;
};
