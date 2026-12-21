import { Buffer } from "node:buffer";
import type { Event } from "nostr-tools";
import { isHex32 } from "nostr-tools/utils";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { BUZZ_MENTION_MAX_COUNT } from "./mentions.js";

export const BUZZ_NORMAL_MESSAGE_KIND = 9;
export const BUZZ_TYPING_INDICATOR_KIND = 20_002;
const BUZZ_RICH_MESSAGE_KIND = 40_002;
export const BUZZ_DIFF_MESSAGE_KIND = 40_008;
export const BUZZ_INBOUND_MESSAGE_KINDS = [
  BUZZ_NORMAL_MESSAGE_KIND,
  BUZZ_RICH_MESSAGE_KIND,
  BUZZ_DIFF_MESSAGE_KIND,
] as const;

type BuzzInboundMessageKind = (typeof BUZZ_INBOUND_MESSAGE_KINDS)[number];

const BUZZ_MESSAGE_CONTENT_MAX_BYTES = 256 * 1024;
const BUZZ_DIFF_CONTENT_MAX_BYTES = 60 * 1024;
const BUZZ_DIFF_CONTEXT_FIELD_MAX_CHARS = 256;
const BUZZ_DIFF_AGENT_CONTEXT_MAX_CHARS = 4_000;
const BUZZ_DIFF_AGENT_CONTEXT_TRUNCATED_SUFFIX = "\n...[Buzz diff truncated for model context]";
const BUZZ_INBOUND_MESSAGE_KIND_SET = new Set<number>(BUZZ_INBOUND_MESSAGE_KINDS);

export function isBuzzInboundMessageKind(kind: number): boolean {
  return BUZZ_INBOUND_MESSAGE_KIND_SET.has(kind);
}

interface BuzzDiffMetadata {
  repoUrl: string;
  commitSha: string;
  filePath?: string;
  parentCommitSha?: string;
  sourceBranch?: string;
  targetBranch?: string;
  pullRequestNumber?: number;
  language?: string;
  description?: string;
  truncated: boolean;
  altText?: string;
}

export interface BuzzInboundMessage {
  id: string;
  kind: BuzzInboundMessageKind;
  senderPubkey: string;
  text: string;
  channelId: string;
  createdAt: number;
  threadId?: string;
  replyToId?: string;
  mentionedPubkeys: string[];
  diff?: BuzzDiffMetadata;
}

function markerTagValue(event: Event, marker: string): string | undefined | null {
  let id: string | undefined;
  for (const tag of event.tags) {
    if (tag[0] !== "e" || tag[3] !== marker) {
      continue;
    }
    if (!tag[1] || !isHex32(tag[1]) || (id && id !== tag[1])) {
      return null;
    }
    id = tag[1];
  }
  return id;
}

export function requireBuzzEventId(value: unknown): string {
  if (typeof value !== "string" || !isHex32(value)) {
    throw new Error("Use 64 lowercase hex characters for each Buzz event ID.");
  }
  return value;
}

export function resolveBuzzEventIds(threadId?: unknown, replyToId?: unknown) {
  return {
    threadId: threadId == null ? undefined : requireBuzzEventId(threadId),
    replyToId: replyToId == null ? undefined : requireBuzzEventId(replyToId),
  };
}

function isCommitSha(value: string): boolean {
  return value.length >= 7 && /^[a-f0-9]+$/iu.test(value);
}

function parseBuzzDiffMetadata(event: Event): BuzzDiffMetadata | null {
  let repoUrl: string | undefined;
  let commitSha: string | undefined;
  let filePath: string | undefined;
  let parentCommitSha: string | undefined;
  let sourceBranch: string | undefined;
  let targetBranch: string | undefined;
  let pullRequestNumber: number | undefined;
  let language: string | undefined;
  let description: string | undefined;
  let truncated = false;
  let altText: string | undefined;

  for (const tag of event.tags) {
    const name = tag[0];
    const value = tag[1];
    if (!name || value === undefined) {
      continue;
    }
    switch (name) {
      case "repo":
        if (!value.startsWith("http://") && !value.startsWith("https://")) {
          return null;
        }
        repoUrl ??= value;
        break;
      case "commit":
        if (!isCommitSha(value)) {
          return null;
        }
        commitSha ??= value;
        break;
      case "file":
        filePath ??= value;
        break;
      case "parent-commit":
        if (!isCommitSha(value)) {
          return null;
        }
        parentCommitSha ??= value;
        break;
      case "branch":
        if (!value || !tag[2]) {
          return null;
        }
        sourceBranch ??= value;
        targetBranch ??= tag[2];
        break;
      case "pr": {
        if (!/^[0-9]+$/u.test(value)) {
          return null;
        }
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 0xffff_ffff) {
          return null;
        }
        pullRequestNumber ??= parsed;
        break;
      }
      case "l":
        language ??= value;
        break;
      case "description":
        description ??= value;
        break;
      case "truncated":
        truncated ||= value === "true";
        break;
      case "alt":
        altText ??= value;
        break;
      default:
        break;
    }
  }

  if (!repoUrl || !commitSha) {
    return null;
  }
  return {
    repoUrl,
    commitSha,
    filePath,
    parentCommitSha,
    sourceBranch,
    targetBranch,
    pullRequestNumber,
    language,
    description,
    truncated,
    altText,
  };
}

