import type { JSX as SolidJSX } from "@solidjs/web";
import type { SessionsDiffResult } from "../../../../../packages/gateway-protocol/src/index.js";
import type { ChatMessageGetResult } from "../../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionFileDownload } from "../../../api/session-file-download.ts";
import type { SessionWorkspaceGetResult, SessionWorkspaceListResult } from "../../../api/types.ts";
import type { MarkdownFileLinkTarget } from "../../../components/markdown-file-links.ts";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import type { ChatMediaPlaybackMode } from "./chat-media-playback.ts";
import type {
  AssistantAttachmentItem,
  ImageBlock,
  ImageRenderOptions,
  ArtifactDownloadResolver,
} from "./chat-message-media.ts";

export type SidebarOpenResult = "detail" | "workspace" | void;

export type SessionWorkspaceFilter = "all" | "changed" | "read" | "artifacts";

export type SessionWorkspaceTreeState = {
  expandedPaths: string[];
  searchOpen: boolean;
  sessionExpanded: boolean;
  treeVisible: boolean;
  treeScroll: number;
  sessionScroll: number;
};

export type SessionWorkspaceNavigation = SessionWorkspaceTreeState & {
  browserPath: string;
  browserSearch: string;
  filter: SessionWorkspaceFilter;
};

export type SessionWorkspaceDirectory = {
  stale?: boolean;
  readResult?: Promise<void>;
  browser?: SessionWorkspaceListResult["browser"];
  loading: boolean;
  error: string | null;
};

type SessionWorkspaceMobileGroupKind = "changed" | "read" | "artifacts" | "workspace";

export type SessionWorkspaceMobileNavigation = {
  expandedGroups: Record<SessionWorkspaceMobileGroupKind, boolean>;
  scrollTop: number;
  locations: Record<string, { search: string; filter: SessionWorkspaceFilter; scrollTop: number }>;
};

export type SessionWorkspacePreview = {
  readResult?: Promise<SessionWorkspacePreview | undefined>;
  id: string;
  label: string;
  content: SidebarSelection;
  pinned?: boolean;
  catalogNavigation?: SessionWorkspaceNavigation;
  catalogVisible?: boolean;
  readerDraft?: FileReaderDraftState;
  canonicalKey?: string;
  requestIds?: string[];
  navigation?: FileSidebarNavigation;
  navigationOrder?: number;
};

export type TranscriptAttachmentEntry = {
  key: string;
  label: string;
  mimeType?: string;
  timestamp?: number;
  occurrence?: { index: number; count: number };
  options: ImageRenderOptions;
  onShowMessage?: () => void;
  onOpenSidebar: (content: SidebarContent) => void;
} & ({ kind: "image"; image: ImageBlock } | { kind: "attachment"; item: AssistantAttachmentItem });

export type TranscriptAttachments = {
  pairingQrExpirations: readonly { messageKey: string; nextPairingQrExpiresAt: number }[];
  mediaOwner?: object;
  refresh: () => TranscriptAttachments;
  entries: readonly TranscriptAttachmentEntry[];
  coverage: "complete" | "partial" | "unknown";
  loading: boolean;
  error?: string;
  omittedMedia: boolean;
};

export type MobileFileBack = { label: string; onBack: () => void };

export type SessionDiffScope =
  | { scope: "all" | "uncommitted" }
  | { scope: "commit"; commit: string };

type SessionDiffLoader = (
  params: SessionDiffScope,
  options?: { refresh?: boolean; summaryOnly?: boolean },
) => Promise<SessionsDiffResult>;

type SessionDiffFileTextLoader = (path: string) => Promise<string | null>;

export type SessionDiffOwner = { agentId: string; sessionKey: string };

export type SessionDiffFileView = "reading" | "highlighted" | "plain" | "edit";

type SessionDiffMobilePageRequest = {
  key: "session-diff-sync";
  title: string;
  render: () => SolidJSX.Element;
};

