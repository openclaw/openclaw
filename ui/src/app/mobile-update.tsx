import { render } from "@solidjs/web";
import { createSignal, onSettled, Show, useContext } from "solid-js";
import { Icon } from "../components/solid/icon.tsx";
import { InlineAlert } from "../components/solid/inline-alert.tsx";
import { ContentPresentation } from "../lib/solid/presentation.ts";

type Notice = { message: string; description?: string; severity: "progress" | "warning" | "error" };
const [mobileUpdate, setMobileUpdate] = createSignal<Notice & { element: HTMLDivElement }>();
export { mobileUpdate };

export function createMobileUpdate(onDismiss: () => void) {
  let element: HTMLDivElement | undefined;
  let dispose: (() => void) | undefined;
  let timer: number | undefined;
  function clear() {
    clearTimeout(timer);
    setMobileUpdate(undefined);
  }
  return {
    show(notice: Notice) {
      if (!element) {
        element = document.createElement("div");
        dispose = render(() => <MobileUpdateContent onDismiss={onDismiss} />, element);
      }
      const running = notice.severity === "progress";
      element.className = running ? "mobile-header__notice mobile-update" : "mobile-update";
      element.role = running ? "status" : null;
      setMobileUpdate({ ...notice, element });
      clearTimeout(timer);
      if (!running) {
        timer = window.setTimeout(clear, 10_000);
      }
    },
    clear,
    dispose() {
      clear();
      dispose?.();
    },
  };
}

function MobileUpdateContent(props: { onDismiss: () => void }) {
  return (
    <Show when={mobileUpdate()}>
      {(notice) => (
        <Show
          when={notice().severity === "progress"}
          fallback={
            <InlineAlert
              compact
              tone={notice().severity === "error" ? "danger" : "warning"}
              title={notice().message}
              onDismiss={props.onDismiss}
            >
              {notice().description}
            </InlineAlert>
          }
        >
          <Icon name="loaderCircle" class="mobile-header__spinner" />
          <span class="text-ellipsis">
            {[notice().description, notice().message].filter(Boolean).join(" · ")}
          </span>
        </Show>
      )}
    </Show>
  );
}

export const [updateDialog, setUpdateDialog] = createSignal<HTMLElement>();
const layers = { page: 0, drawer: 1, dialog: 2 };
type Row = () => number;
const [rows, setRows] = createSignal<Row[]>([]);

function renderUpdate(row?: Row) {
  const notice = mobileUpdate();
  if (!notice) {
    return undefined;
  }
  let active: Row | undefined;
  for (const candidate of rows()) {
    if (candidate() > (active?.() ?? -1)) {
      active = candidate;
    }
  }
  return active === row && notice.element;
}

export function MobileUpdateFallback() {
  return <>{renderUpdate()}</>;
}

export function MobileUpdate(props: { enabled: boolean; layer?: keyof typeof layers }) {
  const presented = useContext(ContentPresentation);
  const row = () => (props.enabled && presented() ? layers[props.layer ?? "page"] : -1);
  onSettled(() => {
    setRows((current) => [...current, row]);
    return () => setRows((current) => current.filter((entry) => entry !== row));
  });
  return <>{renderUpdate(row)}</>;
}
