import { retryControlUiImport } from "./stale-chunk-reload.ts";

export type DragPreview = {
  nav?: number;
  dock?: { prefix: string; side: "bottom" | "right"; px: number };
  thread?: { root: Element; width: number };
};

const state: DragPreview = {};
let render: ((state: DragPreview) => void) | undefined;
let loading: Promise<void> | undefined;

export function loadDragPreview(): Promise<void> {
  return (loading ??= retryControlUiImport(() => import("./drag-preview-runtime.ts")).then(
    (runtime) => (render = runtime.renderDragPreview)(state),
    () => {
      loading = undefined;
    },
  ));
}

export function previewDrag(next: DragPreview): void {
  Object.assign(state, next);
  if (render) {
    render(state);
  } else {
    void loadDragPreview();
  }
}
