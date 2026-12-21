import type { JSX } from "@solidjs/web";
import type { SidebarSlotId } from "./sidebar-layout.ts";

export type MobileDetailsRoute =
  | {
      kind:
        | "task-progress"
        | "pull-requests"
        | "goal"
        | "publication"
        | "versions"
        | "people"
        | "sharing"
        | "session-access"
        | "outputs"
        | "automations";
    }
  | { kind: "pull-request" | "pull-request-checks" | "pull-request-monitoring"; id: string };

export type MobileHostDestination = {
  area: "details" | "panels";
  transient?: boolean;
  slot?: SidebarSlotId;
  page?: {
    key: string;
    title: string;
    content?: JSX.Element;
    render?: () => JSX.Element;
    heading?: () => JSX.Element;
    headerActions?: JSX.Element;
    presentation?: "sheet";
    resizable?: boolean;
    details?: MobileDetailsRoute;
    expandable?: boolean;
  };
  backTo?: MobileHostDestination;
};

export type ChatMobileHost = {
  scopeKey: string;
  open: boolean;
  exiting: boolean;
  suspended: boolean;
  mode: "dock" | "expanded";
  height: number | undefined;
  reservedHeight: number;
  destination: MobileHostDestination;
  detailsMount: HTMLElement | null;
  setDetailsMount: (element: HTMLElement | null) => void;
  navigate: (destination: MobileHostDestination, source?: HTMLElement) => void;
  reveal: (source?: HTMLElement) => void;
  close: () => void;
  back: () => void;
  toggleExpanded: (visibleDockHeight: number) => void;
  resize: (height: number, mode: "dock" | "expanded", reservedHeight: number) => void;
  keyboardVisible: boolean | undefined;
  onComposerEditingChange: (editing: boolean) => void;
};
