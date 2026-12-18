import { dynamic } from "@solidjs/web";
import { createSignal, Errored, lazy, Loading, Show } from "solid-js";
import { registerBoardDocumentEnglish } from "../../i18n/locales/en-board-document.ts";
import type { getPluginWidgetKindContribution } from "../../lib/board/widgets/index.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { StaleChunkLazyError } from "../solid/lazy-view-error.tsx";
import type { BoardWidgetCellProps } from "./board-widget-cell-options.ts";

registerEnglishCatalog(registerBoardDocumentEnglish);

const CORE_BOARD_WIDGET_COMPONENTS = {
  "session:progress": lazy(() => import("../../lib/board/widgets/session-progress.tsx"), {
    export: "SessionProgressWidget",
  }),
  "session:report": lazy(() => import("../../lib/board/widgets/report.tsx"), {
    export: "ReportWidget",
  }),
  "session:website": lazy(() => import("../../lib/board/widgets/website.tsx"), {
    export: "WebsiteWidget",
  }),
  "browser:dashboard": lazy(() => import("../../lib/board/widgets/browser.tsx"), {
    export: "BrowserDashboardWidget",
  }),
};

export function CoreBoardWidget(
  props: Pick<BoardWidgetCellProps, "widget" | "session"> & {
    active: boolean;
    contribution: NonNullable<ReturnType<typeof getPluginWidgetKindContribution>>;
  },
) {
  const [activated] = createSignal((previous = false) => previous || props.active);
  const Widget = dynamic(() => CORE_BOARD_WIDGET_COMPONENTS[props.contribution.kind]);
  return (
    <Show when={activated()}>
      <Errored
        fallback={(error, reset) => (
          <Show when={props.active}>
            <StaleChunkLazyError
              error={error()}
              reset={reset}
              cancelOnDispose
              resetOnReloadFailure
              subtitle={props.contribution.label}
            />
          </Show>
        )}
      >
        <Loading
          fallback={<p class="board-widget__plugin-loading">{t("board.widget.pluginLoading")}</p>}
        >
          <Widget
            widget={props.widget}
            session={props.session ?? { sessionKey: "" }}
            active={props.active}
          />
        </Loading>
      </Errored>
    </Show>
  );
}