export type SessionDiffProps = {
  onScrollPortRef?: (element: HTMLElement) => void | (() => void);
  mobile?: boolean | null;
  active?: boolean;
  scopeRequest?: { owner: SessionDiffOwner; scope: SessionDiffScope } | null;
  onResult?:
    | ((value: {
        owner: SessionDiffOwner | null;
        scope: SessionDiffScope;
        result: SessionsDiffResult;
      }) => void)
    | null;
  owner: SessionDiffOwner | null;
  execNode: string | null;
  loader: SessionDiffLoader | null;
  loadFileText: SessionDiffFileTextLoader | null;
  openFile: ((path: string) => void | Promise<SessionWorkspacePreview | undefined>) | null;
  revealFile: ((path: string) => void) | null;
  openFileView?: ((path: string, view: SessionDiffFileView) => void) | null;
  canEditFile?: ((path: string) => Promise<boolean>) | null;
  onOpenMobilePage?: ((page: SessionDiffMobilePageRequest, source: HTMLElement) => void) | null;
};

type SidebarFullMessageRequest = {
  sessionKey: string;
  agentId?: string;
  sessionId?: string;
  messageId: string;
  maxChars?: number;
};

export type SidebarFullMessageLoader = (
  request: SidebarFullMessageRequest,
) => Promise<Partial<ChatMessageGetResult> | null | undefined>;

type MarkdownSidebarContent = {
  kind: "markdown";
  file?: FilePreviewSource;
  content: string;
  rawText?: string | null;
  fileLinkSessionKey?: string;
  fileDownload?: {
    path: string;
    name: string;
    download: (signal: AbortSignal) => Promise<SessionFileDownload | null>;
  };
};

type CanvasSidebarContent = {
  kind: "canvas";
  docId: string;
  title?: string;
  entryUrl: string;
  preferredHeight?: number;
  sandbox?: "strict" | "scripts";
  rawText?: string | null;
};

export type FilePreviewSource = {
  path: string;
  sizeBytes?: number;
  absolutePath?: string;
  root?: string;
  artifactId?: string;
  download: (signal: AbortSignal) => Promise<FileReaderDownload | null>;
};

export type ImageSidebarContent = {
  file?: FilePreviewSource;
  kind: "image";
  title: string;
  src: string;
  mimeType?: string | null;
  rawText?: string | null;
};

type AttachmentSidebarSource = {
  src: string;
  playback?: ChatMediaPlaybackMode;
  authToken?: string | null;
  sizeBytes?: number;
  durationMs?: number;
  width?: number;
  height?: number;
};

export type AttachmentSidebarState =
  | { status: "pending" }
  | ({ status: "ready" } & AttachmentSidebarSource)
  | { status: "unavailable"; onRetry?: () => void }
  | { status: "error"; reason: string; onRetry?: () => void };

export type AttachmentSidebarRuntime = {
  sessionKey?: string;
  agentId?: string;
  policyKey?: string;
  connectionEpoch?: number;
  authToken?: string | null;
  resourceBasePath?: string;
  resolveArtifactDownload?: ArtifactDownloadResolver;
};

export type AttachmentSidebarContent = Omit<AttachmentSidebarSource, "src"> & {
  kind: "attachment";
  file?: FilePreviewSource;
  attachmentKind?: "audio" | "video" | "document" | "image";
  readForAttachment?: (
    runtime: AttachmentSidebarRuntime,
    signal: AbortSignal,
    maxBytes: number,
  ) => Promise<Blob | null>;
  title: string;
  src?: string;
  mimeType?: string | null;
  sourceIdentity?: string;
  voiceNote?: boolean;
  plainText?: boolean;
  renderActions?: () => SolidJSX.Element;
  download?: (signal: AbortSignal) => Promise<Blob | null>;
  resolveSource?: (
    onSourceChange: () => void,
    runtime: AttachmentSidebarRuntime,
  ) => AttachmentSidebarState;
  rawText?: string | null;
};

