import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import type { ControlUiViewContext } from "../../../../../src/plugin-sdk/control-ui.js";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import type { SessionFileDownload } from "../../../api/session-file-download.ts";
import { getMediaFileExtension } from "../../../lib/media-file-extension.ts";
import { createViewRuntime, replacement } from "../../../plugins/control-ui-view.test-support.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createInitializationContext } from "../chat-application-context.test-support.ts";
import { resolveAttachmentFileIcon } from "./chat-attachment-file-icon.ts";
import { ChatDetailPanel } from "./chat-detail-panel.tsx";
import { stubManualIntersectionObserver } from "./chat-media-observer.test-support.ts";
import { AssistantAttachments } from "./chat-message-attachments-solid.tsx";
import { SidebarAttachment } from "./chat-sidebar-attachment.tsx";
import type { ChatDetailPanelContent } from "./chat-sidebar-content-types.ts";

afterEach(() => vi.unstubAllGlobals());

function previewPanel(initial: ChatDetailPanelContent, fail = false) {
  const { context, invalidate, reportError } = createViewRuntime(
    replacement("workspace", () => {}),
  );
  const entry = context.plugins.selectedReplacement("workspace")!;
  const dispose = vi.fn();
  const mount = vi.fn(
    (target: HTMLElement, view: ControlUiViewContext<{ name: string; bytes: Uint8Array }>) => {
      if (fail) {
        throw new Error("Broken preview");
      }
      target.textContent = view.props.name;
      return { dispose };
    },
  );
  const registration = { ...entry, value: { id: "model", extensions: ["model", "md"], mount } };
  Object.assign(context.plugins, {
    registrations: (kind: string) => (kind === "filePreviewRenderers" ? [registration] : []),
  });
  const [content, select] = createSignal(initial);
  const view = mountSolid(() => <ChatDetailPanel content={content()} />, {
    wrapper: createSolidApplicationContextProvider({
      ...createInitializationContext(),
      plugins: context.plugins,
    }).wrapper,
  });
  return { view, select, mount, dispose, invalidate, reportError };
}

function binary(
  download: (signal: AbortSignal) => Promise<SessionFileDownload | null>,
  sizeBytes = 1,
  name = "part.model",
): ChatDetailPanelContent {
  const file = { path: "parts/" + name, sizeBytes, download };
  return { kind: "markdown", content: "File unavailable", file, fileDownload: { ...file, name } };
}

it("previews saved UTF-8 text without a download and retires the view for built-in Markdown", async () => {
  const download = vi.fn();
  const file = {
    kind: "file" as const,
    path: "a/part.model",
    name: "part.model",
    content: "µ",
    sessionFileSource: { sessionKey: "main", path: "a/part.model" },
    download,
  };
  const { mount, dispose, select, invalidate, view } = previewPanel(file);
  await waitForSolid(() => expect(mount).toHaveBeenCalledTimes(1));
  const context = mount.mock.calls[0]![1];
  expect(context.props.name).toBe("part.model");
  expect(Object.prototype.toString.call(context.props.bytes)).toBe("[object Uint8Array]");
  expect(Array.from(context.props.bytes)).toEqual([194, 181]);
  expect(download).not.toHaveBeenCalled();
  invalidate();
  flush();
  expect(mount).toHaveBeenCalledTimes(1);
  select({ ...file, path: "README.md", name: "README.md", content: "# Built-in" });
  await waitForSolid(() => expect(dispose).toHaveBeenCalledTimes(1));
  expect(context.signal.aborted).toBe(true);
  expect(view.container.textContent).toContain("Built-in");
  expect(mount).toHaveBeenCalledTimes(1);
});

it("cancels a replaced grant, skips oversized and unrelated files, and caps streamed bytes", async () => {
  const pending = createDeferred<null>();
  const grant = vi.fn((_signal: AbortSignal) => pending.promise);
  const { select, view, mount } = previewPanel(binary(grant));
  await waitForSolid(() => expect(grant).toHaveBeenCalledTimes(1));
  const download = vi.fn(async () => ({
    url: "/api/artifacts/download/model/ticket",
    filename: "part.model",
  }));
  select(binary(download, 16 * 1024 * 1024 + 1));
  await waitForSolid(() => expect(grant.mock.calls[0]![0].aborted).toBe(true));
  pending.resolve(null);
  select(binary(download, 1, "other.unknown"));
  flush();
  expect(download).not.toHaveBeenCalled();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("oversized", { headers: { "Content-Length": "16777217" } })),
  );
  select(binary(download));
  await waitForSolid(() => expect(download).toHaveBeenCalledTimes(1));
  await waitForSolid(() =>
    expect(view.container.querySelector("openclaw-panel-empty-state")).not.toBeNull(),
  );
  expect(mount).not.toHaveBeenCalled();
});

