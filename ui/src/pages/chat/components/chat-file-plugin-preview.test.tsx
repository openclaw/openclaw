import { createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import type { ControlUiViewContext } from "../../../../../src/plugin-sdk/control-ui.js";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import type { SessionFileDownload } from "../../../api/session-file-download.ts";
import { createViewRuntime, replacement } from "../../../plugins/control-ui-view.test-support.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createInitializationContext } from "../chat-application-context.test-support.ts";
import { ChatDetailPanel } from "./chat-detail-panel.tsx";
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
