import { createSignal, onSettled } from "solid-js";
import { createLayoutMeasurement } from "../lib/reactive/layout-measurement.ts";
import { listen } from "../lib/reactive/listener.ts";
import { createStlRenderer } from "../lib/stl-renderer.ts";

export function StlCanvas(props: {
  vertices: Float32Array;
  title: string;
  onFailure: () => void;
  zoomOut: string;
  zoomIn: string;
  reset: string;
}) {
  let canvas!: HTMLCanvasElement;
  let renderer: ReturnType<typeof createStlRenderer> = null;
  let drag: { id: number; x: number; y: number } | undefined;
  const [yaw, setYaw] = createSignal(-0.45);
  const [pitch, setPitch] = createSignal(-0.72);
  const [zoom, setZoom] = createSignal(1);
  const rotate = (dx: number, dy: number) => {
    setYaw((value) => value + dx);
    setPitch((value) => value + dy);
  };
  const reset = () => {
    setYaw(-0.45);
    setPitch(-0.72);
    setZoom(1);
  };
  onSettled(() => {
    renderer = createStlRenderer(canvas, props.vertices);
    if (!renderer) {
      props.onFailure();
      return;
    }
    const stop = listen(canvas, "webglcontextlost", () => props.onFailure());
    return () => {
      stop();
      renderer?.dispose();
      renderer = null;
    };
  });
  createLayoutMeasurement(
    () => [yaw(), pitch(), zoom()] as const,
    (view) => {
      if (view && renderer && !renderer.draw(...view)) {
        props.onFailure();
      }
    },
    { targets: () => [canvas] },
  );
  return (
    <div class="sidebar-stl">
      <canvas
        ref={(element) => {
          canvas = element;
        }}
        tabindex={0}
        aria-label={props.title}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) {
            return;
          }
          canvas.setPointerCapture(event.pointerId);
          drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
        }}
        onPointerMove={(event) => {
          if (drag?.id !== event.pointerId) {
            return;
          }
          rotate((event.clientX - drag.x) * 0.012, (event.clientY - drag.y) * 0.012);
          drag.x = event.clientX;
          drag.y = event.clientY;
        }}
        onLostPointerCapture={() => {
          drag = undefined;
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") {
            rotate(-0.15, 0);
          } else if (event.key === "ArrowRight") {
            rotate(0.15, 0);
          } else if (event.key === "ArrowUp") {
            rotate(0, -0.15);
          } else if (event.key === "ArrowDown") {
            rotate(0, 0.15);
          } else if (event.key === "Home") {
            reset();
          } else {
            return;
          }
          event.preventDefault();
        }}
      />
      <div class="sidebar-stl__controls">
        <button
          type="button"
          class="btn btn--sm"
          aria-label={props.zoomOut}
          disabled={zoom() <= 0.5}
          onClick={() => setZoom((v) => Math.max(0.5, v / 1.25))}
        >
          −
        </button>
        <button type="button" class="btn btn--sm" onClick={reset}>
          {props.reset}
        </button>
        <button
          type="button"
          class="btn btn--sm"
          aria-label={props.zoomIn}
          disabled={zoom() >= 4}
          onClick={() => setZoom((v) => Math.min(4, v * 1.25))}
        >
          +
        </button>
      </div>
    </div>
  );
}
