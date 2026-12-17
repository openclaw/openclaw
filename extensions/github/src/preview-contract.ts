import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseGitHubTarget, type GitHubTarget } from "./targets.js";

export type ControlUiGitHubPreviewIdentity = {
  token: string | undefined;
  cacheScope: string;
  optionalAuth?: true;
  stale?: true;
  signal?: AbortSignal;
  /** Effective managed reader, prepared by the host; never a caller-selected account. */
  readerAccount?: { accountId: number; source: "agent-override" | "system-configured" };
  revalidate: () => Promise<void>;
  assertSelected: () => void;
};

type ControlUiGitHubPreviewCoAuthor = {
  login: string;
  avatarDataUrl?: string;
};

export type ControlUiGitHubPreview = GitHubTarget & {
  stale?: boolean;
  additions?: number;
  avatarDataUrl?: string;
  coAuthors?: ControlUiGitHubPreviewCoAuthor[];
  coAuthorCount?: number;
  changedFiles?: number;
  closedAt?: string;
  comments?: number;
  createdAt: string;
  deletions?: number;
  draft?: boolean;
  login: string;
  mergedAt?: string;
  state: string;
  stateReason?: string;
  title: string;
  updatedAt: string;
};

export function isControlUiGitHubPreview(value: unknown): value is ControlUiGitHubPreview {
  if (!isRecord(value) || !parseGitHubTarget(value)) {
    return false;
  }
  return (
    ["createdAt", "login", "state", "title", "updatedAt"].every(
      (key) => typeof value[key] === "string",
    ) &&
    ["avatarDataUrl", "closedAt", "mergedAt", "stateReason"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    ["additions", "changedFiles", "comments", "deletions", "coAuthorCount"].every(
      (key) =>
        value[key] === undefined || (typeof value[key] === "number" && Number.isFinite(value[key])),
    ) &&
    (value.stale === undefined || typeof value.stale === "boolean") &&
    (value.draft === undefined || typeof value.draft === "boolean") &&
    (value.coAuthors === undefined ||
      (Array.isArray(value.coAuthors) &&
        value.coAuthors.every(
          (author: unknown) =>
            isRecord(author) &&
            typeof author.login === "string" &&
            (author.avatarDataUrl === undefined || typeof author.avatarDataUrl === "string"),
        )))
  );
}
