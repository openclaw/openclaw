export type MessageMediaAction = {
  onOpen?: () => void;
  onFindWorkspaceFile?: () => void;
  onRetry?: () => void;
  onAllow?: () => void;
  onFocus?: () => void;
  observeElement?: (element: Element | undefined) => void;
  pending: boolean;
  reason?: string;
  previewUrl?: string;
};

export type WorkspaceFileSearchTarget = {
  name: string;
  sessionKey?: string;
  agentId?: string;
};
