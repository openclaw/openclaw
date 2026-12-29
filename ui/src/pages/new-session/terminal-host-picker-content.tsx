import { createMemo, For, useContext } from "solid-js";
import { HeaderSearch } from "../../components/solid/header-search.tsx";
import { t } from "../../lib/reactive/i18n.ts";
import { SessionMenuItem } from "./cloud-target-view.tsx";
import { PickerNavigation } from "./picker-navigation.ts";
import { createPickerScrollRef } from "./picker.tsx";
import type { NewSessionPlaceControlsOptions } from "./target-controls.ts";
import type { NewSessionTerminalHost } from "./terminal-start.ts";
import { TerminalHostIcon } from "./where-chip-icons.tsx";

export function TerminalHostPickerContent(props: {
  params: NewSessionPlaceControlsOptions;
  hosts: readonly NewSessionTerminalHost[];
}) {
  const navigation = useContext(PickerNavigation);
  const fold = (value: string) => value.toLocaleLowerCase().normalize("NFC");
  const hosts = createMemo(() => {
    const query = fold(props.params.place.browser.environmentQuery.trim());
    return props.hosts.filter((host) => fold(host.label).includes(query));
  });
  const scrollRef = createPickerScrollRef(
    () => props.params.place.browser.popoverOpen("where"),
    hosts,
  );
  return (
    <div class="new-session-page__environment-layout new-session-page__picker-navigation">
      <div class="new-session-page__picker-root new-session-page__environment-picker">
        <HeaderSearch
          label={t("newSession.environmentSearchPlaceholder")}
          query={props.params.place.browser.environmentQuery}
          autofocus="popover"
          disabled={props.params.submitting}
          inputRef={(node) => navigation?.inputRef(node)}
          onInputKeyDown={(event) => navigation?.keydown(event)}
          onQueryChange={(query) => {
            navigation?.clear();
            props.params.place.browser.changeEnvironmentQuery(query);
          }}
        />
        <div
          class="new-session-page__environment-list new-session-page__picker-scroll"
          ref={scrollRef}
        >
          <For
            each={hosts()}
            keyed={(host) => host.hostId}
            fallback={
              <div class="new-session-page__environment-empty" role="status">
                {t("newSession.environmentSearchEmpty")}
              </div>
            }
          >
            {(host) => {
              const icon = <TerminalHostIcon host={host()} />;
              return (
                <SessionMenuItem
                  item={{
                    value: host().hostId,
                    label: host().label,
                    icon,
                    compact: true,
                    hideDetails: true,
                    checked: host().hostId === props.params.place.terminalHostId,
                    onSelect: () => props.params.place.selectTerminalHost(host().hostId),
                  }}
                  submitting={props.params.submitting}
                />
              );
            }}
          </For>
        </div>
      </div>
    </div>
  );
}
