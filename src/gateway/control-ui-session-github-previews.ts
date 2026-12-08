import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { truncateOptionalText } from "../shared/text-truncate.js";
import { resolveProjectedControlUiSessionPrTarget } from "./control-ui-session-pr-read.js";
import { prepareSessionPullRequestGitHubRead } from "./control-ui-session-pr-request.js";
import { withControlUiSessionPrSource } from "./control-ui-session-pr-source.js";
import { readForegroundSessionBranchPullRequests } from "./control-ui-session-prs.js";
import { readTaskPullRequestReceipts } from "./control-ui-session-task-prs.js";
import { gitHubPublicApi } from "./github-public-api.js";
import { prepareGitHubPreviewViewer } from "./server-methods/personal-profile-authorization.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { withReadySessionRows } from "./session-row-prepared-read.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { hasSessionReadAccessChanged } from "./session-sharing-policy.js";
import { prepareSessionMutationFacts } from "./session-sharing-preparation.js";
import { createSessionListEntryFilter } from "./session-sharing.js";

const API_ORIGIN = "https://api.github.com";
const MAX_PREVIEWS = 8;

type Preview = {
  kind: "pull" | "issue";
  number: number;
  url: string;
  title: string;
  state: string;
};
export type SessionGitHubPreviews = { enabled: boolean; items: Preview[] };

function parseSessionItem(raw: string) {
  const url = URL.parse(raw);
  if (
    !url ||
    url.origin !== "https://github.com" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return undefined;
  }
  const [, owner, repo, route, id, extra] = url.pathname.split("/");
  if (
    extra !== undefined ||
    (route !== "pull" && route !== "issues") ||
    !id ||
    !/^[0-9]+$/u.test(id)
  ) {
    return undefined;
  }
  const parsed = gitHubPublicApi.parseGitHubTarget({
    owner,
    repo,
    kind: route === "pull" ? "pull" : "issue",
    number: Number(id),
  });
  return parsed && parsed.kind !== "commit" && Number.isSafeInteger(parsed.number)
    ? {
        ...parsed,
        url: ["https://github.com", parsed.owner, parsed.repo, route, parsed.number].join("/"),
      }
    : undefined;
}

