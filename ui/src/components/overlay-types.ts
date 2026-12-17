export type OverlayPhase = "opening" | "open" | "closing" | "hidden";
export type OverlayFocusIntent = "first" | "last" | "return" | "none";
export type OverlayLifecycleEvent =
  | "overlay-show"
  | "overlay-after-show"
  | "overlay-hide"
  | "overlay-after-hide";

export interface OverlayNativeAdapter {
  isOpen(surface: HTMLElement): boolean;
  show(surface: HTMLElement, source?: HTMLElement): void;
  hide(surface: HTMLElement): void;
}

export interface OverlayOptions {
  native?: OverlayNativeAdapter;
  dispatchLifecycleEvent?(type: OverlayLifecycleEvent, cancelable: boolean): boolean;
  reflectTriggerExpanded?: boolean;
  exclusiveGroup?: string;
  isValid?(surface: HTMLElement, trigger?: HTMLElement): boolean;
  dismissOutsidePointer?: boolean;
  dismissOutsideFocus?: boolean;
  dismissEscape?: boolean;
  interactionElements?(): Iterable<Element>;
  onRootChange?(root: Document | ShadowRoot): void | (() => void);
  onInteraction?(this: void, event: PointerEvent | FocusEvent, target: Node | null): void;
  onEscape?(event: KeyboardEvent): boolean;
  onInitialFocus?(intent: "first" | "last"): void;
  acquireOcclusion?(surface: HTMLElement): () => void;
}

export interface Overlay {
  readonly id: string;
  readonly parent?: Overlay;
  readonly children: Set<Overlay>;
  readonly surface: HTMLElement;
  readonly trigger: HTMLElement | undefined;
  readonly open: boolean;
  readonly phase: OverlayPhase;
  readonly revision: number;
  contains(target: Node | null): boolean;
  containsFocus(): boolean;
  retire(): void;
  bindSurface(node: HTMLElement): void;
  bindTrigger(node: HTMLElement | undefined): void;
  setParent(parent?: Overlay): void;
  setReturnTarget(node: HTMLElement): void;
  subscribe(listener: (open: boolean) => void): () => void;
  request(next: boolean, focus?: OverlayFocusIntent): boolean;
  prepareClose(): (() => boolean) | null;
  nativeToggle(): void;
  keydown(event: KeyboardEvent): void;
  dispose(): void;
}
