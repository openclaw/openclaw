import type { Download } from "playwright-core";

export type BrowserDownloadResult = {
  url: string;
  suggestedFilename: string;
  path: string;
};

export type BrowserDownloadCandidate = Omit<BrowserDownloadResult, "path">;

export type PendingBrowserDownload = {
  download: Download;
  browserPath: () => Promise<string>;
  saved: Promise<BrowserDownloadResult>;
  claimed?: boolean;
};
