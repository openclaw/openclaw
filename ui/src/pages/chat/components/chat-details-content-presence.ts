import { createContext, onSettled, useContext } from "solid-js";
import type { ChatDetailsProps } from "./chat-details-types.ts";

/** A forwarded machine menu or a read-only host row is known before first-paint discovery. */
export function hasDesktopDetailsMachine(chat: ChatDetailsProps | undefined) {
  const placement = chat?.selectedSession?.placement;
  return Boolean(
    chat?.environment?.placement ||
    (placement &&
      placement.state !== "local" &&
      placement.state !== "requested" &&
      placement.state !== "reclaimed" &&
      placement.environmentId),
  );
}

export function hasKnownDesktopDetailsContent(
  chat: ChatDetailsProps | undefined,
  hasKnownPeople: () => boolean,
  observed: () => boolean | undefined,
): boolean {
  const environment = !chat?.sessionFactsReady && chat?.cachedDetails?.environment;
  return Boolean(
    hasDesktopDetailsMachine(chat) ||
    chat?.progressCard ||
    chat?.progressCardError === "access-denied" ||
    (chat?.displayPullRequests ?? chat?.pullRequests)?.length ||
    chat?.githubPublication?.result?.status === "published" ||
    (observed() ??
      (hasKnownPeople() ||
        (environment
          ? environment.worktree || environment.branch
          : chat?.selectedSession?.worktree || chat?.detailsWorkspace?.branch))),
  );
}

/** Only real sections and actionable errors contribute to the desktop Details control. */
export const DesktopDetailsContent = createContext<(() => () => void) | null>(null);

export function ReportDesktopDetailsContent() {
  const retain = useContext(DesktopDetailsContent);
  if (retain) {
    onSettled(retain);
  }
  return null;
}
