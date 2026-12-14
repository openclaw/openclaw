import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, onSettled, Show } from "solid-js";
import type { ImageLightboxItem } from "../../../components/image-lightbox.types.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { Menu } from "../../../components/solid/menu.tsx";
import { PanelEmptyState } from "../../../components/solid/panel-empty-state.tsx";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMediaEnglish } from "../../../i18n/locales/en-chat-media.ts";
import { readBlobAsDataUrl } from "../../../lib/blob-data-url.ts";
import type { EmbedSandboxMode } from "../../../lib/chat/canvas-embed-policy.ts";
import { copyToClipboard } from "../../../lib/clipboard.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";
import { sharedPluginsProjection } from "../../../lib/reactive/shared-application-projections.ts";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import { isAbsolutePath } from "../../new-session/path.ts";
import { FileDownloadButton } from "./chat-file-download-button.tsx";
import { selectRegisteredFileRenderer } from "./chat-file-preview-provider.ts";
import type { FileViewControls } from "./chat-file-reader-controls.ts";
import { FileSessionMenu } from "./chat-file-session-menu.tsx";
import { copyImageToClipboard, convertImageBlobToPng } from "./chat-image-actions.tsx";
import { PluginFileRenderer } from "./chat-plugin-file-renderer.tsx";
import type {
  AttachmentSidebarRuntime,
  FilePreviewSource,
  FileSidebarContent,
  SidebarContent,
} from "./chat-sidebar-content-types.ts";
import { DesktopFileNavigation, SidebarFile, FileAction } from "./chat-sidebar-file-view.tsx";

registerEnglishCatalog(registerChatComposerEnglish);

registerEnglishCatalog(registerChatMediaEnglish);

