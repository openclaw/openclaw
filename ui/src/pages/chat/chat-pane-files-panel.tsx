import { createMemo, onSettled, refresh } from "solid-js";
import { elementRef } from "../../lib/reactive/element-ref.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ContentPresentation } from "../../lib/solid/presentation.ts";
import { PaneAttachmentCatalog } from "./chat-pane-attachment-catalog.ts";
import type { SidebarPanelData } from "./chat-pane-embedded-types.ts";
import { usePanePresentation } from "./chat-pane-presentation.ts";
import { ChatDetailSlot } from "./components/chat-detail-slot-view.tsx";
import { ChatFilesPanel } from "./components/chat-files-panel.tsx";
import { createSessionWorkspaceProps } from "./components/chat-session-workspace-panel.ts";
import {
  browseSessionWorkspacePreviewPath,
  pinSessionWorkspacePreview,
  requestCloseSessionWorkspacePreview,
  setSessionWorkspacePreviewDraft,
} from "./components/chat-session-workspace-reader.ts";
import { selectSessionWorkspacePreview } from "./components/chat-session-workspace-state.ts";
import type { SidebarContent } from "./components/chat-sidebar-content-types.ts";
import type { SidebarPanelHostRegistration } from "./components/chat-sidebar-panel-host.ts";
import { sidebarMainPanel } from "./sidebar-layout.ts";

export function WorkspacePanel(
  props: SidebarPanelData & { registerPanelHost?: SidebarPanelHostRegistration },
) {
  const catalog = new PaneAttachmentCatalog();
  onSettled(() => {
    const unregister = props.registerAttachmentCatalogRetirement?.(() => {
      catalog.dispose();
      // The hidden panel can retain an unobserved memo's refresh closure.
      // Force native re-projection so it releases retired message bodies too.
      void refresh(workspace);
    });
    return () => {
      unregister?.();
      catalog.dispose();
    };
  });
  const workspace = createMemo(() => {
    if (!props.workspace) {
      return undefined;
    }
    const panelProps = createSessionWorkspaceProps(props.state, props.workspace);
    const source = props.workspaceAttachmentSource?.();
    if (source) {
      panelProps.transcriptAttachments = catalog.read(source);
    }
    return panelProps;
  });
  const presented = usePanePresentation(() => props.panePresentation ?? true);
  const workspaceVisible = usePanePresentation(
    () => props.workspacePresented ?? props.panePresentation ?? true,
  );
  const browserPresented = () =>
    workspaceVisible() &&
    (props.workspace?.presentation === "desktop" ||
      props.workspaceState.activePreviewId === null ||
      props.workspaceState.previews.find(
        (entry) => entry.id === props.workspaceState.activePreviewId,
      )?.catalogVisible === true);
  const Detail = (detail: {
    content: SidebarContent;
    previewId: string;
    onBrowseFiles: () => void;
  }) => {
    const preview = () =>
      props.workspaceState.previews.find((entry) => entry.id === detail.previewId);
    const fileSource = () =>
      detail.content.kind === "file"
        ? detail.content
        : detail.content.kind === "image" ||
            detail.content.kind === "attachment" ||
            detail.content.kind === "markdown"
          ? detail.content.file
          : undefined;
    const active = () =>
      workspaceVisible() &&
      props.workspaceState.activePreviewId === detail.previewId &&
      preview()?.catalogVisible !== true;
    return (
      <ContentPresentation value={active}>
        <ChatDetailSlot
          {...props.detail}
          active={active()}
          content={detail.content}
          filePresentation={props.workspace?.presentation}
          onBrowseFiles={detail.onBrowseFiles}
          fileBack={
            props.workspace?.presentation === "mobile"
              ? {
                  label: t("chat.sidePanel.files"),
                  onBack: () => selectSessionWorkspacePreview(props.state, null),
                }
              : undefined
          }
          fileWorkspace={
            fileSource() && (fileSource()!.root || fileSource()!.artifactId) && workspace()
              ? {
                  path: fileSource()!.path,
                  rootLabel: t("chat.workspaceFiles.root"),
                  sourceLabel: fileSource()!.artifactId
                    ? t("chat.workspaceFiles.desktop.sessionFiles")
                    : undefined,
                  catalog: workspace()!,
                  showingFolder: preview()?.catalogVisible === true,
                  onBrowsePath: (path) => {
                    browseSessionWorkspacePreviewPath(props.state, detail.previewId, path);
                  },
                }
              : undefined
          }
          onFileInteraction={(file) => {
            if (file === detail.content) {
              pinSessionWorkspacePreview(props.state, detail.previewId);
            }
          }}
          onFileDraftChange={(draft) =>
            setSessionWorkspacePreviewDraft(props.state, detail.previewId, draft)
          }
        />
      </ContentPresentation>
    );
  };
  return (
    <ChatFilesPanel
      data-sidebar-panel-host
      ref={[elementRef(props.registerPanelHost)]}
      sessionKey={props.state.sessionKey}
      tabsInHeader={sidebarMainPanel(props.state.sidebarLayout)?.slot !== "workspace"}
      previews={presented() ? props.workspaceState.previews : []}
      activeId={presented() ? props.workspaceState.activePreviewId : null}
      presentation={props.workspace?.presentation}
      treeVisible={props.workspace?.navigation?.treeVisible !== false}
      folderView={workspace()?.folderView === true}
      workspace={workspace()}
      browserPresented={browserPresented}
      renderDetail={Detail}
      onSelect={(id: string | null) => selectSessionWorkspacePreview(props.state, id)}
      onClose={(id: string) => requestCloseSessionWorkspacePreview(props.state, id)}
    />
  );
}
