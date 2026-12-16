import { Show } from "solid-js";
import { hasProviderBrandIcon } from "../../../components/provider-icon-data.ts";
import { ProviderBrandIcon } from "../../../components/solid/provider-icon.tsx";
import { useProviderPresentation } from "../../../lib/reactive/provider-presentation.tsx";

export function SubagentModel(props: { label: string; compactLabel?: string; provider?: string }) {
  const presentation = useProviderPresentation();
  const mark = () => {
    const provider = props.provider;
    return provider && (hasProviderBrandIcon(provider) || presentation(provider)?.providerIcon)
      ? provider
      : undefined;
  };
  // The compact name leans on the provider's own mark. Configured artwork may stand for anyone, so it
  // keeps the full name, as does a screen reader.
  const compact = () => {
    const provider = mark();
    return provider &&
      !presentation(provider)?.providerIcon &&
      props.compactLabel &&
      props.compactLabel !== props.label
      ? props.compactLabel
      : undefined;
  };
  return (
    <span class="chat-subagents__model" title={props.label}>
      <Show when={mark()}>
        {(provider) => (
          <ProviderBrandIcon provider={provider()} presentation={presentation(provider())} />
        )}
      </Show>
      <Show when={compact()} fallback={props.label}>
        {(label) => (
          <>
            <span aria-hidden="true">{label()}</span>
            <span class="sr-only">{props.label}</span>
          </>
        )}
      </Show>
    </span>
  );
}