/** The workspace owns identity and original downloads; this view operates on displayed pixels. */
export function SidebarImage(props: {
  content: Extract<SidebarContent, { kind: "image" }>;
  controls: FileViewControls;
  onEdit?: () => void;
  onViewSource?: () => void;
  onOpenImage?: (item: ImageLightboxItem) => void;
}) {
  const id = createUniqueId();
  const [feedback, setFeedback] = createSignal<"copied" | "failed" | null>(null);
  const [imageError, setImageError] = createSignal(false);
  const feedbackTimer = createTimeout(() => setFeedback(null));
  let disposed = false;
  onSettled(() => () => {
    disposed = true;
  });
  // Pinning a preview can re-derive its presentation object without changing
  // the file or pixels. Async feedback follows that identity, not the wrapper.
  const isCurrentImage = (content: typeof props.content) =>
    !disposed &&
    props.content.src === content.src &&
    props.content.file?.path === content.file?.path &&
    props.content.file?.artifactId === content.file?.artifactId;
  const relativePath = () => {
    const file = props.content.file;
    return file?.root && file.path && !isAbsolutePath(file.path) ? file.path : undefined;
  };
  const copy = async (kind: "image" | "path" | "relative") => {
    const content = props.content;
    const current = () => isCurrentImage(content);
    props.controls.onSelectContent?.();
    let copied = false;
    try {
      if (kind === "image") {
        await copyImageToClipboard(async () => {
          const response = await fetch(content.src);
          const blob = await response.blob();
          if (disposed) {
            throw new Error("Image view closed");
          }
          return blob;
        });
        copied = true;
      } else {
        const path =
          kind === "relative" ? relativePath() : (content.file?.absolutePath ?? content.file?.path);
        if (path) {
          copied = await copyToClipboard(path, current);
        }
      }
    } catch {
      copied = false;
    }
    if (!current()) {
      return;
    }
    setFeedback(copied ? "copied" : "failed");
    feedbackTimer.schedule(copied ? 1500 : 2400);
  };
  const expand = async () => {
    if (!props.onOpenImage) {
      return;
    }
    const content = props.content;
    props.controls.onSelectContent?.();
    setImageError(false);
    try {
      // SVG URLs remain blocked by the native lightbox. Rasterize the displayed
      // image instead of weakening that policy or opening active SVG documents.
      const src =
        content.mimeType === "image/svg+xml"
          ? await readBlobAsDataUrl(
              await convertImageBlobToPng(await (await fetch(content.src)).blob()),
              "Image could not be decoded",
            )
          : content.src;
      if (isCurrentImage(content) && props.controls.active !== false) {
        props.onOpenImage?.({ src, title: content.title });
      }
    } catch {
      if (isCurrentImage(content)) {
        setImageError(true);
      }
    }
  };
  const Image = () => (
    <img
      src={props.content.src}
      alt={props.content.title}
      onLoad={() => setImageError(false)}
      onError={() => setImageError(true)}
    />
  );
  const copyLabel = () =>
    t(
      feedback() === "copied"
        ? "common.copied"
        : feedback() === "failed"
          ? "chat.imageLightbox.copyFailed"
          : "chat.imageLightbox.copy",
    );
  return (
    <section
      class="sidebar-file-view sidebar-file-view--desktop sidebar-image-view"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "c") {
          event.preventDefault();
          event.stopPropagation();
          void copy("image");
        }
      }}
    >
      <div class="sidebar-file-view__path-bar session-panel-rail" data-presentation="desktop">
        <div class="sidebar-file-view__path-field">
          <DesktopFileNavigation
            name={props.content.title}
            path={props.content.file?.path ?? ""}
            workspace={props.controls.workspace}
          />
        </div>
        <div class="sidebar-file-view__actions session-panel-rail__actions">
          <div class="session-panel-rail__group">
            <FileAction
              label={copyLabel()}
              icon={feedback() === "copied" ? "check" : "copy"}
              onClick={() => void copy("image")}
            />
            <Show when={props.content.file?.path}>
              <span class="session-panel-rail__separator" aria-hidden="true" />
              <Menu
                id={`image-copy-${id}`}
                label={t("chat.imageLightbox.actions")}
                panelClass="sidebar-file-view__menu"
                trigger={<Icon name="chevronDown" />}
                triggerClass="session-panel-rail__button sidebar-file-view__action"
                items={[
                  { id: "image", label: t("chat.imageLightbox.copy"), icon: <Icon name="image" /> },
                  {
                    id: "path",
                    label: t("chat.detailPanel.copyPath"),
                    icon: <Icon name="fileText" />,
                  },
                  ...(relativePath()
                    ? [
                        {
                          id: "relative",
                          label: t("chat.detailPanel.copyRelativePath"),
                          icon: <Icon name="folder" />,
                        },
                      ]
                    : []),
                ]}
                onSelect={(item) => {
                  if (item.id === "image" || item.id === "path" || item.id === "relative") {
                    void copy(item.id);
                  }
                }}
              />
            </Show>
          </div>
          <Show when={props.content.file}>
            {(file) => (
              <div class="session-panel-rail__group">
                <Show when={props.onEdit}>
                  {(edit) => (
                    <FileAction
                      label={t("chat.detailPanel.editFile")}
                      icon="pencilLine"
                      onClick={() => edit()()}
                    />
                  )}
                </Show>
                <FileDownloadButton
                  scopeKey={file().artifactId ?? file().path}
                  class="btn btn--sm sidebar-file-view__action session-panel-rail__button"
                  download={(signal) => {
                    props.controls.onSelectContent?.();
                    return file().download(signal);
                  }}
                />
                <Show when={props.onViewSource || props.controls.fileAttachment}>
                  <FileSessionMenu
                    attachment={props.controls.fileAttachment}
                    onViewSource={props.onViewSource}
                  />
                </Show>
              </div>
            )}
          </Show>
        </div>
      </div>
      <div class="sidebar-file-view__workspace-body">
        <div class="sidebar-image-view__canvas">
          <Show when={props.onOpenImage}>
            <div class="sidebar-image-view__tools">
              <FileAction
                label={t("chat.imageLightbox.open", { title: props.content.title })}
                icon="maximize"
                tooltip={false}
                onClick={() => void expand()}
              />
            </div>
          </Show>
          <Show
            when={props.onOpenImage}
            fallback={
              <div class="sidebar-image-view__image">
                <Image />
              </div>
            }
          >
            <button
              type="button"
              class="sidebar-image-view__image"
              aria-label={t("chat.imageLightbox.open", { title: props.content.title })}
              onClick={() => void expand()}
            >
              <Image />
            </button>
          </Show>
          <Show when={imageError()}>
            <div role="alert">{t("chat.imageLightbox.loadFailed")}</div>
          </Show>
          <Show when={feedback() === "failed"}>
            <div role="alert">{t("chat.imageLightbox.copyFailed")}</div>
          </Show>
        </div>
      </div>
    </section>
  );
}

