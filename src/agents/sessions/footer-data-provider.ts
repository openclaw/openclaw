export interface ReadonlyFooterDataProvider {
  getGitBranch(): string | null;

  getExtensionStatuses(): ReadonlyMap<string, string>;

  getAvailableProviderCount(): number;

  onBranchChange(callback: () => void): () => void;
}
