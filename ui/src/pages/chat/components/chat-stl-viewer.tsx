import { createMemo, createSignal, onCleanup, onSettled, Show } from "solid-js";
import { fetchControlUiResource } from "../../../app/browser-http.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { createLayoutMeasurement } from "../../../lib/reactive/layout-measurement.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { parseStl, STL_MAX_BYTES } from "../../../lib/stl-mesh.ts";
import { createStlRenderer } from "../../../lib/stl-renderer.ts";
import { readResponseBytesWithinLimit } from "./chat-response-bytes.ts";
import type { StlSource } from "./chat-stl-preview.tsx";

async function loadMesh(source: StlSource, signal: AbortSignal) {
  if ("text" in source) {
    return source.text.length <= STL_MAX_BYTES
      ? parseStl(new TextEncoder().encode(source.text).buffer)
      : null;
  }
  if (
    (!source.file && !source.src) ||
    (source.sizeBytes !== undefined && source.sizeBytes > STL_MAX_BYTES)
  ) {
    return null;
  }
  const file = await source.file?.download(signal);
  signal.throwIfAborted();
  if (source.file && !file) {
    return null;
  }
  const response =
    file && "blob" in file
      ? new Response(file.blob)
      : await fetchControlUiResource(file?.url ?? source.src, {
          credentials: "same-origin",
          redirect: "error",
          signal,
        });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const bytes = await readResponseBytesWithinLimit(response, STL_MAX_BYTES);
  signal.throwIfAborted();
  return bytes && parseStl(bytes);
}

function StlCanvas(props: { vertices: Float32Array; title: string; onFailure: () => void }) {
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
          aria-label={t("chat.imageLightbox.zoomOut")}
          disabled={zoom() <= 0.5}
          onClick={() => setZoom((v) => Math.max(0.5, v / 1.25))}
        >
          −
        </button>
        <button type="button" class="btn btn--sm" onClick={reset}>
          {t("common.reset")}
        </button>
        <button
          type="button"
          class="btn btn--sm"
          aria-label={t("chat.imageLightbox.zoomIn")}
          disabled={zoom() >= 4}
          onClick={() => setZoom((v) => Math.min(4, v * 1.25))}
        >
          +
        </button>
      </div>
    </div>
  );
}

export default function StlViewer(props: { source: StlSource; title: string }) {
  const [failed, setFailed] = createSignal(false);
  const mesh = createMemo(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    onCleanup(() => {
      controller.abort();
      clearTimeout(timer);
    });
    try {
      return await loadMesh(props.source, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  });
  return (
    <Show
      when={!failed() && mesh()}
      keyed
      fallback={
        <div class="sidebar-attachment-preview__unavailable" role="alert">
          {t("chat.attachments.previewUnavailable")}
        </div>
      }
    >
      {(vertices) => (
        <StlCanvas vertices={vertices} title={props.title} onFailure={() => setFailed(true)} />
      )}
    </Show>
  );
}
