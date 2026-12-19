/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openEditor } from "../../../lib/editor-links.ts";
import { createApplicationGateway } from "../../../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import {
  clearNativeGatewayTestState,
  setNativeGatewayTestState,
} from "../../../test-helpers/native-gateways.ts";
import "./chat-detail-panel.tsx";
import "./chat-html-preview-element.tsx";
import { restorePropertyDescriptor } from "../../../test-helpers/property-descriptor.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { setFileDraft } from "./chat-file-drafts.ts";
import type { ChatHtmlPreviewElement } from "./chat-html-preview-element.tsx";
import { resolveAssistantAttachmentAvailability } from "./chat-message-attachment-availability.ts";
import type { ChatDetailPanelContent, SidebarContent } from "./chat-sidebar-content-types.ts";
import type { ChatDetailPanelProps } from "./chat-sidebar-view-types.ts";
import { createChatSidebarContainer } from "./chat-sidebar.test-support.ts";
import type { FileEditorViewHandle } from "./file-editor-view.ts";

// mock-isolation: These sidebar contracts exclude CodeMirror's browser layout and language loading.
vi.mock("./file-editor-view.ts", () => ({
  createFileEditorView: async ({ content }: { content: string }) => {
    let text = content;
    return {
      destroy() {},
      setContent(next: string) {
        text = next;
      },
      contentEquals: (next: string) => text === next,
      getContent: () => text,
      setEditable() {},
      setLineWrapping() {},
      setSyntaxHighlighting() {},
      setScrollFades() {},
      setDecorations() {},
      scrollToLine() {},
      onDocChanged() {},
      focus() {},
    } satisfies FileEditorViewHandle;
  },
}));

async function mountPanel(
  content: ChatDetailPanelContent,
  props: Partial<ChatDetailPanelProps> = {},
) {
  const panel = document.createElement("openclaw-chat-detail-panel");
  Object.assign(panel, props);
  panel.content = content;
  container.append(panel);
  await panel.updateComplete;
  return panel;
}

function activateLink(link: HTMLAnchorElement | null, action: "click" | "Enter") {
  const event =
    action === "click"
      ? new MouseEvent("click", { bubbles: true, button: 0, cancelable: true })
      : new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  link?.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
}

let container: HTMLElement;
beforeEach(() => {
  container = createChatSidebarContainer();
  document.body.append(container);
});
afterEach(async () => {
  container.remove();
  await vi.dynamicImportSettled();
  vi.unstubAllGlobals();
});

describe("openEditor", () => {
  it.each([
    [
      "Windows path",
      "vscode",
      "C:\\workspace\\src\\foo.ts",
      42,
      "vscode://file/C:/workspace/src/foo.ts:42",
    ],
    [
      "URL-significant characters",
      "windsurf",
      "/workspace/#notes?.md",
      undefined,
      "windsurf://file/workspace/%23notes%3F.md",
    ],
  ] as const)("opens the encoded custom URL for %s", (_name, editor, path, line, expected) => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    openEditor(editor, path, line);
    expect(open).toHaveBeenCalledWith(expected);
    open.mockRestore();
  });
});

describe("file sidebar editor locality", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
    clearNativeGatewayTestState();
  });

  it("removes editor controls when the native gateway switches to remote", async () => {
    setNativeGatewayTestState("local");
    const panel = await mountPanel(
      {
        kind: "file",
        path: "src/example.ts",
        name: "example.ts",
        root: "/workspace",
        content: "const answer = 42;",
      },
      { filePresentation: "mobile" },
    );
    expect(panel.querySelector('[aria-label="Open in editor"]')).not.toBeNull();
    expect(panel.querySelectorAll(".sidebar-file-view__editor-item")).toHaveLength(4);
    expect(panel.querySelector(".sidebar-file-view__editor")).not.toBeNull();

    setNativeGatewayTestState("remote");
    await panel.updateComplete;

    expect(panel.querySelector('[aria-label="Open in editor"]')).toBeNull();
    expect(panel.querySelector(".sidebar-file-view__editor")).toBeNull();
  });
});

