import { createHash, randomUUID } from "node:crypto";

export type CuaDesktopGeometry = {
  platform: string;
  display: string;
  screenWidth: number;
  screenHeight: number;
  scaleFactor: number;
  screenshotWidth: number;
  screenshotHeight: number;
};

export type CuaScreenSize = {
  width: number;
  height: number;
  scaleFactor: number;
};

export type CuaLastFrame = {
  id: string;
  referenceWidth: number;
  nativeWidth: number;
  nativeHeight: number;
  deliveredWidth: number;
  deliveredHeight: number;
  geometry: CuaScreenSize;
};

export type CuaFrameState = {
  generation: string;
  lastFrame?: CuaLastFrame;
  apps?: Map<string, CuaAppTarget>;
  windows?: Map<string, CuaWindowTarget>;
  observation?: CuaObservationState;
  browsers?: Map<string, CuaBrowserTarget>;
  pages?: Map<string, CuaPageTarget>;
  browserObservation?: CuaBrowserObservationState;
  dialog?: CuaDialogState;
};

type CuaAppTarget = {
  pid?: number;
  name: string;
  bundleId?: string;
  launchPath?: string;
};

type CuaWindowTarget = {
  pid: number;
  windowId: number;
};

type CuaElementTarget = {
  elementIndex: number;
  elementToken?: string;
  snapshotId?: string;
};

type CuaObservationState = {
  id: string;
  windowRef: string;
  fromZoom: boolean;
  elements: Map<string, CuaElementTarget>;
};

type CuaBrowserTarget = {
  targetId: string;
  windowRef: string;
};

type CuaPageTarget = {
  browserRef: string;
  tabId: string;
};

type CuaBrowserObservationState = {
  id: string;
  browserRef: string;
  pageRef: string;
  elements: Map<string, string>;
};

type CuaDialogState = {
  ref: string;
  nativeId: string;
  browserRef: string;
  pageRef: string;
};

function staleFrame(message: string): Error {
  return new Error(`COMPUTER_STALE_FRAME: ${message}; take a new screenshot`);
}

function staleObservation(): Error {
  return new Error("COMPUTER_STALE_OBSERVATION: take a fresh observation and retry");
}

function opaqueRef(
  kind: "app" | "window" | "observation" | "element" | "browser" | "page" | "dialog",
): string {
  return `cua:v2:${kind}:${randomUUID()}`;
}

function issueRef<T>(
  kind: Parameters<typeof opaqueRef>[0],
  targets: Map<string, T>,
  target: T,
  matches?: (current: T) => boolean,
): string {
  if (matches) {
    for (const [ref, current] of targets) {
      if (matches(current)) {
        return ref;
      }
    }
  }
  const ref = opaqueRef(kind);
  targets.set(ref, target);
  return ref;
}

export function adoptGeneration(state: CuaFrameState, generation: string): void {
  if (state.generation !== generation) {
    state.lastFrame = undefined;
    state.apps = undefined;
    state.windows = undefined;
    state.observation = undefined;
    state.browsers = undefined;
    state.pages = undefined;
    state.browserObservation = undefined;
    state.dialog = undefined;
  }
  state.generation = generation;
}

export function verifyGeneration(state: CuaFrameState, generation: string): void {
  if (state.generation !== generation) {
    adoptGeneration(state, generation);
    throw staleObservation();
  }
}

export function issueAppRef(state: CuaFrameState, target: CuaAppTarget): string {
  return issueRef("app", (state.apps ??= new Map()), target);
}

export function issueWindowRef(state: CuaFrameState, target: CuaWindowTarget): string {
  return issueRef(
    "window",
    (state.windows ??= new Map()),
    target,
    (current) => current.pid === target.pid && current.windowId === target.windowId,
  );
}

function requireRef<T>(targets: Map<string, T> | undefined, ref: string): T {
  const target = targets?.get(ref);
  if (target === undefined) {
    throw staleObservation();
  }
  return target;
}

export function resolveWindowRef(state: CuaFrameState, ref: string): CuaWindowTarget {
  return requireRef(state.windows, ref);
}

export function issueObservation(
  state: CuaFrameState,
  windowRef: string,
  options: { fromZoom?: boolean } = {},
): CuaObservationState {
  const observation: CuaObservationState = {
    id: opaqueRef("observation"),
    windowRef,
    fromZoom: options.fromZoom === true,
    elements: new Map(),
  };
  state.observation = observation;
  return observation;
}

export function issueElementRef(
  observation: CuaObservationState,
  target: CuaElementTarget,
): string {
  return issueRef("element", observation.elements, target);
}

export function resolveObservation(
  state: CuaFrameState,
  observationId: string,
  windowRef: string,
): CuaObservationState {
  const observation = state.observation;
  if (!observation || observation.id !== observationId || observation.windowRef !== windowRef) {
    throw staleObservation();
  }
  return observation;
}

export function resolveElementRef(
  observation: CuaObservationState,
  elementRef: string,
): CuaElementTarget {
  return requireRef(observation.elements, elementRef);
}

export function issueBrowserRef(state: CuaFrameState, target: CuaBrowserTarget): string {
  return issueRef(
    "browser",
    (state.browsers ??= new Map()),
    target,
    (current) => current.targetId === target.targetId && current.windowRef === target.windowRef,
  );
}

export function resolveBrowserRef(state: CuaFrameState, ref: string): CuaBrowserTarget {
  return requireRef(state.browsers, ref);
}