/** No retained previews or fallback credentials. Deliver while the admitted request source is held. */
export async function readSessionGitHubPreviews(
  options: GatewayRequestHandlerOptions,
  query: { sessionKey: string; agentId: string },
  deliver: (value: SessionGitHubPreviews) => void,
): Promise<void> {
  const { context } = options;
  const oauth = context.githubPreviewOAuth;
  if (!oauth?.configured()) {
    deliver({ enabled: false, items: [] });
    return;
  }
  const viewer = await prepareGitHubPreviewViewer(options);
  const signal = AbortSignal.any([viewer.signal, AbortSignal.timeout(5000)]);
  const projection = getSessionRowProjection(context);
  if (!projection || isIncognitoSessionKey(query.sessionKey)) {
    deliver({ enabled: true, items: [] });
    return;
  }
  const cfg = context.getRuntimeConfig();
  const access = await prepareSessionMutationFacts({
    cfg,
    ...query,
    sessionAccessOnly: true,
    allowMissing: true,
  });
  try {
    const lookup = {
      key: access.storageTarget.canonicalKey,
      agentId: access.storageTarget.agentId,
    };
    const selected = await withReadySessionRows(
      projection,
      () => [lookup],
      (rows) => {
        const admitted = access.readCurrent(rows.state.cfg);
        const record = rows.describe(lookup);
        if (
          !record ||
          !admitted.target ||
          admitted.target.entry.incognito ||
          hasSessionReadAccessChanged(admitted.target.entry, record.entry)
        ) {
          return undefined;
        }
        const visible = createSessionListEntryFilter({
          cfg: rows.state.policyConfig,
          client: viewer.client,
          membership: admitted.membership,
        });
        if (visible?.(record.key, record.entry) === false) {
          return undefined;
        }
        const session = resolveProjectedControlUiSessionPrTarget(rows.state.cfg, record, {
          includeBoundPullRequest: true,
        });
        return session?.sessionId ? { session, record, admitted } : undefined;
      },
      { committedAccess: true },
    );
    if (!selected) {
      deliver({ enabled: true, items: [] });
      return;
    }
    const { session, admitted, record } = selected;
    const taskReceipts = {
      ownerProfileId: viewer.owner,
      sessions: [
        {
          agentId: session.params.agentId,
          sessionKey: session.params.sessionKey,
          sessionId: record.entry.sessionId,
          lifecycleRevision: session.lifecycleRevision ?? null,
        },
      ],
    };
    await withControlUiSessionPrSource(session.readSource, async (assertSource) => {
      const assertSession = () => {
        signal.throwIfAborted();
        viewer.assertCurrent();
        assertSource();
        // Only data/lifetime fences remain after admission; do not re-resolve the viewer's role.
        const current = access.readCurrent(context.getRuntimeConfig());
        const currentRecord = projection.capture(lookup);
        if (
          !current.target ||
          !currentRecord ||
          currentRecord.generation !== record.generation ||
          currentRecord.databaseFactsRevision !== record.databaseFactsRevision ||
          getSessionRowProjection(context) !== projection ||
          hasSessionReadAccessChanged(admitted.target?.entry, current.target.entry) ||
          !isDeepStrictEqual(admitted.membership, current.membership) ||
          !isDeepStrictEqual(admitted.memberAccess, current.memberAccess)
        ) {
          throw new Error("The session changed; reopen GitHub previews.");
        }
      };
      assertSession();
      const grant = await oauth.prepareRead({ ...viewer, signal, assertCurrent: assertSession });
      assertSession();
      if (!grant) {
        deliver({ enabled: true, items: [] });
        return;
      }
      const read = prepareSessionPullRequestGitHubRead("github.com", grant.assertCurrent, {
        signal,
        credential: {
          token: grant.token,
          apiBaseUrl: API_ORIGIN,
          assertCurrent: grant.assertCurrent,
        },
        rejectRedirects: true,
      });
      const [branch, receipts] = await Promise.all([
        readForegroundSessionBranchPullRequests(session, read).catch(() => []),
        readTaskPullRequestReceipts(taskReceipts, grant.assertCurrent, signal, {
          foregroundOnly: true,
        }).catch(() => undefined),
      ]);
      const explicit = [
        session.githubIssueUrl,
        session.githubPullRequest?.url,
        ...(receipts?.taskPullRequests.map((item) => item.url) ?? []),
      ];
      const targets = new Map<string, NonNullable<ReturnType<typeof parseSessionItem>>>();
      for (const raw of explicit) {
        const item = raw ? parseSessionItem(raw) : undefined;
        if (item) {
          targets.set(item.url.toLowerCase(), item);
        }
      }
      // Branch results came from this same token, not a shared discovery snapshot.
      const branchItems = new Map<string, Preview>();
      for (const row of branch) {
        const item = parseSessionItem(row.url);
        if (item?.kind === "pull" && row.title) {
          branchItems.set(item.url.toLowerCase(), {
            kind: "pull",
            url: item.url,
            number: item.number,
            title: row.title,
            state: row.state,
          });
        }
      }
      const exact = await Promise.all(
        Array.from(targets.values())
          .slice(0, MAX_PREVIEWS)
          .map(async (target): Promise<Preview | undefined> => {
            const known = branchItems.get(target.url.toLowerCase());
            if (known) {
              return known;
            }
            try {
              const resource = target.kind === "pull" ? "pulls" : "issues";
              const endpoint = [
                API_ORIGIN,
                "repos",
                encodeURIComponent(target.owner),
                encodeURIComponent(target.repo),
                resource,
                target.number,
              ].join("/");
              const result = await read.request(endpoint);
              if (
                !isRecord(result) ||
                result.number !== target.number ||
                typeof result.html_url !== "string" ||
                parseSessionItem(result.html_url)?.url.toLowerCase() !== target.url.toLowerCase() ||
                (result.state !== "open" && result.state !== "closed") ||
                (target.kind === "issue" && result.pull_request != null)
              ) {
                return undefined;
              }
              const title = truncateOptionalText(
                typeof result.title === "string" ? result.title : undefined,
                300,
              );
              if (!title) {
                return undefined;
              }
              const state =
                target.kind === "pull" && result.merged_at
                  ? "merged"
                  : result.state === "open" && target.kind === "pull" && result.draft === true
                    ? "draft"
                    : result.state;
              return { kind: target.kind, number: target.number, url: target.url, title, state };
            } catch {
              return undefined;
            }
          }),
      );
      const items = new Map(branchItems);
      for (const item of exact) {
        if (item) {
          items.set(item.url.toLowerCase(), item);
        }
      }
      grant.assertCurrent();
      deliver({ enabled: true, items: Array.from(items.values()).slice(0, MAX_PREVIEWS) });
    });
  } finally {
    access.release();
  }
}