function useRegisteredFileRenderer(
  name: () => string,
  file: () => FilePreviewSource | undefined,
  enabled: () => boolean,
) {
  const app = useOptionalApplication();
  const plugins = app?.plugins ? sharedPluginsProjection(app.plugins) : undefined;
  return createMemo(
    () => {
      const metadata = file()?.pluginRenderer;
      if (!metadata || !enabled()) {
        return undefined;
      }
      return selectRegisteredFileRenderer(
        { filename: name(), mimeType: metadata.mimeType ?? "" },
        plugins?.read().registrations("filePreviews") ?? [],
      );
    },
    {
      equals: (previous, next) =>
        previous?.signal === next?.signal && previous?.value === next?.value,
    },
  );
}

function RegisteredFilePreview(props: {
  entry?: NonNullable<ReturnType<ReturnType<typeof useRegisteredFileRenderer>>>;
  file: FilePreviewSource;
  name: string;
  fallback: () => JSX.Element;
}) {
  return (
    <Show when={props.entry} keyed fallback={props.fallback()}>
      {(entry) => (
        <PluginFileRenderer
          renderer={entry.value}
          signal={entry.signal}
          file={props.file}
          title={props.name}
          fallback={props.fallback}
        />
      )}
    </Show>
  );
}

export function SidebarPluginTextPreview(props: {
  content: FileSidebarContent;
  controls?: FileViewControls;
  enabled: boolean;
  children: JSX.Element;
}) {
  const [preview, setPreview] = createSignal<string>();
  const source = () => props.content.pluginPreviewSource;
  const identity = () => source()?.pluginRenderer?.identity;
  const renderer = useRegisteredFileRenderer(
    () => props.content.name,
    source,
    () =>
      props.enabled &&
      props.controls?.active !== false &&
      !props.controls?.workspace?.showingFolder &&
      !props.controls?.editing &&
      !props.controls?.markdown &&
      !props.controls?.htmlPreview?.presentation &&
      !props.controls?.imagePreview,
  );
  const open = () => Boolean(renderer() && identity() && preview() === identity());
  return (
    <>
      <Show when={renderer()}>
        <button
          type="button"
          class="btn btn--sm"
          onClick={() => setPreview(open() ? undefined : identity())}
        >
          {t(open() ? "chat.detailPanel.viewSource" : "chat.detailPanel.renderPreview")}
        </button>
      </Show>
      <div style={{ display: open() ? "none" : "contents" }}>{props.children}</div>
      <Show when={open() && source()}>
        {(file) => (
          <section class="sidebar-file-view sidebar-file-view--desktop">
            <FileDownloadButton
              scopeKey={file().path}
              download={file().download}
              class="btn btn--sm"
              showLabel
            />
            <div class="sidebar-file-view__workspace-body">
              <RegisteredFilePreview
                entry={renderer()}
                file={file()}
                name={props.content.name}
                fallback={() => (
                  <PanelEmptyState
                    presentation="desktop"
                    icon={<Icon name="fileText" />}
                    heading={t("chat.attachments.previewUnavailable")}
                  />
                )}
              />
            </div>
          </section>
        )}
      </Show>
    </>
  );
}

