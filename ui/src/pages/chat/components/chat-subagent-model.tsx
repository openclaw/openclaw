import { Show } from "solid-js";
import { hasProviderBrandIcon } from "../../../components/provider-icon-data.ts";
import { ProviderBrandIcon } from "../../../components/solid/provider-icon.tsx";
import { useProviderPresentation } from "../../../lib/reactive/provider-presentation.tsx";

export function SubagentModel(props: { label: string; provider?: string }) {
  const presentation = useProviderPresentation();
  return (
    <span class="chat-subagents__model" title={props.label}>
      <Show when={props.provider}>
        {(provider) => (
          <Show when={hasProviderBrandIcon(provider()) || presentation(provider())?.providerIcon}>
            <ProviderBrandIcon provider={provider()} presentation={presentation(provider())} />
          </Show>
        )}
      </Show>
      {props.label}
    </span>
  );
}
