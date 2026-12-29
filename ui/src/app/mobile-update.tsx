import { createSignal, type Element } from "solid-js";

export const [mobileUpdate, setMobileUpdate] = createSignal<() => Element>();

export function MobileUpdate(props: { enabled: boolean }) {
  return <>{props.enabled && mobileUpdate()?.()}</>;
}
