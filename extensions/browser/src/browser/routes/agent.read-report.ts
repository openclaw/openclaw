import type { BrowserRouteContext } from "../server-context.js";
import type { BrowserResponse } from "./types.js";

/** Call before a read; the result says no browser was started and no tab opened since. */
export function watchBrowserStarts(ctx: BrowserRouteContext, profileName: string): () => boolean {
  const runtime = ctx.state().profiles.get(profileName);
  const before = runtime?.startsAndOpens;
  return () =>
    runtime !== undefined &&
    ctx.state().profiles.get(profileName) === runtime &&
    runtime.startsAndOpens === before;
}

export function snapshotResponder(
  res: BrowserResponse,
  head: { format: string; targetId: string; url: string },
  onlyRead: () => boolean,
) {
  return (snapshot: Record<string, unknown>) =>
    res.json({
      ok: true,
      ...head,
      ...snapshot,
      // Last, so nothing read from the page can claim it.
      onlyRead: onlyRead() || undefined,
    });
}
