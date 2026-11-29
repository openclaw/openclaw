import { createContext, onSettled, useContext } from "solid-js";
import { showsChatMachineMenu } from "../chat-pane-placement.ts";
import type { ChatDetailsProps } from "./chat-details-types.ts";

/** A forwarded machine menu or a read-only host row is known before first-paint discovery. */
export function hasDesktopDetailsMachine(chat: ChatDetailsProps | undefined) {
  const menu = chat?.environment?.placement;
  const session = menu?.session ?? chat?.selectedSession;
  const state = session?.placement?.state;
  return Boolean(
    showsChatMachineMenu(session) &&
    (menu || (state !== "local" && state !== "requested" && session?.placement?.environmentId)),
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
