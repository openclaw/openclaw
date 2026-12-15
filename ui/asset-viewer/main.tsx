import { render } from "@solidjs/web";
import { createMemo, createSignal, Errored, Loading, onCleanup, Show } from "solid-js";
import { StlCanvas } from "../src/components/stl-canvas.tsx";
import { selectAssetPreview } from "../src/lib/asset-preview.ts";
import {
  decodeAttachmentText,
  TEXT_ATTACHMENT_PREVIEW_MAX_BYTES,
} from "../src/lib/attachment-text.ts";
import { parseStl, STL_MAX_BYTES } from "../src/lib/stl-mesh.ts";
import "../src/styles/stl-canvas.css";
import "./viewer.css";

async function preview(file: File) {
  const kind = selectAssetPreview({ title: file.name, mimeType: file.type }, "attachment");
  if (kind === "text" && file.size <= TEXT_ATTACHMENT_PREVIEW_MAX_BYTES) {
    return { text: decodeAttachmentText(await file.arrayBuffer()) };
  }
  if (kind === "stl" && file.size <= STL_MAX_BYTES) {
    const vertices = parseStl(await file.arrayBuffer());
    return vertices && { vertices };
  }
  return null;
}

function selectedFile(file: File) {
  const [failed, setFailed] = createSignal(false);
  const value = createMemo(() => preview(file));
  const unavailable = () => <p role="alert">Preview unavailable</p>;
  // The Portal frame deliberately disallows downloads. Never send bytes to its parent.
  const url =
    window.top === window.self
      ? URL.createObjectURL(new Blob([file], { type: "application/octet-stream" }))
      : undefined;
  onCleanup(() => {
    if (url) {
      URL.revokeObjectURL(url);
    }
  });
  return (
    <>
      <header>
        <bdi>{file.name}</bdi>
        {url && (
          <a href={url} download={file.name}>
            Download original
          </a>
        )}
      </header>
      <Errored fallback={unavailable}>
        <Loading fallback={<p role="status">Reading file…</p>}>
          <Show when={!failed() && value()} keyed fallback={unavailable()}>
            {(data) => {
              return "text" in data ? (
                <pre dir="auto">{data.text}</pre>
              ) : (
                <StlCanvas
                  title={file.name}
                  vertices={data.vertices}
                  onFailure={() => setFailed(true)}
                  zoomIn="Zoom in"
                  zoomOut="Zoom out"
                  reset="Reset"
                />
              );
            }}
          </Show>
        </Loading>
      </Errored>
    </>
  );
}

function Viewer() {
  const [selected, select] = createSignal<File>();
  return (
    <>
      <h1>Local file viewer</h1>
      <p>
        Open an STL model (up to 8 MiB, 100,000 triangles max) or UTF-8 text (up to 256 KiB).
        Nothing is uploaded.
      </p>
      {window.top !== window.self && (
        <p>For downloads, open this Portal in a new tab before choosing a file.</p>
      )}
      <label>
        Choose a local file
        <input
          type="file"
          onChange={(event) => {
            const input = event.currentTarget;
            const file = input.files?.[0];
            if (file) {
              select(file);
            }
            input.value = "";
          }}
        />
      </label>
      <Show when={selected()} keyed>
        {selectedFile}
      </Show>
    </>
  );
}

render(() => <Viewer />, document.querySelector("main")!);
