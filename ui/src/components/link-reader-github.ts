export type GitHubFallback = {
  doc: Document | null;
  timeout?: number;
  restore?: () => void;
};

export const gitHubFallbacks = new WeakMap<object, GitHubFallback>();