describe("markdown sidebar", () => {
  it("keeps nested code literal when viewing raw markdown text", async () => {
    const source = ["Intro", "", "```ts", "const x = 1;", "```", "", "**literal after**"].join(
      "\n",
    );
    const panel = document.createElement("openclaw-chat-detail-panel");
    panel.filePresentation = "mobile";
    panel.content = { kind: "markdown", content: "Rendered summary", rawText: source };
    container.append(panel);
    const schedule = vi.spyOn(globalThis, "setTimeout");
    try {
      await panel.updateComplete;
      const rawButton = Array.from(panel.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === "View raw text",
      );
      expect(rawButton).toBeDefined();
      rawButton!.click();
      await panel.updateComplete;

      expect(panel.querySelector(".sidebar-title")?.textContent?.trim()).toBe("Source");
      expect(panel.querySelector(".sidebar-markdown-shell__eyebrow")?.textContent?.trim()).toBe(
        "Source",
      );
      expect(panel.querySelector(".sidebar-markdown-shell__hint")).toBeNull();
      expect(panel.querySelector(".sidebar-markdown-shell__toolbar button")).toBeNull();

      const reader = panel.querySelector(".sidebar-markdown-reader");
      const copyButton = reader?.querySelector<HTMLButtonElement>(".code-block-copy");
      expect(copyButton).toBeInstanceOf(HTMLButtonElement);
      const writeText = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      copyButton!.click();
      await vi.waitFor(() => expect(copyButton!.getAttribute("aria-label")).toBe("Copied"));
      expect(writeText).toHaveBeenCalledOnce();

      expect.soft(reader?.querySelectorAll("pre code")).toHaveLength(1);
      expect.soft(reader?.querySelector("pre code")?.textContent).toBe(`${source}\n`);
      expect.soft(reader?.querySelector("strong")).toBeNull();
      expect.soft(writeText).toHaveBeenCalledWith(source);

      panel.content = { kind: "markdown", content: "## Fresh preview" };
      await panel.updateComplete;
      expect(panel.querySelector(".sidebar-markdown-shell__eyebrow")?.textContent?.trim()).toBe(
        "Rendered Markdown",
      );
      expect(panel.querySelector(".sidebar-markdown-reader h2")?.textContent).toBe("Fresh preview");
      expect(
        panel.querySelector(".sidebar-markdown-shell__toolbar button")?.textContent?.trim(),
      ).toBe("View raw text");
    } finally {
      for (const [index, [, delay]] of schedule.mock.calls.entries()) {
        if (delay === 1_500) {
          globalThis.clearTimeout(schedule.mock.results[index]?.value);
        }
      }
      schedule.mockRestore();
      panel.remove();
    }
  });

  it.each([undefined, "agent:research:report"])(
    "opens workspace files from markdown previews owned by %s",
    async (sessionKey) => {
      const onOpenWorkspaceFile = vi.fn();
      const panel = await mountPanel(
        {
          kind: "markdown",
          content: "See `ui/src/pages/chat/chat-view.ts:362`",
          fileLinkSessionKey: sessionKey,
        },
        { filePresentation: "mobile", onOpenWorkspaceFile },
      );

      panel.querySelector<HTMLAnchorElement>("a.markdown-file-link")?.click();

      expect(onOpenWorkspaceFile).toHaveBeenCalledWith({
        path: "ui/src/pages/chat/chat-view.ts",
        line: 362,
        ...(sessionKey ? { sessionKey } : {}),
      });
    },
  );

  it("opens focused markdown preview file links with Enter", async () => {
    const onOpenWorkspaceFile = vi.fn();
    const panel = await mountPanel(
      { kind: "markdown", content: "See `ui/src/pages/chat/chat-view.ts:362`" },
      { filePresentation: "mobile", onOpenWorkspaceFile },
    );

    const link = panel.querySelector<HTMLAnchorElement>("a.markdown-file-link");
    link?.focus();
    expect(document.activeElement).toBe(link);
    activateLink(link, "Enter");
    expect(onOpenWorkspaceFile).toHaveBeenCalledOnce();
    expect(onOpenWorkspaceFile).toHaveBeenCalledWith({
      path: "ui/src/pages/chat/chat-view.ts",
      line: 362,
    });
  });

  it("handles markdown preview session links with click", async () => {
    const onOpenSessionLink = vi.fn();
    const sessionKey = "agent:roboclaw:dashboard:2b3c4d5e-2222-4333-8444-555566667777";
    const panel = await mountPanel(
      { kind: "markdown", content: `Open \`${sessionKey}\`` },
      { filePresentation: "mobile", onOpenSessionLink },
    );

    const link = panel.querySelector<HTMLAnchorElement>("a.markdown-session-link");
    link?.setAttribute("href", "/chat/roboclaw/2b3c4d5e");
    activateLink(link, "click");

    expect(onOpenSessionLink).toHaveBeenCalledWith({ sessionKey, agentId: "roboclaw" });
  });

  it.each(["click", "Enter"] as const)(
    "SPA-routes markdown preview session hrefs with %s",
    async (action) => {
      const onOpenSessionLink = vi.fn();
      const literalUuid = "12345678-90ab-cdef-1234-567890abcdef";
      const href = `${window.location.origin}/control/dashboard/main/~key/${literalUuid}`;
      const panel = await mountPanel(
        { kind: "markdown", content: `[Open session](${href})` },
        { filePresentation: "mobile", onOpenSessionLink, basePath: "/control" },
      );

      const link = panel.querySelector<HTMLAnchorElement>(`a[href^="${window.location.origin}"]`);
      activateLink(link, action);
      expect(onOpenSessionLink).toHaveBeenCalledWith({
        namespace: "dashboard",
        pathname: `/control/dashboard/main/~key/${literalUuid}`,
      });
    },
  );

  it("activates Markdown images only when a chat owner opts in", async () => {
    const onOpenImage = vi.fn();
    const content = {
      kind: "markdown",
      content: "![Preview](data:image/png;base64,cG5n)",
    } satisfies SidebarContent;
    const panel = await mountPanel(content, { filePresentation: "mobile", onOpenImage });

    panel.querySelector<HTMLButtonElement>(".markdown-inline-image-button")?.click();
    expect(onOpenImage).toHaveBeenCalledWith({
      src: "data:image/png;base64,cG5n",
      title: "Preview",
    });
    panel.remove();

    const fallbackPanel = await mountPanel(content);
    expect(fallbackPanel.querySelector(".markdown-inline-image-button")).toBeNull();
  });

  it("opens image artifacts through the shared lightbox callback", async () => {
    const onOpenImage = vi.fn();
    const content = {
      kind: "image",
      title: "Artifact preview",
      src: "data:image/png;base64,cG5n",
    } satisfies SidebarContent;
    const panel = await mountPanel(content, { filePresentation: "mobile", onOpenImage });

    panel.querySelector<HTMLButtonElement>(".chat-tool-card__preview-image-button")?.click();

    expect(onOpenImage).toHaveBeenCalledWith({
      src: "data:image/png;base64,cG5n",
      title: "Artifact preview",
    });
    panel.remove();

    const fallbackPanel = await mountPanel(content);
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    fallbackPanel
      .querySelector<HTMLButtonElement>(".chat-tool-card__preview-image-button")
      ?.click();
    expect(openSpy).toHaveBeenCalledWith(
      "data:image/png;base64,cG5n",
      "_blank",
      "noopener,noreferrer",
    );
    openSpy.mockRestore();
    fallbackPanel.remove();
  });

  it("preserves authenticated transcoded video playback in Files", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const panel = await mountPanel(
      {
        kind: "attachment",
        title: "clip.mov",
        src: "/api/chat/media/outgoing/session/artifact/full?mediaTicket=ticket",
        sourceIdentity: "artifact:clip",
        mimeType: "video/quicktime",
        playback: "transcode",
        authToken: "session-token",
        width: 9,
        height: 16,
      },
      { filePresentation: "mobile" },
    );

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url instanceof Request ? url.url : url?.toString()).toContain("playback=1");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer session-token");
    const player = panel.querySelector("openclaw-chat-video-player");
    expect(player?.mediaWidth).toBe(9);
    expect(player?.mediaHeight).toBe(16);
    expect(panel.querySelector(":scope > video")).toBeNull();
  });

  it.each(["mobile", "desktop"] as const)(
    "plays normalized base64 audio from Files on %s",
    async (presentation) => {
      const panel = await mountPanel(
        {
          kind: "attachment",
          attachmentKind: "audio",
          title: "inline.wav",
          src: "data:audio/wav;base64,UklGRg==",
          mimeType: "audio/wav",
          ...(presentation === "desktop"
            ? { file: { path: "", artifactId: "inline-audio", download: async () => null } }
            : {}),
        },
        { filePresentation: presentation },
      );

      const player = panel.querySelector("openclaw-chat-audio-player");
      expect(player?.src).toBe("data:audio/wav;base64,UklGRg==");
    },
  );

  it.each([
    ["bundle.zip", "https://files.example/bundle.zip", "application/zip"],
    ["external.html", "https://files.example/external.html", "text/html"],
    ["external.pdf", "https://files.example/external.pdf", "application/pdf"],
    ["external.stl", "https://files.example/external.stl", "model/stl"],
    ["archive.stl", "/archive.stl", "application/zip"],
  ] as const)(
    "renders document %s as a Files card without previewing it",
    async (title, src, mimeType) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
      const panel = await mountPanel(
        {
          kind: "attachment",
          attachmentKind: "document",
          title,
          src,
          mimeType,
        },
        { filePresentation: "mobile" },
      );

      expect(panel.querySelector("iframe, table, audio, video")).toBeNull();
      expect(panel.querySelector(".chat-assistant-attachment-card--compact")).not.toBeNull();
      const download = panel.querySelector<HTMLAnchorElement>(
        ".chat-assistant-attachment-card__download",
      );
      expect(download?.getAttribute("href")).toBe(src);
      expect(download?.target).toBe("_blank");
      expect(download?.rel).toBe("noreferrer");
      expect(download?.textContent).toContain("Download");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("does not force binary STL into the literal reader", async () => {
    const fetch = vi.fn(async () => new Response("not text"));
    vi.stubGlobal("fetch", fetch);
    const panel = await mountPanel({
      kind: "attachment",
      attachmentKind: "document",
      title: "part.stl",
      src: "/part.stl",
      mimeType: "model/stl",
      plainText: true,
    });
    expect(panel.querySelector("pre, canvas")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a literal Source and Download when a text STL cannot render", async () => {
    const text = "solid part\n<em>invalid</em>\nendsolid part";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(text)),
    );
    const panel = await mountPanel({
      kind: "attachment",
      attachmentKind: "document",
      title: "part.stl",
      src: "/part.stl",
      mimeType: "text/plain; charset=utf-8",
    });
    await vi.waitFor(() => expect(panel.textContent).toContain("Preview unavailable"));
    const button = (label: string) =>
      Array.from(panel.querySelectorAll("button")).find(
        (node) => node.textContent?.trim() === label,
      );
    expectDefined(button("Source"), "STL source action").click();
    await vi.waitFor(() => expect(panel.querySelector("pre")?.textContent).toBe(text));
    expect(panel.querySelector("pre em")).toBeNull();
    expect(panel.querySelector("a[download]")?.getAttribute("href")).toBe("/part.stl");
    expectDefined(button("Preview"), "STL preview action").click();
    await vi.waitFor(() => expect(panel.textContent).toContain("Preview unavailable"));
  });

  it.each(["model/stl", "application/octet-stream", "application/sla", ""])(
    "does not offer literal text for STL with MIME %s",
    async (mimeType) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("not a model")),
      );
      const panel = await mountPanel({
        kind: "attachment",
        attachmentKind: "document",
        title: "part.stl",
        src: "/part.stl",
        mimeType,
      });
      await vi.waitFor(() => expect(panel.textContent).toContain("Preview unavailable"));
      expect(panel.textContent).not.toContain("Source");
      expect(panel.querySelector("pre")).toBeNull();
    },
  );

  it("aborts an in-flight STL grant when the file panel closes", async () => {
    const grant = Promise.withResolvers<{ url: string; filename: string }>();
    const download = vi.fn((_signal: AbortSignal) => grant.promise);
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    const panel = await mountPanel({
      kind: "attachment",
      attachmentKind: "document",
      title: "gear.stl",
      file: { path: "gear.stl", download },
    });
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    panel.remove();
    await vi.waitFor(() => expect(download.mock.calls[0]?.[0].aborted).toBe(true));
    grant.resolve({ url: "/gear.stl", filename: "gear.stl" });
    await grant.promise;
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("declines oversized STL metadata before any read and keeps Download", async () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetcher);
    const panel = await mountPanel({
      kind: "attachment",
      attachmentKind: "document",
      title: "gear.stl",
      src: "/gear.stl",
      sizeBytes: 8 * 1024 * 1024 + 1,
    });
    await vi.waitFor(() => expect(panel.textContent).toContain("Preview unavailable"));
    expect(panel.querySelector("a[download]")?.getAttribute("href")).toBe("/gear.stl");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("shows a failed attachment download and lets the user retry", async () => {
    let failDownload!: (reason: Error) => void;
    const download = vi.fn(
      () =>
        new Promise<Blob>((_resolve, reject) => {
          failDownload = reject;
        }),
    );
    const panel = await mountPanel({
      kind: "attachment",
      attachmentKind: "document",
      title: "report.zip",
      download,
    });
    const button = expectDefined(
      panel.querySelector<HTMLButtonElement>(".chat-assistant-attachment-card__download"),
      "Attachment download button",
    );

    button.click();
    await vi.waitFor(() => expect(button.disabled).toBe(true));
    failDownload(new Error("Download interrupted"));
    await vi.waitFor(() => {
      expect(button.disabled).toBe(false);
      expect(panel.querySelector('[role="alert"]')?.textContent).toBe("Download interrupted");
    });
    button.click();
    await vi.waitFor(() => {
      expect(button.disabled).toBe(true);
      expect(panel.querySelector('[role="alert"]')).toBeNull();
    });
    expect(download).toHaveBeenCalledTimes(2);
  });

  it.each(["selection", "disconnection"])(
    "retires an attachment download on %s before late bytes arrive",
    async (change) => {
      let finishDownload!: (blob: Blob) => void;
      let signal!: AbortSignal;
      const panel = document.createElement("openclaw-chat-detail-panel");
      panel.content = {
        kind: "attachment",
        attachmentKind: "document",
        title: "report.zip",
        download: (requestSignal: AbortSignal) => {
          signal = requestSignal;
          return new Promise<Blob>((resolve) => {
            finishDownload = resolve;
          });
        },
      };
      const createObjectURL = vi.fn();
      vi.stubGlobal(
        "URL",
        class extends URL {
          static override createObjectURL = createObjectURL;
        },
      );
      container.append(panel);
      await panel.updateComplete;
      panel.querySelector<HTMLButtonElement>(".chat-assistant-attachment-card__download")!.click();
      if (change === "selection") {
        panel.content = { kind: "markdown", content: "Next" };
        await panel.updateComplete;
      } else {
        panel.remove();
        await Promise.resolve();
      }
      expect(signal.aborted).toBe(true);
      finishDownload(new Blob(["late content"]));
      await Promise.resolve();
      expect(createObjectURL).not.toHaveBeenCalled();
    },
  );

  it("retains pending previews through notifications and retires replaced scopes", async () => {
    const requests: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_input, init?: RequestInit) => {
        const signal = init!.signal!;
        requests.push(signal);
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }),
    );
    let sourceChanged!: () => void;
    let resolutions = 0;
    const contentFor = (source: string): ChatDetailPanelContent => ({
      kind: "attachment",
      attachmentKind: "image",
      title: "Pending preview",
      sourceIdentity: source,
      resolveSource: (onSourceChange, runtime) => {
        sourceChanged = onSourceChange;
        resolutions += 1;
        const availability = resolveAssistantAttachmentAvailability(source, {
          ...runtime,
          onMediaChange: onSourceChange,
        });
        return availability.status === "available"
          ? { status: "ready", src: source }
          : { status: "pending" };
      },
    });
    const panel = document.createElement("openclaw-chat-detail-panel");
    panel.filePresentation = "mobile";
    panel.content = contentFor(`/tmp/sidebar-first-${crypto.randomUUID()}.png`);
    container.append(panel);
    await waitForSolid(() => expect(requests).toHaveLength(1));
    const beforeNotification = resolutions;
    sourceChanged();
    await waitForSolid(() => expect(resolutions).toBeGreaterThan(beforeNotification));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.aborted).toBe(false);
    panel.content = contentFor(`/tmp/sidebar-next-${crypto.randomUUID()}.png`);
    await waitForSolid(() => expect(requests).toHaveLength(2));
    expect(requests[0]!.aborted).toBe(true);
    expect(requests[1]!.aborted).toBe(false);
    Object.assign(panel, { attachmentRuntime: { connectionEpoch: 1 } });
    await waitForSolid(() => expect(requests).toHaveLength(3));
    expect(requests[1]!.aborted).toBe(true);
    expect(requests[2]!.aborted).toBe(false);
    panel.remove();
    await waitForSolid(() => expect(requests[2]!.aborted).toBe(true));
  });

  it.each(["error"] as const)(
    "keeps the image placeholder through metadata until the image emits %s",
    async (outcome) => {
      let pending = true;
      let src = "/diagram.png";
      let sourceChanged: () => void;
      const content = {
        kind: "attachment",
        attachmentKind: "image",
        title: "diagram.png",
        mimeType: "image/png",
        width: 600,
        height: 400,
        resolveSource: (onSourceChange) => {
          sourceChanged = onSourceChange;
          return pending ? { status: "pending" } : { status: "ready", src };
        },
      } satisfies SidebarContent;
      const panel = Object.assign(document.createElement("openclaw-chat-detail-panel"), {
        content,
      });
      container.append(panel);
      await vi.waitFor(() => expect(panel.querySelector('[role="status"]')).not.toBeNull());
      const presentation = panel.querySelector('[role="status"]');
      const header = panel.querySelector(".chat-assistant-attachment-card__header");
      pending = false;
      sourceChanged!();
      const image = await vi.waitFor(() =>
        expectDefined(panel.querySelector(".sidebar-attachment-preview__image"), "Preview image"),
      );
      expect(panel.querySelector('[role="status"]')).toBe(presentation);
      expect(panel.querySelector(".chat-assistant-attachment-card__header")).toBe(header);
      image.dispatchEvent(new Event(outcome));
      expect(image.getAttribute("data-preview")).toBe("error");
      src = "/next.png";
      sourceChanged!();
      const next = await vi.waitFor(() => {
        const current = expectDefined(
          panel.querySelector(".sidebar-attachment-preview__image"),
          "Next preview image",
        );
        expect(current).not.toBe(image);
        return current;
      });
      image.dispatchEvent(new Event("load"));
      expect(next.hasAttribute("data-preview")).toBe(false);
      panel.remove();
      next.dispatchEvent(new Event("load"));
      container.append(panel);
      expect(next.getAttribute("data-preview")).toBe("ready");
      panel.remove();
    },
  );

  it.each([
    { title: "vector.svg", mimeType: "image/svg+xml", src: "https://cdn.example/vector.svg" },
    { title: "diagram", mimeType: undefined, src: "https://cdn.example/vector.svg" },
    {
      title: "vector.svg",
      mimeType: "application/octet-stream",
      src: "https://cdn.example/download/opaque",
    },
  ])(
    "keeps external SVG attachments as Files cards with title $title and MIME $mimeType",
    async ({ title, mimeType, src }) => {
      const panel = await mountPanel(
        {
          kind: "attachment",
          attachmentKind: "image",
          title,
          src,
          mimeType,
        },
        { filePresentation: "mobile" },
      );

      expect(panel.querySelector(".sidebar-attachment-preview__image")).toBeNull();
      expect(
        panel
          .querySelector<HTMLAnchorElement>(".chat-assistant-attachment-card__download")
          ?.getAttribute("href"),
      ).toBe(src);
    },
  );

  it("keeps a canvas scripts ceiling under a trusted global sandbox", async () => {
    const gateway = createApplicationGateway();
    gateway.publish({
      ...gateway.gateway.snapshot,
      client: createTestGatewayClient(vi.fn()),
      phase: "connected",
      hello: {
        type: "hello-ok",
        protocol: 1,
        auth: {
          role: "operator",
          scopes: ["operator.read"],
          recoveryScope: "test-recovery-scope",
        },
      },
    });
    const canvasContainer = createChatSidebarContainer(gateway.gateway);
    container.append(canvasContainer);
    const panel = document.createElement("openclaw-chat-detail-panel");
    panel.filePresentation = "mobile";
    panel.embedSandboxMode = "trusted";
    panel.canvasPluginSurfaceUrl = "https://canvas.example";
    const content = {
      kind: "canvas",
      docId: "preview-1",
      title: "Preview",
      entryUrl: "https://canvas.example/previews/preview-1",
      sandbox: "scripts",
    } satisfies SidebarContent;
    panel.content = content;
    canvasContainer.append(panel);
    await panel.updateComplete;

    const frame = panel.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame?.getAttribute("sandbox")).not.toContain("allow-same-origin");

    panel.content = { ...content, title: "Renamed preview" };
    await panel.updateComplete;
    expect(panel.querySelector("iframe")).toBe(frame);
    expect(frame?.title).toBe("Renamed preview");

    panel.content = { ...content, sandbox: "strict" };
    await panel.updateComplete;
    expect(panel.querySelector("iframe")).not.toBe(frame);
    expect(panel.querySelector("iframe")?.getAttribute("sandbox")).toBe("");
  });
});