export function issuePageRef(state: CuaFrameState, browserRef: string, tabId: string): string {
  return issueRef(
    "page",
    (state.pages ??= new Map()),
    { browserRef, tabId },
    (current) => current.browserRef === browserRef && current.tabId === tabId,
  );
}

export function resolvePageRef(
  state: CuaFrameState,
  browserRef: string,
  pageRef: string,
): CuaPageTarget {
  const page = state.pages?.get(pageRef);
  if (!page || page.browserRef !== browserRef) {
    throw staleObservation();
  }
  return page;
}

export function issueBrowserObservation(
  state: CuaFrameState,
  browserRef: string,
  pageRef: string,
): CuaBrowserObservationState {
  const observation: CuaBrowserObservationState = {
    id: opaqueRef("observation"),
    browserRef,
    pageRef,
    elements: new Map(),
  };
  state.browserObservation = observation;
  state.dialog = undefined;
  return observation;
}

export function issueBrowserElementRef(
  observation: CuaBrowserObservationState,
  nativeRef: string,
): string {
  return issueRef("element", observation.elements, nativeRef);
}

export function resolveBrowserObservation(
  state: CuaFrameState,
  observationId: string,
  browserRef: string,
  pageRef: string,
): CuaBrowserObservationState {
  const observation = state.browserObservation;
  if (
    !observation ||
    observation.id !== observationId ||
    observation.browserRef !== browserRef ||
    observation.pageRef !== pageRef
  ) {
    throw staleObservation();
  }
  return observation;
}

export function resolveBrowserElementRef(
  observation: CuaBrowserObservationState,
  elementRef: string,
): string {
  return requireRef(observation.elements, elementRef);
}

export function invalidateBrowserObservation(state: CuaFrameState): void {
  state.browserObservation = undefined;
  state.dialog = undefined;
}

export function invalidateBrowserReferences(state: CuaFrameState): void {
  state.browsers = undefined;
  state.pages = undefined;
  invalidateBrowserObservation(state);
}

export function issueDialogRef(
  state: CuaFrameState,
  nativeId: string,
  browserRef: string,
  pageRef: string,
): string {
  const ref = opaqueRef("dialog");
  state.dialog = { ref, nativeId, browserRef, pageRef };
  return ref;
}

export function resolveDialogRef(
  state: CuaFrameState,
  dialogRef: string,
  browserRef: string,
  pageRef: string,
): string {
  const dialog = state.dialog;
  if (
    !dialog ||
    dialog.ref !== dialogRef ||
    dialog.browserRef !== browserRef ||
    dialog.pageRef !== pageRef
  ) {
    throw staleObservation();
  }
  return dialog.nativeId;
}

export function issueFrame(
  state: CuaFrameState,
  geometry: CuaDesktopGeometry,
  capture: { width: number; height: number; referenceWidth: number },
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([state.generation, geometry, capture]))
    .digest("hex");
  const id = `cua:v1:${digest}`;
  state.lastFrame = {
    id,
    referenceWidth: capture.referenceWidth,
    nativeWidth: geometry.screenshotWidth,
    nativeHeight: geometry.screenshotHeight,
    deliveredWidth: capture.width,
    deliveredHeight: capture.height,
    geometry: {
      width: geometry.screenWidth,
      height: geometry.screenHeight,
      scaleFactor: geometry.scaleFactor,
    },
  };
  return id;
}

function frameGeometryMatches(frame: CuaLastFrame, currentScreenSize: CuaScreenSize): boolean {
  return (
    currentScreenSize.width === frame.geometry.width &&
    currentScreenSize.height === frame.geometry.height &&
    currentScreenSize.scaleFactor === frame.geometry.scaleFactor
  );
}

export function verifyFrame(
  state: CuaFrameState,
  echoedId: string | undefined,
  currentScreenSize: CuaScreenSize,
  refWidth: number | undefined,
): CuaLastFrame {
  const frame = state.lastFrame;
  if (!frame || !echoedId || echoedId !== frame.id) {
    state.lastFrame = undefined;
    throw staleFrame("the coordinate frame is missing or no longer current");
  }
  if (!frameGeometryMatches(frame, currentScreenSize)) {
    state.lastFrame = undefined;
    throw staleFrame("the primary display geometry changed");
  }
  if (refWidth !== frame.referenceWidth && refWidth !== frame.deliveredWidth) {
    state.lastFrame = undefined;
    throw staleFrame("the coordinate reference width changed");
  }
  return frame;
}

// Coordinate-less scroll (like the window-scoped path and the macOS
// Peekaboo provider) needs no echoed frame id: the driver still requires a
// point, so scroll at the center of the current frame. A missing frame is an
// invalid request, not a stale frame; a geometry change is still stale.
export function frameCenterPoint(
  state: CuaFrameState,
  currentScreenSize: CuaScreenSize,
): { x: number; y: number } {
  const frame = state.lastFrame;
  if (!frame) {
    throw new Error(
      "COMPUTER_INVALID_REQUEST: scroll without coordinates requires a current screenshot; " +
        "take a screenshot or supply scroll coordinates",
    );
  }
  if (!frameGeometryMatches(frame, currentScreenSize)) {
    state.lastFrame = undefined;
    throw staleFrame("the primary display geometry changed");
  }
  return { x: Math.floor(frame.nativeWidth / 2), y: Math.floor(frame.nativeHeight / 2) };
}
