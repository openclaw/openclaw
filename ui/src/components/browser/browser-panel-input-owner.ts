import { t } from "../../i18n/index.ts";
import { registerBrowserEnglish } from "../../i18n/locales/en-browser.ts";
import { isAndroidBrowserPlatform } from "../../lib/browser-platform.ts";
import type { AnnotationStroke } from "./browser-annotation.ts";
import type {
  BrowserInspectedNode,
  BrowserOperatorInput,
  BrowserRequestClient,
  BrowserSelectMenu,
} from "./browser-client.ts";
import {
  clickBrowserCoords,
  inspectBrowserElementAt,
  insertBrowserText,
  isBrowserEvaluateDisabledError,
  isBrowserOperatorInputUnsupportedError,
  pressBrowserKey,
  scrollBrowserBy,
  sendBrowserOperatorInput,
} from "./browser-client.ts";
import type { BrowserPanelOperations } from "./browser-panel-operation-ownership.ts";
import type { BrowserPanelPendingInput } from "./browser-panel-pending-input.ts";
import type { BrowserPanelStateWriter } from "./browser-panel-state.ts";
import type { BrowserPanelStream } from "./browser-panel-stream.ts";
import {
  browserPanelInspectHighlightRegion,
  browserPanelNormalizedPoint,
  browserPanelRemotePoint,
  browserPanelShouldForwardKey,
  dispatchCompositedBrowserAnnotation,
  paintBrowserPanelOverlay,
} from "./browser-panel-surface.ts";

registerBrowserEnglish();

const INSPECT_THROTTLE_MS = 120;
const STREAM_WHEEL_INTERVAL_MS = 50;
const SNAPSHOT_WHEEL_INTERVAL_MS = 150;
const MAX_INPUT_BURST = 100;
const ANDROID_DELETE_PADDING = "\u200b".repeat(100);

type QueuedInput = { input: BrowserOperatorInput; targetId: string };

interface BrowserPanelInputHost extends BrowserPanelStateWriter<
  | "mode"
  | "strokes"
  | "view"
  | "tabs"
  | "activeTargetId"
  | "inspected"
  | "inspectPointer"
  | "evaluateUnavailable"
  | "errorText"
  | "noticeText"
  | "passkeyPending"
  | "selectMenu"
> {
  readonly stream: Pick<BrowserPanelStream, "ownsView">;
  readonly operations: Pick<
    BrowserPanelOperations,
    "beginInspection" | "beginSnapshot" | "captureClient" | "epoch" | "isLive"
  >;
  readonly pendingInput: Pick<
    BrowserPanelPendingInput,
    "clearInput" | "queueInspection" | "queueWheel"
  >;
  runAction(
    action: (client: BrowserRequestClient) => Promise<void>,
    refreshView?: boolean,
  ): Promise<boolean>;
  followOpenedTab(
    targetId: string,
    client: BrowserRequestClient,
    current: () => boolean,
  ): Promise<void>;
  reportError(error: unknown): void;
  exitCaptureModes(): void;
}

type BrowserPanelDrawingGesture = {
  pointerId: number;
  captureTarget: HTMLElement;
  stroke: AnnotationStroke;
};

export class BrowserPanelInputOwner {
  readonly emptyInputValue = isAndroidBrowserPlatform() ? ANDROID_DELETE_PADDING : "";
  private paddingAroundCaret = { before: 0, after: 0 };
  elements: {
    stage?: HTMLElement;
    viewport?: HTMLElement;
    input?: HTMLTextAreaElement;
    overlay?: HTMLCanvasElement;
  } = {};
  private drawingGesture: BrowserPanelDrawingGesture | null = null;
  private suppressStageClick = false;
  private inspectionError: string | null = null;
  private clickSequence = 0;
  private inputGeneration = 0;
  private queuedInputs: QueuedInput[] = [];
  private inputFlight: Promise<void> | null = null;
  private operatorInputUnsupportedClient: BrowserRequestClient | null = null;
  private focusUncertain = false;
  private compositionCurrent: (() => boolean) | null = null;
  private scrollPoint: { x: number; y: number } | null = null;
  private touchScroll: {
    pointerId: number;
    startX: number;
    startY: number;
    point: { x: number; y: number };
    scrolling: boolean;
    current: () => boolean;
  } | null = null;