function boundedDiffContextValue(value: string): string {
  const singleLine = value.replace(/\s+/gu, " ").trim();
  if (singleLine.length <= BUZZ_DIFF_CONTEXT_FIELD_MAX_CHARS) {
    return singleLine;
  }
  return `${truncateUtf16Safe(singleLine, BUZZ_DIFF_CONTEXT_FIELD_MAX_CHARS - 3)}...`;
}

export function formatBuzzMessageForAgent(message: BuzzInboundMessage): string {
  if (message.kind !== BUZZ_DIFF_MESSAGE_KIND || !message.diff) {
    return message.text;
  }
  const { diff } = message;
  const metadata = [
    `Repository: ${boundedDiffContextValue(diff.repoUrl)}`,
    `Commit: ${boundedDiffContextValue(diff.commitSha)}`,
    diff.parentCommitSha
      ? `Parent commit: ${boundedDiffContextValue(diff.parentCommitSha)}`
      : undefined,
    diff.filePath ? `File: ${boundedDiffContextValue(diff.filePath)}` : undefined,
    diff.sourceBranch && diff.targetBranch
      ? `Branches: ${boundedDiffContextValue(diff.sourceBranch)} -> ${boundedDiffContextValue(diff.targetBranch)}`
      : undefined,
    diff.pullRequestNumber ? `Pull request: #${diff.pullRequestNumber}` : undefined,
    diff.language ? `Language: ${boundedDiffContextValue(diff.language)}` : undefined,
    diff.description ? `Description: ${boundedDiffContextValue(diff.description)}` : undefined,
    diff.altText ? `Alt text: ${boundedDiffContextValue(diff.altText)}` : undefined,
    diff.truncated ? "Truncated: yes" : undefined,
  ].filter((line): line is string => Boolean(line));

  const prefix = [`[Buzz structured diff]`, ...metadata, "", "Unified diff:"].join("\n");
  const fullContext = `${prefix}\n${message.text}`;
  if (fullContext.length <= BUZZ_DIFF_AGENT_CONTEXT_MAX_CHARS) {
    return fullContext;
  }

  const bodyBudget =
    BUZZ_DIFF_AGENT_CONTEXT_MAX_CHARS -
    prefix.length -
    1 -
    BUZZ_DIFF_AGENT_CONTEXT_TRUNCATED_SUFFIX.length;
  if (bodyBudget <= 0) {
    const prefixBudget =
      BUZZ_DIFF_AGENT_CONTEXT_MAX_CHARS - BUZZ_DIFF_AGENT_CONTEXT_TRUNCATED_SUFFIX.length;
    return `${truncateUtf16Safe(prefix, prefixBudget).trimEnd()}${BUZZ_DIFF_AGENT_CONTEXT_TRUNCATED_SUFFIX}`;
  }
  return `${prefix}\n${truncateUtf16Safe(message.text, bodyBudget).trimEnd()}${BUZZ_DIFF_AGENT_CONTEXT_TRUNCATED_SUFFIX}`;
}

export function parseBuzzMessageEvent(event: Event): BuzzInboundMessage | null {
  if (
    !isBuzzInboundMessageKind(event.kind) ||
    !event.content.trim() ||
    Buffer.byteLength(event.content, "utf8") >
      (event.kind === BUZZ_DIFF_MESSAGE_KIND
        ? BUZZ_DIFF_CONTENT_MAX_BYTES
        : BUZZ_MESSAGE_CONTENT_MAX_BYTES)
  ) {
    return null;
  }
  const channelId = event.tags.find((tag) => tag[0] === "h")?.[1]?.trim();
  if (!channelId) {
    return null;
  }
  const rootId = markerTagValue(event, "root");
  const replyToId = markerTagValue(event, "reply");
  if (rootId === null || replyToId === null) {
    return null;
  }
  const kind = event.kind as BuzzInboundMessageKind;
  const diff = kind === BUZZ_DIFF_MESSAGE_KIND ? parseBuzzDiffMetadata(event) : undefined;
  if (kind === BUZZ_DIFF_MESSAGE_KIND && !diff) {
    return null;
  }
  const mentionTagValues = event.tags
    .filter((tag) => tag[0] === "p" && Boolean(tag[1]))
    .map((tag) => (tag[1] as string).trim().toLowerCase())
    .filter(Boolean);
  if (mentionTagValues.length > BUZZ_MENTION_MAX_COUNT) {
    return null;
  }
  const mentionedPubkeys = [...new Set(mentionTagValues)];
  return {
    id: event.id,
    kind,
    senderPubkey: event.pubkey,
    text: event.content,
    channelId,
    createdAt: event.created_at,
    threadId: rootId ?? replyToId,
    replyToId,
    mentionedPubkeys,
    ...(diff ? { diff } : {}),
  };
}

export function buildBuzzMessageTags(params: {
  channelId: string;
  threadId?: string;
  replyToId?: string;
  mentionedPubkeys?: readonly string[];
}): string[][] {
  const { threadId, replyToId } = resolveBuzzEventIds(params.threadId, params.replyToId);
  const tags: string[][] = [["h", params.channelId]];
  const parentId = replyToId ?? threadId;
  if (threadId && parentId !== threadId) {
    tags.push(["e", threadId, "", "root"]);
  }
  if (parentId) {
    tags.push(["e", parentId, "", "reply"]);
  }
  for (const publicKey of params.mentionedPubkeys ?? []) {
    tags.push(["p", publicKey]);
  }
  return tags;
}
