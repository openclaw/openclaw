import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { prepareGitCoauthorAttribution } from "../agents/git-coauthor-attribution.js";
import { appendPrAttribution, preparePrAttribution } from "../agents/pr-attribution.js";
import { resolveControlUiPublicSessionUrl } from "../config/control-ui-link-base.js";
import { resolveSessionPublicShare } from "../config/sessions/session-public-share.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { ignoreNonCleanupCommandError } from "../process/exec-result.js";
import { sanitizeChatDisplayText } from "../shared/text/chat-display.js";
import { escapeMarkdownText } from "../shared/text/escape-markdown.js";
import type { GitHubPublicationExecutionRow } from "../state/github-publication-read.types.js";
import { getResidentUserProfileDisplay } from "../state/user-profile-list.js";
import { currentGitHubPublicationConfig } from "./github-publication-availability.js";
import { GitHubPublicationCreditChangedError } from "./github-publication-failure.js";
import {
  appendGitHubPublicationMessage,
  type createGitHubPublicationCommandRunner,
} from "./github-publication-git-transport.js";
import type { GitHubPublicationRequesterV2 } from "./github-publication-requester.js";

// Session footers at the end of a description, replaced by a fresh one on publish.
// The whitespace between footers belongs to the next footer only, and a match may
// start only at the beginning or after a non-space character, so a long run of
// footer-like text or whitespace is scanned in linear time.
export const TRAILING_SESSION_FOOTERS =
  /(?:^|(?<=\S))(?:\s*---\s*\n\[View the OpenClaw team session\]\([^\r\n)]*\))+\s*$/u;

type BranchHistory = {
  cwd: string;
  base: string;
  head: string;
  run: ReturnType<typeof createGitHubPublicationCommandRunner>["run"];
};

async function readFirstBranchCommit({ cwd, base, head, run }: BranchHistory) {
  const read = async (...args: string[]) => {
    const result = await run(["git", ...args], { cwd });
    if (result.error) {
      return ignoreNonCleanupCommandError(result.error);
    }
    return result.code === 0 ? result.stdout.toString("utf8") : null;
  };
  const commits = await read(
    "rev-list",
    "--reverse",
    "--first-parent",
    "--no-merges",
    "--invert-grep",
    "--grep=^OpenClaw-Publication: ",
    `${base}..${head}`,
  );
  const commit = commits?.split("\n", 1)[0];
  if (!commit) {
    return undefined;
  }
  const shown = await read(
    "show",
    "-s",
    "--no-show-signature",
    "--format=%s%x00%b%x00%(trailers)%x00%(trailers:key=,only=false)",
    commit,
  );
  if (!shown) {
    return undefined;
  }
  const [subject = "", message = "", trailerBlock = "", nonTrailers = ""] = shown.split("\0");
  const body = message.trimEnd();
  const trailers = trailerBlock.trimEnd();
  return {
    title: truncateUtf16Safe(subject.trim(), 256).trimEnd(),
    description: truncateUtf16Safe(
      trailers && body.endsWith(trailers)
        ? body.slice(0, -trailers.length) + nonTrailers.trimEnd()
        : body,
      8 * 1024,
    ).trim(),
  };
}

export async function prepareGitHubPublicationContent(params: {
  row: Pick<
    GitHubPublicationExecutionRow,
    "request_id" | "agent_id" | "session_id" | "session_key" | "branch" | "title" | "body"
  >;
  requesterProfileId?: string;
  participantDisplayName?: string;
  storePath: string;
  accountId: number;
  host: string;
  assertCurrent: () => void;
  readCurrentEntry: () => InternalSessionEntry | undefined;
  defaultDescription: string;
  emptyMarkerSignoff?: string;
  history?: BranchHistory;
  existingPullRequest?: string;
}) {
  const { row } = params;
  const config = currentGitHubPublicationConfig();
  const initialEntry = params.readCurrentEntry();
  const initialShare = resolveSessionPublicShare(initialEntry);
  const sessionUrl = resolveControlUiPublicSessionUrl(config, {
    sessionKey: row.session_key,
    sessionId: row.session_id,
    agentId: row.agent_id,
    entry: initialEntry,
  });
  const prepared = await prepareGitCoauthorAttribution({
    agentId: row.agent_id,
    config,
    excludeAccountId: params.accountId,
    host: params.host,
    sessionKey: row.session_key,
    sessionId: row.session_id,
    storePath: params.storePath,
  });
  const attributionEnabled = await preparePrAttribution({
    requesterProfileId: params.requesterProfileId,
    sessionKey: row.session_key,
    incognito: initialEntry?.incognito,
  });
  params.assertCurrent();
  const firstCommit =
    params.history && !params.existingPullRequest && !(row.title?.trim() && row.body?.trim())
      ? await readFirstBranchCommit(params.history)
      : undefined;
  const description = (row.body?.trim() || firstCommit?.description || params.defaultDescription)
    .replace(TRAILING_SESSION_FOOTERS, "")
    .replace(
      /(?:^|\n\n)## Worked on by\n\n(?:- @[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\n)*- @[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?=\n\n|$)/gu,
      "",
    )
    .trimEnd();
  const commitTitle = row.title?.trim() || `Publish ${row.branch}`;
  const title = row.title?.trim() || firstCommit?.title || commitTitle;
  const participantName = escapeMarkdownText(
    sanitizeChatDisplayText(params.participantDisplayName?.replace(/\s+/gu, " ").trim() ?? ""),
  );
  const requestedBy = participantName ? `\n\nRequested by ${participantName} via OpenClaw` : "";
  const trailers = prepared.attribution?.trailers ?? [];
  const credit = prepared.attribution?.logins.map((login) => `- @${login}`).join("\n");
  return {
    title,
    trailers,
    commitMessage: `${appendGitHubPublicationMessage(
      credit ? `${commitTitle}\n\nWorked on by:\n${credit}` : commitTitle,
      [
        ...trailers,
        ...(params.emptyMarkerSignoff ? [params.emptyMarkerSignoff] : []),
        `OpenClaw-Publication: ${row.request_id}`,
      ],
    )}\n`,
    assertAction: () => {
      params.assertCurrent();
      if (!prepared.isCurrent()) {
        throw new GitHubPublicationCreditChangedError();
      }
    },
    pullRequestBody() {
      const currentEntry = params.readCurrentEntry();
      const currentShare = resolveSessionPublicShare(currentEntry);
      const participants = credit ? `\n\n## Worked on by\n\n${credit}` : "";
      const footer =
        sessionUrl &&
        currentShare?.id === initialShare?.id &&
        currentShare?.sessionId === initialShare?.sessionId
          ? `\n\n---\n[View the OpenClaw team session](${sessionUrl})`
          : "";
      const body = appendPrAttribution(
        `${description}${requestedBy}${participants}\n\n<!-- openclaw-publication:${row.request_id} -->`,
        attributionEnabled() && !currentEntry?.incognito,
      );
      return `${body}${footer}`;
    },
  };
}

export function publicationParticipantDisplayName(
  requester?: GitHubPublicationRequesterV2,
): string | undefined {
  const ceiling = requester?.snapshot.participation?.ceiling;
  return ceiling
    ? getResidentUserProfileDisplay(ceiling.profileId).displayName || "Participant"
    : undefined;
}