  constructor(private readonly host: BrowserPanelInputHost) {}

  resetCaptureState(): void {
    this.host.selectMenu?.dismiss();
    this.host.pendingInput.clearInput();
    this.cancelOverlayPointerGesture();
    this.queuedInputs = [];
    this.inputFlight = null;
    this.focusUncertain = false;
    this.compositionCurrent = null;
    this.touchScroll = null;
    const input = this.elements.input;
    if (input) {
      input.value = this.emptyInputValue;
      input.blur();
    }
    this.clickSequence += 1;
    this.inputGeneration += 1;
  }

  private remotePoint(event: MouseEvent): { x: number; y: number } | null {
    return browserPanelRemotePoint(this.elements.stage ?? null, event, this.host.view);
  }

  inspectHighlightRegion() {
    return browserPanelInspectHighlightRegion(this.host.view, this.host.inspected);
  }

  dismissPasskey(): void {
    const targetId = this.host.activeTargetId;
    if (targetId && this.host.passkeyPending) {
      void this.host.runAction(async (client) => {
        await sendBrowserOperatorInput(client, { targetId, inputs: [{ kind: "dismissPasskey" }] });
      }, false);
    }
  }

  finishSelect(index: number | null): void {
    const menu = this.host.selectMenu;
    if (!menu) {
      return;
    }
    this.host.setState("selectMenu", null);
    this.elements.input?.focus({ preventScroll: true });
    this.queueInput({ kind: "selectOption", menuId: menu.id, index });
  }

  handleStageClick(event: MouseEvent): void {
    if (this.suppressStageClick) {
      this.suppressStageClick = false;
      return;
    }
    if (this.host.mode !== "interact") {
      return;
    }
    const point = this.remotePoint(event);
    this.elements.input?.focus({ preventScroll: true });
    if (this.host.passkeyPending) {
      this.dismissPasskey();
      return;
    }
    if (!point) {
      return;
    }
    this.clickSequence += 1;
    this.queueInput({ kind: "clickCoords", x: point.x, y: point.y }, false);
  }

  handleWheel(event: WheelEvent): void {
    if (this.host.selectMenu) {
      return;
    }
    if (this.queueScroll(event.deltaX, event.deltaY, this.remotePoint(event))) {
      event.preventDefault();
    }
  }

  private queueScroll(
    horizontal: number,
    vertical: number,
    point: { x: number; y: number } | null,
  ): boolean {
    if (this.host.mode !== "interact" || !this.host.view) {
      return false;
    }
    const client = this.host.operations.captureClient();
    const targetId = this.host.activeTargetId;
    if (!client || !targetId || this.host.view.targetId !== targetId) {
      return false;
    }
    this.scrollPoint = point;
    const epoch = this.host.operations.epoch;
    const interval = this.host.stream.ownsView(targetId)
      ? STREAM_WHEEL_INTERVAL_MS
      : SNAPSHOT_WHEEL_INTERVAL_MS;
    this.host.pendingInput.queueWheel(horizontal, vertical, interval, (deltaX, deltaY) => {
      if (
        !this.host.operations.isLive(epoch, client) ||
        this.host.activeTargetId !== targetId ||
        this.host.view?.targetId !== targetId ||
        this.host.mode !== "interact"
      ) {
        return;
      }
      const scrollPoint = this.scrollPoint;
      void this.host.runAction(async (actionClient) => {
        if (this.host.evaluateUnavailable) {
          await pressBrowserKey(actionClient, {
            targetId,
            key: deltaY >= 0 ? "PageDown" : "PageUp",
          });
          return;
        }
        await scrollBrowserBy(actionClient, {
          targetId,
          deltaX,
          deltaY,
          ...(scrollPoint ? { point: scrollPoint } : {}),
        });
      });
    });
    return true;
  }