describe("file sidebar clipboard feedback", () => {
  const copyFailure = "Couldn’t copy. Try again.";
  const originalExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");

  function mountFilePanel() {
    return mountPanel({
      kind: "file",
      path: "src/example.ts",
      name: "example.ts",
      content: "const answer = 42;",
    });
  }

  function findCopyButton(panel: HTMLElement, label: string): HTMLButtonElement {
    const button = Array.from(panel.querySelectorAll<HTMLButtonElement>("button")).find(
      (candidate) => candidate.getAttribute("aria-label") === label,
    );
    if (!button) {
      throw new Error(`Missing sidebar button: ${label}`);
    }
    return button;
  }

  async function openPathCopyAction(panel: HTMLElement): Promise<HTMLButtonElement> {
    const trigger = findCopyButton(panel, "File actions");
    trigger.click();
    await waitForSolid(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
    const menu = expectDefined(
      document.getElementById(trigger.getAttribute("aria-controls")!),
      "File actions menu",
    );
    return expectDefined(
      menu.querySelector<HTMLButtonElement>('[role="menuitem"][data-value="path"]'),
      "Copy path action",
    );
  }

  async function copyPathFromMenu(panel: HTMLElement): Promise<HTMLButtonElement> {
    const action = await openPathCopyAction(panel);
    action.click();
    const trigger = findCopyButton(panel, "File actions");
    await waitForSolid(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
    return action;
  }

  function denyClipboard() {
    const writeText = vi.fn().mockRejectedValue(new DOMException("Clipboard access denied"));
    const execCommand = vi.fn(() => false);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    return { execCommand, writeText };
  }

  function captureFeedbackTimers() {
    const schedule = vi.spyOn(globalThis, "setTimeout");
    return {
      schedule,
      run(delay: number, index = 0) {
        const timerIndex = schedule.mock.calls
          .map(([, timeout], callIndex) => (timeout === delay ? callIndex : -1))
          .filter((callIndex) => callIndex >= 0)[index];
        if (timerIndex === undefined) {
          throw new Error(`Missing sidebar clipboard reset timer after ${delay}ms`);
        }
        const reset = schedule.mock.calls[timerIndex]?.[0];
        if (typeof reset !== "function") {
          throw new Error(`Expected sidebar clipboard reset timer after ${delay}ms`);
        }
        globalThis.clearTimeout(schedule.mock.results[timerIndex]?.value);
        reset();
      },
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    restorePropertyDescriptor(document, "execCommand", originalExecCommand);
    document.body.replaceChildren();
  });

  it("ignores an older successful path copy after a failed retry", async () => {
    const { writeText } = denyClipboard();
    let finishFirstCopy = () => {};
    writeText.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishFirstCopy = resolve;
      }),
    );
    const panel = await mountFilePanel();
    await copyPathFromMenu(panel);
    await copyPathFromMenu(panel);
    await vi.waitFor(() =>
      expect(panel.querySelector('[role="alert"]')?.textContent).toContain(copyFailure),
    );
    const currentAction = await openPathCopyAction(panel);
    expect(currentAction.getAttribute("aria-label")).toBe(copyFailure);
    finishFirstCopy();
    await Promise.resolve();
    await Promise.resolve();
    await panel.updateComplete;

    expect(writeText).toHaveBeenCalledTimes(2);
    expect(currentAction.getAttribute("aria-label")).toBe(copyFailure);
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain(copyFailure);
  });

  it("keeps path and contents feedback reset timers independent", async () => {
    denyClipboard();
    const panel = await mountFilePanel();
    const contentsButton = findCopyButton(panel, "Copy file contents");
    const timers = captureFeedbackTimers();

    await copyPathFromMenu(panel);
    contentsButton.click();
    await vi.waitFor(() => {
      expect(panel.querySelector('[role="alert"]')?.textContent).toContain(copyFailure);
      expect(contentsButton.getAttribute("aria-label")).toBe(copyFailure);
    });

    const pathButton = await openPathCopyAction(panel);
    expect(pathButton.getAttribute("aria-label")).toBe(copyFailure);
    timers.run(2_000, 1);
    await panel.updateComplete;
    expect(pathButton.getAttribute("aria-label")).toBe(copyFailure);
    expect(contentsButton.getAttribute("aria-label")).toBe("Copy file contents");
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain(copyFailure);

    timers.run(2_000);
    await panel.updateComplete;
    expect(pathButton.getAttribute("aria-label")).toBe("Copy path");
    expect(contentsButton.getAttribute("aria-label")).toBe("Copy file contents");
    expect(panel.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(["file selection", "disconnection"])(
    "ignores a delayed successful copy after %s changes its owner",
    async (change) => {
      let finishCopy = () => {};
      const writeText = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishCopy = resolve;
          }),
      );
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      const panel = await mountFilePanel();
      const button = findCopyButton(panel, "Copy file contents");
      const timers = captureFeedbackTimers();

      button.click();
      if (change === "file selection") {
        panel.content = {
          kind: "file",
          path: "src/next.ts",
          name: "next.ts",
          content: "const next = true;",
        };
        await panel.updateComplete;
      } else {
        panel.remove();
      }
      finishCopy();
      await Promise.resolve();
      await Promise.resolve();
      await panel.updateComplete;

      expect(timers.schedule.mock.calls.some(([, delay]) => delay === 1_500)).toBe(false);
      expect(button.getAttribute("aria-label")).toBe("Copy file contents");
      expect(panel.querySelector('[role="alert"]')).toBeNull();
    },
  );

  it("restores idle contents feedback when the same sidebar reconnects", async () => {
    const label = "Copy file contents";
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    const panel = await mountFilePanel();
    const button = findCopyButton(panel, label);

    button.click();
    await vi.waitFor(() => expect(button.getAttribute("aria-label")).toBe("Copied"));

    panel.remove();
    await Promise.resolve();
    container.append(panel);
    await panel.updateComplete;

    expect(findCopyButton(panel, label).classList.contains("copied")).toBe(false);
    expect(panel.querySelector('[role="alert"]')).toBeNull();
  });

  it("ignores an older contents copy after sidebar reconnection", async () => {
    const label = "Copy file contents";
    let finishCopy = () => {};
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCopy = resolve;
        }),
    );
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const panel = await mountFilePanel();
    const button = findCopyButton(panel, label);
    const timers = captureFeedbackTimers();

    button.click();
    panel.remove();
    await Promise.resolve();
    container.append(panel);
    await panel.updateComplete;
    finishCopy();
    await Promise.resolve();
    await Promise.resolve();
    await panel.updateComplete;

    expect(findCopyButton(panel, label).getAttribute("aria-label")).toBe(label);
    expect(timers.schedule.mock.calls.some(([, delay]) => delay === 1_500)).toBe(false);
    expect(panel.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("file sidebar SVG preview", () => {
  it.each([
    { name: "diagram.svg", mimeType: "image/svg+xml" },
    { name: "diagram.SVG", mimeType: "text/plain" },
    { name: "diagram.svg", mimeType: undefined },
  ])(
    "renders desktop $name ($mimeType) without a lightbox callback",
    async ({ name, mimeType }) => {
      const panel = document.createElement("openclaw-chat-detail-panel");
      const source = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';
      panel.content = {
        kind: "file",
        path: name,
        name,
        mimeType,
        content: source,
      };
      container.append(panel);
      await waitForSolid(() => {
        const preview = expectDefined(
          panel.querySelector<HTMLElement>(".sidebar-svg-file__view"),
          "SVG preview",
        );
        expect(preview.hidden).toBe(false);
        const image = expectDefined(preview.querySelector("img"), "SVG image");
        expect(image.getAttribute("src")).toBe(
          `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`,
        );
        expect(image.alt).toBe(name);
        expect(image.closest("button")).toBeNull();
      });
    },
  );
});

describe("file sidebar HTML preview ownership", () => {
  it("restores preview mode on file replacement and source mode on line navigation", async () => {
    const panel = document.createElement("openclaw-chat-detail-panel");
    const first = {
      kind: "file" as const,
      path: "first.html",
      name: "first.html",
      content: "<h1>First</h1>",
    };
    panel.content = first;
    container.append(panel);
    const preview = () =>
      expectDefined(
        panel.querySelector<ChatHtmlPreviewElement>("openclaw-chat-html-preview"),
        "HTML preview",
      );
    const previewContainer = () =>
      expectDefined(panel.querySelector<HTMLElement>(".chat-html-preview"), "Preview container");
    const toggle = () =>
      expectDefined(
        panel.querySelector<HTMLButtonElement>(
          'button[aria-label="Source"]:not([role="menuitem"]), button[aria-label="Preview"]:not([role="menuitem"])',
        ),
        "Preview toggle",
      );
    await waitForSolid(() => expect(preview().html).toBe(first.content));
    expect(previewContainer().hidden).toBe(false);
    toggle().click();
    await waitForSolid(() => expect(previewContainer().hidden).toBe(true));
    const search = expectDefined(
      panel.querySelector<HTMLButtonElement>('button[aria-label="File actions"]'),
      "File actions",
    );
    search.click();
    await waitForSolid(() => expect(search.getAttribute("aria-expanded")).toBe("true"));
    const searchMenu = expectDefined(
      document.getElementById(search.getAttribute("aria-controls")!),
      "File actions menu",
    );
    expectDefined(
      searchMenu.querySelector<HTMLButtonElement>(
        'button[role="menuitem"][aria-label="Search in file"]',
      ),
      "Search in file",
    ).click();
    await waitForSolid(() =>
      expect(document.activeElement).toBe(panel.querySelector('input[type="search"]')),
    );
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    await waitForSolid(() => expect(document.activeElement).toBe(search));
    toggle().click();
    await waitForSolid(() => expect(previewContainer().hidden).toBe(false));
    panel.content = { ...first, path: "next.html", name: "next.html", content: "<h1>Next</h1>" };
    await waitForSolid(() => expect(preview().html).toBe("<h1>Next</h1>"));
    panel.fileNavigation = { line: 1 };
    await waitForSolid(() => expect(previewContainer().hidden).toBe(true));
    toggle().click();
    await waitForSolid(() => expect(previewContainer().hidden).toBe(false));
    expect(preview().html).toBe("<h1>Next</h1>");
  });

  it("previews a retained edit and restores its source when opened at a line", async () => {
    const content = {
      kind: "file" as const,
      path: "draft.html",
      name: "draft.html",
      content: "<h1>Saved</h1>",
      draftKey: "html-preview-draft",
      edit: { hash: "saved", save: vi.fn(), fetchLatest: vi.fn() },
    };
    setFileDraft(content, { content: "<h1>Draft</h1>", expectedHash: "saved" });
    try {
      const panel = document.createElement("openclaw-chat-detail-panel");
      panel.content = content;
      container.append(panel);
      await waitForSolid(() =>
        expect(
          panel.querySelector<ChatHtmlPreviewElement>("openclaw-chat-html-preview")?.html,
        ).toBe("<h1>Draft</h1>"),
      );
      panel.content = { ...content, line: 1 };
      await waitForSolid(() =>
        expect(panel.querySelector<HTMLElement>(".chat-html-preview")?.hidden).toBe(true),
      );
      expect(panel.querySelector(".file-view")?.hasAttribute("hidden")).toBe(false);
    } finally {
      setFileDraft(content, null);
    }
  });
});