export function SidebarFileFallback(props: {
  name: string;
  file: FilePreviewSource;
  controls: FileViewControls;
  previewText?: string;
  embedSandboxMode?: EmbedSandboxMode;
}) {
  const renderer = useRegisteredFileRenderer(
    () => props.name,
    () => props.file,
    () => props.controls.active !== false && props.embedSandboxMode !== "strict",
  );
  const fallback = () => (
    <Show
      when={props.previewText !== undefined}
      fallback={
        <PanelEmptyState
          presentation="desktop"
          icon={<Icon name="fileText" />}
          heading={t("chat.attachments.previewUnavailable")}
          description={t("chat.detailPanel.downloadToView")}
          action={
            <FileDownloadButton
              scopeKey={props.file.artifactId ?? props.file.path}
              download={props.file.download}
              class="btn btn--sm"
              showLabel
            />
          }
        />
      }
    >
      <pre class="sidebar-attachment-preview__text" data-plugin-file-preview="true">
        {props.previewText}
      </pre>
    </Show>
  );
  return (
    <section class="sidebar-file-view sidebar-file-view--desktop">
      <div class="sidebar-file-view__path-bar session-panel-rail" data-presentation="desktop">
        <div class="sidebar-file-view__path-field">
          <DesktopFileNavigation
            name={props.name}
            path={props.file.path}
            workspace={props.controls.workspace}
          />
        </div>
        <div class="session-panel-rail__actions">
          <div class="session-panel-rail__group">
            <FileDownloadButton
              scopeKey={props.file.artifactId ?? props.file.path}
              download={props.file.download}
              class="btn btn--sm sidebar-file-view__action session-panel-rail__button"
            />
            <Show when={props.controls.fileAttachment}>
              <FileSessionMenu attachment={props.controls.fileAttachment} />
            </Show>
          </div>
        </div>
      </div>
      <div class="sidebar-file-view__workspace-body">
        <RegisteredFilePreview
          entry={renderer()}
          file={props.file}
          name={props.name}
          fallback={fallback}
        />
      </div>
    </section>
  );
}

/** Desktop presentation adapter; the file owner retains editing and mobile source behavior. */
export function SidebarSvgFile(props: {
  content: FileSidebarContent;
  /** The editor owner publishes this buffer even when it retains the file object. */
  source: string;
  controls: FileViewControls;
  onOpenImage?: (item: ImageLightboxItem) => void;
  onViewRawText: () => void;
  runtime: AttachmentSidebarRuntime;
}) {
  const image = createMemo((): Extract<SidebarContent, { kind: "image" }> => ({
    kind: "image",
    title: props.content.name,
    mimeType: "image/svg+xml",
    src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(props.source)}`,
    file: props.content.download
      ? {
          path: props.content.path,
          absolutePath: props.content.absolutePath,
          root: props.content.root ?? undefined,
          artifactId: props.content.artifactId,
          download: props.content.download,
        }
      : undefined,
  }));
  const preview = () => props.controls.readingMode === "preview" && !props.controls.editing;
  return (
    <div class="sidebar-svg-file">
      <div class="sidebar-svg-file__view" hidden={!preview()}>
        <SidebarImage
          content={image()}
          controls={props.controls}
          onOpenImage={props.onOpenImage}
          onEdit={props.content.edit ? props.controls.onEdit : undefined}
          onViewSource={() => props.controls.onReadingModeChange?.("highlighted")}
        />
      </div>
      <div class="sidebar-svg-file__view" hidden={preview()}>
        <SidebarFile
          content={props.content}
          controls={props.controls}
          runtime={props.runtime}
          onViewRawText={props.onViewRawText}
        />
      </div>
    </div>
  );
}
