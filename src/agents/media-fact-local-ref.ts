import { trySafeFileURLToPath } from "@openclaw/fs-safe/advanced";
import type { MediaFact } from "../media/media-facts.js";
import { resolveUserPath } from "../utils.js";

const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;

export type MediaFileRef = {
  raw: string;
  type: "path" | "media-uri";
  resolved: string;
  staged?: boolean;
};

export function resolveMediaFactLocalRef(fact: MediaFact): MediaFileRef | undefined {
  const mediaUri =
    (fact.staged || fact.workspaceDir) && fact.path && !fact.path.startsWith("media://")
      ? undefined
      : [fact.url, fact.path].find((value) => value?.startsWith("media://inbound/"));
  const identity = mediaUri ?? fact.path ?? fact.url;
  if (!identity) {
    return undefined;
  }
  let resolved = mediaUri;
  if (!resolved && /^file:/i.test(identity)) {
    resolved = trySafeFileURLToPath(identity);
  } else if (
    !resolved &&
    (!URL_SCHEME_PATTERN.test(identity) || WINDOWS_DRIVE_PATH_PATTERN.test(identity))
  ) {
    resolved = identity;
  }
  if (!resolved) {
    return undefined;
  }
  return {
    raw: identity,
    type: mediaUri ? "media-uri" : "path",
    resolved: resolved.startsWith("~") ? resolveUserPath(resolved) : resolved,
    ...(fact.staged === true ? { staged: true } : {}),
  };
}
