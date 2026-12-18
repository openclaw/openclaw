export type BrowserDownloadResult = {
  url: string;
  suggestedFilename: string;
  path: string;
};

export type BrowserDownloadCandidate = Omit<BrowserDownloadResult, "path">;
