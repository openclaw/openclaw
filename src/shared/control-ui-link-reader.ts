import type { Static } from "typebox";
import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type { ControlUiLinkReaderDescriptorSchema } from "../../packages/gateway-protocol/src/schema/control-ui-link-reader.js";
export const LINK_READER_BADGE_TONES = [
  "neutral",
  "positive",
  "negative",
  "attention",
  "accent",
] as const;

export type ControlUiLinkReaderMetadata = ControlUiLinkReaderDescriptor["linkReader"];

export type ControlUiLinkReaderDescriptor = SchemaContract<
  Static<typeof ControlUiLinkReaderDescriptorSchema>
>;

export type ControlUiLinkReaderPreviewParams = {
  url: string;
  agentId?: string;
  sessionKey?: string;
  refresh?: boolean;
};
export type ControlUiLinkReaderDeferredSection = "checks" | "files" | "discussion";
export type ControlUiLinkReaderSection = "overview" | ControlUiLinkReaderDeferredSection;

export type ControlUiLinkReaderDetailParams = ControlUiLinkReaderPreviewParams & {
  section?: ControlUiLinkReaderSection;
};
export type ControlUiLinkReaderImage = {
  url: string;
  dataUrl: string;
};

export type ControlUiLinkReaderPreview = {
  stale?: boolean;
  url: string;
  title: string;
  subtitle?: string;
  badge?: {
    label: string;
    tone: (typeof LINK_READER_BADGE_TONES)[number];
    timestamp?: string;
  };
  author?: string;
  authorUrl?: string;
  coAuthors?: Array<{ name: string; imageUrl?: string }>;
  coAuthorCount?: number;
  createdAt?: string;
  updatedAt?: string;
  metadata?: Array<{ label: string; value: string; tone?: "positive" | "negative" }>;
  imageUrl?: string;
};

export type ControlUiLinkReaderDocument = ControlUiLinkReaderPreview & {
  body: string;
  revision?: string;
  deferredSections?: ControlUiLinkReaderDeferredSection[];
  bodyTruncated?: boolean;
  partial?: boolean;
  checks?: {
    state: "success" | "failure" | "pending" | "neutral" | "unavailable";
    summary: string;
    total: number;
    items: Array<{
      name: string;
      state: "success" | "failure" | "pending" | "neutral";
      detail?: string;
      url?: string;
    }>;
    truncated?: boolean;
    url?: string;
    commit?: string;
  };
  comments?: Array<{
    id: string;
    url: string;
    author: string;
    createdAt?: string;
    body: string;
    bodyTruncated?: boolean;
    label?: string;
    context?: {
      path?: string;
      lineLabel?: string;
      label?: string;
      diff?: string;
      diffTruncated?: boolean;
      replyUrl?: string;
      replyLabel?: string;
    };
  }>;
  commentsTotal?: number;
  commentsTruncated?: boolean;
  files?: Array<{
    path: string;
    previousPath?: string;
    status?: string;
    additions: number;
    deletions: number;
    patch?: string;
    patchTruncated?: boolean;
  }>;
  filesTotal?: number;
  filesTruncated?: boolean;
  filesExpanded?: boolean;
};
