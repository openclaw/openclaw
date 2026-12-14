import { Portal, type JSX } from "@solidjs/web";
import { Show, useContext } from "solid-js";
import { ShellLayoutProvider } from "../../app/shell-layout-traits-solid.tsx";

export function FloatingHeaderActions(props: { children: JSX.Element; fallback?: JSX.Element }) {
  const scope = useContext(ShellLayoutProvider);
  return (
    <Show when={scope?.owner.headerActionsSlot()} fallback={props.fallback}>
      {(slot) => <Portal mount={slot()}>{props.children}</Portal>}
    </Show>
  );
}
