import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { cancelUnreadResponseBody, readResponseWithLimit } from "../infra/http-response-body.js";
import { fetchWithSsrFGuard, withStrictGuardedFetchMode } from "../infra/net/fetch-guard.js";

const githubSubject =
  /^https:\/\/github\.com\/([a-z0-9-]{1,39})\/([a-z0-9_.-]{1,100})\/(issues|pull)\/([1-9]\d{0,14})\/?(?:[?#]|[.,:;!?*]*$|[。，、；：！？])/i;

export function sessionTitleLinks(message: string) {
  const links = new Map<string, string>();
  for (const [token] of message.matchAll(/\bhttps?:\/\/[^\s<>|"')\]`]+/gi)) {
    if (token.endsWith("...") || token.endsWith("…")) {
      continue;
    }
    const match = githubSubject.exec(token);
    if (!match) {
      continue;
    }
    const [, owner, repo, kind, number] = match;
    if (!owner || !repo || !kind || !number || repo === "." || repo === "..") {
      continue;
    }
    const api = `https://api.github.com/repos/${owner}/${repo}/issues/${number}`.toLowerCase();
    if (!links.has(api)) {
      links.set(api, `https://github.com/${owner}/${repo}/${kind.toLowerCase()}/${number}`);
    }
    if (links.size === 2) {
      break;
    }
  }
  return links;
}

async function readSubject(url: string, link: string, signal: AbortSignal) {
  const { response, release } = await fetchWithSsrFGuard(
    withStrictGuardedFetchMode({
      url,
      signal,
      capture: false,
      maxRedirects: 0,
      init: { credentials: "omit", headers: { Accept: "application/vnd.github+json" } },
    }),
  );
  try {
    if (!response.ok) {
      await cancelUnreadResponseBody(response);
      return undefined;
    }
    const bytes = await readResponseWithLimit(response, 256 * 1024, { signal });
    const subject: unknown = JSON.parse(bytes.toString("utf8"));
    if (!isRecord(subject) || typeof subject.title !== "string" || !subject.title.trim()) {
      return undefined;
    }
    const title = truncateUtf16Safe(subject.title, 300);
    const body = typeof subject.body === "string" ? truncateUtf16Safe(subject.body, 1200) : "";
    return `${link}\n${JSON.stringify({ title, body })}`;
  } finally {
    await release();
  }
}

export async function resolveSessionTitleLinks(
  message: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) {
    return undefined;
  }
  const links = sessionTitleLinks(message);
  if (!links.size) {
    return undefined;
  }
  const timeout = AbortSignal.timeout(3000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const results = await Promise.all(
    Array.from(links, ([url, link]) =>
      racePromiseWithAbortSignal(() => readSubject(url, link, deadline), deadline).catch(
        () => undefined,
      ),
    ),
  );
  return signal?.aborted ? undefined : results.filter(Boolean).join("\n\n") || undefined;
}
