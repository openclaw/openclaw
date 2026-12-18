import { For } from "solid-js";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import {
  environmentReadyAt,
  environmentState,
  type CloudEnvironment,
} from "./cloud-worker-environment-model.ts";

export function CloudWorkerRepositoryList(props: {
  environments: CloudEnvironment[];
  currentKey?: string;
  snapshotsKnown: boolean;
  onSelect: (key: string) => void;
}) {
  return (
    <div
      class="cloud-environments__list"
      aria-label={t("cloudWorkersPage.environments.repositories")}
    >
      <For each={props.environments} keyed={(environment) => environment.key}>
        {(entry) => {
          const state = () => environmentState(entry(), props.snapshotsKnown);
          const age = () => environmentReadyAt(entry());
          return (
            <button
              type="button"
              class={[
                "cloud-environments__row",
                {
                  "cloud-environments__row--selected": props.currentKey === entry().key,
                },
              ]}
              aria-pressed={props.currentKey === entry().key ? "true" : "false"}
              onClick={() => props.onSelect(entry().key)}
            >
              <span>{entry().label}</span>
              <span class="cloud-environments__status">
                {state() ? t(`cloudWorkersPage.environments.${state()}`) : null}
                {state() === "ready" && age() !== undefined
                  ? ` · ${formatRelativeTimestamp(age())}`
                  : ""}
              </span>
            </button>
          );
        }}
      </For>
    </div>
  );
}