  private captureInputCurrent(): () => boolean {
    const client = this.host.operations.captureClient();
    const targetId = this.host.activeTargetId;
    const epoch = this.host.operations.epoch;
    const generation = this.inputGeneration;
    const clickSequence = this.clickSequence;
    return () =>
      Boolean(
        client &&
        targetId &&
        this.host.operations.isLive(epoch, client) &&
        this.host.activeTargetId === targetId &&
        this.host.view?.targetId === targetId &&
        this.inputGeneration === generation &&
        this.clickSequence === clickSequence &&
        this.host.mode === "interact",
      );
  }

  handleTouchPointerDown(event: PointerEvent): void {
    if (this.touchScroll) {
      return;
    }
    this.suppressStageClick = false;
    if (
      (event.pointerType !== "touch" && event.pointerType !== "pen") ||
      this.host.mode !== "interact"
    ) {
      return;
    }
    const point = this.remotePoint(event);
    const current = this.captureInputCurrent();
    if (point && current()) {
      this.touchScroll = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        point,
        scrolling: false,
        current,
      };
    }
  }

  handleTouchPointerMove(event: PointerEvent): void {
    const gesture = this.touchScroll;
    if (!gesture || gesture.pointerId !== event.pointerId || !gesture.current()) {
      return;
    }
    if (
      !gesture.scrolling &&
      Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < 8
    ) {
      return;
    }
    const point = this.remotePoint(event);
    if (!point) {
      return;
    }
    event.preventDefault();
    gesture.scrolling = true;
    this.suppressStageClick = true;
    this.queueScroll(gesture.point.x - point.x, gesture.point.y - point.y, point);
    gesture.point = point;
  }

  handleTouchPointerEnd(event: PointerEvent): void {
    if (this.touchScroll?.pointerId === event.pointerId) {
      this.touchScroll = null;
    }
  }

  handleCompositionStart(): void {
    this.compositionCurrent = this.captureInputCurrent();
  }

  handleCompositionEnd(event: CompositionEvent): void {
    const current = this.compositionCurrent;
    this.compositionCurrent = null;
    if (current?.() && event.data) {
      this.queueInput({ kind: "insertText", text: event.data });
    }
    if (event.currentTarget instanceof HTMLTextAreaElement) {
      event.currentTarget.value = this.emptyInputValue;
    }
  }

  handleTextInput(event: InputEvent): void {
    if (event.isComposing || this.compositionCurrent) {
      return;
    }
    const input = event.currentTarget;
    const value = input instanceof HTMLTextAreaElement ? input.value : "";
    if (event.type === "beforeinput" && input instanceof HTMLTextAreaElement) {
      this.paddingAroundCaret = {
        before: input.selectionStart,
        after: value.length - input.selectionEnd,
      };
    }
    const deleting = Boolean(value) && event.inputType.startsWith("delete");
    if (event.type === "beforeinput" && (!event.cancelable || deleting)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const { before, after } = this.paddingAroundCaret;
    const inserted = event.type === "input" ? value.slice(before, value.length - after) : "";
    const text = event.data ?? inserted;
    if (event.inputType === "insertReplacementText") {
      this.host.setState("noticeText", t("browser.manualTextCorrection"));
    } else if (["insertText", "insertFromPaste"].includes(event.inputType) && text) {
      this.queueInput({ kind: "insertText", text });
    } else {
      const key =
        event.inputType === "deleteContentBackward"
          ? "Backspace"
          : event.inputType === "deleteContentForward"
            ? "Delete"
            : event.inputType === "insertLineBreak" || event.inputType === "insertParagraph"
              ? "Enter"
              : null;
      if (key) {
        this.queueInput({ kind: "press", key });
      }
    }
    if (input instanceof HTMLTextAreaElement && !deleting) {
      input.value = this.emptyInputValue;
    }
  }

  handleViewportKeydown(event: KeyboardEvent): void {
    if (this.host.mode !== "interact" || !this.host.view) {
      return;
    }
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      this.compositionCurrent ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    ) {
      return;
    }
    const key = event.key;
    if (!browserPanelShouldForwardKey(key)) {
      return;
    }
    event.preventDefault();
    if (key === "Escape" && this.host.passkeyPending) {
      event.stopPropagation();
      this.dismissPasskey();
      return;
    }
    this.queueInput({ kind: "press", key });
  }

  handleViewportPaste(event: ClipboardEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (!event.clipboardData?.types.includes("text/plain")) {
      return;
    }
    const text = event.clipboardData.getData("text/plain");
    if (text) {
      this.queueInput({ kind: "insertText", text });
    }
  }

  private queueInput(input: BrowserOperatorInput, requireView = true): void {
    const targetId = this.host.activeTargetId;
    if (
      !this.host.operations.captureClient() ||
      !targetId ||
      (requireView && this.host.view?.targetId !== targetId) ||
      this.host.mode !== "interact"
    ) {
      return;
    }
    if (input.kind === "clickCoords") {
      this.focusUncertain = false;
    } else if (this.focusUncertain) {
      return;
    }
    this.queuedInputs.push({ input, targetId });
    if (!this.inputFlight) {
      const flight = this.flushInputs(this.inputGeneration);
      this.inputFlight = flight;
      void flight.finally(() => {
        if (this.inputFlight === flight) {
          this.inputFlight = null;
        }
      });
    }
  }

  private async flushInputs(generation: number): Promise<void> {
    while (this.inputGeneration === generation && this.queuedInputs.length > 0) {
      const client = this.host.operations.captureClient();
      const targetId = this.host.activeTargetId;
      if (!client || !targetId || this.host.mode !== "interact") {
        this.queuedInputs = [];
        return;
      }
      this.queuedInputs = this.queuedInputs.filter((entry) => entry.targetId === targetId);
      const inputs = this.queuedInputs.splice(0, MAX_INPUT_BURST).map((entry) => entry.input);
      if (inputs.length === 0) {
        return;
      }
      const invocation = this.host.operations.beginSnapshot(client);
      const epoch = invocation.epoch;
      const current = () =>
        this.inputGeneration === generation &&
        invocation.isCurrent() &&
        this.host.activeTargetId === targetId &&
        this.host.mode === "interact";
      let outcome: {
        openedTargetId?: string;
        navigated: boolean;
        blockedByDialog: boolean;
        unsent: number;
        selectMenu?: BrowserSelectMenu;
      } = { navigated: false, blockedByDialog: false, unsent: 0 };
      const delivered = await this.host.runAction(async (actionClient) => {
        outcome = await this.sendInputs(actionClient, targetId, inputs, current);
      });
      const opened = outcome.selectMenu;
      const dismiss = () => {
        if (!opened) {
          return;
        }
        if (this.host.selectMenu?.id === opened.id) {
          this.host.setState("selectMenu", null);
        }
        void sendBrowserOperatorInput(client, {
          targetId,
          inputs: [{ kind: "selectOption", menuId: opened.id, index: null }],
        }).catch((error: unknown) => {
          if (this.host.operations.isLive(epoch, client)) {
            this.host.reportError(error);
          }
        });
      };
      const isClick = (input: BrowserOperatorInput) => input.kind === "clickCoords";
      const sentCount = inputs.length - outcome.unsent;
      const clicked = inputs.slice(0, sentCount).some(isClick);
      if (!current()) {
        dismiss();
        if (outcome.openedTargetId) {
          await this.host.followOpenedTab(outcome.openedTargetId, client, current);
        }
        return;
      }
      if (outcome.blockedByDialog) {
        const droppedClick =
          inputs.slice(sentCount).some(isClick) ||
          this.queuedInputs.some((entry) => isClick(entry.input));
        this.queuedInputs = [];
        if (droppedClick) {
          this.focusUncertain = true;
        } else if (clicked) {
          this.focusUncertain = false;
        }
        this.host.setState("noticeText", t("browser.inputBlockedByDialog"));
      } else if (outcome.navigated || outcome.openedTargetId) {
        if (outcome.unsent > 0 || this.queuedInputs.length > 0) {
          this.queuedInputs = [];
          this.host.setState("noticeText", t("browser.inputDroppedAfterNavigation"));
        }
        if (outcome.openedTargetId) {
          await this.host.followOpenedTab(outcome.openedTargetId, client, current);
        }
      } else if (opened) {
        const click = inputs[sentCount - 1];
        const view = this.host.view;
        if (click?.kind === "clickCoords" && view) {
          this.queuedInputs = [];
          this.host.setState("selectMenu", {
            ...opened,
            dismiss,
            x: click.x / (view.metrics?.cssWidth ?? view.image.naturalWidth),
            y: click.y / (view.metrics?.cssHeight ?? view.image.naturalHeight),
          });
        }
      } else if (delivered) {
        if (clicked) {
          this.focusUncertain = false;
        }
      } else {
        const nextClick = this.queuedInputs.findIndex(
          (entry) => entry.input.kind === "clickCoords",
        );
        this.queuedInputs = nextClick < 0 ? [] : this.queuedInputs.slice(nextClick);
        if (clicked && nextClick < 0) {
          this.focusUncertain = true;
        }
      }
    }
  }

  private async sendInputs(
    client: BrowserRequestClient,
    targetId: string,
    inputs: BrowserOperatorInput[],
    current: () => boolean,
  ): Promise<{
    openedTargetId?: string;
    navigated: boolean;
    blockedByDialog: boolean;
    unsent: number;
    selectMenu?: BrowserSelectMenu;
  }> {
    if (this.operatorInputUnsupportedClient !== client) {
      try {
        const result = await sendBrowserOperatorInput(client, { targetId, inputs });
        return {
          openedTargetId: result.openedTargetId,
          navigated: result.navigated,
          blockedByDialog: result.blockedByDialog,
          unsent: inputs.length - result.sent,
          selectMenu: result.selectMenu,
        };
      } catch (error) {
        if (!isBrowserOperatorInputUnsupportedError(error)) {
          throw error;
        }
        this.operatorInputUnsupportedClient = client;
      }
    }
    for (const input of inputs) {
      if (!current()) {
        break;
      }
      if (input.kind === "clickCoords") {
        await clickBrowserCoords(client, { targetId, x: input.x, y: input.y });
      } else if (input.kind === "press") {
        await pressBrowserKey(client, { targetId, key: input.key });
      } else if (input.kind === "insertText") {
        await insertBrowserText(client, { targetId, text: input.text });
      }
    }
    return { navigated: false, blockedByDialog: false, unsent: 0 };
  }

  handleOverlayPointerDown(event: PointerEvent): void {
    if (this.host.mode === "inspect") {
      this.suppressStageClick = true;
      void this.sendAnnotation({ element: this.host.inspected });
      return;
    }
    if (this.host.mode !== "annotate" || event.button !== 0 || this.drawingGesture) {
      return;
    }
    const point = browserPanelNormalizedPoint(this.elements.stage ?? null, event);
    if (!point) {
      return;
    }
    const captureTarget =
      event.currentTarget instanceof HTMLElement
        ? event.currentTarget
        : event.target instanceof HTMLElement
          ? event.target
          : null;
    if (!captureTarget) {
      return;
    }
    event.preventDefault();
    try {
      captureTarget.setPointerCapture(event.pointerId);
    } catch {}
    const gesture = {
      pointerId: event.pointerId,
      captureTarget,
      stroke: { points: [point] },
    };
    this.drawingGesture = gesture;
    this.host.setState("strokes", [...this.host.strokes, gesture.stroke]);
    this.paintOverlay();
  }

  handleOverlayPointerMove(event: PointerEvent): void {
    if (this.host.mode === "annotate") {
      const gesture = this.drawingGesture;
      if (!gesture || event.pointerId !== gesture.pointerId) {
        return;
      }
      const point = browserPanelNormalizedPoint(this.elements.stage ?? null, event);
      if (point) {
        gesture.stroke.points.push(point);
        this.paintOverlay();
      }
      return;
    }
    if (this.host.mode === "inspect") {
      const client = this.host.operations.captureClient();
      const point = this.remotePoint(event);
      const stagePoint = browserPanelNormalizedPoint(this.elements.stage ?? null, event);
      const targetId = this.host.activeTargetId;
      if (!client || !point || !stagePoint || !targetId || this.host.evaluateUnavailable) {
        return;
      }
      const current = this.host.operations.beginInspection(
        client,
        () =>
          this.host.activeTargetId === targetId &&
          this.host.view?.targetId === targetId &&
          this.host.mode === "inspect",
      );
      this.host.setState("inspected", null);
      this.host.setState("inspectPointer", stagePoint);
      this.paintOverlay();
      this.host.pendingInput.queueInspection(INSPECT_THROTTLE_MS, current, () => {
        void inspectBrowserElementAt(client, { targetId, x: point.x, y: point.y })
          .then((node) => {
            if (current()) {
              if (this.inspectionError !== null && this.host.errorText === this.inspectionError) {
                this.host.setState("errorText", null);
              }
              this.inspectionError = null;
              this.host.setState("inspected", node);
              this.paintOverlay();
            }
          })
          .catch((error: unknown) => {
            if (!current()) {
              return;
            }
            if (isBrowserEvaluateDisabledError(error)) {
              this.host.setState("evaluateUnavailable", true);
              this.host.setState("errorText", t("browser.inspectUnavailable"));
              this.host.setState("mode", "interact");
              return;
            }
            this.host.reportError(error);
            this.inspectionError = this.host.errorText;
          });
      });
    }
  }

  handleOverlayPointerUp(event: PointerEvent): void {
    if (event.pointerId === this.drawingGesture?.pointerId) {
      this.drawingGesture = null;
    }
  }

  cancelOverlayPointerGesture(): void {
    const gesture = this.drawingGesture;
    this.drawingGesture = null;
    if (!gesture) {
      return;
    }
    try {
      if (gesture.captureTarget.hasPointerCapture(gesture.pointerId)) {
        gesture.captureTarget.releasePointerCapture(gesture.pointerId);
      }
    } catch {}
  }

  undoStroke(): void {
    this.cancelOverlayPointerGesture();
    this.host.setState("strokes", this.host.strokes.slice(0, -1));
    this.paintOverlay();
  }

  clearStrokes(): void {
    this.cancelOverlayPointerGesture();
    this.host.setState("strokes", []);
    this.paintOverlay();
  }

  async sendAnnotation(params: { element?: BrowserInspectedNode | null }): Promise<void> {
    this.cancelOverlayPointerGesture();
    const view = this.host.view;
    const tab = this.host.tabs.find((entry) => entry.id === this.host.activeTargetId);
    const element = params.element ?? null;
    if (!view || (this.host.strokes.length === 0 && !element)) {
      return;
    }
    const highlight = element ? this.inspectHighlightRegion() : null;
    let result: ReturnType<typeof dispatchCompositedBrowserAnnotation>;
    try {
      result = dispatchCompositedBrowserAnnotation(
        view,
        tab,
        this.host.strokes,
        element,
        highlight,
      );
    } catch (error) {
      this.host.reportError(error);
      return;
    }
    if (result !== "accepted") {
      this.host.setState("noticeText", null);
      this.host.setState(
        "errorText",
        t(result === "unhandled" ? "browser.noChatTarget" : "browser.annotationLimitReached"),
      );
      return;
    }
    this.host.setState("errorText", null);
    this.host.setState("noticeText", t("browser.annotationSent"));
    this.host.exitCaptureModes();
  }

  paintOverlay(): void {
    paintBrowserPanelOverlay(
      this.elements.overlay ?? null,
      this.elements.stage ?? null,
      this.host.strokes,
      this.host.mode === "inspect" ? this.inspectHighlightRegion() : null,
    );
  }
}
