import { listen } from "../reactive/listener.ts";
import { resolveUiTimeoutMs } from "../ui-timeouts.ts";

type PosterEntry = {
  controller: AbortController;
  owners: Set<AbortSignal>;
  promise: Promise<Blob | null>;
};

const posters = new Map<object | string, PosterEntry>();
const queue = new Set<() => void>();
let active = 0;
let scheduled = false;

function schedule(): void {
  if (scheduled || active >= 2 || queue.size === 0) {
    return;
  }
  scheduled = true;
  const start = () => {
    scheduled = false;
    for (const job of queue) {
      if (active >= 2) {
        break;
      }
      queue.delete(job);
      job();
    }
  };
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(start, { timeout: 500 });
  } else {
    setTimeout(start, 0);
  }
}

function createPoster(
  src: string,
  width: number,
  height: number,
  quickTimeSize?: number,
): PosterEntry {
  const controller = new AbortController();
  const { signal } = controller;
  const promise = new Promise<Blob | null>((resolve) => {
    let cleanup: () => void = () => queue.delete(start);
    let settled = false;
    const finish = (blob: Blob | null) => {
      if (settled) {
        return;
      }
      settled = true;
      controller.abort();
      cleanup();
      resolve(blob);
    };
    const abort = () => finish(null);
    listen(signal, "abort", abort, { once: true });
    const start = () => {
      active += 1;
      const timeout = setTimeout(abort, resolveUiTimeoutMs("ui.media.video-poster", 2000));
      cleanup = () => {
        clearTimeout(timeout);
        active -= 1;
        schedule();
      };
      if (quickTimeSize !== undefined) {
        void import("./quicktime-poster.ts")
          .then(({ readQuickTimePoster }) =>
            readQuickTimePoster(src, quickTimeSize, width, height, signal),
          )
          .then(finish, abort);
        return;
      }
      const video = document.createElement("video");
      const canvas = document.createElement("canvas");
      let frameCallback: number | undefined;
      const release = cleanup;
      cleanup = () => {
        release();
        if (frameCallback !== undefined) {
          video.cancelVideoFrameCallback(frameCallback);
        }
        video.removeAttribute("src");
        video.load();
        canvas.width = canvas.height = 0;
      };
      const options = { once: true, signal };
      const waitForFrame = (event: "loadedmetadata" | "seeked", next: () => void) => {
        let pending = 2;
        const ready = () => {
          if (!settled && --pending === 0) {
            next();
          }
        };
        listen(video, event, ready, options);
        frameCallback = video.requestVideoFrameCallback(ready);
      };
      const capture = () => {
        try {
          canvas.width = width;
          canvas.height = height;
          const context = canvas.getContext("2d");
          if (!context) {
            return abort();
          }
          const scale = Math.max(width / video.videoWidth, height / video.videoHeight);
          const w = video.videoWidth * scale;
          const h = video.videoHeight * scale;
          context.drawImage(video, (width - w) / 2, (height - h) / 2, w, h);
          canvas.toBlob(finish, "image/jpeg", 0.8);
        } catch {
          abort();
        }
      };
      video.preload = "metadata";
      video.muted = true;
      video.playsInline = true;
      video.crossOrigin = "anonymous";
      listen(video, "error", abort, options);
      listen(
        video,
        "loadedmetadata",
        () => {
          if (
            !Number.isFinite(video.duration) ||
            video.duration <= 0 ||
            video.videoWidth * video.videoHeight > 16_777_216
          ) {
            abort();
          }
        },
        options,
      );
      waitForFrame("loadedmetadata", () => {
        waitForFrame("seeked", capture);
        video.currentTime = Math.min(0.1, video.duration / 10);
      });
      video.src = src;
      video.load();
    };
    queue.add(start);
    schedule();
  });
  return { controller, owners: new Set(), promise };
}

export function requestVideoPoster(params: {
  key: object | string;
  quickTimeSize?: number;
  src: string;
  width: number;
  height: number;
  signal: AbortSignal;
}): Promise<Blob | null> {
  const { key, src, width, height, signal } = params;
  if (
    signal.aborted ||
    ![width, height].every((size) => Number.isInteger(size) && size > 0 && size <= 512)
  ) {
    return Promise.resolve(null);
  }
  const owned = posters.get(key) ?? createPoster(src, width, height, params.quickTimeSize);
  posters.set(key, owned);
  if (!owned.owners.has(signal)) {
    owned.owners.add(signal);
    listen(
      signal,
      "abort",
      () => {
        owned.owners.delete(signal);
        if (owned.owners.size === 0) {
          posters.delete(key);
          owned.controller.abort();
        }
      },
      { once: true },
    );
  }
  return owned.promise.then((blob) => (signal.aborted ? null : blob));
}
