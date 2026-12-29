import { createSignal, onSettled, useContext, type Element } from "solid-js";
import { ContentPresentation } from "../lib/solid/presentation.ts";

export const [mobileUpdate, setMobileUpdate] = createSignal<() => Element>();
const layers = { page: 0, drawer: 1, palette: 2 };
type Row = () => number;
const [rows, setRows] = createSignal<Row[]>([]);

function renderUpdate(row?: Row) {
  const render = mobileUpdate();
  if (!render) {
    return undefined;
  }
  let active: Row | undefined;
  for (const candidate of rows()) {
    if (candidate() > (active?.() ?? -1)) {
      active = candidate;
    }
  }
  return active === row && render();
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
