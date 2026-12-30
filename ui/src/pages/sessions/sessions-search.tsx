import { Icon } from "../../components/solid/icon.tsx";
import "../../styles/sessions.css";

export function SessionsSearch(props: {
  label: string;
  value: string;
  onInput: (value: string) => void;
  class?: string;
}) {
  return (
    <div class={["sessions-search", props.class]}>
      <span class="sessions-search__icon" aria-hidden="true">
        <Icon name="search" />
      </span>
      <input
        type="search"
        class="sessions-search__input"
        aria-label={props.label}
        placeholder={props.label}
        value={props.value}
        onInput={(event) => props.onInput(event.currentTarget.value)}
      />
    </div>
  );
}
