import { createSignal, Show } from "solid-js";
import { Icon } from "../components/solid/icon.tsx";

export const [mobileUpdate, setMobileUpdate] = createSignal("");

export function MobileUpdate(props: { enabled: boolean }) {
  return (
    <Show when={props.enabled && mobileUpdate()}>
      <div class="mobile-header__notice mobile-update" role="status">
        <Icon name="loaderCircle" class="mobile-header__spinner" />
        <span class="text-ellipsis">{mobileUpdate()}</span>
      </div>
    </Show>
  );
}
