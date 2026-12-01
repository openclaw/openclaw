/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { t } from "../../i18n/index.ts";
import { workboardPageTarget } from "./page-target.ts";

export function WorkboardUnavailableBoard(props: {
  heading: JSX.Element;
  navigation: ControlUiHost["navigation"];
  onFocusTarget: (element: HTMLAnchorElement) => void;
}) {
  return (
    <section class="workboard">
      <header class="workboard-heading">{props.heading}</header>
      <div class="workboard-empty-state">
        <strong role="status">{t("workboard.boardUnavailable")}</strong>
        <a
          class="btn"
          ref={props.onFocusTarget}
          href={props.navigation.pageHref(workboardPageTarget(), { preserveSearch: true })}
        >
          {t("workboard.viewAllBoards")}
        </a>
      </div>
    </section>
  );
}
