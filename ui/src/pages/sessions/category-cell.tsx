import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { createMemo, For } from "solid-js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { registerSessionMenuEnglish } from "../../i18n/locales/en-session-menu.ts";
import { registerSessionOrganizationEnglish } from "../../i18n/locales/en-session-organization.ts";
import { t } from "../../lib/reactive/i18n.ts";

registerSessionMenuEnglish();
registerSessionOrganizationEnglish();

type CategoryCellProps = {
  loading: boolean;
  categoryOptions: string[];
  groupWriteDisabledReason?: string;
  groupCreateDisabledReason?: string;
  onAssignCategory: (key: string, category: string | null) => void;
  onRequestNewCategory: (sessionKey?: string) => void;
};

export function CategoryCell(props: CategoryCellProps & { row: GatewaySessionRow }) {
  const current = createMemo(() => normalizeOptionalString(props.row.category) ?? "");
  return (
    <td>
      <select
        disabled={props.loading || Boolean(props.groupWriteDisabledReason)}
        title={props.groupWriteDisabledReason ?? (current() || undefined)}
        aria-label={t("sessionsView.moveToGroup")}
        class="settings-select session-group-select"
        onChange={(e) => {
          if (props.groupWriteDisabledReason) {
            return;
          }
          const select = e.currentTarget;
          if (select.options[select.selectedIndex]?.dataset.action === "create") {
            // The page prompts for a name and patches; restore until the refresh lands.
            select.value = current();
            props.onRequestNewCategory(props.row.key);
            return;
          }
          props.onAssignCategory(props.row.key, select.value || null);
        }}
      >
        <option value="" selected={!current()}>
          {t("sessionsView.ungrouped")}
        </option>
        <For each={props.categoryOptions}>
          {(name) => (
            <option value={name} title={name} selected={current() === name}>
              {name}
            </option>
          )}
        </For>
        <option
          data-action="create"
          disabled={Boolean(props.groupCreateDisabledReason)}
          title={props.groupCreateDisabledReason}
        >
          {t("sessionsView.newGroup")}
        </option>
      </select>
    </td>
  );
}
