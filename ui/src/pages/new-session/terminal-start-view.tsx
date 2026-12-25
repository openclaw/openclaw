import { createMemo, lazy } from "solid-js";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { PopoverHandle } from "../../components/solid/popover.tsx";
import { t } from "../../lib/reactive/i18n.ts";
import { SessionPicker } from "./picker.tsx";
import type { NewSessionPlaceControlsOptions } from "./target-controls.ts";
import { TerminalHostIcon } from "./where-chip-icons.tsx";

const TerminalHostPickerContent = lazy(
  () => retryControlUiImport(() => import("./terminal-host-picker-content.tsx")),
  { export: "TerminalHostPickerContent" },
);

export function NewSessionTerminalHostChip(props: {
  params: NewSessionPlaceControlsOptions;
  statusRef?: (element: HTMLElement) => void;
  ref?: (handle: PopoverHandle) => void;
}) {
  const hosts = createMemo(() => props.params.data?.terminalHosts);
  const selected = createMemo(() =>
    hosts()?.find((host) => host.hostId === props.params.place.terminalHostId),
  );
  const hidden = () =>
    !hosts() || (hosts()?.length === 1 && selected() && !props.params.place.terminalOnNode);
  const label = () => selected()?.label ?? t("newSession.chooseNativeHost");
  return (
    <>
      {hidden() ? undefined : !hosts()?.length ? (
        <span
          class="new-session-page__catalog-unavailable"
          role="status"
          ref={(element) => props.statusRef?.(element)}
        >
          {t("newSession.nativeHostsUnavailable")}
        </span>
      ) : (
        <SessionPicker
          lazy
          ref={props.ref}
          kind="where"
          label={`${t("newSession.where")}: ${label()}`}
          value={label()}
          icon={<TerminalHostIcon host={selected()} />}
          triggerAttributes={{ title: label() }}
          params={props.params}
        >
          <TerminalHostPickerContent params={props.params} hosts={hosts() ?? []} />
        </SessionPicker>
      )}
    </>
  );
}
