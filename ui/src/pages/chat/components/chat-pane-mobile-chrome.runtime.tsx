import { createMemo, lazy, Loading, Show, type Element } from "solid-js";
import { MobileHeaderNotice } from "../../../components/solid/mobile-header-notice.tsx";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import type { ChatPaneHeaderProps } from "./chat-pane-header.types.ts";
import { MobileHeaderPanelControls } from "./chat-pane-mobile-header.tsx";
import "./chat-pane-mobile-composition.css";

const ChatMobilePeopleGrid = lazy(() => import("./chat-mobile-people-grid.tsx"), {
  export: "ChatMobilePeopleGrid",
});

export type MobileHeaderSlots = {
  readonly active: boolean;
  readonly presented: boolean;
  people: Element;
  panelControls: Element;
  notice: Element;
  register: (element: HTMLDivElement) => void;
};

export function ChatPaneMobileChrome(props: {
  header: ChatPaneHeaderProps;
  render: (slots: MobileHeaderSlots) => Element;
  mobile: boolean;
  presented: boolean;
  incognito: boolean;
  compactActions: boolean;
  deviceOffline: boolean | undefined;
  machineName: string | undefined;
  peopleControls: string;
  peopleLabel: string;
  morePeople: (count: number) => string;
  peopleExpanded: boolean;
  onChromeRef: (element: HTMLDivElement) => void;
  onOpenPeople: (source: HTMLElement) => void;
  onOpenMachine: (source: HTMLElement) => void;
}) {
  const host = () => props.header.detailsControl?.mobileHost;
  // A desktop-first pane defers People; an adopted trigger survives desktop parking.
  const mobileActivated = createMemo<boolean>((previous) => previous === true || props.mobile);
  return props.render({
    get active() {
      return props.mobile;
    },
    get presented() {
      return props.presented;
    },
    register: (element) => props.onChromeRef(element),
    people: (
      <ContentPresentation value={() => props.presented}>
        <Show
          when={mobileActivated() && !props.incognito && props.header.mobilePeople?.header.length}
        >
          <Loading>
            <div class="mobile-header__people">
              <ChatMobilePeopleGrid
                people={props.header.mobilePeople!}
                label={props.peopleLabel}
                morePeople={props.morePeople}
                controls={props.peopleControls}
                expanded={props.peopleExpanded}
                onOpen={props.onOpenPeople}
              />
            </div>
          </Loading>
        </Show>
      </ContentPresentation>
    ),
    panelControls: (
      <Show when={props.mobile}>
        <MobileHeaderPanelControls
          compactActions={props.compactActions}
          onOpenDashboard={props.header.onOpenDashboard}
          onOpenPanels={(source) => host()?.reveal(source)}
          panelsOpen={Boolean(host()?.open && !host()?.suspended)}
        />
      </Show>
    ),
    notice: (
      <Show
        when={
          props.header.gatewayStatus?.kind && props.header.gatewayStatus.kind !== "connected"
            ? {
                kind: "gateway" as const,
                status: props.header.gatewayStatus.kind,
                onRetry: props.header.gatewayStatus.onRetry,
              }
            : props.deviceOffline && props.machineName
              ? {
                  kind: "device-offline" as const,
                  deviceName: props.machineName,
                  onOpenMachine: props.onOpenMachine,
                }
              : undefined
        }
      >
        {(notice) => <MobileHeaderNotice notice={notice()} />}
      </Show>
    ),
  });
}