it("keeps the download fallback when a renderer fails to mount", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array([255]))),
  );
  const { view, reportError } = previewPanel(
    binary(async () => ({ url: "/api/artifacts/download/model/ticket", filename: "part.model" })),
    true,
  );
  await waitForSolid(() =>
    expect(reportError).toHaveBeenCalledWith(
      "review",
      expect.objectContaining({ message: "Broken preview" }),
    ),
  );
  await waitForSolid(() =>
    expect(view.container.querySelector("openclaw-panel-empty-state")).not.toBeNull(),
  );
});

function createPluginPreviewContext(extensions: string[], fail = false) {
  const { context, reportError } = createViewRuntime(replacement("workspace", () => {}));
  const entry = context.plugins.selectedReplacement("workspace")!;
  const dispose = vi.fn();
  const mount = vi.fn(
    (target: HTMLElement, view: ControlUiViewContext<{ name: string; bytes: Uint8Array }>) => {
      if (fail) {
        throw new Error("Broken inline preview");
      }
      target.textContent = `rendered:${view.props.name}:${view.props.bytes.byteLength}`;
      return { dispose };
    },
  );
  const registration = { ...entry, value: { id: "cad", extensions, mount } };
  Object.assign(context.plugins, {
    registrations: (kind: string) => (kind === "filePreviewRenderers" ? [registration] : []),
  });
  return {
    mount,
    dispose,
    reportError,
    wrapper: createSolidApplicationContextProvider({
      ...createInitializationContext(),
      plugins: context.plugins,
    }).wrapper,
  };
}

it("renders interactive plugin previews inline for chat document attachments and falls back on mount failure", async () => {
  stubManualIntersectionObserver((_target, notify) => notify(true));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]))),
  );
  const onOpenSidebar = vi.fn();
  const okRuntime = createPluginPreviewContext(["glb", "kicad_pcb"]);
  const view = mountSolid(
    () => (
      <AssistantAttachments
        attachments={[
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: "sample-board.glb",
              mimeType: "model/gltf-binary",
              url: "/api/chat/media/outgoing/agent%3Amain%3Amain/att-1",
              artifactId: "artifact_managed_media_1",
              sizeBytes: 4,
            },
          },
        ]}
        options={{
          sessionKey: "agent:main:main",
          resolveArtifactDownload: async () => ({
            url: "/api/chat/media/outgoing/agent%3Amain%3Amain/att-1?mediaTicket=tok-1",
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          }),
        }}
        onOpenSidebar={onOpenSidebar}
      />
    ),
    { wrapper: okRuntime.wrapper },
  );
  await waitForSolid(() => expect(okRuntime.mount).toHaveBeenCalledTimes(1));
  expect(
    view.container.querySelector(".chat-assistant-attachment-card--plugin-preview"),
  ).not.toBeNull();
  expect(view.container.textContent).toContain("rendered:sample-board.glb:4");
  view.container
    .querySelector<HTMLButtonElement>(".chat-assistant-attachment-card__expand")
    ?.click();
  expect(onOpenSidebar).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "attachment",
      attachmentKind: "document",
      title: "sample-board.glb",
    }),
  );

  const brokenRuntime = createPluginPreviewContext(["glb"], true);
  const fallbackView = mountSolid(
    () => (
      <AssistantAttachments
        attachments={[
          {
            type: "attachment",
            attachment: {
              kind: "document",
              label: "broken.glb",
              mimeType: "model/gltf-binary",
              url: "/media/broken.glb",
              sizeBytes: 4,
            },
          },
        ]}
        options={{}}
        onOpenSidebar={vi.fn()}
      />
    ),
    { wrapper: brokenRuntime.wrapper },
  );
  await waitForSolid(() =>
    expect(
      fallbackView.container.querySelector(".chat-assistant-attachment-card--compact"),
    ).not.toBeNull(),
  );
  expect(
    fallbackView.container.querySelector(".chat-assistant-attachment-card--plugin-preview"),
  ).toBeNull();
});

it("renders interactive plugin previews for expanded sidebar document attachments and resolves CAD/KiCad icons", async () => {
  expect(getMediaFileExtension("sample-board.kicad_pcb")).toBe("kicad_pcb");
  expect(resolveAttachmentFileIcon("sample-board.glb", "model/gltf-binary").family).toBe("model");
  expect(
    resolveAttachmentFileIcon("sample-board.kicad_pcb", "application/x-kicad-pcb").family,
  ).toBe("circuit");

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array([9, 8, 7]))),
  );
  const runtime = createPluginPreviewContext(["kicad_pcb"]);
  const view = mountSolid(
    () => (
      <SidebarAttachment
        content={{
          kind: "attachment",
          attachmentKind: "document",
          title: "sample-board.kicad_pcb",
          src: "/api/artifacts/download/sample-board.kicad_pcb",
          mimeType: "application/x-kicad-pcb",
          sizeBytes: 3,
        }}
        runtime={{}}
        embedSandboxMode="scripts"
      />
    ),
    { wrapper: runtime.wrapper },
  );
  await waitForSolid(() => expect(runtime.mount).toHaveBeenCalledTimes(1));
  expect(view.container.querySelector(".sidebar-attachment-preview__plugin")).not.toBeNull();
  expect(view.container.textContent).toContain("rendered:sample-board.kicad_pcb:3");
});