type SessionDiffSidebarContent = {
  kind: "session-diff";
  owner: SessionDiffOwner;
  load: SessionDiffLoader;
  uncommitted?: SessionsDiffResult;
  requestUncommitted?: () => void | (() => void);
  onResult?: SessionDiffProps["onResult"];
  loadFileText?: SessionDiffFileTextLoader;
  canEditFile?: SessionDiffProps["canEditFile"];
  openFile?: (path: string) => void | Promise<SessionWorkspacePreview | undefined>;
  presentation?: Pick<
    SessionDiffProps,
    "mobile" | "active" | "openFileView" | "onOpenMobilePage" | "scopeRequest"
  >;
  rawText?: string | null;
};

type FileSaveOutcome =
  | { ok: true; hash: string }
  | { ok: false; code: "conflict" }
  | { ok: false; code: "error"; message: string };

type FileSidebarEdit = {
  hash: string;
  save: (params: { content: string; expectedHash: string }) => Promise<FileSaveOutcome>;
  fetchLatest: () => Promise<{ content: string; hash: string; editable: boolean } | null>;
};

export type FileReaderView = "reading" | "highlighted" | "plain" | "edit";

export type FileReaderViewRequest = {
  file: FileSidebarContent;
  view: FileReaderView;
};

export type FileSidebarNavigation =
  | { line: number; fragment?: string; view?: FileReaderViewRequest }
  | { line?: number; fragment?: string; view: FileReaderViewRequest }
  | { line?: number; fragment: string; view?: FileReaderViewRequest };

export type SessionFileSource = {
  sessionKey: string;
  agentId?: string;
  path: string;
  messageEntryId?: string;
};

export type FileReaderDownload = SessionFileDownload | { blob: Blob; filename: string };

export type FileSidebarContent = {
  kind: "file";
  path: string;
  artifactId?: string;
  absolutePath?: string;
  name: string;
  content: string;
  download?: (signal: AbortSignal) => Promise<FileReaderDownload | null>;
  sessionFileSource?: SessionFileSource;
  workspaceSource?: SessionWorkspaceGetResult["source"];
  draftKey?: string;
  draftContext?: { sessionKey: string; sessionTitle: string; paneLabel?: string };
  root?: string | null;
  mimeType?: string;
  language?: string;
  line?: number | null;
  navigation?: FileSidebarNavigation;
  rawText?: string | null;
  edit?: FileSidebarEdit;
};

export type WorkspaceFileLinkTarget = MarkdownFileLinkTarget & {
  relativeTo?: FileSidebarContent;
};

export type ToolOutputSidebarContent = {
  kind: "tool-output";
  card: ToolCard;
  sessionKey?: string;
  agentId?: string;
};

type McpAppSidebarContent = {
  kind: "mcp-app";
  title: string;
  observeRetirement: import("../../../components/mcp-app-launch.ts").McpAppPanelRetirement;
  launch: import("../../../components/mcp-app-launch.ts").McpAppOpenDetail;
  rawText?: null;
};

export type SidebarContent =
  | {
      kind: "mcp-app-preview";
      title: string;
      view: import("../../../components/mcp-app-view-types.ts").McpAppViewElement;
      appIdentity?: import("../../../../../src/shared/mcp-app-extensions.js").McpAppIdentity;
      rawText?: null;
    }
  | McpAppSidebarContent
  | ToolOutputSidebarContent
  | MarkdownSidebarContent
  | CanvasSidebarContent
  | ImageSidebarContent
  | AttachmentSidebarContent
  | FileSidebarContent
  | SessionDiffSidebarContent;

export type ChatDetailPanelContent = Exclude<SidebarContent, { kind: "tool-output" }>;

export type SidebarSelection = (
  | SidebarContent
  | { kind: "loading" }
  | { kind: "unavailable"; message: string; permission?: true }
) & {
  fileTab?: { id: string; label: string; disposition?: "pinned" | "preview"; intent?: "navigate" };
};

export type FileReaderInteraction = "selection" | "copy" | "link" | "edit";

export type FileReaderDraftState = {
  file: FileSidebarContent;
  editing: boolean;
  dirty: boolean;
  saving: boolean;
  save: () => Promise<boolean>;
  discard: () => boolean;
};
